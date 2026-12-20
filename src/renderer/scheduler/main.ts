import { WorkflowNode, WorkspaceInfo } from '../../shared/scheduler';
import { defaultNodeData } from '../../shared/scheduler-defaults';
import Canvas, { NODE_DRAG_TYPE } from './canvas';
import { h, mount } from '../components/dom';
import { icon, IconName } from '../components/icons';
import { nodeInspector, refreshNodeResult, RUN_NODE_EVENT } from './inspector';
import { NODE_KINDS, PALETTE } from './nodes';
import { callDetail, collectionsPanel } from './panels/collections';
import { certificatesDetail } from './panels/certificates';
import { environmentDetail, environmentsPanel, setActiveEnvironment } from './panels/environments';
import { historyPanel } from './panels/history';
import { mockDetail, mocksPanel } from './panels/mocks';
import { createWorkflow, importWorkflow, workflowSettings, workflowsPanel } from './panels/workflows';
import { openReference } from './reference';
import { loadRecording, openRecordDialog, recordingIndicator } from './recorder';
import RunPanel from './run-panel';
import { api, SidebarView, store } from './state';
import { button, emptyState, iconButton, reportError, resizable, toast } from '../components/ui';
import { select } from '../components/dropdown';
import { shortcut } from '../components/shortcuts';

const SIDEBAR: { id: SidebarView; label: string; icon: IconName }[] = [
    { id: 'workflows', label: 'Workflows', icon: 'workflow' },
    { id: 'collections', label: 'Collections', icon: 'layers' },
    { id: 'mocks', label: 'Mocks', icon: 'zap' },
    { id: 'environments', label: 'Environments', icon: 'globe' },
    { id: 'history', label: 'History', icon: 'history' }
];

let clipboard: WorkflowNode[] = [];

const canvas = new Canvas({
    runFrom: nodeId => runWorkflow(nodeId),
    runOnly: nodeId => runWorkflow(nodeId, true),
    addFromCollection: (collectionId, itemId, x, y) => addFromCollection(collectionId, itemId, x, y)
});
const runPanel = new RunPanel(nodeId => focusNode(nodeId));

/** Opens the inspector; its dot shows whether it runs, and the tooltip says what a click does. */
function inspectorRailButton(): HTMLElement {
    const dot = h('span', { class: 'rail-dot' });
    const btn = h('button', { type: 'button', class: 'rail-btn', onClick: () => api.openInspector().catch(reportError) }, icon('shield', 18), dot);
    const render = () => {
        const info = store.inspector;
        const label = info?.running
            ? `Traffic inspector: running on ${info.proxyAddress}. Open it`
            : 'Traffic inspector: stopped. Start and open it';
        btn.title = label;
        btn.setAttribute('aria-label', label);
        dot.classList.toggle('on', !!info?.running);
    };
    store.on('inspector', render);
    render();
    return btn;
}

/** Adds a copy of a collection's request, WebSocket or gRPC call to the workflow as a node. */
function addFromCollection(collectionId: string, itemId: string, x?: number, y?: number): void {
    const item = store.findCall(collectionId, itemId);
    if (!item || !store.workflow) return;
    const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
    let data: WorkflowNode['data'];
    if (item.kind === 'request') {
        const request = defaultNodeData('request');
        request.request = copy(item.request);
        request.assertions = copy(item.assertions);
        data = request;
    } else {
        data = copy(item.data);
    }
    const at = x === undefined || y === undefined ? canvas.center() : { x, y };
    canvas.addNode(item.kind, at.x, at.y, { name: item.name, data } as Partial<WorkflowNode>);
    toast(`Added “${item.name}” as a copy; editing it will not change the collection`, 'info');
}

function focusNode(nodeId: string): void {
    if (!store.node(nodeId)) return;
    store.select([nodeId]);
    canvas.reveal(nodeId);
}

async function runWorkflow(startNodeId?: string, onlyStartNode = false): Promise<void> {
    const workflow = store.workflow;
    if (!workflow) return;
    store.flushSave();
    try {
        await api.saveWorkflow(workflow);
        const start = startNodeId && store.node(startNodeId)?.type !== 'start' ? startNodeId : undefined;
        const run = await api.run(workflow.id, { environmentId: store.activeEnvironmentId, startNodeId: start, onlyStartNode: onlyStartNode && !!start });
        store.shownRunId = run.id;
        store.upsertRun(run);
        runPanel.setCollapsed(false);
        runPanel.render();
    } catch (err) {
        reportError(err);
    }
}

// ── Layout ──────────────────────────────────────────────────────────────────

const sidePanel = h('aside', { class: 'side-panel' });
const sideResize = h('div', { class: 'resize-x' });
const editorPanel = h('aside', { class: 'editor-panel' });
const editorResize = h('div', { class: 'resize-x' });
const rail = h('nav', { class: 'rail', 'aria-label': 'Sections' });
const toolbar = h('header', { class: 'toolbar' });

const palette = h('div', { class: 'palette', 'aria-label': 'Add a node' }, ...PALETTE.map(type => {
    const kind = NODE_KINDS[type];
    const item = h('button', {
        type: 'button', class: 'palette-item', draggable: 'true', title: `${kind.label} — ${kind.description}`,
        style: { '--node-color': kind.color },
        onClick: () => canvas.addNode(type)
    }, icon(kind.icon, 16), h('span', null, kind.label));
    item.addEventListener('dragstart', event => {
        event.dataTransfer?.setData(NODE_DRAG_TYPE, type);
        event.dataTransfer!.effectAllowed = 'copy';
    });
    return item;
}));

const canvasEmpty = h('div', { class: 'canvas-empty' });
const workspace = h('main', { class: 'workspace' },
    toolbar,
    h('div', { class: 'canvas-wrap' }, canvas.el, palette, canvasEmpty),
    runPanel.el);

document.getElementById('app')!.append(rail, sidePanel, sideResize, workspace, editorResize, editorPanel);
resizable(sidePanel, sideResize, {
    axis: 'x', min: 220, max: 480, storageKey: 'scheduler.sideWidth',
    collapse: { isCollapsed: () => sideCollapsed, setCollapsed: setSideCollapsed }
});
resizable(editorPanel, editorResize, { axis: 'x', invert: true, min: 360, max: 900, storageKey: 'scheduler.editorWidth' });
resizable(runPanel.el, runPanel.resizeHandle, { axis: 'y', invert: true, min: 160, max: 720, storageKey: 'scheduler.runHeight' });

let sideCollapsed = localStorage.getItem('scheduler.sideCollapsed') === 'true';

function setSideCollapsed(collapsed: boolean): void {
    sideCollapsed = collapsed;
    localStorage.setItem('scheduler.sideCollapsed', String(collapsed));
    sidePanel.classList.toggle('collapsed', collapsed);
    sideResize.title = collapsed ? 'Drag or double-click to show the panel' : 'Drag to resize · drag to the edge or double-click to hide';
    renderSidebar();
    window.dispatchEvent(new Event('resize'));
}

const panels: Partial<Record<SidebarView, HTMLElement>> = {};
function renderSidebar(): void {
    mount(rail, ...SIDEBAR.map(item => h('button', {
        type: 'button', class: ['rail-btn', store.sidebar === item.id && !sideCollapsed && 'active'], title: item.label, 'aria-label': item.label,
        'aria-expanded': String(store.sidebar === item.id && !sideCollapsed),
        onClick: () => {
            if (store.sidebar === item.id) setSideCollapsed(!sideCollapsed);
            else {
                if (sideCollapsed) setSideCollapsed(false);
                store.showSidebar(item.id);
            }
        }
    }, icon(item.icon, 18))),
    h('span', { class: 'spacer' }),
    h('button', { type: 'button', class: 'rail-btn', title: 'Client certificates', 'aria-label': 'Client certificates', onClick: () => store.edit({ kind: 'certificates' }) }, icon('lock', 18)),
    h('button', { type: 'button', class: 'rail-btn', title: 'Syntax reference', 'aria-label': 'Syntax reference', onClick: () => openReference() }, icon('help', 18)),
    inspectorRailButton());

    const factories: Record<SidebarView, () => HTMLElement> = {
        workflows: workflowsPanel,
        collections: collectionsPanel,
        mocks: mocksPanel,
        environments: environmentsPanel,
        history: historyPanel
    };
    panels[store.sidebar] ||= factories[store.sidebar]();
    mount(sidePanel, panels[store.sidebar]!);
    localStorage.setItem('scheduler.sidebar', store.sidebar);
}

function renderEditor(): void {
    const target = store.editor;
    let content: HTMLElement | null = null;
    if (target?.kind === 'node') {
        const node = store.node(target.nodeId);
        content = node ? nodeInspector(node) : null;
    } else if (target?.kind === 'call') {
        content = callDetail(target.collectionId, target.itemId, addFromCollection);
    } else if (target?.kind === 'mock') {
        content = mockDetail(target.mockId);
    } else if (target?.kind === 'environment') {
        content = environmentDetail(target.environmentId);
    } else if (target?.kind === 'workflow') {
        content = workflowSettings();
    } else if (target?.kind === 'certificates') {
        content = certificatesDetail();
    }
    editorPanel.classList.toggle('hidden', !content);
    editorResize.classList.toggle('hidden', !content);
    if (content) {
        const scroll = editorPanel.querySelector('.editor-scroll')?.scrollTop || 0;
        const sameTarget = editorPanel.dataset.target === JSON.stringify(target);
        mount(editorPanel,
            h('div', { class: 'editor-close' }, iconButton('x', 'Close (Esc)', () => store.edit(null))),
            h('div', { class: 'editor-scroll' }, content));
        if (sameTarget) editorPanel.querySelector('.editor-scroll')!.scrollTop = scroll;
        editorPanel.dataset.target = JSON.stringify(target);
        // The panel narrows the canvas; keep the node being edited in sight.
        if (!sameTarget && target?.kind === 'node') {
            const nodeId = target.nodeId;
            requestAnimationFrame(() => canvas.reveal(nodeId));
        }
    } else {
        delete editorPanel.dataset.target;
    }
    window.dispatchEvent(new Event('resize'));
}

function renderToolbar(): void {
    const workflow = store.workflow;
    const running = workflow ? store.activeRun(workflow.id) : undefined;
    const saveLabel = { saved: 'Saved', saving: 'Saving…', error: 'Not saved' }[store.saveState];
    const environments = [{ value: '', label: 'No environment' }, ...store.environments.map(e => ({ value: e.id, label: e.name }))];

    mount(toolbar,
        workflow ? h('button', { type: 'button', class: 'workflow-title', title: 'Workflow settings', onClick: () => store.edit({ kind: 'workflow' }) },
            h('span', null, workflow.name), icon('chevronDown', 14)) : h('span', { class: 'workflow-title muted' }, 'No workflow'),
        workflow ? h('span', { class: ['save-state', `save-${store.saveState}`] }, saveLabel) : null,
        workflow?.dataSet ? h('button', { type: 'button', class: 'pill pill-button', title: 'Runs once per data-set row', onClick: () => store.edit({ kind: 'workflow' }) }, icon('database', 12), workflow.dataSet.name || 'Data set') : null,
        h('span', { class: 'spacer' }),
        recordingIndicator(),
        h('div', { class: 'env-select', title: 'Active environment' }, icon('globe', 14),
            select(environments, store.activeEnvironmentId || '', id => setActiveEnvironment(id || null))),
        h('span', { class: 'toolbar-sep' }),
        iconButton('undo', `Undo (${shortcut('Mod+Z')})`, () => store.undo()),
        iconButton('redo', `Redo (${shortcut('Mod+Shift+Z')})`, () => store.redo()),
        h('span', { class: 'toolbar-sep' }),
        running
            ? button('Stop', { icon: 'stop', variant: 'danger', onClick: () => api.stop(running.id).catch(reportError) })
            : button('Run', { icon: 'play', variant: 'primary', disabled: !workflow, title: `Run workflow (${shortcut('Mod+Enter')})`, onClick: () => runWorkflow() })
    );
    const undo = toolbar.querySelector<HTMLButtonElement>('[title^="Undo"]');
    const redo = toolbar.querySelector<HTMLButtonElement>('[title^="Redo"]');
    if (undo) undo.disabled = !store.canUndo;
    if (redo) redo.disabled = !store.canRedo;
}

function renderCanvasEmpty(): void {
    canvasEmpty.hidden = !!store.workflow;
    palette.hidden = !store.workflow;
    runPanel.el.hidden = !store.workflow;
    if (!store.workflow) {
        mount(canvasEmpty, emptyState('workflow', 'Create your first workflow',
            'Chain requests, checks and traffic interception into a scenario you can run here or from CI.',
            h('div', { class: 'row-actions' },
                button('New workflow', { icon: 'plus', variant: 'primary', onClick: createWorkflow }),
                button('Record traffic', { icon: 'record', onClick: openRecordDialog }),
                button('Import', { icon: 'upload', onClick: importWorkflow }))));
    }
}

// ── Events ──────────────────────────────────────────────────────────────────

store.on('sidebar', renderSidebar);
store.on('editor', renderEditor);
store.on('workflow', () => {
    renderToolbar();
    renderCanvasEmpty();
    if (store.editor?.kind === 'node' || store.editor?.kind === 'workflow') renderEditor();
});
// A run picked in History opens in the run panel, even when it was folded away.
store.on('showRun', () => {
    runPanel.setCollapsed(false);
    runPanel.render();
});
store.on('node', renderToolbar);
store.on('saving', renderToolbar);
store.on('environments', renderToolbar);
store.on('workflows', renderToolbar);
store.on('recording', renderToolbar);
store.on('runs', () => {
    renderToolbar();
    if (store.editor?.kind === 'node') {
        const node = store.node(store.editor.nodeId);
        if (node) refreshNodeResult(editorPanel, node);
    }
});

window.addEventListener(RUN_NODE_EVENT, event => runWorkflow((event as CustomEvent<string>).detail, true));

let openedWorkflowId: string | null = null;
store.on('workflow', () => {
    if (store.workflow?.id !== openedWorkflowId) {
        openedWorkflowId = store.workflow?.id || null;
        canvas.restoreViewport();
    }
});

api.onEvent(event => {
    if (event.type === 'run') {
        store.upsertRun(event.run);
        if (event.run.status !== 'running' && event.run.workflowId === store.workflow?.id) {
            const failed = event.run.status !== 'passed';
            toast(`Run ${event.run.status}`, failed ? 'error' : 'success');
        }
    } else if (event.type === 'mockStats') {
        store.mockStats = event.stats;
        store.emit('mocks');
    } else if (event.type === 'workspace') {
        reloadWorkspace(event.info).catch(reportError);
    } else if (event.type === 'certificates') {
        store.emit('certificates', JSON.stringify(event.certificates));
    } else if (event.type === 'monitors') {
        store.monitors = event.monitors;
        store.emit('monitors');
    } else if (event.type === 'show') {
        const workflow = store.workflows.find(w => w.id === event.workflowId);
        if (workflow && store.workflow?.id !== workflow.id) store.openWorkflow(workflow);
    } else if (event.type === 'recording') {
        store.recording = event.recording;
        store.emit('recording');
    } else if (event.type === 'inspector') {
        store.inspector = event.info;
        store.mockStats = { ...store.mockStats, inspectorRunning: event.info.running };
        store.emit('inspector');
        store.emit('mocks');
    }
});

// Profiles can change on the Profiles page while this one is in the background.
window.addEventListener('focus', () => {
    Promise.all([api.listProfiles(), api.getInspectorInfo()]).then(([profiles, inspector]) => {
        store.profiles = profiles;
        store.inspector = inspector;
        store.emit('inspector');
    }).catch(reportError);
});

function isTyping(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    return !!el?.closest?.('input, textarea, select, .cm-editor, [contenteditable="true"]');
}

window.addEventListener('keydown', event => {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key === 'Enter') {
        event.preventDefault();
        runWorkflow();
        return;
    }
    if (mod && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        setSideCollapsed(!sideCollapsed);
        return;
    }
    if (mod && event.key.toLowerCase() === 's') {
        event.preventDefault();
        store.flushSave();
        return;
    }
    if (document.querySelector('.modal-overlay') || isTyping(event.target)) return;

    if (mod && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) store.redo();
        else store.undo();
    } else if (mod && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        store.redo();
    } else if (mod && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        store.select(store.workflow?.nodes.map(n => n.id) || []);
    } else if (mod && event.key.toLowerCase() === 'c') {
        clipboard = store.selectedNodeIds.map(id => store.node(id)!).filter(Boolean);
    } else if (mod && event.key.toLowerCase() === 'v') {
        canvas.duplicate(clipboard, 60);
    } else if (mod && event.key.toLowerCase() === 'd') {
        event.preventDefault();
        canvas.duplicate(store.selectedNodeIds.map(id => store.node(id)!).filter(Boolean));
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        canvas.deleteSelection();
    } else if (event.key === 'Escape') {
        if (store.editor) store.edit(null);
        else store.select([]);
    } else if (event.key.toLowerCase() === 'f' && !mod) {
        canvas.fit();
    }
});

window.addEventListener('beforeunload', () => store.flushSave());

// ── Start ───────────────────────────────────────────────────────────────────

/**
 * Reads everything the workspace holds again, after a switch to another folder or a change
 * on disk. The open workflow follows its file unless it has edits waiting to be saved.
 */
async function reloadWorkspace(info: WorkspaceInfo): Promise<void> {
    const [workflows, collections, environments, activeEnvironmentId, mocks] = await Promise.all([
        api.listWorkflows(), api.listCollections(), api.listEnvironments(), api.getActiveEnvironment(), api.listMocks()
    ]);
    const switched = info.folder !== store.workspace.folder;
    Object.assign(store, { workspace: info, workflows, collections, environments, activeEnvironmentId, mocks });
    store.emit('workspace');
    store.emit('workflows');
    store.emit('collections');
    store.emit('environments');
    store.emit('mocks');

    const open = store.workflow;
    const fresh = open && workflows.find(w => w.id === open.id);
    if (!open || !fresh) {
        if (open && !switched) toast(`“${open.name}” was removed from the workspace folder`, 'info');
        store.openWorkflow(workflows[0] || null);
    } else if (store.saveState !== 'saving' && JSON.stringify({ ...fresh, updatedAt: 0, createdAt: 0 }) !== JSON.stringify({ ...open, updatedAt: 0, createdAt: 0 })) {
        store.replaceWorkflow(fresh);
        if (!switched) toast(`Reloaded “${fresh.name}”: its file changed`, 'info');
    }
}

async function init(): Promise<void> {
    const [workflows, collections, environments, activeEnvironmentId, mocks, mockStats, runs, profiles, tabs, inspector, workspace, monitors] = await Promise.all([
        api.listWorkflows(),
        api.listCollections(),
        api.listEnvironments(),
        api.getActiveEnvironment(),
        api.listMocks(),
        api.getMockStats(),
        api.listRuns(),
        api.listProfiles(),
        api.listTabs(),
        api.getInspectorInfo(),
        api.getWorkspace(),
        api.listMonitors()
    ]);
    Object.assign(store, { workflows, collections, environments, activeEnvironmentId, mocks, mockStats, runs, profiles, tabs, inspector, workspace, monitors });
    store.sidebar = (localStorage.getItem('scheduler.sidebar') as SidebarView) || 'workflows';

    setSideCollapsed(sideCollapsed);
    renderEditor();
    // A notification of a monitor opens the page on its workflow.
    const lastId = new URLSearchParams(location.search).get('workflow') || localStorage.getItem('scheduler.workflow');
    store.openWorkflow(workflows.find(w => w.id === lastId) || workflows[0] || null);
    await loadRecording();
}

init().catch(reportError);
