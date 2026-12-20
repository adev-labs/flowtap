import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { AppEntry } from '../../shared/capture';

// Apps on macOS: the ones installed, the ones running, and starting or quitting one.

const run = promisify(execFile);

const APP_FOLDERS = ['/Applications', '/Applications/Utilities', path.join(os.homedir(), 'Applications'), '/System/Applications', '/System/Applications/Utilities'];

/** Running bundles from these places are parts of the system, not apps someone would capture. */
const SYSTEM_PLACES = ['/System/Library/', '/Library/Apple/', '/usr/', '/private/', '/Library/Application Support/', '/Library/PrivilegedHelperTools/'];

/** Helpers that are not apps of their own: the capture extension, and apps inside frameworks such as Python's. */
function isHelper(bundle: string): boolean {
    return bundle.includes('.framework/') || /\/Mitmproxy Redirector\.app$/.test(bundle);
}

/** The outermost app bundle of an executable: helpers live inside the app they belong to. */
export function bundleOf(executable: string): string | null {
    const match = /^(.+?\.app)\//.exec(executable);
    return match ? match[1] : null;
}

export function appName(bundle: string): string {
    return path.basename(bundle).replace(/\.app$/, '');
}

/** Apps in the usual folders, and in their subfolders one level down (as some suites install). */
function installedApps(): string[] {
    const found: string[] = [];
    for (const folder of APP_FOLDERS) {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(folder, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            const full = path.join(folder, entry.name);
            if (entry.name.endsWith('.app')) found.push(full);
            else if (entry.isDirectory() && !entry.name.startsWith('.') && folder === '/Applications') {
                try {
                    for (const inner of fs.readdirSync(full)) if (inner.endsWith('.app')) found.push(path.join(full, inner));
                } catch {
                    // Not readable: skip it.
                }
            }
        }
    }
    return found;
}

/** Executables of running processes, as full paths. */
async function runningExecutables(): Promise<{ pid: number; executable: string }[]> {
    const { stdout } = await run('ps', ['-axo', 'pid=,comm='], { maxBuffer: 16 * 1024 * 1024 });
    return stdout.split('\n').map(line => /^\s*(\d+)\s+(.+)$/.exec(line)).filter(Boolean)
        .map(match => ({ pid: Number(match![1]), executable: match![2] }));
}

/**
 * The bundle's real location. Some apps are links: /Applications/Safari.app points into the
 * system's own copy, and running processes report that real path.
 */
function realBundle(bundle: string): string {
    try {
        return fs.realpathSync(bundle);
    } catch {
        return bundle;
    }
}

/**
 * Bundles whose main executable runs, without the system's own and without this app. A helper
 * or an extension that runs on its own, such as Safari's, does not make its app running.
 */
async function runningBundles(): Promise<Set<string>> {
    const own = bundleOf(process.execPath);
    const bundles = new Set<string>();
    for (const { executable } of await runningExecutables()) {
        const bundle = bundleOf(executable);
        if (!bundle || !executable.startsWith(`${bundle}/Contents/MacOS/`)) continue;
        if (bundle !== own && !isHelper(bundle) && !SYSTEM_PLACES.some(place => bundle.startsWith(place))) bundles.add(bundle);
    }
    return bundles;
}

/** Installed and running apps, by name. Running apps from other folders are listed too. */
export async function listApps(): Promise<AppEntry[]> {
    if (process.platform !== 'darwin') return [];
    const installed = installedApps().filter(bundle => !isHelper(bundle));
    // A running app is listed under the path it is installed at, so an app behind a link appears once.
    const installedAt = new Map(installed.map(bundle => [realBundle(bundle), bundle]));
    const running = new Set(Array.from(await runningBundles().catch(() => new Set<string>()), bundle => installedAt.get(realBundle(bundle)) ?? bundle));
    const paths = new Set([...installed, ...running]);
    return Array.from(paths, bundle => ({ path: bundle, name: appName(bundle), running: running.has(bundle) }))
        .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
}

/** The name of the app's main executable, from its Info.plist. */
export async function executableName(bundle: string): Promise<string | null> {
    try {
        const { stdout } = await run('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(bundle, 'Contents', 'Info.plist')]);
        return stdout.trim() || null;
    } catch {
        return null;
    }
}

/**
 * Starts an app. NODE_EXTRA_CA_CERTS makes apps built on Node.js, which keep their own list of
 * certificate authorities instead of the system's, trust the inspector too.
 */
export async function launchApp(bundle: string, caPath: string): Promise<void> {
    await run('open', ['--env', `NODE_EXTRA_CA_CERTS=${caPath}`, '-a', bundle]);
}

/**
 * Asks every instance of an app to quit through NSRunningApplication, the way the Dock and
 * ⌘Q do: the app may save its state or ask to confirm first. Forcing kills it outright.
 * Unlike AppleScript's quit, this needs no Automation permission.
 */
const TERMINATE_SCRIPT = `
ObjC.import('AppKit');
function run(argv) {
    const target = argv[0], force = argv[1] === 'force';
    let count = 0;
    for (const app of $.NSWorkspace.sharedWorkspace.runningApplications.js) {
        const url = app.bundleURL;
        if (!url || url.isNil() || url.URLByResolvingSymlinksInPath.path.js.replace(/\\/$/, '') !== target) continue;
        count++;
        if (force) app.forceTerminate; else app.terminate;
    }
    return String(count);
}`;

async function terminate(bundle: string, force: boolean): Promise<number> {
    const { stdout } = await run('osascript', ['-l', 'JavaScript', '-e', TERMINATE_SCRIPT, realBundle(bundle), force ? 'force' : 'ask']);
    return Number(stdout.trim()) || 0;
}

/** Processes started from inside the bundle: the app and its helpers. */
async function bundleProcesses(bundle: string): Promise<number[]> {
    const real = realBundle(bundle);
    return (await runningExecutables()).filter(p => p.executable.startsWith(`${real}/`)).map(p => p.pid);
}

/** Whether the app's main process still runs; helpers that linger a moment do not count. */
export async function isAppRunning(bundle: string): Promise<boolean> {
    const real = realBundle(bundle);
    return (await runningExecutables()).some(p => p.executable.startsWith(`${real}/Contents/MacOS/`));
}

async function waitUntilQuit(bundle: string, waitMs: number): Promise<boolean> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
        if (!(await isAppRunning(bundle))) return true;
        await new Promise(resolve => setTimeout(resolve, 300));
    }
    return !(await isAppRunning(bundle));
}

async function signal(pids: number[], name: NodeJS.Signals): Promise<void> {
    for (const pid of pids) {
        try {
            process.kill(pid, name);
        } catch {
            // Already gone.
        }
    }
}

/**
 * Quits an app and waits until it has; false when it still runs after the wait.
 *
 * Asking is what ⌘Q does: the app may save its state, ask the user to confirm, or ignore the
 * request (some apps keep running in the menu bar, and some just do not answer). Forcing sends
 * SIGTERM, which most apps take as a request to quit at once, and kills what is left after a
 * moment, helpers included. Forcing skips any question the app asks, so only the user does it.
 */
export async function quitApp(bundle: string, options: { force?: boolean; waitMs?: number } = {}): Promise<boolean> {
    if (!(await isAppRunning(bundle))) return true;
    if (options.force) {
        await signal(await bundleProcesses(bundle), 'SIGTERM');
        if (!(await waitUntilQuit(bundle, 3_000))) {
            if (process.platform === 'darwin') await terminate(bundle, true).catch(() => 0);
            await signal(await bundleProcesses(bundle), 'SIGKILL');
            if (!(await waitUntilQuit(bundle, 3_000))) return false;
        }
    } else {
        if (process.platform === 'darwin') await terminate(bundle, false).catch(() => 0);
        else await signal(await bundleProcesses(bundle), 'SIGTERM');
        if (!(await waitUntilQuit(bundle, options.waitMs ?? 3_000))) return false;
    }
    // Helpers end with the app; give them a moment so a new start does not meet them.
    const deadline = Date.now() + 3_000;
    while ((await bundleProcesses(bundle)).length && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    return true;
}
