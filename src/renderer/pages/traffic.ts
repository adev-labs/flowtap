import { curlCommand, matchesSource, TrafficApi, TrafficBody, TrafficDetails, TrafficEvent, TrafficFlow, TrafficSource } from '../../shared/traffic';
import { formatBytes, h, mount, rafThrottle } from '../components/dom';
import { select } from '../components/dropdown';
import { icon, IconName } from '../components/icons';
import { button, contextMenu, emptyState, field, iconButton, input, openModal, reportError, resizable, segmented, tabs, toast } from '../components/ui';
import { shortcut } from '../components/shortcuts';

// The requests that went through the traffic inspector, listed as they happen, by where they came from.

declare global {
    interface Window {
        trafficAPI: TrafficApi & { onEvent(callback: (event: TrafficEvent) => void): () => void };
    }
}

const api = window.trafficAPI;
const ALL = '';
const NEW_COLLECTION = '__new__';
const KIND_ORDER: TrafficSource['kind'][] = ['tab', 'profile', 'app', 'proxy'];
const KIND_LABEL: Record<TrafficSource['kind'], string> = { tab: 'Tab', profile: 'Profile', app: 'App', proxy: 'Proxy client' };

type StatusFilter = 'all' | '2xx' | '3xx' | '4xx' | '5xx' | 'failed';
type SortKey = 'time' | 'method' | 'status' | 'host' | 'path' | 'type' | 'size' | 'duration' | 'source';

/** The table's columns; the narrower the list, the fewer of them show (see .traffic-list in pages.css). */
const COLUMNS: { key: SortKey; label: string; numeric?: boolean }[] = [
    { key: 'time', label: 'Time' },
    { key: 'method', label: 'Method' },
    { key: 'status', label: 'Status', numeric: true },
    { key: 'host', label: 'Host' },
    { key: 'path', label: 'Path' },
    { key: 'type', label: 'Type' },
    { key: 'size', label: 'Size', numeric: true },
    { key: 'duration', label: 'Duration', numeric: true },
    { key: 'source', label: 'Source' }
];

const flows = new Map<string, TrafficFlow>();
const rows = new Map<string, HTMLElement>();
let running = false;
let sourceKey = new URLSearchParams(location.search).get('source') || ALL;
let query = '';
let statusFilter: StatusFilter = 'all';
let sort: { key: SortKey; desc: boolean } = { key: 'time', desc: false };
let selectedId: string | null = null;
let detailsTab = 'response';

const toolbar = h('div', { class: 'traffic-toolbar' });
const notice = h('div', { class: 'traffic-notice' });
const head = h('div', { class: 'traffic-row traffic-head', role: 'row' });
const body = h('div', { class: 'traffic-rows', role: 'rowgroup' });
const table = h('div', { class: 'traffic-table', role: 'grid', tabIndex: 0, 'aria-label': 'Requests' }, head, body);
const footer = h('div', { class: 'traffic-footer hint' });
const listPane = h('section', { class: 'traffic-list' }, table, footer);
const details = h('aside', { class: 'traffic-details' });
const resizer = h('div', { class: 'traffic-resizer', title: 'Drag to resize' });
const split = h('div', { class: 'traffic-split' }, listPane, resizer, details);

// ── Filtering and sorting ───────────────────────────────────────────────────

function statusMatches(flow: TrafficFlow): boolean {
    switch (statusFilter) {
        case 'all': return true;
        case 'failed': return !!flow.error;
        default: return flow.status !== undefined && Math.floor(flow.status / 100) === Number(statusFilter[0]);
    }
}

function visible(flow: TrafficFlow): boolean {
    if (sourceKey && !matchesSource(flow.source, sourceKey)) return false;
    if (!statusMatches(flow)) return false;
    if (!query) return true;
    const text = `${flow.method} ${flow.url} ${flow.status ?? ''} ${flow.contentType ?? ''} ${flow.source.label}`.toLowerCase();
    return query.toLowerCase().split(/\s+/).every(word => text.includes(word));
}

function sortValue(flow: TrafficFlow, key: SortKey): string | number {
    switch (key) {
        case 'time': return flow.startedAt;
        case 'method': return flow.method;
        case 'status': return flow.error ? 1000 : flow.status ?? -1;
        case 'host': return flow.host;
        case 'path': return flow.path;
        case 'type': return flow.contentType || '';
        case 'size': return flow.responseBytes ?? -1;
        case 'duration': return flow.durationMs ?? -1;
        case 'source': return sourceLabel(flow.source);
    }
}

/** New requests go to the end of the list only while it is in the order they happened. */
function chronological(): boolean {
    return sort.key === 'time' && !sort.desc;
}

function shownFlows(): TrafficFlow[] {
    const list = [...flows.values()].filter(visible);
    if (chronological()) return list;
    const factor = sort.desc ? -1 : 1;
    return list.sort((a, b) => {
        const x = sortValue(a, sort.key);
        const y = sortValue(b, sort.key);
        const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
        return (order || a.startedAt - b.startedAt) * factor;
    });
}

/** The sources seen so far, plus the one asked for in the address even before its first request. */
function sources(): { key: string; label: string; kind: TrafficSource['kind'] }[] {
    const seen = new Map<string, { key: string; label: string; kind: TrafficSource['kind'] }>();
    for (const flow of flows.values()) {
        const s = flow.source;
        if (!seen.has(s.key)) seen.set(s.key, { key: s.key, label: s.kind === 'tab' ? `${s.label} · ${s.profile}` : s.label, kind: s.kind });
        // A tab's profile can be picked too, for all its tabs at once.
        if (s.kind === 'tab' && s.profile) {
            const key = `profile:${s.profile}`;
            if (!seen.has(key)) seen.set(key, { key, label: `Profile “${s.profile}”`, kind: 'profile' });
        }
    }
    if (sourceKey && !seen.has(sourceKey)) seen.set(sourceKey, { key: sourceKey, label: describeKey(sourceKey), kind: kindOfKey(sourceKey) });
    return [...seen.values()].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.label.localeCompare(b.label));
}

function kindOfKey(key: string): TrafficSource['kind'] {
    if (key.startsWith('tab-')) return 'tab';
    if (key.startsWith('profile:')) return 'profile';
    if (key.startsWith('app:')) return 'app';
    return 'proxy';
}

function describeKey(key: string): string {
    if (key.startsWith('profile:')) return `Profile “${key.slice('profile:'.length)}”`;
    if (key.startsWith('app:')) return key.slice('app:'.length);
    if (key.startsWith('tab-')) return `Tab ${key.slice(4)}`;
    return key;
}

// ── Toolbar ─────────────────────────────────────────────────────────────────

const search = input({
    value: query,
    placeholder: 'Filter requests',
    class: 'traffic-search',
    onInput: value => {
        query = value.trim();
        renderList();
    }
});
search.type = 'search';
search.title = `Words to find in the URL, method, status, type or source (${shortcut('Mod+F')})`;
const sourceSlot = h('div', { class: 'traffic-source-slot' });
let shownSources = '';

function actionButton(label: string, iconName: IconName, title: string, onClick: () => void): HTMLButtonElement {
    // The label hides on narrow windows; the title keeps saying what the button does.
    const b = button(label, { icon: iconName, small: true, title, onClick });
    b.classList.add('traffic-action');
    return b;
}

function renderToolbar(): void {
    mount(toolbar,
        h('h1', { class: 'traffic-title' }, 'Traffic'),
        sourceSlot,
        search,
        segmented<StatusFilter>([
            { value: 'all', label: 'All' },
            { value: '2xx', label: '2xx', title: 'Successful' },
            { value: '3xx', label: '3xx', title: 'Redirects' },
            { value: '4xx', label: '4xx', title: 'Client errors' },
            { value: '5xx', label: '5xx', title: 'Server errors' },
            { value: 'failed', label: 'Failed', title: 'No response: the connection failed or was blocked' }
        ], statusFilter, value => {
            statusFilter = value;
            renderList();
        }),
        h('div', { class: 'traffic-actions' },
            actionButton('Export HAR', 'download', 'Save the listed requests with their bodies as a HAR file', () => exportHar(shownFlows().map(f => f.id))),
            actionButton('Clear', 'trash', 'Remove every request from the inspector', () => clearAll()),
            actionButton('Open in mitmweb', 'external', 'Open these requests in mitmproxy’s own interface', () => api.openInspector(sourceKey || undefined).catch(reportError))));
    renderSources(true);
}

function renderSources(force = false): void {
    const options = sources();
    const signature = JSON.stringify([options, sourceKey]);
    if (!force && signature === shownSources) return;
    shownSources = signature;
    mount(sourceSlot, select([
        { value: ALL, label: 'All sources' },
        ...options.map(o => ({ value: o.key, label: o.label, description: KIND_LABEL[o.kind] }))
    ], sourceKey, value => setSource(value), 'traffic-source'));
}

function setSource(key: string): void {
    sourceKey = key;
    history.replaceState(null, '', key ? `?source=${encodeURIComponent(key)}` : location.pathname);
    renderSources(true);
    renderList();
}

async function clearAll(): Promise<void> {
    try {
        await api.clear();
        pick(null);
    } catch (err) {
        reportError(err);
    }
}

async function exportHar(ids: string[]): Promise<void> {
    if (!ids.length) {
        toast('No requests to export');
        return;
    }
    try {
        if (await api.exportHar(ids)) toast(`Exported ${ids.length} request${ids.length === 1 ? '' : 's'}`, 'success');
    } catch (err) {
        reportError(err);
    }
}

function renderNotice(): void {
    mount(notice, running ? null : h('div', { class: 'traffic-banner' },
        icon('shield', 16),
        h('span', null, 'The inspector is stopped. Turn on a tab, a profile or an app in Capture traffic to see its requests here.'),
        button('Capture traffic', { small: true, variant: 'primary', icon: 'zap', onClick: () => window.profilesAPI.openTab('default', 'flowtap://capture').catch(reportError) })));
}

// ── Table ───────────────────────────────────────────────────────────────────

function renderHead(): void {
    mount(head, ...COLUMNS.map(column => {
        const active = sort.key === column.key;
        return h('button', {
            type: 'button',
            role: 'columnheader',
            class: ['traffic-cell', `c-${column.key}`, 'traffic-sort', active && 'active'],
            'aria-sort': active ? (sort.desc ? 'descending' : 'ascending') : 'none',
            title: `Sort by ${column.label.toLowerCase()}`,
            onClick: () => {
                // First click sorts the way the column is most useful, the second reverses it,
                // the third goes back to the order requests happened in.
                const first = !!column.numeric;
                if (!active) sort = { key: column.key, desc: first };
                else if (sort.desc === first && column.key !== 'time') sort = { key: column.key, desc: !first };
                else if (column.key === 'time' && !sort.desc) sort = { key: 'time', desc: true };
                else sort = { key: 'time', desc: false };
                renderHead();
                renderList();
            }
        }, h('span', null, column.label), active && !chronological() ? icon(sort.desc ? 'chevronDown' : 'chevronRight', 12) : null);
    }));
}

function statusTone(flow: TrafficFlow): string {
    if (flow.error) return 'danger';
    if (flow.status === undefined) return 'muted';
    if (flow.status >= 500) return 'danger';
    if (flow.status >= 400) return 'warn';
    if (flow.status >= 300) return 'info';
    return 'success';
}

function clock(timestamp: number): string {
    const d = new Date(timestamp);
    const pad = (n: number, w = 2) => String(n).padStart(w, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function shortType(contentType?: string): string {
    if (!contentType) return '';
    return contentType.replace(/^(application|text|image|font|audio|video)\//, '').replace(/^x-/, '');
}

function duration(ms?: number): string {
    if (ms === undefined) return '';
    return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

function sourceLabel(source: TrafficSource): string {
    return source.kind === 'profile' ? source.profile || source.label : source.label;
}

function cell(key: SortKey, content: Node | string, title?: string, extra = ''): HTMLElement {
    return h('span', { class: ['traffic-cell', `c-${key}`, extra], role: 'gridcell', title }, content);
}

function rowFor(flow: TrafficFlow): HTMLElement {
    const status = flow.error ? 'Failed' : flow.status === undefined ? '…' : String(flow.status);
    const cells = [
        cell('time', clock(flow.startedAt), new Date(flow.startedAt).toLocaleString(), 'mono dim'),
        cell('method', h('span', { class: 'traffic-method' }, flow.replay ? icon('reload', 11) : null, flow.method), flow.replay ? 'Sent again' : undefined, 'mono'),
        cell('status', h('span', { class: ['status-pill', `tone-${statusTone(flow)}`] }, status), flow.error),
        cell('host', flow.host, flow.host),
        cell('path', flow.path, flow.url, 'mono'),
        cell('type', shortType(flow.contentType), flow.contentType, 'dim'),
        cell('size', flow.responseBytes !== undefined ? formatBytes(flow.responseBytes) : '', undefined, 'dim num'),
        cell('duration', duration(flow.durationMs), undefined, 'dim num'),
        cell('source', sourceLabel(flow.source), `${KIND_LABEL[flow.source.kind]}: ${flow.source.label}${flow.source.profile && flow.source.kind === 'tab' ? ` · ${flow.source.profile}` : ''}`, 'dim')
    ];
    const existing = rows.get(flow.id);
    if (existing) {
        mount(existing, ...cells);
        return existing;
    }
    const row = h('div', {
        class: 'traffic-row',
        role: 'row',
        dataset: { id: flow.id },
        onClick: () => pick(flow.id),
        onContextmenu: (event: MouseEvent) => {
            event.preventDefault();
            pick(flow.id);
            rowMenu(flow.id, { x: event.clientX, y: event.clientY });
        }
    }, ...cells);
    rows.set(flow.id, row);
    return row;
}

function atBottom(): boolean {
    return table.scrollHeight - table.scrollTop - table.clientHeight < 40;
}

function renderList(): void {
    const shown = shownFlows();
    if (!shown.length) {
        mount(body, h('div', { class: 'traffic-empty' }, emptyState('eye', flows.size ? 'No matching requests' : 'No requests yet',
            flows.size ? 'Pick another source or status, or change the filter.' : running ? 'Requests show up here as they go through the inspector.' : 'Start capturing to see requests here.')));
    } else {
        mount(body, ...shown.map(rowFor));
        if (chronological()) table.scrollTop = table.scrollHeight;
    }
    markSelected();
    renderFooter(shown);
}

const resortSoon = rafThrottle(() => renderList());

/** Adds and updates rows without rebuilding the list, keeping the scroll at the bottom when it was there. */
function applyFlows(changed: TrafficFlow[]): void {
    const follow = atBottom();
    let added = false;
    for (const flow of changed) {
        const known = rows.has(flow.id);
        flows.set(flow.id, flow);
        if (known) {
            rowFor(flow);
        } else if (visible(flow) && chronological()) {
            if (!body.querySelector('.traffic-row')) mount(body);
            body.append(rowFor(flow));
            added = true;
        }
        if (flow.id === selectedId) refreshDetails();
    }
    if (!chronological() || changed.some(flow => rows.has(flow.id) && !visible(flow))) resortSoon();
    if (added && follow) table.scrollTop = table.scrollHeight;
    markSelected();
    renderFooter();
    renderSources();
}

function renderFooter(shown = [...flows.values()].filter(visible)): void {
    const bytes = shown.reduce((sum, flow) => sum + (flow.responseBytes || 0), 0);
    const failed = shown.filter(flow => flow.error).length;
    const count = shown.length === flows.size ? `${flows.size} request${flows.size === 1 ? '' : 's'}` : `${shown.length} of ${flows.size} requests`;
    footer.textContent = [count, `${formatBytes(bytes)} received`, failed ? `${failed} failed` : ''].filter(Boolean).join(' · ');
}

function markSelected(): void {
    for (const [id, row] of rows) {
        row.classList.toggle('selected', id === selectedId);
        row.setAttribute('aria-selected', String(id === selectedId));
    }
}

// ── Actions on a request ────────────────────────────────────────────────────

async function copy(text: string, what: string): Promise<void> {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied`, 'success');
}

async function copyCurl(id: string): Promise<void> {
    try {
        const d = await api.details(id);
        if (!d) throw new Error('The inspector no longer has this request');
        await copy(curlCommand(d), 'curl command');
        if (d.request.body.truncated || (d.request.body.text === null && d.request.body.sizeBytes)) toast('The body was left out: it is not text or too long', 'info');
    } catch (err) {
        reportError(err);
    }
}

async function replay(id: string): Promise<void> {
    try {
        await api.replay(id);
        toast('Sent again; the new request is at the end of the list', 'success');
    } catch (err) {
        reportError(err);
    }
}

async function saveToCollection(id: string): Promise<void> {
    const flow = flows.get(id);
    if (!flow) return;
    let collections: { id: string; name: string }[];
    try {
        collections = await api.collections();
    } catch (err) {
        reportError(err);
        return;
    }
    let target = collections[0]?.id || NEW_COLLECTION;
    let name = `${flow.method} ${flow.path.split('?')[0]}`;
    let newName = 'Captured requests';
    const newField = field('New collection', input({ value: newName, onInput: v => { newName = v; } }));
    newField.hidden = target !== NEW_COLLECTION;
    const form = h('div', { class: 'stack' },
        h('p', { class: 'hint' }, 'The request is kept with its headers and body, without cookies, and checks that the status stays the same. Its response is kept as an example.'),
        field('Name', input({ value: name, onInput: v => { name = v; } })),
        field('Collection', select([
            ...collections.map(c => ({ value: c.id, label: c.name })),
            { value: NEW_COLLECTION, label: 'New collection…' }
        ], target, value => {
            target = value;
            newField.hidden = value !== NEW_COLLECTION;
        })),
        newField);
    openModal({
        title: 'Save to collection',
        body: form,
        actions: [
            { label: 'Cancel', onClick: () => undefined },
            {
                label: 'Save', variant: 'primary', onClick: async () => {
                    try {
                        const saved = await api.saveToCollection(id, target === NEW_COLLECTION ? { newName } : { collectionId: target }, name);
                        toast(`Saved to “${saved}”. It is in Collections in the scheduler.`, 'success');
                        return true;
                    } catch (err) {
                        reportError(err);
                        return false;
                    }
                }
            }
        ]
    });
}

function rowMenu(id: string, at: { x: number; y: number } | HTMLElement): void {
    const flow = flows.get(id);
    if (!flow) return;
    contextMenu(at, [
        { label: 'Send again', icon: 'reload', onClick: () => replay(id) },
        { label: 'Save to collection…', icon: 'folder', onClick: () => saveToCollection(id) },
        'separator',
        { label: 'Copy URL', icon: 'copy', onClick: () => copy(flow.url, 'URL').catch(reportError) },
        { label: 'Copy as curl', icon: 'code', onClick: () => copyCurl(id) },
        'separator',
        { label: `Only ${flow.host}`, icon: 'search', onClick: () => { search.value = flow.host; query = flow.host; renderList(); } },
        { label: `Only ${KIND_LABEL[flow.source.kind].toLowerCase()} “${sourceLabel(flow.source)}”`, icon: 'eye', onClick: () => setSource(flow.source.key) },
        'separator',
        { label: 'Export as HAR…', icon: 'download', onClick: () => exportHar([id]) }
    ]);
}

// ── Details ─────────────────────────────────────────────────────────────────

function pick(id: string | null): void {
    selectedId = id;
    markSelected();
    split.classList.toggle('has-details', !!id);
    if (!id) {
        mount(details);
        return;
    }
    refreshDetails();
}

const refreshDetails = rafThrottle(() => {
    const id = selectedId;
    if (!id) return;
    api.details(id).then(d => {
        if (id !== selectedId) return;
        mount(details, d ? detailsView(d) : h('div', { class: 'traffic-exchange' }, detailsHeader(null), emptyState('eye', 'Request gone', 'The inspector no longer has this request.')));
    }).catch(reportError);
});

function pretty(text: TrafficBody): string {
    if (text.text === null || !/json/i.test(text.contentType)) return text.text ?? '';
    try {
        return JSON.stringify(JSON.parse(text.text), null, 2);
    } catch {
        return text.text;
    }
}

function bodyBlock(content: TrafficBody | undefined, empty: string): HTMLElement {
    if (!content) return h('p', { class: 'hint' }, empty);
    if (content.text === null) return h('p', { class: 'hint' }, `${content.note || 'No text'} · ${formatBytes(content.sizeBytes)}${content.contentType ? ` · ${content.contentType}` : ''}`);
    if (!content.text) return h('p', { class: 'hint' }, empty);
    const text = pretty(content);
    return h('div', { class: 'stack' },
        content.truncated ? h('p', { class: 'hint' }, `Showing the first part of ${formatBytes(content.sizeBytes)}.`) : null,
        h('div', { class: 'code-block-wrap' },
            iconButton('copy', 'Copy', () => copy(text, 'Body').catch(reportError)),
            h('pre', { class: 'code-block' }, text)));
}

function pairTable(pairs: [string, string][], empty: string): HTMLElement {
    if (!pairs.length) return h('p', { class: 'hint' }, empty);
    return h('table', { class: 'header-table' }, h('tbody', null, ...pairs.map(([name, value]) => h('tr', null, h('th', null, name), h('td', null, value)))));
}

function detailsHeader(d: TrafficDetails | null): HTMLElement {
    const id = selectedId!;
    return h('div', { class: 'traffic-details-bar' },
        d ? h('div', { class: 'traffic-details-actions' },
            button('Send again', { icon: 'reload', small: true, title: 'Send a copy of this request through the inspector', onClick: () => replay(id) }),
            button('Save to collection', { icon: 'folder', small: true, title: 'Keep this request in a collection to edit and run it', onClick: () => saveToCollection(id) }),
            button('Copy as curl', { icon: 'code', small: true, variant: 'ghost', onClick: () => copyCurl(id) }),
            iconButton('more', 'More', event => rowMenu(id, event.currentTarget as HTMLElement))) : h('span'),
        iconButton('x', 'Close (Esc)', () => pick(null)));
}

function detailsView(d: TrafficDetails): HTMLElement {
    const flow = d.flow;
    const response = d.response;
    const queryPairs = [...new URL(flow.url).searchParams] as [string, string][];
    const meta = h('div', { class: 'exchange-meta' },
        h('span', { class: ['status-pill', `tone-${statusTone(flow)}`] }, flow.error ? 'Failed' : response ? `${flow.status} ${response.reason}`.trim() : 'Waiting'),
        flow.durationMs !== undefined ? h('span', null, duration(flow.durationMs)) : null,
        response ? h('span', null, formatBytes(response.body.sizeBytes)) : null,
        h('span', null, d.httpVersion),
        h('span', null, new Date(flow.startedAt).toLocaleTimeString()),
        h('span', { class: 'traffic-source-tag' }, `${KIND_LABEL[flow.source.kind]}: ${flow.source.label}${flow.source.kind === 'tab' && flow.source.profile ? ` · ${flow.source.profile}` : ''}`));
    const url = h('div', { class: 'traffic-url' },
        h('span', { class: 'mono traffic-url-text', title: flow.url }, h('strong', null, flow.method), ' ', flow.url),
        iconButton('copy', 'Copy URL', () => copy(flow.url, 'URL').catch(reportError)));
    const specs = [
        { id: 'response', label: 'Response', render: () => bodyBlock(response?.body, response ? 'Empty body' : 'No response yet') },
        { id: 'response-headers', label: 'Headers', badge: response?.headers.length || '', render: () => response ? pairTable(response.headers, 'No headers') : h('p', { class: 'hint' }, 'No response yet') },
        {
            id: 'request', label: 'Request', badge: d.request.headers.length, render: () => h('div', { class: 'stack' },
                pairTable(d.request.headers, 'No headers'),
                h('h3', { class: 'traffic-subtitle' }, 'Body'),
                bodyBlock(d.request.body, 'No request body'))
        },
        ...(queryPairs.length ? [{ id: 'query', label: 'Query', badge: queryPairs.length, render: () => pairTable(queryPairs, 'No query parameters') }] : [])
    ];
    if (!specs.some(spec => spec.id === detailsTab)) detailsTab = 'response';
    return h('div', { class: 'traffic-exchange' },
        detailsHeader(d),
        h('div', { class: 'exchange traffic-exchange-body' },
            url, meta,
            flow.error ? h('div', { class: 'form-error' }, flow.error) : null,
            tabs(specs, detailsTab, id => { detailsTab = id; })));
}

// ── Keyboard ────────────────────────────────────────────────────────────────

table.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const ids = [...body.querySelectorAll<HTMLElement>('.traffic-row')].map(row => row.dataset.id!);
    if (!ids.length) return;
    const index = selectedId ? ids.indexOf(selectedId) : -1;
    const next = ids[Math.max(0, Math.min(ids.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
    pick(next);
    rows.get(next)?.scrollIntoView({ block: 'nearest' });
});

document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && selectedId && !document.querySelector('.modal-overlay, .context-menu')) pick(null);
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        search.focus();
        search.select();
    }
});

// ── Start ───────────────────────────────────────────────────────────────────

function onEvent(event: TrafficEvent): void {
    switch (event.type) {
        case 'state':
            running = event.running;
            renderNotice();
            if (!flows.size) renderList();
            break;
        case 'flows':
            applyFlows(event.flows);
            break;
        case 'removed':
            for (const id of event.ids) {
                flows.delete(id);
                rows.get(id)?.remove();
                rows.delete(id);
                if (id === selectedId) pick(null);
            }
            if (!flows.size) renderList();
            renderFooter();
            break;
        case 'reset':
            flows.clear();
            rows.clear();
            pick(null);
            renderList();
            renderSources();
            break;
    }
}

resizable(details, resizer, { axis: 'x', invert: true, min: 340, max: 1400, storageKey: 'traffic.detailsWidth' });
mount(document.getElementById('app')!, h('main', { class: 'traffic-page' }, toolbar, notice, split));
renderToolbar();
renderHead();
pick(null);
api.onEvent(onEvent);
api.state().then(state => {
    running = state.running;
    for (const flow of state.flows) flows.set(flow.id, flow);
    renderNotice();
    renderSources(true);
    renderList();
}).catch(reportError);
