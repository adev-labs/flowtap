import type { InspectorInfo } from '../../shared/scheduler';
import { h, mount } from '../components/dom';
import { icon } from '../components/icons';
import { InspectorActions, inspectorControls } from '../components/inspector-control';
import { IS_MAC } from '../components/shortcuts';
import { button, iconButton, openModal, reportError, tabs, toast } from '../components/ui';
import { api, store } from './state';

// Explains where intercept nodes and mocks get their traffic from, and how to send more of it
// through the inspector: profiles of this app, other apps on this computer, and other devices.

const FALLBACK_PORT = 8080;

function proxyAddress(info: InspectorInfo | null): string {
    return info?.proxyAddress || `127.0.0.1:${info?.preferredPort || FALLBACK_PORT}`;
}

function copy(text: string): void {
    navigator.clipboard.writeText(text).then(() => toast('Copied', 'success')).catch(reportError);
}

function codeBlock(text: string): HTMLElement {
    return h('div', { class: 'code-block-wrap' },
        h('pre', { class: 'code-block small' }, text),
        iconButton('copy', 'Copy', () => copy(text)));
}

function showCertificate(): void {
    api.showCertificate().catch(reportError);
}

function openProfiles(): void {
    api.openPage('profiles').catch(reportError);
}

function steps(...items: (string | Node)[]): HTMLElement {
    return h('ol', { class: 'guide-steps' }, ...items.map(item => h('li', null, item)));
}

function guideSection(title: string, ...content: (Node | null)[]): HTMLElement {
    return h('section', { class: 'reference-section' }, h('h4', null, title), ...content.filter(Boolean) as Node[]);
}

function appTab(info: InspectorInfo | null): HTMLElement {
    const routed = info?.routedProfiles || [];
    return h('div', { class: 'stack' },
        h('p', { class: 'hint' }, 'Tabs of a profile set to use the traffic inspector send every request through it. Nothing else to set up: the app already trusts the inspector certificate for those tabs.'),
        steps(
            'Open Profiles and edit a profile (or create one for testing).',
            'Under Network, choose “Traffic inspector”.',
            'Open a tab in that profile and use the site or web app you are testing. Request nodes and Session nodes that use the profile go through the inspector too.'),
        h('p', { class: 'hint' }, routed.length ? `Routed now: ${routed.join(', ')}.` : 'No profile is routed through the inspector yet.'),
        h('div', null, button('Open Profiles', { icon: 'external', small: true, onClick: openProfiles })));
}

type Os = 'mac' | 'windows' | 'linux';

function currentOs(): Os {
    if (IS_MAC) return 'mac';
    return /Win/i.test(navigator.platform || navigator.userAgent) ? 'windows' : 'linux';
}

/** Environment variables for one command, in the syntax of the system's usual shell. */
function withVariables(os: Os, variables: [string, string][], command: string): string {
    if (os === 'windows') return [...variables.map(([name, value]) => `$env:${name}="${value}"`), command].join('; ');
    return [...variables.map(([name, value]) => `${name}=${/^[\w.-]+$/.test(value) ? value : `"${value}"`}`), command].join(' ');
}

const SYSTEM_PROXY: Record<Os, string> = {
    mac: 'System Settings › Network › your connection › Details › Proxies: turn on “Web proxy” and “Secure web proxy” with the address above.',
    windows: 'Settings › Network & internet › Proxy › Manual proxy setup: use the address above.',
    linux: 'In GNOME, Settings › Network › Network Proxy › Manual, with the address above for HTTP and HTTPS. Other desktops have the same setting; many tools read HTTP_PROXY and HTTPS_PROXY instead.'
};

const SYSTEM_TRUST: Record<Os, string> = {
    mac: 'Open the certificate, add it to the System keychain in Keychain Access, and set “When using this certificate” to “Always Trust”.',
    windows: 'Open the certificate (the .cer file), choose Install Certificate › Local Machine, and place it in “Trusted Root Certification Authorities”.',
    linux: 'Debian and Ubuntu: copy the certificate to /usr/local/share/ca-certificates/mitmproxy.crt and run sudo update-ca-certificates. Firefox and Chrome keep their own list: import it there under Certificates › Authorities.'
};

const APP_CAPTURE: Record<Os, string> = {
    mac: 'Pick the app in Capture traffic: Flowtap captures it as it runs, or starts it captured to see its requests from the first one. macOS asks once to allow a network extension, and the certificate has to be trusted.',
    windows: 'Capture traffic captures an app by the name of its process, without changing its settings. On Windows this needs Flowtap to run as administrator, and the certificate has to be trusted.',
    linux: 'Capture traffic captures an app by the name of its process, without changing its settings. On Linux this needs Flowtap to run as root, and the certificate has to be trusted.'
};

function computerTab(info: InspectorInfo | null): HTMLElement {
    const address = proxyAddress(info);
    const cert = info?.certificatePath || '~/.mitmproxy/mitmproxy-ca-cert.pem';
    const os = currentOs();
    const proxy = `http://${address}`;
    return h('div', { class: 'stack' },
        h('p', { class: 'hint' }, `Any program can use the inspector as its HTTP and HTTPS proxy at ${address}. For HTTPS it must also trust the inspector certificate, which is created when the inspector first starts.`),
        guideSection(os === 'windows' ? 'Command line (PowerShell)' : 'Command line',
            codeBlock(os === 'windows'
                ? [`$env:HTTP_PROXY="${proxy}"; $env:HTTPS_PROXY="${proxy}"`, `curl.exe --cacert "${cert}" https://example.com`].join('\n')
                : [`export HTTP_PROXY=${proxy} HTTPS_PROXY=${proxy}`, `curl --cacert "${cert}" https://example.com`].join('\n'))),
        guideSection('Node.js 24+ (fetch and http)',
            codeBlock(withVariables(os, [['NODE_USE_ENV_PROXY', '1'], ['NODE_EXTRA_CA_CERTS', cert]], 'node app.js'))),
        guideSection('Python (requests, httpx)',
            codeBlock(withVariables(os, [['REQUESTS_CA_BUNDLE', cert], ['SSL_CERT_FILE', cert]], 'python app.py'))),
        guideSection('Desktop apps and browsers',
            steps(SYSTEM_PROXY[os], SYSTEM_TRUST[os], 'Turn the system proxy off again when you are done.'),
            h('div', null, button('Show certificate', { icon: 'external', small: true, onClick: showCertificate }))),
        guideSection('One app without touching system settings',
            h('p', { class: 'hint' }, APP_CAPTURE[os]),
            h('div', null, button('Capture an app…', { icon: 'zap', small: true, onClick: () => api.openPage('capture').catch(reportError) }))),
        h('p', { class: 'hint' }, 'Apps that pin their certificates refuse the inspector’s certificate; their HTTPS traffic cannot be read or changed.'));
}

function devicesTab(info: InspectorInfo | null): HTMLElement {
    const port = info?.preferredPort || FALLBACK_PORT;
    const addresses = info?.networkAddresses || [];
    return h('div', { class: 'stack' },
        addresses.length
            ? h('p', { class: 'hint' }, `Devices on your network can use the proxy at ${addresses.join(' or ')}.`)
            : h('p', { class: 'hint' }, 'First turn on “Allow devices on the network” in Settings › Traffic inspector; the proxy then listens on this computer’s network address.'),
        steps(
            `On the phone, open the Wi-Fi network’s settings and set a manual proxy: this computer’s address, port ${port}.`,
            'In the phone’s browser, open http://mitm.it and install the certificate for your system.',
            'iOS: also turn it on in Settings › General › About › Certificate Trust Settings. Android: apps trust user certificates only when they are built to, so most apps other than the browser stay unreadable.'),
        h('p', { class: 'hint' }, 'Anyone on the network can use the proxy while that setting is on. Turn it off on networks you do not trust.'));
}

/** The guide to sending traffic through the inspector. */
function openConnectGuide(initial: 'app' | 'computer' | 'devices' = 'app'): void {
    const info = store.inspector;
    openModal({
        title: 'Send traffic through the inspector',
        wide: true,
        body: h('div', { class: 'reference' }, tabs([
            { id: 'app', label: 'Tabs in this app', render: () => appTab(info) },
            { id: 'computer', label: 'Apps on this computer', render: () => computerTab(info) },
            { id: 'devices', label: 'Phones and devices', render: () => devicesTab(info) }
        ], initial))
    });
}

const actions: InspectorActions = {
    start: () => api.startInspector(),
    stop: () => api.stopInspector(),
    open: () => api.openInspector()
};

function setInspector(info: InspectorInfo): void {
    store.inspector = info;
    store.mockStats = { ...store.mockStats, inspectorRunning: info.running };
    store.emit('inspector');
    store.emit('mocks');
}

/** Where rules get their traffic from; context says what the card belongs to. */
export function trafficSource(context: 'node' | 'mock' | 'record'): HTMLElement {
    const card = h('div', { class: 'traffic-source' });
    const render = () => {
        const info = store.inspector;
        const running = !!info?.running;
        const routed = [
            ...(info?.routedProfiles || []).map(name => `profile ${name}`),
            ...(info?.routedTabs || []).map(name => `tab “${name}”`),
            ...(info?.capturedApps || []).map(name => `app ${name}`)
        ];
        const subject = { node: 'This node acts on', mock: 'Mocks act on', record: 'A recording keeps' }[context];
        const stoppedNote = context === 'node'
            ? 'Stopped. It starts by itself when this workflow runs.'
            : context === 'record'
                ? 'Stopped. It starts by itself when the recording starts.'
                : info?.enabledMocks
                ? 'Stopped, so the mocks that are on answer nothing until you start it.'
                : 'Stopped. It starts by itself when you turn a mock on.';
        mount(card,
            h('div', { class: 'source-head' },
                h('strong', null, 'Traffic source'),
                inspectorControls(info, actions, setInspector)),
            h('p', { class: ['hint', !running && context === 'mock' && info?.enabledMocks ? 'warn-text' : null] },
                running ? `${subject} requests that pass through the traffic inspector.` : stoppedNote),
            h('ul', { class: 'source-list' },
                h('li', { class: routed.length ? 'ok' : 'missing' },
                    icon(routed.length ? 'check' : 'alert', 13),
                    h('span', null, routed.length
                        ? `Browser tabs: ${routed.join(', ')}`
                        : 'Browser tabs: none yet. Click the profile in a tab’s address bar and choose Inspect.'),
                    h('button', { type: 'button', class: 'link-btn', onClick: openProfiles }, 'Profiles')),
                h('li', null,
                    icon('globe', 13),
                    h('span', null, 'Other apps and devices: proxy ',
                        h('button', { type: 'button', class: 'link-btn mono', title: 'Copy the proxy address', onClick: () => copy(proxyAddress(info)) }, proxyAddress(info))),
                    h('button', { type: 'button', class: 'link-btn', onClick: () => openConnectGuide('computer') }, 'How to connect'))));
    };
    const off = store.on('inspector', () => {
        if (!card.isConnected) off();
        else render();
    });
    render();
    return card;
}
