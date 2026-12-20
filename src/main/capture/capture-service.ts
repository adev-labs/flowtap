import { app, nativeImage, NativeImage, shell } from 'electron';
import { execFile } from 'child_process';
import { X509Certificate } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { AppEntry, CapturedApp, LaunchMode, RedirectorState } from '../../shared/capture';
import { Logger, errorMessage } from '../../shared/logger';
import MitmproxyManager from '../managers/mitmproxy-manager';
import { appName, bundleOf, executableName, isAppRunning, launchApp, listApps, quitApp } from './apps';

const run = promisify(execFile);

const REDIRECTOR_ID = 'org.mitmproxy.macos-redirector';
const LOGIN_KEYCHAIN = path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db');

interface CaptureReport {
    attempt: number;
    running: boolean;
    starting: boolean;
    error: string | null;
    unavailable: string | null;
}

/** How long a capture may take to start; the first one also starts macOS's redirector app. */
const START_TIMEOUT_MS = 20_000;

/** A spec for mitmproxy's local mode: commas separate patterns and "!" negates, so neither may appear in one. */
function cleanPattern(pattern: string): string {
    return pattern.replace(/,/g, '').replace(/^!+/, '').trim();
}

/**
 * Which apps the traffic inspector captures. They are kept for this session of Flowtap only,
 * since capturing an app without being reminded of it would be a surprise later.
 */
export default class CaptureService {
    private static instance: CaptureService;
    private captures: CapturedApp[] = [];
    private all = false;
    private icons = new Map<string, string | null>();
    /** Bumped on every request, so the addon sets the capture up again even when the apps did not change. */
    private attempt = 0;

    static getInstance(): CaptureService {
        if (!CaptureService.instance) CaptureService.instance = new CaptureService();
        return CaptureService.instance;
    }

    private constructor() {
        this.write();
    }

    private get mitm(): MitmproxyManager {
        return MitmproxyManager.getInstance();
    }

    list(): CapturedApp[] {
        return this.captures;
    }

    isCapturingAll(): boolean {
        return this.all;
    }

    /** Names of what is captured, for warnings before the inspector stops. */
    names(): string[] {
        return this.all ? ['every app on this computer'] : this.captures.map(c => c.name);
    }

    async apps(): Promise<AppEntry[]> {
        return listApps();
    }

    async icon(bundle: string): Promise<string | null> {
        if (!this.icons.has(bundle)) {
            const image = await appIcon(bundle).catch(() => null);
            this.icons.set(bundle, image && !image.isEmpty() ? image.toDataURL() : null);
        }
        return this.icons.get(bundle) ?? null;
    }

    /** Captures an app or a process; launching waits until the capture runs, so the app's first requests are seen. */
    async capture(target: { path?: string; name?: string }, mode: LaunchMode): Promise<void> {
        const entry = target.path ? await this.describeApp(target.path) : this.describeName(target.name || '');
        await this.mitm.start();
        if (!this.captures.some(c => c.id === entry.id)) this.captures.push(entry);
        this.write();
        if (!target.path || mode !== 'launch') return;
        await this.untilCapturing();
        await launchApp(target.path, this.mitm.getCaCertPath());
    }

    /** Sets the capture up again, as after allowing the network extension. */
    retry(): void {
        this.write();
    }

    stop(id: string): void {
        this.captures = this.captures.filter(c => c.id !== id);
        this.write();
    }

    /** Quits a running app; false when it still runs, as when it asks the user to confirm. */
    async quit(bundle: string, force: boolean): Promise<boolean> {
        return quitApp(bundle, { force });
    }

    async isRunning(bundle: string): Promise<boolean> {
        return isAppRunning(bundle);
    }

    private async untilCapturing(): Promise<void> {
        const deadline = Date.now() + START_TIMEOUT_MS;
        while (Date.now() < deadline) {
            const report = this.report();
            if (report.attempt === this.attempt) {
                if (report.error) throw new Error(`Capturing apps failed: ${report.error}`);
                if (report.unavailable) throw new Error(report.unavailable);
                if (report.running) return;
            }
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        throw new Error('Capturing did not start in time. Check that the network extension is allowed, then try again.');
    }

    async captureAll(on: boolean): Promise<void> {
        if (on) await this.mitm.start();
        this.all = on;
        this.write();
    }

    /** What the flowtap_capture addon reports. */
    report(): CaptureReport {
        try {
            const raw = JSON.parse(fs.readFileSync(this.mitm.getCaptureStatusPath(), 'utf-8'));
            return {
                attempt: typeof raw.attempt === 'number' ? raw.attempt : -1,
                running: !!raw.running,
                starting: !!raw.starting,
                error: raw.error || null,
                unavailable: raw.unavailable || null
            };
        } catch {
            return { attempt: -1, running: false, starting: false, error: null, unavailable: null };
        }
    }

    // ── macOS network extension ─────────────────────────────────────────────

    async redirector(): Promise<{ state: RedirectorState; detail: string | null }> {
        const unavailable = this.report().unavailable;
        if (unavailable) return { state: 'unsupported', detail: unavailable };
        if (process.platform === 'win32') return { state: 'unknown', detail: 'Capturing apps on Windows needs Flowtap to run as administrator.' };
        if (process.platform !== 'darwin') return { state: 'unknown', detail: 'Capturing apps on Linux needs root.' };
        try {
            const { stdout } = await run('systemextensionsctl', ['list']);
            const line = stdout.split('\n').find(l => l.includes(REDIRECTOR_ID));
            if (!line) return { state: 'not-installed', detail: null };
            const status = /\[([^\]]+)\]\s*$/.exec(line.trim())?.[1] || '';
            if (/activated enabled/.test(status)) return { state: 'ready', detail: null };
            if (/waiting for user/.test(status)) return { state: 'needs-approval', detail: status };
            return { state: 'unknown', detail: status || null };
        } catch (err) {
            return { state: 'unknown', detail: errorMessage(err) };
        }
    }

    async openExtensionSettings(): Promise<void> {
        await shell.openExternal('x-apple.systempreferences:com.apple.LoginItems-Settings.extension');
    }

    // ── The inspector's certificate in the system ──────────────────────────

    /** Whether the system trusts the inspector's certificate; null where Flowtap cannot tell. */
    async certificateTrusted(): Promise<boolean | null> {
        const ca = this.mitm.getCaCertPath();
        if (process.platform !== 'darwin' || !fs.existsSync(ca)) return process.platform === 'darwin' ? false : null;
        try {
            await run('security', ['verify-cert', '-c', ca, '-p', 'basic']);
            return true;
        } catch {
            return false;
        }
    }

    /** Adds the certificate to the login keychain as trusted; macOS asks for the user's password. */
    async trustCertificate(): Promise<void> {
        if (process.platform !== 'darwin') throw new Error('Trust the certificate in your system’s settings; Flowtap can do it on macOS only.');
        await this.mitm.start();
        await run('security', ['add-trusted-cert', '-r', 'trustRoot', '-k', LOGIN_KEYCHAIN, this.mitm.getCaCertPath()]);
    }

    async untrustCertificate(): Promise<void> {
        const ca = this.mitm.getCaCertPath();
        await run('security', ['remove-trusted-cert', ca]).catch(err => Logger.warn(`[Capture] ${errorMessage(err)}`));
        try {
            const sha1 = new X509Certificate(fs.readFileSync(ca)).fingerprint.replace(/:/g, '');
            await run('security', ['delete-certificate', '-Z', sha1, LOGIN_KEYCHAIN]);
        } catch (err) {
            Logger.warn(`[Capture] Cannot remove the certificate from the keychain: ${errorMessage(err)}`);
        }
    }

    // ── Internals ───────────────────────────────────────────────────────────

    /**
     * Matches the app's bundle path, which its helper processes share (Chromium and Electron apps
     * do their networking in a helper), and its executable name when that is the app's name.
     */
    private async describeApp(bundle: string): Promise<CapturedApp> {
        const name = appName(bundle);
        const executable = await executableName(bundle);
        const patterns = [cleanPattern(`${bundle}/`)];
        if (executable && executable === name) patterns.push(cleanPattern(executable));
        return { id: bundle, name, path: bundle, patterns };
    }

    private describeName(name: string): CapturedApp {
        const pattern = cleanPattern(name);
        if (!pattern) throw new Error('Type a process name or a part of its path');
        return { id: `name:${pattern}`, name: pattern, patterns: [pattern] };
    }

    /** Null captures nothing, "!x" every app but x. */
    private spec(): string | null {
        if (this.all) {
            // Flowtap's tabs reach the inspector as a proxy already; their traffic would show twice.
            const own = bundleOf(process.execPath);
            return `!${cleanPattern(own ? `${own}/` : path.basename(process.execPath))}`;
        }
        const patterns = Array.from(new Set(this.captures.flatMap(c => c.patterns)));
        return patterns.length ? patterns.join(',') : null;
    }

    private write(): void {
        const target = this.mitm.getCapturePath();
        try {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(`${target}.tmp`, JSON.stringify({ spec: this.spec(), attempt: ++this.attempt }));
            fs.renameSync(`${target}.tmp`, target);
        } catch (err) {
            Logger.error(`[Capture] Cannot write the capture file: ${errorMessage(err)}`);
        }
    }
}

/**
 * On macOS the Finder's icon comes from Quick Look: getFileIcon gives apps with a
 * newer icon format a blank placeholder, and an app linked into /Applications
 * (Safari) a document icon, so the link is resolved first.
 */
async function appIcon(bundle: string): Promise<NativeImage> {
    if (process.platform === 'darwin') {
        const thumbnail = await nativeImage.createThumbnailFromPath(await fs.promises.realpath(bundle), { width: 64, height: 64 }).catch(() => null);
        if (thumbnail && !thumbnail.isEmpty()) return thumbnail;
    }
    return app.getFileIcon(bundle, { size: 'normal' });
}
