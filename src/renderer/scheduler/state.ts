import {
    Collection,
    CollectionItem,
    CollectionCall,
    DataSet,
    Environment,
    InspectorInfo,
    MockRule,
    MockStats,
    MonitorStatus,
    RecordingState,
    RunRecord,
    SchedulerApi,
    SchedulerEvent,
    Workflow,
    WorkflowLink,
    WorkflowNode,
    WorkspaceInfo
} from '../../shared/scheduler';
import { stepKey } from '../../shared/scheduler-defaults';
import { parseDataSet } from '../../shared/data-set';
import { STEP_FIELDS } from './script-help';
import { debounce } from '../components/dom';
import { reportError } from '../components/ui';

export interface ScopeNames {
    vars: string[];
    env: string[];
    row: string[];
    steps: string[];
}

let columnsCache: { content: string; columns: string[] } | null = null;

function dataSetColumns(dataSet: DataSet): string[] {
    if (columnsCache?.content !== dataSet.content) {
        let columns: string[] = [];
        try {
            const rows = parseDataSet(dataSet);
            columns = rows.length && rows[0] && typeof rows[0] === 'object' ? Object.keys(rows[0]) : [];
        } catch {
            // An invalid data set offers no columns until it is fixed.
        }
        columnsCache = { content: dataSet.content, columns };
    }
    return columnsCache.columns;
}

declare global {
    interface Window {
        schedulerAPI: SchedulerApi & { onEvent(callback: (event: SchedulerEvent) => void): () => void };
    }
}

export const api = window.schedulerAPI;

export type EditorTarget =
    | { kind: 'node'; nodeId: string }
    | { kind: 'call'; collectionId: string; itemId: string }
    | { kind: 'mock'; mockId: string }
    | { kind: 'environment'; environmentId: string }
    | { kind: 'workflow' }
    | { kind: 'certificates' }
    | null;

export type SidebarView = 'workflows' | 'collections' | 'mocks' | 'environments' | 'history';

type Topic = 'workflows' | 'workflow' | 'node' | 'selection' | 'editor' | 'collections' | 'environments' | 'mocks' | 'runs' | 'saving' | 'sidebar' | 'context' | 'inspector' | 'certificates' | 'workspace' | 'recording' | 'monitors' | 'showRun';
type Listener = (detail?: string) => void;

const MAX_UNDO = 100;
const COALESCE_MS = 800;

class Store {
    workflows: Workflow[] = [];
    workflow: Workflow | null = null;
    collections: Collection[] = [];
    environments: Environment[] = [];
    activeEnvironmentId: string | null = null;
    mocks: MockRule[] = [];
    mockStats: MockStats = { hits: {}, inspectorRunning: false };
    workspace: WorkspaceInfo = { folder: null, missingFolder: null };
    inspector: InspectorInfo | null = null;
    /** The recording of inspector traffic in progress, if any. */
    recording: RecordingState | null = null;
    monitors: MonitorStatus[] = [];
    runs: RunRecord[] = [];
    /** The run shown in the results panel. */
    shownRunId: string | null = null;
    profiles: Awaited<ReturnType<SchedulerApi['listProfiles']>> = [];
    tabs: Awaited<ReturnType<SchedulerApi['listTabs']>> = [];

    selectedNodeIds: string[] = [];
    selectedLinkId: string | null = null;
    editor: EditorTarget = null;
    sidebar: SidebarView = 'workflows';
    saveState: 'saved' | 'saving' | 'error' = 'saved';

    private listeners = new Map<Topic, Set<Listener>>();
    private undoStack: string[] = [];
    private redoStack: string[] = [];
    private lastUndoKey: string | null = null;
    private lastUndoAt = 0;

    on(topic: Topic, listener: Listener): () => void {
        if (!this.listeners.has(topic)) this.listeners.set(topic, new Set());
        this.listeners.get(topic)!.add(listener);
        return () => this.listeners.get(topic)!.delete(listener);
    }

    emit(topic: Topic, detail?: string): void {
        this.listeners.get(topic)?.forEach(listener => listener(detail));
    }

    // ── Workflow editing ────────────────────────────────────────────────────

    node(id: string): WorkflowNode | undefined {
        return this.workflow?.nodes.find(n => n.id === id);
    }

    /**
     * Changes the open workflow and saves it shortly after.
     * Changes with the same coalesce key inside a short window share one undo step,
     * so typing in a field does not create an undo step per keystroke.
     */
    change(mutate: (workflow: Workflow) => void, options: { coalesceKey?: string; nodeId?: string } = {}): void {
        const workflow = this.workflow;
        if (!workflow) return;
        const now = Date.now();
        const coalesce = options.coalesceKey && options.coalesceKey === this.lastUndoKey && now - this.lastUndoAt < COALESCE_MS;
        if (!coalesce) {
            this.undoStack.push(JSON.stringify({ nodes: workflow.nodes, links: workflow.links }));
            if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
            this.redoStack = [];
        }
        this.lastUndoKey = options.coalesceKey || null;
        this.lastUndoAt = now;
        mutate(workflow);
        this.saveWorkflow();
        if (options.nodeId) this.emit('node', options.nodeId);
        else this.emit('workflow');
    }

    /** Changes a node's settings; the canvas only redraws that node. */
    changeNode(nodeId: string, mutate: (node: WorkflowNode) => void, coalesceKey?: string): void {
        this.change(workflow => {
            const node = workflow.nodes.find(n => n.id === nodeId);
            if (node) mutate(node);
        }, { coalesceKey: coalesceKey ? `${nodeId}:${coalesceKey}` : undefined, nodeId });
    }

    get canUndo(): boolean {
        return this.undoStack.length > 0;
    }

    get canRedo(): boolean {
        return this.redoStack.length > 0;
    }

    undo(): void {
        this.restore(this.undoStack, this.redoStack);
    }

    redo(): void {
        this.restore(this.redoStack, this.undoStack);
    }

    private restore(from: string[], to: string[]): void {
        const workflow = this.workflow;
        const snapshot = from.pop();
        if (!workflow || !snapshot) return;
        to.push(JSON.stringify({ nodes: workflow.nodes, links: workflow.links }));
        const { nodes, links } = JSON.parse(snapshot) as { nodes: WorkflowNode[]; links: WorkflowLink[] };
        workflow.nodes = nodes;
        workflow.links = links;
        this.lastUndoKey = null;
        this.selectedNodeIds = this.selectedNodeIds.filter(id => nodes.some(n => n.id === id));
        if (this.editor?.kind === 'node' && !this.node(this.editor.nodeId)) this.editor = null;
        this.saveWorkflow();
        this.emit('workflow');
        this.emit('selection');
        this.emit('editor');
    }

    private persistWorkflow = debounce(async (workflow: Workflow) => {
        try {
            const saved = await api.saveWorkflow(workflow);
            const index = this.workflows.findIndex(w => w.id === saved.id);
            if (index >= 0) this.workflows[index] = saved;
            if (this.workflow?.id === saved.id) this.workflow.updatedAt = saved.updatedAt;
            this.setSaveState('saved');
            this.emit('workflows');
        } catch (err) {
            this.setSaveState('error');
            reportError(err);
        }
    }, 600);

    saveWorkflow(): void {
        if (!this.workflow) return;
        this.setSaveState('saving');
        this.persistWorkflow(this.workflow);
    }

    flushSave(): void {
        this.persistWorkflow.flush();
    }

    private setSaveState(state: Store['saveState']): void {
        this.saveState = state;
        this.emit('saving');
    }

    openWorkflow(workflow: Workflow | null): void {
        this.flushSave();
        this.workflow = workflow ? JSON.parse(JSON.stringify(workflow)) : null;
        this.undoStack = [];
        this.redoStack = [];
        this.selectedNodeIds = [];
        this.selectedLinkId = null;
        this.editor = null;
        this.shownRunId = this.runs.find(r => r.workflowId === workflow?.id)?.id || null;
        if (workflow) localStorage.setItem('scheduler.workflow', workflow.id);
        this.emit('workflow');
        this.emit('selection');
        this.emit('editor');
        this.emit('runs');
    }

    /** Shows a newer version of the open workflow, such as its file after a git pull, keeping what is still there selected. */
    replaceWorkflow(workflow: Workflow): void {
        this.workflow = JSON.parse(JSON.stringify(workflow));
        this.undoStack = [];
        this.redoStack = [];
        this.selectedNodeIds = this.selectedNodeIds.filter(id => workflow.nodes.some(n => n.id === id));
        if (this.selectedLinkId && !workflow.links.some(l => l.id === this.selectedLinkId)) this.selectedLinkId = null;
        if (this.editor?.kind === 'node' && !workflow.nodes.some(n => n.id === (this.editor as { nodeId: string }).nodeId)) this.editor = null;
        this.emit('workflow');
        this.emit('selection');
        this.emit('editor');
    }

    // ── Selection and editor ────────────────────────────────────────────────

    select(nodeIds: string[], linkId: string | null = null): void {
        this.selectedNodeIds = nodeIds;
        this.selectedLinkId = linkId;
        if (nodeIds.length === 1) this.edit({ kind: 'node', nodeId: nodeIds[0] });
        else if (this.editor?.kind === 'node') this.edit(null);
        this.emit('selection');
    }

    edit(target: EditorTarget): void {
        this.editor = target;
        this.emit('editor');
    }

    showSidebar(view: SidebarView): void {
        this.sidebar = view;
        this.emit('sidebar');
    }

    // ── Collections, environments, mocks ────────────────────────────────────

    private persistCollection = debounce(async (collection: Collection) => {
        try {
            await api.saveCollection(collection);
        } catch (err) {
            reportError(err);
        }
    }, 500);

    changeCollection(collectionId: string, mutate: (collection: Collection) => void): void {
        const collection = this.collections.find(c => c.id === collectionId);
        if (!collection) return;
        mutate(collection);
        this.persistCollection(collection);
        this.emit('collections');
    }

    /** A request, WebSocket or gRPC call of a collection. */
    findCall(collectionId: string, itemId: string): CollectionCall | undefined {
        const collection = this.collections.find(c => c.id === collectionId);
        const item = collection ? findItem(collection.items, itemId) : undefined;
        return item && item.kind !== 'folder' ? item : undefined;
    }

    private persistEnvironment = debounce(async (environment: Environment) => {
        try {
            await api.saveEnvironment(environment);
        } catch (err) {
            reportError(err);
        }
    }, 500);

    changeEnvironment(environmentId: string, mutate: (environment: Environment) => void): void {
        const environment = this.environments.find(e => e.id === environmentId);
        if (!environment) return;
        mutate(environment);
        this.persistEnvironment(environment);
        this.emit('environments');
    }

    private persistMocks = debounce(async () => {
        try {
            await api.saveMocks(this.mocks);
            this.mockStats = await api.getMockStats();
            this.emit('mocks');
        } catch (err) {
            reportError(err);
        }
    }, 400);

    changeMocks(mutate: (mocks: MockRule[]) => void): void {
        mutate(this.mocks);
        this.persistMocks();
        this.emit('mocks');
    }

    get activeEnvironment(): Environment | null {
        return this.environments.find(e => e.id === this.activeEnvironmentId) || null;
    }

    // ── Runs ────────────────────────────────────────────────────────────────

    upsertRun(run: RunRecord): void {
        const index = this.runs.findIndex(r => r.id === run.id);
        if (index >= 0) this.runs[index] = run;
        else this.runs.unshift(run);
        this.emit('runs', run.id);
    }

    activeRun(workflowId?: string): RunRecord | undefined {
        return this.runs.find(r => r.status === 'running' && (!workflowId || r.workflowId === workflowId));
    }

    /** Everything a template or script can name, grouped as in the run scope. */
    scopeNames(): ScopeNames {
        const vars = new Set<string>();
        const steps = new Set<string>();
        this.workflow?.variables.forEach(v => v.key && vars.add(v.key));
        for (const node of this.workflow?.nodes || []) {
            if (node.type === 'request' || node.type === 'intercept') {
                steps.add(stepKey(node.name));
                node.data.extract.forEach(e => e.variable && vars.add(e.variable));
            }
            if (node.type === 'variables') node.data.assignments.forEach(a => a.key && vars.add(a.key));
        }
        const env = (this.activeEnvironment?.variables || []).map(v => v.key).filter(Boolean);
        const dataSet = this.workflow?.dataSet;
        const row = dataSet ? dataSetColumns(dataSet) : [];
        return { vars: [...vars], env, row, steps: [...steps] };
    }

    /** Names a template can reference, as paths: variables, environment keys, columns and step fields. */
    variableNames(): string[] {
        const scope = this.scopeNames();
        const names = new Set<string>([...scope.vars, ...scope.env, 'prev', 'iteration']);
        scope.env.forEach(key => names.add(`env.${key}`));
        scope.row.forEach(column => names.add(`row.${column}`));
        scope.steps.forEach(key => STEP_FIELDS.forEach(field => names.add(`steps.${key}.${field.name}`)));
        STEP_FIELDS.forEach(field => names.add(`prev.${field.name}`));
        return Array.from(names);
    }
}

export function findItem(items: CollectionItem[], id: string): CollectionItem | undefined {
    for (const item of items) {
        if (item.id === id) return item;
        if (item.kind === 'folder') {
            const found = findItem(item.items, id);
            if (found) return found;
        }
    }
    return undefined;
}

export function removeItem(items: CollectionItem[], id: string): CollectionItem[] {
    return items
        .filter(item => item.id !== id)
        .map(item => (item.kind === 'folder' ? { ...item, items: removeItem(item.items, id) } : item));
}

export const store = new Store();
