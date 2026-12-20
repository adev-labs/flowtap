import * as fs from 'fs';
import * as path from 'path';
import { ClientCertificate, Collection, Environment, MockRule, Monitor, RunRecord, Workflow, WorkspaceInfo } from '../../shared/scheduler';
import { newMock, withDefaults } from '../../shared/scheduler-defaults';
import SecureStore from '../utils/secure-store';
import { normalizeWorkflow } from './normalize';
import { checkFolder, collectionWithDefaults, FolderBackend, LocalValues, WorkspaceBackend } from './workspace';

const MAX_RUNS = 100;
/** Older runs are dropped once the history holds this many characters of JSON. */
const MAX_HISTORY_CHARS = 64 * 1024 * 1024;

interface SchedulerData extends Record<string, unknown> {
    workflows: Workflow[];
    collections: Collection[];
    environments: Environment[];
    activeEnvironmentId: string | null;
    mocks: MockRule[];
    clientCertificates: ClientCertificate[];
    /** The workspace folder in use, or none for this computer's encrypted storage. */
    workspaceFolder: string | null;
    /** Kept on this computer even with a workspace folder, so pulling a folder starts no runs. */
    monitors: Monitor[];
}

interface HistoryData extends Record<string, unknown> {
    runs: RunRecord[];
}

/** The encrypted store on this computer, used when no workspace folder is chosen. */
class LocalBackend implements WorkspaceBackend {
    constructor(private data: SecureStore<SchedulerData>) {}

    listWorkflows(): Workflow[] {
        return (this.data.get('workflows') || []).map(workflow => ({ ...normalizeWorkflow(workflow), createdAt: workflow.createdAt, updatedAt: workflow.updatedAt }));
    }

    saveWorkflow(workflow: Workflow): Workflow {
        const workflows = this.listWorkflows();
        const index = workflows.findIndex(w => w.id === workflow.id);
        const saved = { ...workflow, createdAt: index >= 0 ? workflows[index].createdAt : workflow.createdAt, updatedAt: Date.now() };
        if (index >= 0) workflows[index] = saved;
        else workflows.push(saved);
        this.data.set('workflows', workflows);
        return saved;
    }

    deleteWorkflow(id: string): void {
        this.data.set('workflows', this.listWorkflows().filter(w => w.id !== id));
    }

    listCollections(): Collection[] {
        return (this.data.get('collections') || []).map(collectionWithDefaults);
    }

    saveCollection(collection: Collection): Collection {
        this.data.set('collections', upsert(this.listCollections(), collection));
        return collection;
    }

    deleteCollection(id: string): void {
        this.data.set('collections', this.listCollections().filter(c => c.id !== id));
    }

    listEnvironments(): Environment[] {
        return this.data.get('environments') || [];
    }

    saveEnvironment(environment: Environment): Environment {
        this.data.set('environments', upsert(this.listEnvironments(), environment));
        return environment;
    }

    deleteEnvironment(id: string): void {
        this.data.set('environments', this.listEnvironments().filter(e => e.id !== id));
    }

    listMocks(): MockRule[] {
        return this.data.get('mocks') || [];
    }

    saveMocks(mocks: MockRule[]): void {
        this.data.set('mocks', mocks);
    }

    close(): void {
        // Nothing to release.
    }
}

function upsert<T extends { id: string }>(items: T[], item: T): T[] {
    const index = items.findIndex(existing => existing.id === item.id);
    if (index >= 0) items[index] = item;
    else items.push(item);
    return items;
}

/**
 * Persists everything the scheduler page edits. Workflows, collections, environments and
 * mocks live in the workspace: this computer's encrypted store, or a folder of JSON files.
 * The rest (active environment, certificates, run history) is always encrypted locally.
 */
export default class SchedulerStores {
    private data = new SecureStore<SchedulerData>('scheduler.json');
    private history = new SecureStore<HistoryData>('run-history.json');
    private localValues = new SecureStore<{ values: Record<string, string> }>('workspace-values.json');
    private backend: WorkspaceBackend;
    private missingFolder: string | null = null;
    /** Called when the workspace folder changed on disk, for example after a git pull. */
    onWorkspaceChange: () => void = () => undefined;

    /** A folder given here (the command line's --workspace) is used without being remembered. */
    constructor(private folderOverride?: string) {
        const folder = folderOverride ? path.resolve(folderOverride) : this.data.get('workspaceFolder') || null;
        this.backend = new LocalBackend(this.data);
        if (folder) {
            if (fs.existsSync(folder)) this.backend = this.folderBackend(folder);
            else if (folderOverride) throw new Error(`The workspace folder ${folder} does not exist`);
            else this.missingFolder = folder;
        }
    }

    // ── Workspace ───────────────────────────────────────────────────────────

    workspaceInfo(): WorkspaceInfo {
        const folder = this.backend instanceof FolderBackend ? this.backend.root : null;
        return { folder, missingFolder: this.missingFolder };
    }

    /** Switches to a folder; with copyCurrent, what the current workspace holds is written into it first. */
    openWorkspaceFolder(folder: string, copyCurrent: boolean): WorkspaceInfo {
        const resolved = path.resolve(folder);
        checkFolder(resolved);
        const source = this.backend;
        const target = this.folderBackend(resolved);
        if (copyCurrent) {
            for (const workflow of source.listWorkflows()) target.saveWorkflow(workflow);
            for (const collection of source.listCollections()) target.saveCollection(collection);
            for (const environment of source.listEnvironments()) target.saveEnvironment(environment);
            if (source.listMocks().length) target.saveMocks([...source.listMocks(), ...target.listMocks().filter(m => !source.listMocks().some(s => s.id === m.id))]);
        }
        this.switchTo(target, resolved);
        return this.workspaceInfo();
    }

    /** Back to this computer's encrypted store; the folder is left as it is. */
    useLocalWorkspace(): WorkspaceInfo {
        this.switchTo(new LocalBackend(this.data), null);
        return this.workspaceInfo();
    }

    close(): void {
        this.backend.close();
    }

    private switchTo(backend: WorkspaceBackend, folder: string | null): void {
        this.backend.close();
        this.backend = backend;
        this.missingFolder = null;
        if (!this.folderOverride) this.data.set('workspaceFolder', folder);
    }

    private folderBackend(folder: string): FolderBackend {
        const values: LocalValues = {
            get: key => this.localValues.get('values')?.[key],
            set: (key, value) => {
                const all = { ...(this.localValues.get('values') || {}) };
                if (value === undefined || value === '') {
                    if (!(key in all)) return;
                    delete all[key];
                } else {
                    if (all[key] === value) return;
                    all[key] = value;
                }
                this.localValues.set('values', all);
            }
        };
        return new FolderBackend(folder, values, () => this.onWorkspaceChange());
    }

    // ── Workflows ───────────────────────────────────────────────────────────

    /** Stored workflows, with fields added since they were saved filled in. */
    listWorkflows(): Workflow[] {
        return this.backend.listWorkflows();
    }

    getWorkflow(id: string): Workflow | undefined {
        return this.listWorkflows().find(w => w.id === id);
    }

    saveWorkflow(input: Workflow): Workflow {
        return this.backend.saveWorkflow(normalizeWorkflow(input));
    }

    deleteWorkflow(id: string): void {
        this.backend.deleteWorkflow(id);
        this.deleteRuns(id);
    }

    // ── Collections ─────────────────────────────────────────────────────────

    listCollections(): Collection[] {
        return this.backend.listCollections();
    }

    saveCollection(collection: Collection): Collection {
        if (!collection?.id || !Array.isArray(collection.items)) throw new Error('Invalid collection');
        return this.backend.saveCollection(collection);
    }

    deleteCollection(id: string): void {
        this.backend.deleteCollection(id);
    }

    // ── Environments ────────────────────────────────────────────────────────

    listEnvironments(): Environment[] {
        return this.backend.listEnvironments();
    }

    getEnvironment(id: string | null | undefined): Environment | null {
        return id ? this.listEnvironments().find(e => e.id === id) || null : null;
    }

    saveEnvironment(environment: Environment): Environment {
        if (!environment?.id || !Array.isArray(environment.variables)) throw new Error('Invalid environment');
        return this.backend.saveEnvironment(environment);
    }

    deleteEnvironment(id: string): void {
        this.backend.deleteEnvironment(id);
        if (this.getActiveEnvironmentId() === id) this.setActiveEnvironmentId(null);
    }

    getActiveEnvironmentId(): string | null {
        const id = this.data.get('activeEnvironmentId') ?? null;
        return id && this.getEnvironment(id) ? id : null;
    }

    setActiveEnvironmentId(id: string | null): void {
        this.data.set('activeEnvironmentId', id && this.getEnvironment(id) ? id : null);
    }

    // ── Monitors ────────────────────────────────────────────────────────────

    listMonitors(): Monitor[] {
        return this.data.get('monitors') || [];
    }

    saveMonitors(monitors: Monitor[]): void {
        this.data.set('monitors', monitors);
    }

    // ── Mocks ───────────────────────────────────────────────────────────────

    listMocks(): MockRule[] {
        return this.backend.listMocks();
    }

    saveMocks(mocks: MockRule[]): MockRule[] {
        if (!Array.isArray(mocks)) throw new Error('Invalid mocks');
        const normalized = mocks.map(mock => {
            const base = newMock();
            const behavior = withDefaults('intercept', mock as never);
            return {
                ...base,
                match: behavior.match,
                mock: behavior.mock,
                request: behavior.request,
                response: behavior.response,
                delayMs: behavior.delayMs,
                action: mock.action === 'observe' ? 'mock' : mock.action,
                id: String(mock.id || base.id),
                name: String(mock.name || 'Mock'),
                enabled: mock.enabled !== false
            } as MockRule;
        });
        this.backend.saveMocks(normalized);
        return normalized;
    }

    // ── Client certificates ─────────────────────────────────────────────────

    listClientCertificates(): ClientCertificate[] {
        return this.data.get('clientCertificates') || [];
    }

    saveClientCertificates(certificates: ClientCertificate[]): ClientCertificate[] {
        if (!Array.isArray(certificates)) throw new Error('Invalid certificates');
        const text = (value: unknown) => (typeof value === 'string' ? value : '');
        const normalized = certificates.map(c => ({
            id: text(c.id) || globalThis.crypto.randomUUID(),
            enabled: c.enabled !== false,
            host: text(c.host).trim(),
            certPath: text(c.certPath),
            keyPath: text(c.keyPath),
            pfxPath: text(c.pfxPath),
            passphrase: text(c.passphrase),
            caPath: text(c.caPath)
        }));
        this.data.set('clientCertificates', normalized);
        return normalized;
    }

    // ── Run history ─────────────────────────────────────────────────────────

    listRuns(workflowId?: string): RunRecord[] {
        const runs = this.history.get('runs') || [];
        return workflowId ? runs.filter(r => r.workflowId === workflowId) : runs;
    }

    getRun(id: string): RunRecord | undefined {
        return this.listRuns().find(r => r.id === id);
    }

    addRun(run: RunRecord): void {
        const runs = [run, ...this.listRuns().filter(r => r.id !== run.id)].slice(0, MAX_RUNS);
        // Keep the newest run whatever its size, then as many older ones as fit.
        let total = 0;
        const kept = runs.filter((record, index) => {
            total += this.recordSize(record);
            return index === 0 || total <= MAX_HISTORY_CHARS;
        });
        this.history.set('runs', kept);
    }

    private sizes = new WeakMap<RunRecord, number>();

    /** A stored record never changes, so its size is measured once. */
    private recordSize(record: RunRecord): number {
        let size = this.sizes.get(record);
        if (size === undefined) {
            size = JSON.stringify(record).length;
            this.sizes.set(record, size);
        }
        return size;
    }

    deleteRuns(workflowId?: string): void {
        this.history.set('runs', workflowId ? this.listRuns().filter(r => r.workflowId !== workflowId) : []);
    }
}
