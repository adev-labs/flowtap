import { Profile, ProfileSettings, ProxyConfig, ProxyProtocol } from '../../shared/types';
import { h, mount } from '../components/dom';
import { icon } from '../components/icons';
import { button, confirmDialog, field, iconButton, input, reportError, segmented, toast } from '../components/ui';
import { attachSuggestions, select, valueSuggestions } from '../components/dropdown';

interface ProfilesApi {
    list(): Promise<Profile[]>;
    create(settings: ProfileSettings): Promise<Profile>;
    update(id: string, settings: ProfileSettings): Promise<Profile>;
    remove(id: string): Promise<boolean>;
    openTab(profileId: string, url?: string): Promise<unknown>;
}

declare global {
    interface Window {
        profilesAPI: ProfilesApi;
    }
}

type NetworkMode = 'direct' | 'proxy' | 'inspect';

const api = window.profilesAPI;
const DEFAULT_PROFILE_ID = 'default';
const COLORS = ['#6366f1', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#06b6d4', '#a3a3a3'];
const NETWORK_MODES: { value: NetworkMode; label: string; hint: string }[] = [
    { value: 'direct', label: 'System', hint: 'Connect the way the operating system does, including any system proxy.' },
    { value: 'proxy', label: 'Upstream proxy', hint: 'Send all traffic of this profile through an HTTP(S) or SOCKS proxy.' },
    {
        value: 'inspect',
        label: 'Traffic inspector',
        hint: 'Route this profile through the built-in mitmproxy, so its traffic shows up in the inspector, intercept nodes see it and mocks apply. HTTPS is decrypted for this profile only.'
    }
];
const PROTOCOLS: { value: ProxyProtocol; label: string }[] = [
    { value: 'http', label: 'HTTP' },
    { value: 'https', label: 'HTTPS' },
    { value: 'socks5', label: 'SOCKS5' },
    { value: 'socks4', label: 'SOCKS4' }
];
const TIME_ZONES = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];

let profiles: Profile[] = [];
let selectedId = DEFAULT_PROFILE_ID;

const list = h('div', { class: 'list' });
const editor = h('main', { class: 'page-content' });

function networkMode(profile: ProfileSettings): NetworkMode {
    return profile.intercept ? 'inspect' : profile.proxy ? 'proxy' : 'direct';
}

function renderList(): void {
    mount(list, ...profiles.map(profile => h('button', {
        type: 'button',
        class: ['list-item', profile.id === selectedId && 'active'],
        'aria-current': String(profile.id === selectedId),
        onClick: () => selectProfile(profile.id)
    },
    h('span', { class: 'profile-dot', style: profile.color ? { background: profile.color } : undefined }),
    h('span', { class: 'list-item-main' },
        h('span', { class: 'list-item-title' }, profile.name),
        h('span', { class: 'list-item-meta' }, describeNetwork(profile))))));
}

function describeNetwork(profile: Profile): string {
    if (profile.intercept) return 'Traffic inspector';
    if (profile.proxy) return `${profile.proxy.protocol}://${profile.proxy.host}:${profile.proxy.port}`;
    return 'System network';
}

function renderEditor(profile: Profile): void {
    const draft: ProfileSettings = {
        name: profile.name,
        color: profile.color,
        userAgent: profile.userAgent || '',
        languages: profile.languages || '',
        timezone: profile.timezone || '',
        intercept: !!profile.intercept,
        proxy: profile.proxy ? { ...profile.proxy } : null
    };
    let mode = networkMode(draft);
    const proxy: ProxyConfig = { protocol: 'http', host: '', port: 8080, username: '', password: '', ...profile.proxy };
    const error = h('p', { class: 'form-error', role: 'alert', hidden: true });

    const swatches = h('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Tab color' });
    const renderSwatches = () => mount(swatches, ...['', ...COLORS].map(color => h('button', {
        type: 'button',
        role: 'radio',
        class: ['swatch', !color && 'swatch-default', (draft.color || '') === color && 'active'],
        'aria-checked': String((draft.color || '') === color),
        'aria-label': color || 'No color',
        title: color || 'No color',
        style: color ? { background: color } : undefined,
        onClick: () => {
            draft.color = color || undefined;
            renderSwatches();
        }
    })));
    renderSwatches();

    const proxyFields = h('div', { class: 'stack' },
        h('div', { class: 'row' },
            field('Protocol', select(PROTOCOLS, proxy.protocol, value => { proxy.protocol = value; })),
            h('div', { class: 'field grow' }, h('label', { class: 'field-label' }, 'Host'), input({ value: proxy.host, mono: true, placeholder: 'proxy.example.com', onInput: value => { proxy.host = value; } })),
            field('Port', input({ value: String(proxy.port || ''), type: 'number', mono: true, placeholder: '8080', onInput: value => { proxy.port = Number(value); } }))),
        h('div', { class: 'row' },
            field('Username', input({ value: proxy.username || '', onInput: value => { proxy.username = value; } })),
            field('Password', input({ value: proxy.password || '', type: 'password', onInput: value => { proxy.password = value; } }))));
    const networkHint = h('p', { class: 'hint' });
    const showMode = () => {
        proxyFields.hidden = mode !== 'proxy';
        networkHint.textContent = NETWORK_MODES.find(m => m.value === mode)!.hint;
    };
    showMode();

    const timezone = input({ value: draft.timezone || '', placeholder: 'System time zone', onInput: value => { draft.timezone = value; } });
    attachSuggestions(timezone, valueSuggestions(TIME_ZONES), { openOnFocus: true });

    const save = async (saveButton: HTMLButtonElement) => {
        error.hidden = true;
        saveButton.disabled = true;
        try {
            const updated = await api.update(profile.id, {
                ...draft,
                intercept: mode === 'inspect',
                proxy: mode === 'proxy' ? { ...proxy, port: Number(proxy.port) } : null
            });
            toast('Profile saved', 'success');
            await reload(updated.id);
        } catch (err) {
            error.textContent = err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err);
            error.hidden = false;
        } finally {
            saveButton.disabled = false;
        }
    };

    const remove = async () => {
        const confirmed = await confirmDialog(`Its tabs close and its cookies and storage are erased.`, { title: `Delete “${profile.name}”?`, confirm: 'Delete profile', danger: true });
        if (!confirmed) return;
        try {
            await api.remove(profile.id);
            await reload(DEFAULT_PROFILE_ID);
        } catch (err) {
            reportError(err);
        }
    };

    const saveButton = button('Save', { variant: 'primary', onClick: () => save(saveButton) });
    const name = input({ value: draft.name || '', class: 'title-input', placeholder: 'Profile name', onInput: value => { draft.name = value; } });
    name.maxLength = 64;

    const form = h('form', { class: 'page-form', novalidate: true, onSubmit: (event: Event) => { event.preventDefault(); save(saveButton); } },
        h('header', { class: 'page-header' },
            h('div', { class: 'page-header-icon', style: draft.color ? { color: draft.color } : undefined }, icon('user', 20)),
            h('div', { class: 'inspector-heading' }, h('span', { class: 'eyebrow' }, 'Profile'), name),
            button('Open tab', { icon: 'external', onClick: () => api.openTab(profile.id).catch(reportError) })),

        h('section', { class: 'form-section' },
            h('h2', null, 'Appearance'),
            field('Tab color', swatches)),

        h('section', { class: 'form-section' },
            h('h2', null, 'Network'),
            segmented(NETWORK_MODES, mode, value => { mode = value; showMode(); }),
            networkHint,
            proxyFields),

        h('section', { class: 'form-section' },
            h('h2', null, 'Browser identity'),
            h('p', { class: 'hint' }, 'Leave a field empty to use the browser’s own value.'),
            field('User-Agent', input({ value: draft.userAgent || '', mono: true, placeholder: 'Browser default', onInput: value => { draft.userAgent = value; } })),
            h('div', { class: 'row' },
                field('Languages', input({ value: draft.languages || '', placeholder: 'e.g. de-DE,de,en', onInput: value => { draft.languages = value; } })),
                field('Time zone', timezone))),

        error,
        h('footer', { class: 'form-actions' },
            profile.id !== DEFAULT_PROFILE_ID ? button('Delete', { icon: 'trash', variant: 'danger', onClick: remove }) : null,
            h('span', { class: 'spacer' }),
            saveButton));
    mount(editor, form);
}

function selectProfile(id: string): void {
    selectedId = id;
    renderList();
    const profile = profiles.find(p => p.id === id);
    if (profile) renderEditor(profile);
}

async function reload(selectId: string): Promise<void> {
    profiles = await api.list();
    selectProfile(profiles.some(p => p.id === selectId) ? selectId : DEFAULT_PROFILE_ID);
}

async function createProfile(): Promise<void> {
    try {
        const created = await api.create({});
        await reload(created.id);
        editor.querySelector<HTMLInputElement>('.title-input')?.select();
    } catch (err) {
        reportError(err);
    }
}

document.getElementById('app')!.append(
    h('aside', { class: 'side-panel' },
        h('div', { class: 'side-panel-content' },
            h('div', { class: 'side-header' },
                h('h2', null, 'Profiles'),
                h('div', { class: 'side-actions' }, iconButton('plus', 'New profile', () => createProfile()))),
            h('p', { class: 'side-hint' }, 'Each profile keeps its own cookies, storage and network settings, so you can stay signed in to several accounts at once.'),
            list)),
    editor);

reload(DEFAULT_PROFILE_ID).catch(reportError);
