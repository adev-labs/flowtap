import { h, mount } from '../components/dom';
import { icon, IconName } from '../components/icons';
import { button, confirmDialog, numberInput, reportError, segmented, toast, toggle } from '../components/ui';
import type { InspectorInfo } from '../../shared/scheduler';
import { inspectorControls } from '../components/inspector-control';
import { AUTO_START_HINT } from '../components/inspector-text';
import { select } from '../components/dropdown';

interface Settings {
    multiSession: boolean;
    searchEngine: string;
    tabDiscarding: boolean;
    startInspectorOnLaunch: boolean;
    inspectorPort: number;
    inspectorLanAccess: boolean;
    theme: 'system' | 'light' | 'dark';
}

declare global {
    interface Window {
        storageAPI: { clearAll(): Promise<void> };
        inspectorAPI: {
            open(): Promise<void>;
            info(): Promise<InspectorInfo>;
            start(): Promise<InspectorInfo>;
            stop(): Promise<InspectorInfo>;
            showCertificate(): Promise<void>;
            onState(callback: (info: InspectorInfo) => void): void;
        };
    }
}

type SectionId = 'general' | 'inspector' | 'privacy';

const SECTIONS: { id: SectionId; label: string; icon: IconName }[] = [
    { id: 'general', label: 'General', icon: 'globe' },
    { id: 'inspector', label: 'Traffic inspector', icon: 'shield' },
    { id: 'privacy', label: 'Privacy', icon: 'lock' }
];

const SEARCH_ENGINES = [
    { value: 'https://www.google.com/search?q=', label: 'Google' },
    { value: 'https://duckduckgo.com/?q=', label: 'DuckDuckGo' },
    { value: 'https://www.bing.com/search?q=', label: 'Bing' }
];

const nav = h('div', { class: 'list' });
const content = h('main', { class: 'page-content' });
let settings: Settings;
let active: SectionId = 'general';

function save<K extends keyof Settings>(key: K, value: Settings[K]): void {
    settings[key] = value;
    window.settingsAPI.save(key, value).catch(reportError);
}

function setting(title: string, description: string, control: Node): HTMLElement {
    return h('div', { class: 'setting' },
        h('div', { class: 'setting-text' }, h('strong', null, title), h('p', { class: 'hint' }, description)),
        h('div', { class: 'setting-control' }, control));
}

function renderSection(): HTMLElement {
    switch (active) {
        case 'general':
            return h('section', { class: 'form-section' },
                h('h2', null, 'General'),
                setting('Appearance', 'Follow the system, or always use the light or dark theme.',
                    segmented([
                        { value: 'system', label: 'System' },
                        { value: 'light', label: 'Light' },
                        { value: 'dark', label: 'Dark' }
                    ], settings.theme, value => save('theme', value))),
                setting('Isolate new tabs', 'Give every new tab its own cookies, cache and storage. Tabs opened in a profile always share that profile’s session.',
                    toggle(settings.multiSession, value => save('multiSession', value))),
                setting('Search engine', 'Used when what you type in the address bar is not a URL.',
                    select(SEARCH_ENGINES, settings.searchEngine, value => save('searchEngine', value))),
                setting('Sleep inactive tabs', 'Unload tabs from memory after 15 minutes without use. Pinned tabs and Flowtap’s own pages stay loaded.',
                    toggle(settings.tabDiscarding, value => save('tabDiscarding', value))));
        case 'inspector':
            return h('section', { class: 'form-section' },
                h('h2', null, 'Traffic inspector'),
                h('p', { class: 'hint' }, 'The inspector is a bundled mitmproxy. Intercept nodes, mocks and profiles routed through it work only while it runs.'),
                inspectorStatus,
                setting('Start with the app', 'Start the inspector at launch instead of on first use.',
                    toggle(settings.startInspectorOnLaunch, value => save('startInspectorOnLaunch', value))),
                setting('Proxy port', 'Other apps and devices use the inspector as an HTTP and HTTPS proxy on this port. If it is busy, the next free one is used.',
                    portInput()),
                setting('Allow devices on the network', 'Phones and other computers can use the proxy at this computer’s network address. Anyone on the network can then use it; keep it off on networks you do not trust.',
                    toggle(settings.inspectorLanAccess, value => save('inspectorLanAccess', value))),
                setting('Certificate', 'Apps outside Flowtap must trust it to have their HTTPS traffic inspected. Flowtap tabs trust it already.',
                    button('Show certificate', { icon: 'folder', onClick: () => window.inspectorAPI.showCertificate().catch(reportError) })),
                setting('Capture traffic', 'Choose the tabs, profiles and apps on this computer that go through the inspector.',
                    button('Capture traffic', { icon: 'zap', onClick: () => window.profilesAPI.openTab('default', 'flowtap://capture').catch(reportError) })),
                setting('Open the inspector', 'See every request that goes through it. Opening it starts it.',
                    button('Open', { icon: 'external', onClick: () => window.inspectorAPI.open().catch(reportError) })));
        case 'privacy':
            return h('section', { class: 'form-section' },
                h('h2', null, 'Privacy'),
                setting('Browsing data', 'Delete cookies, cache and storage of every open tab. You will be signed out of all sites.',
                    button('Clear all data', { icon: 'trash', variant: 'danger', onClick: clearAll })));
    }
}

const inspectorStatus = h('div', { class: 'setting' });

function showStatus(info: InspectorInfo): void {
    const actions = { start: () => window.inspectorAPI.start(), stop: () => window.inspectorAPI.stop(), open: () => window.inspectorAPI.open() };
    mount(inspectorStatus,
        h('div', { class: 'setting-text' },
            h('strong', null, 'Status'),
            h('p', { class: 'hint' }, info.running
                ? `Proxy at ${[info.proxyAddress, ...info.networkAddresses].join(' and ')}.`
                : `${AUTO_START_HINT} It will listen on port ${info.preferredPort}.`)),
        h('div', { class: 'setting-control' }, inspectorControls(info, actions, showStatus, { open: false })));
}

function refreshStatus(): void {
    window.inspectorAPI.info().then(showStatus).catch(reportError);
}

// Starts, stops and restarts after a port change arrive from the main process.
window.inspectorAPI.onState(showStatus);

function portInput(): HTMLElement {
    const el = numberInput(settings.inspectorPort, () => undefined, { min: 1024, max: 65535 });
    el.classList.add('port-input');
    el.addEventListener('change', () => {
        const port = Number(el.value);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
            toast('Use a port from 1024 to 65535', 'error');
            el.value = String(settings.inspectorPort);
            return;
        }
        save('inspectorPort', port);
        refreshStatus();
    });
    return el;
}

async function clearAll(): Promise<void> {
    const confirmed = await confirmDialog('Cookies, cache and storage of every open tab are deleted, so you will be signed out of all sites.', {
        title: 'Clear all browsing data?',
        confirm: 'Clear data',
        danger: true
    });
    if (!confirmed) return;
    try {
        await window.storageAPI.clearAll();
        toast('Browsing data cleared', 'success');
    } catch (err) {
        reportError(err);
    }
}

function render(): void {
    mount(nav, ...SECTIONS.map(section => h('button', {
        type: 'button',
        class: ['list-item', 'nav-item', section.id === active && 'active'],
        onClick: () => {
            active = section.id;
            render();
            if (active === 'inspector') refreshStatus();
        }
    }, icon(section.icon, 16), h('span', { class: 'list-item-title' }, section.label))));
    mount(content, h('div', { class: 'page-form' }, renderSection()));
}

document.getElementById('app')!.append(
    h('aside', { class: 'side-panel' },
        h('div', { class: 'side-panel-content' },
            h('div', { class: 'side-header' }, h('h2', null, 'Settings')),
            nav)),
    content);

window.settingsAPI.get()
    .then(values => {
        settings = values as unknown as Settings;
        render();
    })
    .catch(reportError);
