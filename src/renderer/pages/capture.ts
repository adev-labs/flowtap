import type { AppEntry, CaptureApi, CapturedApp, CaptureState, CaptureTab, LaunchMode } from '../../shared/capture';
import { sourceKeys } from '../../shared/traffic';
import { h, mount } from '../components/dom';
import { icon, IconName } from '../components/icons';
import { button, confirmDialog, input, openModal, reportError, toast, toggle } from '../components/ui';

// What goes through the traffic inspector: browser tabs and profiles, apps on this computer,
// and everything else that can use it as a proxy.

declare global {
    interface Window {
        captureAPI: CaptureApi;
    }
}

const api = window.captureAPI;
const POLL_MS = 2000;

let state: CaptureState | null = null;
let apps: AppEntry[] = [];
let query = '';
let busy = false;
/** What was last shown, so polling redraws only when something changed. */
let shown = '';

const root = h('div', { class: 'page-form capture-page' });
const statusSection = h('section', { class: 'form-section' });
const browserSection = h('section', { class: 'form-section' });
const appsSection = h('section', { class: 'form-section' });
const otherSection = h('section', { class: 'form-section' });
const appList = h('div', { class: 'capture-app-list' });

function setting(title: string, description: string | Node, control: Node | null): HTMLElement {
    return h('div', { class: 'setting' },
        h('div', { class: 'setting-text' }, h('strong', null, title), h('p', { class: 'hint' }, description)),
        control ? h('div', { class: 'setting-control' }, control) : null);
}

/** Runs an action that returns the new state, one at a time, and shows it. */
async function act(action: () => Promise<CaptureState | void>, done?: string): Promise<void> {
    if (busy) return;
    busy = true;
    try {
        const next = await action();
        if (next) state = next;
        if (done) toast(done, 'success');
    } catch (err) {
        reportError(err);
    } finally {
        busy = false;
        render();
    }
}

// ── Inspector ───────────────────────────────────────────────────────────────

function renderStatus(s: CaptureState): void {
    mount(statusSection,
        h('div', { class: 'page-header' },
            h('div', { class: 'page-header-icon' }, icon('shield', 20)),
            h('div', { class: 'setting-text' },
                h('h1', { class: 'capture-title' }, 'Capture traffic'),
                h('p', { class: 'hint' }, 'Choose what goes through the traffic inspector. Its requests show up in the inspector, intercept nodes see them and mocks apply.'))),
        setting('Inspector',
            s.inspector.running ? `Running. Proxy at ${s.inspector.proxyAddress}.` : 'Stopped. Capturing anything starts it.',
            h('div', { class: 'form-actions' },
                s.inspector.running
                    ? button('Stop', { icon: 'stop', onClick: () => stopInspector(s) })
                    : button('Start', { icon: 'play', onClick: () => act(() => api.startInspector()) }),
                button('Show traffic', { icon: 'eye', variant: 'primary', onClick: () => act(() => api.showTraffic()) }),
                button('Open mitmweb', { icon: 'external', onClick: () => act(() => api.openInspector()) }))));
}

async function stopInspector(s: CaptureState): Promise<void> {
    const using = [
        ...s.profiles.filter(p => p.inspected).map(p => `profile “${p.name}”`),
        ...s.tabs.filter(t => t.inspected && t.own).map(t => `tab “${t.name}”`),
        ...(s.all ? ['every app'] : s.captures.map(c => c.name))
    ];
    if (using.length && !(await confirmDialog(`${using.join(', ')} will lose their connection until the inspector runs again.`, { title: 'Stop the inspector?', confirm: 'Stop', danger: true }))) return;
    await act(() => api.stopInspector());
}

// ── Browser ─────────────────────────────────────────────────────────────────

function dot(color?: string): HTMLElement {
    return h('span', { class: 'profile-dot', style: color ? { background: color } : undefined });
}

function tabRow(tab: CaptureTab, s: CaptureState): HTMLElement {
    const profile = s.profiles.find(p => p.name === tab.profileName);
    const viaProfile = !tab.own;
    return h('div', { class: 'capture-row' },
        dot(tab.profileColor),
        h('div', { class: 'capture-row-text' },
            h('strong', null, tab.name),
            h('span', { class: 'hint' }, viaProfile ? `Profile “${tab.profileName}”: inspected with all its tabs` : new URL(tab.url).host)),
        tab.inspected ? button('Show traffic', {
            small: true, variant: 'ghost', icon: 'eye',
            onClick: () => act(() => api.showTraffic(viaProfile ? sourceKeys.profile(tab.profileName) : sourceKeys.tab(tab.id)))
        }) : null,
        viaProfile
            ? toggle(!!profile?.inspected, on => profile && act(() => api.setProfileInspected(profile.id, on)))
            : toggle(tab.inspected, on => act(() => api.setTabInspected(tab.id, on))));
}

function renderBrowser(s: CaptureState): void {
    mount(browserSection,
        h('h2', null, 'Browser'),
        h('p', { class: 'hint' }, 'Inspect a tab that has a session of its own, or a profile with all its tabs. Inspecting a profile replaces its upstream proxy. The page reloads to use the new route.'),
        h('div', { class: 'capture-list' },
            ...s.profiles.map(profile => h('div', { class: 'capture-row' },
                dot(profile.color),
                h('div', { class: 'capture-row-text' },
                    h('strong', null, `Profile “${profile.name}”`),
                    h('span', { class: 'hint' }, profile.inspected ? 'All its tabs go through the inspector' : profile.proxy ? 'Uses an upstream proxy' : 'Direct')),
                profile.inspected ? button('Show traffic', { small: true, variant: 'ghost', icon: 'eye', onClick: () => act(() => api.showTraffic(sourceKeys.profile(profile.name))) }) : null,
                toggle(profile.inspected, async on => {
                    if (on && profile.proxy && !(await confirmDialog(`Profile “${profile.name}” uses an upstream proxy. Inspecting its tabs replaces it; set it again in Profiles to go back.`, { title: 'Replace the proxy?', confirm: 'Inspect' }))) {
                        render();
                        return;
                    }
                    await act(() => api.setProfileInspected(profile.id, on));
                })))),
        s.tabs.some(t => t.own)
            ? h('div', { class: 'capture-list' }, ...s.tabs.filter(t => t.own).map(tab => tabRow(tab, s)))
            : h('p', { class: 'hint' }, 'No open tab has a session of its own. Turn on “Isolate new tabs” in Settings to inspect single tabs.'));
}

// ── Apps ────────────────────────────────────────────────────────────────────

const icons = new Map<string, string | null>();
const iconObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const img = entry.target as HTMLImageElement;
        iconObserver.unobserve(img);
        const appPath = img.dataset.path!;
        const show = (url: string | null) => { if (url) img.src = url; else img.classList.add('missing'); };
        if (icons.has(appPath)) show(icons.get(appPath)!);
        else api.icon(appPath).then(url => { icons.set(appPath, url); show(url); }).catch(() => show(null));
    }
});

function appIcon(appPath?: string): HTMLElement {
    if (!appPath) return h('span', { class: 'capture-app-icon generic' }, icon('code', 16));
    const img = h('img', { class: 'capture-app-icon', alt: '', 'data-path': appPath });
    const cached = icons.get(appPath);
    if (cached) img.src = cached;
    else iconObserver.observe(img);
    return img;
}

async function capture(target: { path?: string; name?: string }, mode: LaunchMode, name: string): Promise<void> {
    const done = mode === 'launch'
        ? `Started ${name}, captured from its first request`
        : `Capturing ${name}. Connections it opened before keep going around the inspector; restart it to capture those too.`;
    await act(() => api.capture(target, mode), done);
    if (mode === 'launch') setTimeout(() => refreshApps(), 1500);
}

/** Offers to force quit an app that did not quit when asked; closes by itself if the app quits after all. */
function stillRunning(entry: AppEntry): Promise<'quit' | 'force' | 'cancel'> {
    return new Promise(resolve => {
        let choice: 'quit' | 'force' | 'cancel' = 'cancel';
        const close = openModal({
            title: `${entry.name} did not quit`,
            body: h('p', { class: 'modal-text' }, `It may be waiting for you to confirm. Force quit it to go on; unsaved work in it is lost.`),
            actions: [
                { label: 'Cancel', onClick: () => undefined },
                { label: 'Force quit', variant: 'primary', onClick: () => { choice = 'force'; } }
            ],
            onClose: () => {
                clearInterval(timer);
                resolve(choice);
            }
        });
        const timer = setInterval(() => {
            api.appRunning(entry.path).then(running => {
                if (running) return;
                choice = 'quit';
                close();
            }).catch(() => undefined);
        }, 700);
    });
}

/** Quits an app, asking the user when it does not quit by itself; false when it still runs. */
async function quitApp(entry: AppEntry): Promise<boolean> {
    busy = true;
    toast(`Quitting ${entry.name}…`);
    try {
        if ((await api.quitApp(entry.path, false)).quit) return true;
    } finally {
        busy = false;
    }
    const choice = await stillRunning(entry);
    if (choice === 'quit') return true;
    if (choice === 'cancel') return false;
    busy = true;
    try {
        if ((await api.quitApp(entry.path, true)).quit) return true;
    } finally {
        busy = false;
    }
    toast(`${entry.name} could not be quit`, 'error');
    return false;
}

async function quit(entry: AppEntry): Promise<void> {
    if (busy) return;
    try {
        if (await quitApp(entry)) toast(`Quit ${entry.name}`, 'success');
    } catch (err) {
        reportError(err);
    }
    await refreshApps();
}

/** Captures the app, quits it and starts it again, so every connection it makes is captured. */
async function restart(entry: AppEntry): Promise<void> {
    if (busy) return;
    try {
        if (!(await quitApp(entry))) return;
        await capture({ path: entry.path }, 'launch', entry.name);
    } catch (err) {
        reportError(err);
        await refreshApps();
    }
}

function smallButton(label: string, icon: IconName | undefined, title: string, onClick: () => void, variant: 'ghost' | 'primary' | 'default' = 'ghost'): HTMLButtonElement {
    return button(label, { small: true, variant, icon, title, onClick });
}

/** What can be done with an app: captured apps can be started or restarted, others captured. */
function appActions(entry: AppEntry, captured: boolean): HTMLButtonElement[] {
    const quitButton = smallButton('Quit', 'stop', `Quit ${entry.name}, as ⌘Q does`, () => quit(entry));
    if (captured) {
        return entry.running
            ? [quitButton, smallButton('Restart', 'reload', 'Quit and start it again, to capture the connections it already has open', () => restart(entry))]
            : [smallButton('Launch', 'play', 'Start it, captured from its first request', () => capture({ path: entry.path }, 'launch', entry.name))];
    }
    return entry.running
        ? [
            quitButton,
            smallButton('Capture', undefined, 'Capture the connections it opens from now on', () => capture({ path: entry.path }, 'now', entry.name), 'default'),
            smallButton('Restart & capture', undefined, 'Quit the app and start it again captured, so all its connections go through the inspector', () => restart(entry), 'primary')
        ]
        : [
            smallButton('Capture', undefined, 'Capture it whenever it runs', () => capture({ path: entry.path }, 'now', entry.name), 'default'),
            smallButton('Launch & capture', undefined, 'Start the app captured, to see its requests from the first one', () => capture({ path: entry.path }, 'launch', entry.name), 'primary')
        ];
}

function appRow(entry: AppEntry): HTMLElement {
    return h('div', { class: 'capture-row' },
        appIcon(entry.path),
        h('div', { class: 'capture-row-text' },
            h('strong', null, entry.name),
            h('span', { class: 'hint' }, entry.running ? 'Running' : entry.path.replace(/\/[^/]+$/, ''))),
        h('div', { class: 'form-actions' }, ...appActions(entry, false)));
}

/** The name the inspector gives a captured app's requests: its bundle's name, as proxy/addons/flowtap_capture.py does. */
function appName(c: CapturedApp): string {
    return c.path ? (c.path.split('/').filter(Boolean).pop() || c.name).replace(/\.app$/i, '') : c.name;
}

function capturedRow(c: CapturedApp, s: CaptureState): HTMLElement {
    const entry = c.path ? apps.find(a => a.path === c.path) : undefined;
    const status = s.capturing.error ? 'Not captured: see the error above'
        : s.capturing.starting ? 'Starting the capture…'
            : entry ? (entry.running ? 'Captured · running' : 'Captured whenever it runs')
                : `Processes matching “${c.patterns.join('”, “')}”`;
    return h('div', { class: 'capture-row active' },
        appIcon(c.path),
        h('div', { class: 'capture-row-text' }, h('strong', null, c.name), h('span', { class: 'hint' }, status)),
        h('div', { class: 'form-actions' },
            smallButton('Show traffic', 'eye', 'Show the requests of this app', () => act(() => api.showTraffic(sourceKeys.app(appName(c))))),
            ...(entry ? appActions(entry, true) : []),
            smallButton('Stop capturing', 'x', 'Its traffic goes around the inspector again', () => act(() => api.stopCapture(c.id)), 'default')));
}

function readiness(s: CaptureState): HTMLElement | null {
    if (s.platform !== 'darwin') {
        return h('p', { class: 'hint' }, s.redirectorDetail || 'Capturing apps needs extra rights on this system.');
    }
    const items: HTMLElement[] = [];
    const check = (ok: boolean | null, title: string, text: string, fix: Node | null) => items.push(h('div', { class: ['capture-check', ok ? 'ok' : 'todo'] },
        icon(ok ? 'check' : 'alert', 15),
        h('div', { class: 'capture-row-text' }, h('strong', null, title), h('span', { class: 'hint' }, text)),
        ok ? null : fix));
    const r = s.redirector;
    check(r === 'ready', 'Network extension',
        r === 'ready' ? 'Allowed. macOS hands the traffic of captured apps to the inspector.'
            : r === 'needs-approval' ? 'Waiting for you. Turn on “Mitmproxy Redirector” in System Settings › General › Login Items & Extensions › Network Extensions, then capture again.'
                : r === 'not-installed' ? 'Installed with the first capture; macOS then asks you to allow it.'
                    : r === 'unsupported' ? s.redirectorDetail || 'Not available on this Mac.'
                        : `macOS reports: ${s.redirectorDetail || 'unknown'}.`,
        r === 'needs-approval' || r === 'unknown' ? button('Open System Settings', { small: true, onClick: () => act(() => api.openExtensionSettings()) }) : null);
    check(s.certificate.trusted, 'Inspector certificate',
        s.certificate.trusted ? 'Trusted by macOS, so apps accept the inspector’s HTTPS.'
            : s.certificate.exists ? 'Not trusted yet. Apps then refuse HTTPS through the inspector; plain HTTP still works.'
                : 'Created when the inspector first starts.',
        s.certificate.exists ? button('Trust', { small: true, variant: 'primary', title: 'Add it to your login keychain as trusted; macOS asks for your password', onClick: () => act(() => api.trustCertificate(), 'The certificate is trusted') }) : null);
    return h('div', { class: 'capture-list' }, ...items);
}

function renderApps(s: CaptureState): void {
    const capturedPaths = new Set(s.captures.map(c => c.path).filter(Boolean));
    const errorBox = s.capturing.error ? h('div', { class: 'form-error capture-error' },
        h('span', null, `Capturing apps failed: ${s.capturing.error}`),
        button('Try again', { small: true, icon: 'reload', onClick: () => act(() => api.retryCapture()) })) : null;
    const nameInput = input({ value: '', placeholder: 'Process name or part of its path, e.g. curl or node' });
    const addName = () => {
        const name = nameInput.value.trim();
        if (name) act(() => api.capture({ name }, 'now'), `Capturing processes matching “${name}”`);
    };
    nameInput.addEventListener('keydown', event => { if (event.key === 'Enter') addName(); });

    mount(appsSection,
        h('h2', null, s.platform === 'darwin' ? 'Apps on this Mac' : 'Apps on this computer'),
        h('p', { class: 'hint' }, `Capture an app without changing its settings: ${s.platform === 'darwin' ? 'macOS' : 'the system'} sends its traffic to the inspector. Apps that check certificates against their own list (certificate pinning) refuse HTTPS through any inspector.`),
        readiness(s),
        errorBox,
        s.captures.length ? h('div', { class: 'capture-list' }, ...s.captures.map(c => capturedRow(c, s))) : null,
        s.platform === 'darwin' ? h('div', { class: 'capture-search' },
            input({ value: query, placeholder: 'Search apps', onInput: value => { query = value; renderAppList(capturedPaths); } }),
            button('', { icon: 'reload', variant: 'ghost', title: 'Look for apps again', onClick: () => refreshApps() })) : null,
        s.platform === 'darwin' ? appList : null,
        setting('Other processes', 'Command-line tools and apps outside the list, by the name of their process.',
            h('div', { class: 'form-actions' }, nameInput, button('Capture', { onClick: addName }))),
        setting('Every app on this computer', 'Capture all traffic of this computer, except Flowtap’s own and the inspector’s. Expect a lot of it.',
            toggle(s.all, on => act(() => api.captureAll(on)))));
    renderAppList(capturedPaths);
}

function renderAppList(capturedPaths: Set<string | undefined>): void {
    const q = query.trim().toLowerCase();
    const visible = apps.filter(a => !capturedPaths.has(a.path) && (!q || a.name.toLowerCase().includes(q)));
    const running = visible.filter(a => a.running);
    const installed = visible.filter(a => !a.running);
    mount(appList,
        running.length ? h('div', { class: 'capture-group' }, 'Running') : null,
        ...running.map(a => appRow(a)),
        installed.length ? h('div', { class: 'capture-group' }, 'Installed') : null,
        ...installed.map(a => appRow(a)),
        !visible.length ? h('p', { class: 'hint' }, apps.length ? 'No app matches.' : 'Looking for apps…') : null);
}

// ── Everything else ─────────────────────────────────────────────────────────

function renderOther(s: CaptureState): void {
    const address = s.inspector.proxyAddress;
    mount(otherSection,
        h('h2', null, 'Other devices and tools'),
        setting('Proxy',
            address ? `Point an app, a script or a phone at ${address} as its HTTP and HTTPS proxy. Phones need “Allow devices on the network” in Settings and this computer’s network address.` : 'Start the inspector to get its proxy address.',
            address ? button('Copy', { icon: 'copy', onClick: () => navigator.clipboard.writeText(`http://${address}`).then(() => toast('Copied', 'success')) }) : null),
        setting('Certificate', 'Install and trust it on the device or in the tool, so it accepts the inspector’s HTTPS. Command-line tools often take it in an option or a variable such as SSL_CERT_FILE or NODE_EXTRA_CA_CERTS.',
            h('div', { class: 'form-actions' },
                button('Show file', { icon: 'folder', onClick: () => (window as unknown as { inspectorAPI: { showCertificate(): Promise<void> } }).inspectorAPI.showCertificate().catch(reportError) }),
                s.certificate.trusted ? button('Untrust', {
                    variant: 'ghost',
                    title: 'Remove it from your login keychain',
                    onClick: async () => {
                        if (await confirmDialog('Apps on this Mac will no longer accept the inspector’s HTTPS.', { title: 'Untrust the certificate?', confirm: 'Untrust', danger: true })) {
                            await act(() => api.untrustCertificate(), 'The certificate is no longer trusted');
                        }
                    }
                }) : null)));
}

// ── Loop ────────────────────────────────────────────────────────────────────

function render(): void {
    if (!state) return;
    shown = JSON.stringify([state, apps]);
    // Do not rebuild under the user's typing.
    const typing = document.activeElement instanceof HTMLInputElement && appsSection.contains(document.activeElement);
    renderStatus(state);
    renderBrowser(state);
    if (!typing) renderApps(state);
    renderOther(state);
}

async function refresh(): Promise<void> {
    if (busy) return;
    try {
        state = await api.state();
        if (JSON.stringify([state, apps]) !== shown) render();
    } catch (err) {
        reportError(err);
    }
}

async function refreshApps(): Promise<void> {
    try {
        apps = await api.apps();
        if (JSON.stringify([state, apps]) !== shown) render();
    } catch (err) {
        reportError(err);
    }
}

mount(root, statusSection, browserSection, appsSection, otherSection);
mount(document.getElementById('app')!, h('main', { class: 'page-content' }, root));
refresh().then(refreshApps);
setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
setInterval(() => { if (!document.hidden) refreshApps(); }, POLL_MS * 5);
