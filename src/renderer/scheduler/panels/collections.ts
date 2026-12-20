import { Collection, CollectionCall, CollectionFolder, CollectionGrpc, CollectionItem, CollectionRequest, CollectionWebSocket, SendRequestResult } from '../../../shared/scheduler';
import { createId, newCollectionCall } from '../../../shared/scheduler-defaults';
import { Bound, grpcFields, websocketFields } from '../call-editors';
import { REQUEST_DRAG_TYPE } from '../canvas';
import { codeEditor } from '../code-editor';
import { h, mount } from '../../components/dom';
import { checksEditor, infoBox, requestEditor, sectionHeader, SendAs } from '../editors';
import { exchangeView } from '../exchange-view';
import { icon } from '../../components/icons';
import { api, findItem, removeItem, store } from '../state';
import { button, confirmDialog, contextMenu, emptyState, field, iconButton, input, MenuItem, promptDialog, reportError, tabs, textarea, toast } from '../../components/ui';
import { NODE_KINDS } from '../nodes';
import { select } from '../../components/dropdown';

const collapsed = new Set<string>(JSON.parse(localStorage.getItem('scheduler.collapsed') || '[]'));

function toggleExpanded(id: string): void {
    if (collapsed.has(id)) collapsed.delete(id);
    else collapsed.add(id);
    localStorage.setItem('scheduler.collapsed', JSON.stringify(Array.from(collapsed)));
}

function matches(item: CollectionItem, filter: string): boolean {
    if (!filter) return true;
    const needle = filter.toLowerCase();
    if (item.kind === 'folder') return item.name.toLowerCase().includes(needle) || item.items.some(child => matches(child, filter));
    return [item.name, ...callTarget(item)].some(text => text.toLowerCase().includes(needle));
}

/** The method and address of a call, as its tree row shows them. */
function callTarget(item: CollectionCall): [badge: string, address: string] {
    switch (item.kind) {
        case 'request': return [item.request.method, item.request.url];
        case 'websocket': return ['WS', item.data.url];
        case 'grpc': return ['gRPC', [item.data.address, [item.data.service, item.data.method].filter(Boolean).join('/')].filter(Boolean).join(' ')];
    }
}

function addCall(collectionId: string, kind: CollectionCall['kind'], folderId?: string): void {
    const call = newCollectionCall(kind);
    store.changeCollection(collectionId, collection => {
        const folder = folderId ? findItem(collection.items, folderId) as CollectionFolder | undefined : undefined;
        (folder ? folder.items : collection.items).push(call);
    });
    if (folderId) collapsed.delete(folderId);
    collapsed.delete(collectionId);
    store.edit({ kind: 'call', collectionId, itemId: call.id });
}

function addItems(collectionId: string, folderId?: string): MenuItem[] {
    return [
        { label: 'Add request', icon: 'plus', onClick: () => addCall(collectionId, 'request', folderId) },
        { label: 'Add WebSocket', icon: NODE_KINDS.websocket.icon, onClick: () => addCall(collectionId, 'websocket', folderId) },
        { label: 'Add gRPC call', icon: NODE_KINDS.grpc.icon, onClick: () => addCall(collectionId, 'grpc', folderId) },
        { label: 'Add folder', icon: 'folder', onClick: () => addFolder(collectionId, folderId) }
    ];
}

async function addFolder(collectionId: string, parentId?: string): Promise<void> {
    const name = await promptDialog('New folder', '', { label: 'Name', confirm: 'Create' });
    if (!name?.trim()) return;
    const folder: CollectionFolder = { kind: 'folder', id: createId(), name: name.trim(), items: [] };
    store.changeCollection(collectionId, collection => {
        const parent = parentId ? findItem(collection.items, parentId) as CollectionFolder | undefined : undefined;
        (parent ? parent.items : collection.items).push(folder);
    });
    collapsed.delete(collectionId);
    if (parentId) collapsed.delete(parentId);
}

async function createCollection(): Promise<void> {
    const name = await promptDialog('New collection', '', { label: 'Name', confirm: 'Create', placeholder: 'Payments API' });
    if (!name?.trim()) return;
    try {
        const collection = await api.saveCollection({ id: createId(), name: name.trim(), description: '', items: [] });
        store.collections.push(collection);
        collapsed.delete(collection.id);
        store.emit('collections');
    } catch (err) {
        reportError(err);
    }
}

async function afterImport(result: Awaited<ReturnType<typeof api.importCollection>>): Promise<void> {
    if (!result) return;
    store.collections.push(result.collection);
    collapsed.delete(result.collection.id);
    store.emit('collections');
    toast(`Imported “${result.collection.name}”`, 'success');
    if (result.warnings.length) toast(`${result.warnings.length} item${result.warnings.length === 1 ? '' : 's'} imported partly: ${result.warnings[0]}`, 'info');
}

function importMenu(anchor: HTMLElement): void {
    contextMenu(anchor, [
        { label: 'From file (Postman, OpenAPI, Swagger)…', icon: 'upload', onClick: () => api.importCollection('postman').then(afterImport).catch(reportError) },
        {
            label: 'Paste cURL command…', icon: 'code', onClick: async () => {
                const text = await promptDialog('Import cURL', '', { multiline: true, confirm: 'Import', placeholder: "curl -X POST 'https://api.example.com/login' -H 'Content-Type: application/json' -d '{\"user\":\"alice\"}'" });
                if (text?.trim()) api.importCollection('curl', text).then(afterImport).catch(reportError);
            }
        }
    ]);
}

function itemMenu(collection: Collection, item: CollectionItem | null, event: MouseEvent): void {
    const id = collection.id;
    if (!item) {
        contextMenu({ x: event.clientX, y: event.clientY }, [
            ...addItems(id),
            {
                label: 'Rename', icon: 'edit', onClick: async () => {
                    const name = await promptDialog('Rename collection', collection.name, { label: 'Name' });
                    if (name?.trim()) store.changeCollection(id, c => { c.name = name.trim(); });
                }
            },
            { label: 'Export…', icon: 'download', onClick: () => api.exportCollection(id).catch(reportError) },
            'separator',
            {
                label: 'Delete', icon: 'trash', danger: true, onClick: async () => {
                    if (!await confirmDialog(`Delete the collection “${collection.name}”? Workflows keep their own copies of its requests.`, { title: 'Delete collection', confirm: 'Delete', danger: true })) return;
                    await api.deleteCollection(id).catch(reportError);
                    store.collections = store.collections.filter(c => c.id !== id);
                    if (store.editor?.kind === 'call' && store.editor.collectionId === id) store.edit(null);
                    store.emit('collections');
                }
            }
        ]);
        return;
    }
    contextMenu({ x: event.clientX, y: event.clientY }, [
        ...(item.kind === 'folder' ? addItems(id, item.id) : [
            { label: 'Duplicate', icon: 'copy' as const, onClick: () => store.changeCollection(id, c => insertAfter(c.items, item.id, { ...JSON.parse(JSON.stringify(item)), id: createId(), name: `${item.name} copy` })) }
        ]),
        {
            label: 'Rename', icon: 'edit', onClick: async () => {
                const name = await promptDialog('Rename', item.name, { label: 'Name' });
                if (name?.trim()) store.changeCollection(id, c => { const found = findItem(c.items, item.id); if (found) found.name = name.trim(); });
            }
        },
        'separator',
        {
            label: 'Delete', icon: 'trash', danger: true, onClick: async () => {
                if (item.kind === 'folder' && item.items.length && !await confirmDialog(`Delete the folder “${item.name}” and everything in it?`, { title: 'Delete folder', confirm: 'Delete', danger: true })) return;
                store.changeCollection(id, c => { c.items = removeItem(c.items, item.id); });
                if (store.editor?.kind === 'call' && store.editor.itemId === item.id) store.edit(null);
            }
        }
    ]);
}

function insertAfter(items: CollectionItem[], id: string, copy: CollectionItem): boolean {
    const index = items.findIndex(i => i.id === id);
    if (index >= 0) {
        items.splice(index + 1, 0, copy);
        return true;
    }
    return items.some(i => i.kind === 'folder' && insertAfter(i.items, id, copy));
}

function treeItem(collection: Collection, item: CollectionItem, depth: number, filter: string): HTMLElement[] {
    if (!matches(item, filter)) return [];
    const indent = { paddingLeft: `${12 + depth * 14}px` };
    if (item.kind === 'folder') {
        const open = !collapsed.has(item.id) || !!filter;
        return [
            h('div', {
                class: 'tree-row', style: indent, role: 'button', tabindex: '0',
                onClick: () => { toggleExpanded(item.id); store.emit('collections'); },
                onContextmenu: (e: MouseEvent) => { e.preventDefault(); itemMenu(collection, item, e); }
            }, icon(open ? 'chevronDown' : 'chevronRight', 13), icon('folder', 14), h('span', { class: 'tree-label' }, item.name), h('span', { class: 'tree-count' }, String(item.items.length))),
            ...(open ? item.items.flatMap(child => treeItem(collection, child, depth + 1, filter)) : [])
        ];
    }
    const active = store.editor?.kind === 'call' && store.editor.itemId === item.id;
    const [badge, address] = callTarget(item);
    const row = h('div', {
        class: ['tree-row', 'tree-request', active && 'active'], style: indent, role: 'button', tabindex: '0', draggable: 'true',
        title: `${badge} ${address}\nDrag onto the canvas to add it to the workflow`,
        onClick: () => store.edit({ kind: 'call', collectionId: collection.id, itemId: item.id }),
        onContextmenu: (e: MouseEvent) => { e.preventDefault(); itemMenu(collection, item, e); }
    }, h('span', { class: `method-badge method-${badge.toLowerCase()}` }, badge), h('span', { class: 'tree-label' }, item.name));
    row.addEventListener('dragstart', event => {
        event.dataTransfer?.setData(REQUEST_DRAG_TYPE, JSON.stringify({ collectionId: collection.id, itemId: item.id }));
        event.dataTransfer!.effectAllowed = 'copy';
    });
    return [row];
}

export function collectionsPanel(): HTMLElement {
    let filter = '';
    const list = h('div', { class: 'tree' });
    const importButton = iconButton('upload', 'Import', () => importMenu(importButton));
    const render = () => {
        if (!store.collections.length) {
            mount(list, emptyState('layers', 'No collections', 'Keep the requests of an API in one place, then drag them into workflows.',
                h('div', { class: 'row-actions' },
                    button('New collection', { icon: 'plus', variant: 'primary', onClick: createCollection }),
                    button('Import', { icon: 'upload', onClick: e => importMenu(e.currentTarget as HTMLElement) }))));
            return;
        }
        mount(list, ...store.collections.flatMap(collection => {
            const open = !collapsed.has(collection.id) || !!filter;
            return [
                h('div', {
                    class: 'tree-row tree-collection', role: 'button', tabindex: '0',
                    onClick: () => { toggleExpanded(collection.id); render(); },
                    onContextmenu: (e: MouseEvent) => { e.preventDefault(); itemMenu(collection, null, e); }
                }, icon(open ? 'chevronDown' : 'chevronRight', 13), icon('layers', 14), h('span', { class: 'tree-label' }, collection.name),
                iconButton('more', 'More', e => { e.stopPropagation(); itemMenu(collection, null, e); })),
                ...(open ? collection.items.flatMap(item => treeItem(collection, item, 1, filter)) : [])
            ];
        }));
    };
    store.on('collections', render);
    store.on('editor', render);
    render();
    return h('div', { class: 'side-panel-content' },
        h('div', { class: 'side-header' }, h('h2', null, 'Collections'), h('div', { class: 'side-actions' }, importButton, iconButton('plus', 'New collection', createCollection))),
        h('div', { class: 'search-box' }, icon('search', 14), input({ value: '', placeholder: 'Filter by name or address', onInput: value => { filter = value; render(); } })),
        list);
}

// ── Item editors ─────────────────────────────────────────────────────────────

/** Who requests are sent as: a profile id, or `tab:<id>` for one tab with its own cookies. */
let sendAsChoice = localStorage.getItem('scheduler.sendProfile') || 'default';

/** The chosen profile or tab; the default profile when the choice is gone. */
function sendAs(): SendAs {
    if (sendAsChoice.startsWith('tab:')) {
        const tab = store.tabs.find(t => t.id === sendAsChoice.slice('tab:'.length));
        if (tab) return { profileId: tab.profileId || 'default', tabId: tab.id };
    }
    return { profileId: store.profiles.some(p => p.id === sendAsChoice) ? sendAsChoice : 'default' };
}
const lastResults = new Map<string, SendRequestResult>();

type AddToWorkflow = (collectionId: string, itemId: string) => void;

/** The editor of a collection's request, WebSocket or gRPC call. */
export function callDetail(collectionId: string, itemId: string, addToWorkflow: AddToWorkflow): HTMLElement {
    const item = store.findCall(collectionId, itemId);
    if (!item) return emptyState('layers', 'Not found', 'It may have been deleted.');
    const change = <T extends CollectionCall>(mutate: (call: T) => void) => store.changeCollection(collectionId, collection => {
        const found = findItem(collection.items, itemId) as T | undefined;
        if (found) mutate(found);
    });
    switch (item.kind) {
        case 'request': return requestDetail(collectionId, item, change, addToWorkflow);
        case 'websocket': return streamDetail(collectionId, item, change, addToWorkflow);
        case 'grpc': return streamDetail(collectionId, item, change, addToWorkflow);
    }
}

type Change = <T extends CollectionCall>(mutate: (call: T) => void) => void;

/** The result of the last send of an item, kept while the app runs. */
function resultView(itemId: string): { el: HTMLElement; show(result: SendRequestResult | undefined): void } {
    const el = h('div', { class: 'stack' });
    const show = (result: SendRequestResult | undefined) => mount(el, result ? h('div', { class: 'stack' },
        sectionHeader('Response'),
        result.error ? infoBox(result.error, 'warn') : null,
        exchangeView(result.exchange, result.assertions)) : null);
    show(lastResults.get(itemId));
    return { el, show };
}

/** A primary button that is busy while its action runs. */
function sendButton(action: () => Promise<SendRequestResult>, itemId: string, show: (result: SendRequestResult) => void): HTMLButtonElement {
    const send = button('Send', {
        icon: 'send', variant: 'primary', onClick: async () => {
            send.disabled = true;
            send.classList.add('loading');
            try {
                const result = await action();
                lastResults.set(itemId, result);
                show(result);
            } catch (err) {
                reportError(err);
            } finally {
                send.disabled = false;
                send.classList.remove('loading');
            }
        }
    });
    return send;
}

function detailHeader(collectionId: string, item: CollectionCall, change: Change): HTMLElement {
    const kind = NODE_KINDS[item.kind];
    return h('header', { class: 'inspector-header' },
        h('span', { class: 'node-icon large', style: { '--node-color': kind.color } }, icon(kind.icon, 16)),
        h('div', { class: 'inspector-heading' },
            h('span', { class: 'eyebrow' }, store.collections.find(c => c.id === collectionId)?.name || 'Collection'),
            input({ value: item.name, class: 'title-input', onInput: name => change(r => { r.name = name || kind.label; }) })));
}

/** Picks whose cookies and network a request uses: a profile (shared by all its tabs) or one open tab. */
function profilePicker(): HTMLElement[] {
    const host = h('span', { class: 'send-as-host' });
    const profileName = (id?: string) => store.profiles.find(p => p.id === (id || 'default'))?.name || 'Default';
    const render = () => {
        const target = sendAs();
        mount(host, select([
            ...store.profiles.map(p => ({ value: p.id, label: p.name, description: 'Profile: the cookies its tabs share' })),
            ...store.tabs.map(t => ({ value: `tab:${t.id}`, label: `Tab: ${t.title}`, description: `${profileName(t.profileId)} · ${t.url}` }))
        ], target.tabId ? `tab:${target.tabId}` : target.profileId, value => {
            sendAsChoice = value;
            localStorage.setItem('scheduler.sendProfile', value);
        }, 'send-as'));
    };
    render();
    // Tabs open and close while the panel is shown; list the current ones.
    api.listTabs().then(tabs => { store.tabs = tabs; render(); }).catch(() => undefined);
    return [h('span', { class: 'hint' }, 'Send as'), host];
}

function notesField(item: CollectionCall, change: Change): HTMLElement {
    return field('Description', textarea({ value: item.description, rows: 6, placeholder: 'What this endpoint does, required permissions, quirks…', onInput: description => change(r => { r.description = description; }) }));
}

function requestDetail(collectionId: string, item: CollectionRequest, change: Change, addToWorkflow: AddToWorkflow): HTMLElement {
    const current = () => store.findCall(collectionId, item.id) as CollectionRequest;
    const result = resultView(item.id);
    const send = sendButton(() => api.sendRequest({ request: current().request, assertions: current().assertions, environmentId: store.activeEnvironmentId, ...sendAs() }), item.id, result.show);

    return h('div', { class: 'inspector' },
        detailHeader(collectionId, item, change),
        requestEditor(item.request, request => change<CollectionRequest>(r => { r.request = request; }), { actions: send, sendAs }),
        h('div', { class: 'row align-center wrap' },
            ...profilePicker(),
            h('span', { class: 'spacer' }),
            button('Copy as cURL', {
                small: true, variant: 'ghost', icon: 'copy', onClick: async () => {
                    const curl = await api.copyAsCurl({ request: current().request, assertions: [], environmentId: store.activeEnvironmentId, ...sendAs() });
                    await navigator.clipboard.writeText(curl);
                    toast('cURL command copied', 'success');
                }
            }),
            button('Add to workflow', { small: true, icon: 'plus', disabled: !store.workflow, onClick: () => addToWorkflow(collectionId, item.id) })),
        result.el,
        tabs([
            { id: 'checks', label: 'Checks', badge: item.assertions.length, render: () => checksEditor(item.assertions, assertions => change<CollectionRequest>(r => { r.assertions = assertions; })) },
            { id: 'docs', label: 'Notes', render: () => notesField(item, change) },
            { id: 'example', label: 'Example', render: () => field('Sample response', codeEditor({ value: item.example, language: 'json', minLines: 8, onChange: example => change<CollectionRequest>(r => { r.example = example; }) }).el) }
        ], 'checks')
    );
}

const activeTabs = new Map<string, string>();

/** The editor of a WebSocket or gRPC call: the fields of its workflow node, plus Send and notes. */
function streamDetail(collectionId: string, item: CollectionWebSocket | CollectionGrpc, change: Change, addToWorkflow: AddToWorkflow): HTMLElement {
    const result = resultView(item.id);
    const call = () => store.findCall(collectionId, item.id) as CollectionWebSocket | CollectionGrpc;
    const send = sendButton(() => {
        const current = call();
        return api.sendCall({ call: current.kind === 'grpc' ? { type: 'grpc', data: current.data } : { type: 'websocket', data: current.data }, environmentId: store.activeEnvironmentId, ...sendAs() });
    }, item.id, result.show);
    const bound = <T>(data: T): Bound<T> => ({
        data,
        change: (_key, mutate) => change<CollectionWebSocket | CollectionGrpc>(found => mutate(found.data as T)),
        tabs: (group, specs) => tabs(specs, activeTabs.get(`${item.kind}:${group}`) || specs[0].id, id => activeTabs.set(`${item.kind}:${group}`, id))
    });
    // The last field holds the Checks, Variables and Script tabs; the response goes above them, as for requests.
    const fields = item.kind === 'grpc' ? grpcFields(bound(item.data)) : websocketFields(bound(item.data));
    const checks = fields.pop();

    return h('div', { class: 'inspector' },
        detailHeader(collectionId, item, change),
        h('div', { class: 'row align-center wrap' },
            send,
            ...profilePicker(),
            h('span', { class: 'spacer' }),
            button('Add to workflow', { small: true, icon: 'plus', disabled: !store.workflow, onClick: () => addToWorkflow(collectionId, item.id) })),
        ...fields,
        result.el,
        checks ?? null,
        field('Notes', textarea({ value: item.description, rows: 3, placeholder: 'What this endpoint does, required permissions, quirks…', onInput: description => change(r => { r.description = description; }) })));
}
