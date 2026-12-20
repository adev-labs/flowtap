import { spawn, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import * as os from 'os';
import { app } from 'electron';
import * as path from 'path';
import * as crypto from 'crypto';
import * as net from 'net';
import * as fs from 'fs';
import { Logger, errorMessage } from '../../shared/logger';

export interface MitmproxyProcessInfo {
    proxyPort: number;
    webPort: number;
    authToken: string;
    childProcess: ChildProcess;
    /** The proxy listens on every interface, so devices on the network can use it. */
    lanAccess: boolean;
}

const PROXY_PORT_START = 8080;
const STARTUP_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 3_000;
/** Bodies over this many bytes stream through unbuffered; mitmweb shows the option as a byte count. */
const STREAM_BODIES_OVER = 1024 * 1024;

function isPortFreeOn(port: number, host: string): Promise<boolean> {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.once('error', () => resolve(false));
        server.once('listening', () => server.close(() => resolve(true)));
        server.listen(port, host);
    });
}

/**
 * A port counts as free only when it can be bound on loopback and on the wildcard address:
 * on macOS a process may bind 127.0.0.1 while another one listens on 0.0.0.0 with the same
 * port, and the loopback one then silently takes that other process's local traffic.
 */
async function findFreePort(startPort: number, exclude: number[] = [], hosts = ['127.0.0.1', '0.0.0.0']): Promise<number> {
    for (let port = startPort; port < startPort + 100; port++) {
        if (exclude.includes(port)) continue;
        let free = true;
        for (const host of hosts) free = free && await isPortFreeOn(port, host);
        if (free) return port;
    }
    throw new Error(`No free port found starting from ${startPort}`);
}

const isWin = process.platform === 'win32';

/**
 * Packaged builds run the PyInstaller bundle shipped in resources; development
 * runs mitmweb from the virtual environment in proxy/.
 */
function getMitmwebBinary(): string {
    const name = isWin ? 'mitmweb.exe' : 'mitmweb';
    if (app.isPackaged) return path.join(process.resourcesPath, 'mitmweb', name);
    return path.join(app.getAppPath(), 'proxy', '.venv', isWin ? 'Scripts' : 'bin', name);
}

function getAddonPath(name: string): string {
    const base = app.isPackaged ? path.join(process.resourcesPath, 'proxy-addons') : path.join(app.getAppPath(), 'proxy', 'addons');
    return path.join(base, name);
}

/** Resolves once both ports accept connections, or rejects on timeout or early exit. */
function waitForServer(ports: number[], childProcess: ChildProcess): Promise<void> {
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    let exited = false;

    return new Promise((resolve, reject) => {
        const onExit = (code: number | null) => {
            exited = true;
            reject(new Error(`mitmweb exited prematurely with code ${code}`));
        };
        childProcess.once('exit', onExit);

        const waitForPort = (port: number) => new Promise<void>((res, rej) => {
            const poll = () => {
                if (exited) return rej(new Error('mitmweb exited prematurely'));
                if (Date.now() > deadline) return rej(new Error(`Port ${port} did not respond in time`));

                const socket = net.connect({ host: '127.0.0.1', port }, () => {
                    socket.destroy();
                    res();
                });
                const retry = () => {
                    socket.destroy();
                    if (!exited) setTimeout(poll, 250);
                };
                socket.on('error', retry);
                socket.setTimeout(400, retry);
            };
            poll();
        });

        Promise.all(ports.map(waitForPort))
            .then(() => resolve(), reject)
            .finally(() => childProcess.removeListener('exit', onExit));
    });
}

/** Emits 'started' with the process info whenever a new mitmweb process is up, and 'stopped' when it ends. */
class MitmproxyManager extends EventEmitter {
    private static instance: MitmproxyManager;
    private process: MitmproxyProcessInfo | undefined;
    private starting: Promise<MitmproxyProcessInfo> | null = null;
    private preferredProxyPort = PROXY_PORT_START;
    private lanAccess = false;

    private constructor() {
        super();
        app.on('before-quit', () => this.stop());
    }

    static getInstance(): MitmproxyManager {
        if (!MitmproxyManager.instance) {
            MitmproxyManager.instance = new MitmproxyManager();
        }
        return MitmproxyManager.instance;
    }

    /** Where the interception rules and match events shared with the addon live. */
    getDataDir(): string {
        return path.join(app.getPath('userData'), 'inspector');
    }

    getRulesPath(): string {
        return path.join(this.getDataDir(), 'rules.json');
    }

    getEventsPath(): string {
        return path.join(this.getDataDir(), 'events.jsonl');
    }

    /** The apps the flowtap_capture addon captures, and what it reports back. */
    getCapturePath(): string {
        return path.join(this.getDataDir(), 'capture.json');
    }

    getCaptureStatusPath(): string {
        return path.join(this.getDataDir(), 'capture-status.json');
    }

    /** The inspector's root CA, created by mitmproxy on first start. */
    getCaCertPath(): string {
        return path.join(os.homedir(), '.mitmproxy', 'mitmproxy-ca-cert.pem');
    }

    /** The same certificate in the file Windows opens to install it (.cer); the PEM file elsewhere. */
    getSystemCaCertPath(): string {
        const cer = path.join(os.homedir(), '.mitmproxy', 'mitmproxy-ca-cert.cer');
        return process.platform === 'win32' && fs.existsSync(cer) ? cer : this.getCaCertPath();
    }

    /**
     * Sets the proxy port (a busy one falls back to the next free port) and whether devices
     * on the local network may connect. A running inspector restarts to apply a change.
     */
    configure(options: { port?: number; lanAccess?: boolean }): void {
        const port = options.port ?? this.preferredProxyPort;
        const lanAccess = options.lanAccess ?? this.lanAccess;
        if (port === this.preferredProxyPort && lanAccess === this.lanAccess) return;
        this.preferredProxyPort = port;
        this.lanAccess = lanAccess;
        // A process that is still starting was spawned with the old settings; check once it is up.
        const pending = this.process ? Promise.resolve(this.process) : this.starting;
        pending?.then(info => {
            if (this.process !== info || (info.proxyPort === this.preferredProxyPort && info.lanAccess === this.lanAccess)) return;
            return this.restart();
        }).catch(err => Logger.error(`[Mitmproxy] Restart failed: ${errorMessage(err)}`));
    }

    isLanAccessEnabled(): boolean {
        return this.lanAccess;
    }

    /** Stops mitmweb, waits for it to exit so its ports are free, and starts it again. */
    async restart(): Promise<MitmproxyProcessInfo> {
        if (this.starting) await this.starting.catch(() => undefined);
        const child = this.process?.childProcess;
        const exited = child && child.exitCode === null ? new Promise(resolve => child.once('exit', resolve)) : null;
        this.stop();
        if (exited) await exited;
        return this.start();
    }

    getPreferredProxyPort(): number {
        return this.preferredProxyPort;
    }

    /** The port the running proxy listens on, or null while it is not running. */
    getProxyPort(): number | null {
        return this.process?.proxyPort ?? null;
    }

    /** Where mitmweb's interface is served while it runs, such as http://127.0.0.1:8081. */
    getWebOrigin(): string | null {
        return this.process ? `http://127.0.0.1:${this.process.webPort}` : null;
    }

    /** The running mitmweb's interface and the token its API takes, or null while it is not running. */
    getWebApi(): { origin: string; token: string } | null {
        return this.process ? { origin: `http://127.0.0.1:${this.process.webPort}`, token: this.process.authToken } : null;
    }

    /** True once mitmweb is up or while it is starting. */
    isRunning(): boolean {
        return this.process !== undefined || this.starting !== null;
    }

    async start(): Promise<MitmproxyProcessInfo> {
        if (this.process) return this.process;
        if (!this.starting) {
            this.starting = this.spawnProcess().finally(() => {
                this.starting = null;
            });
        }
        return this.starting;
    }

    private async spawnProcess(): Promise<MitmproxyProcessInfo> {
        const proxyPort = await findFreePort(this.preferredProxyPort);
        if (proxyPort !== this.preferredProxyPort) Logger.warn(`[Mitmproxy] Port ${this.preferredProxyPort} is busy; the proxy uses ${proxyPort}`);
        const webPort = await findFreePort(proxyPort + 1, [proxyPort]);
        const authToken = crypto.randomBytes(16).toString('hex');
        const binary = getMitmwebBinary();
        if (!fs.existsSync(binary)) {
            throw new Error(app.isPackaged
                ? `The bundled mitmweb is missing (${binary}). Reinstall the app.`
                : 'mitmweb is not installed. Run "npm run setup:proxy" and try again.');
        }
        fs.mkdirSync(this.getDataDir(), { recursive: true });

        const lanAccess = this.lanAccess;
        const args = [
            '--listen-host', lanAccess ? '0.0.0.0' : '127.0.0.1',
            '--listen-port', String(proxyPort),
            '--web-port', String(webPort),
            '--web-host', '127.0.0.1',
            '--no-web-open-browser',
            '--set', `web_password=${authToken}`,
            '--set', `stream_large_bodies=${STREAM_BODIES_OVER}`,
            '--set', 'connection_strategy=lazy',
            '-s', getAddonPath('background_helper.py'),
            '-s', getAddonPath('flowtap_rules.py'),
            '-s', getAddonPath('flow_limiter.py'),
            '-s', getAddonPath('parent_watch.py'),
            '-s', getAddonPath('flowtap_capture.py'),
            '--set', `flowtap_rules=${this.getRulesPath()}`,
            '--set', `flowtap_events=${this.getEventsPath()}`,
            '--set', `flowtap_capture=${this.getCapturePath()}`,
            '--set', `flowtap_capture_status=${this.getCaptureStatusPath()}`
        ];

        Logger.info('[Mitmproxy] Starting mitmweb');
        const childProcess = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });

        childProcess.on('error', (err) => {
            Logger.error(`[Mitmproxy] Failed to spawn mitmweb: ${errorMessage(err)}`);
        });
        childProcess.once('exit', (code) => {
            Logger.info(`[Mitmproxy] mitmweb exited with code ${code}`);
            if (this.process?.childProcess === childProcess) {
                this.process = undefined;
                this.emit('stopped');
            }
        });

        // Drain the pipes; mitmweb blocks once a pipe buffer fills up.
        childProcess.stdout?.on('data', (data) => {
            if (!app.isPackaged) Logger.info(`[mitmweb] ${String(data).trimEnd()}`);
        });
        childProcess.stderr?.on('data', (data) => {
            if (!app.isPackaged) Logger.warn(`[mitmweb] ${String(data).trimEnd()}`);
        });

        try {
            await waitForServer([proxyPort, webPort], childProcess);
        } catch (e) {
            childProcess.kill('SIGKILL');
            throw e;
        }

        const info: MitmproxyProcessInfo = { proxyPort, webPort, authToken, childProcess, lanAccess };
        this.process = info;
        Logger.info(`[Mitmproxy] Ready: proxy on ${proxyPort}, web UI on ${webPort}`);
        this.emit('started', info);
        return info;
    }

    /** Starts mitmweb if needed and returns the authenticated address of its web interface. */
    async getWebUrl(): Promise<string> {
        const info = await this.start();
        return `http://127.0.0.1:${info.webPort}/?token=${info.authToken}`;
    }

    stop() {
        const info = this.process;
        if (!info) return;
        this.process = undefined;
        this.emit('stopped');

        const child = info.childProcess;
        if (child.exitCode === null && !child.killed) {
            child.kill('SIGTERM');
            const timer = setTimeout(() => {
                if (child.exitCode === null) child.kill('SIGKILL');
            }, KILL_GRACE_MS);
            child.once('exit', () => clearTimeout(timer));
        }

        for (const file of [this.getRulesPath(), this.getEventsPath(), this.getCaptureStatusPath()]) {
            try {
                fs.rmSync(file, { force: true });
            } catch (err) {
                Logger.error(`[Mitmproxy] Failed to remove ${file}: ${errorMessage(err)}`);
            }
        }
    }
}

export default MitmproxyManager;
