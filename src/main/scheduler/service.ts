import { BrowserWindow, dialog, shell } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import { interpolate } from '../../shared/expression';
import { Logger, errorMessage } from '../../shared/logger';
import { createId, newWorkflow, withAuthDefaults } from '../../shared/scheduler-defaults';
import { runAssertions, parseJsonBody } from '../../shared/checks';
import {
    Collection, CollectionRequest,
    Environment,
    ImportFormat,
    ImportResult,
    InspectorInfo,
    InternalPage,
    ClientCertificate,
    GrpcServiceInfo,
    GrpcSource,
    OAuth2Auth,
    OAuthStatus,
    MockRule,
    Monitor,
    MonitorStatus,
    RecordingOptions,
    RecordingResult,
    RecordingState,
    MockStats,
    ReportFormat,
    RunOptions,
    RunRecord,
    SchedulerApi,
    SchedulerEvent,
    SendCallOptions,
    SendRequestOptions,
    SendRequestResult,
    SessionNodeData,
    Workflow,
    WorkflowNode,
    WorkspaceFolder,
    WorkspaceInfo
} from '../../shared/scheduler';
import type { Profile, Tab } from '../../shared/types';
import type MitmproxyManager from '../managers/mitmproxy-manager';
import WorkflowRun, { Connection, RunHost } from './engine';
import { sendEventStream, streamCheck } from './event-stream';
import { tlsFor, useClientCertificates } from './node-http';
import { describe as describeGrpc, loadDefinition, normalizeGrpcSource } from './grpc-client';
import { clearUploadPaths, collectionRequests, importCollection, UPLOADS_CLEARED } from './importers';
import { InterceptEvent, toAddonRule } from './addon-rules';
import InspectorRules from './inspector-rules';
import { MonitorScheduler } from './monitors';
import { normalizeWorkflow } from './normalize';
import { isApiCall, recordedWorkflow } from './recording';
import { OAuthDeps, OAuthTokens, resolveOAuth, StoredToken } from './oauth';
import { toHtml, toJUnit } from './reports';
import { maskSecrets, PreparedRequest, prepareRequest, requestRecord, signRequest, toCurl } from './request-builder';
import SecureStore from '../utils/secure-store';
import ScriptSandbox from './script-sandbox';
import SchedulerStores from './stores';
import { checkFolder } from './workspace';

const UPDATE_THROTTLE_MS = 100;
const MAX_UPDATE_THROTTLE_MS = 1_000;

/** Long runs send fewer updates: each one carries the whole record. */
function updateDelay(record: RunRecord): number {
    return Math.min(MAX_UPDATE_THROTTLE_MS, UPDATE_THROTTLE_MS + record.steps.length);
}

/** What the scheduler needs from the application around it. */
export interface SchedulerHost {
    /** Where requests of a Session node go: a profile's or a tab's session. */
    connect(source: SessionNodeData): Promise<Connection>;
    listProfiles(): Profile[];
    listTabs(): Tab[];
    /** Starts the traffic inspector if needed; resolves to false when it cannot run. */
    ensureInspector(): Promise<boolean>;
    isInspectorRunning(): boolean;
    openInspector(): Promise<void>;
    inspectorInfo(): Omit<InspectorInfo, 'enabledMocks' | 'interceptingRuns'>;
    stopInspector(): void;
    /** Calls listener whenever the inspector starts or stops. */
    onInspectorChange(listener: () => void): void;
    showCertificate(): Promise<void>;
    openPage(page: InternalPage): Promise<void>;
    /** Opens an OAuth 2.0 sign-in page; resolves to the redirect URL. Missing without a window to show it in. */
    authorize?(url: string, redirectUri: string): Promise<string>;
    broadcast(event: SchedulerEvent): void;
    /** The window file dialogs belong to. */
    dialogParent(): BrowserWindow | null;
    /** A workspace folder to use instead of the remembered one, as the command line's --workspace. */
    workspaceFolder?: string;
    /** Shows a system notification; clicking it shows the run. Missing where nothing can be shown. */
    notify?(title: string, body: string, run: RunRecord): void;
}

/** Inspector state for the scheduler page, from the running proxy and the profiles routed through it. */
export function describeInspector(mitm: MitmproxyManager, profiles: Profile[], routedTabs: string[] = [], capturedApps: string[] = []): Omit<InspectorInfo, 'enabledMocks' | 'interceptingRuns'> {
    const port = mitm.getProxyPort();
    return {
        running: port !== null,
        proxyAddress: port === null ? null : `127.0.0.1:${port}`,
        networkAddresses: port !== null && mitm.isLanAccessEnabled()
            ? Object.values(os.networkInterfaces()).flat()
                .filter(address => address && address.family === 'IPv4' && !address.internal)
                .map(address => `${address!.address}:${port}`)
            : [],
        preferredPort: mitm.getPreferredProxyPort(),
        routedProfiles: profiles.filter(p => p.intercept).map(p => p.name),
        routedTabs,
        capturedApps,
        certificatePath: mitm.getCaCertPath(),
        certificateReady: fs.existsSync(mitm.getCaCertPath())
    };
}

function environmentValues(environment: Environment | null): { values: Record<string, string>; secrets: string[] } {
    const values: Record<string, string> = {};
    const secrets: string[] = [];
    for (const variable of environment?.variables || []) {
        if (!variable.enabled || !variable.key.trim()) continue;
        values[variable.key.trim()] = variable.value;
        if (variable.secret && variable.value) secrets.push(variable.value);
    }
    return { values, secrets };
}

/** OAuth tokens a user signed in for, kept encrypted across restarts. */
function tokenStore() {
    const store = new SecureStore<{ tokens: Record<string, StoredToken> }>('oauth-tokens.json');
    return {
        load: () => store.get('tokens') || {},
        save: (tokens: Record<string, StoredToken>) => store.set('tokens', tokens)
    };
}

/** The most exchanges one recording keeps; a workflow longer than this is no longer readable. */
const MAX_RECORDED = 300;

/** Local date and time, such as 2026-01-31 14:05. */
function localTime(timestamp: number): string {
    const date = new Date(timestamp);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function safeFileName(name: string): string {
    return name.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || 'export';
}

/** The Session settings that send a request from a collection: a profile, or one tab of it. */
function sendSession(options: { profileId: string; tabId?: string }): SessionNodeData {
    return options.tabId
        ? { source: 'tab', profileId: options.profileId, tabId: options.tabId }
        : { source: 'profile', profileId: options.profileId, tabId: '' };
}

/** Implements the scheduler API: storage, runs, single requests, mocks and import/export. */
export default class SchedulerService implements SchedulerApi {
    readonly stores: SchedulerStores;
    readonly rules = new InspectorRules();
    private readonly tokens = new OAuthTokens(tokenStore());
    private scripts = new ScriptSandbox();
    private runs = new Map<string, WorkflowRun>();
    private pendingUpdates = new Map<string, NodeJS.Timeout>();
    private recording: { ruleId: string; state: RecordingState; events: InterceptEvent[]; announce: NodeJS.Timeout | null } | null = null;
    private readonly monitors: MonitorScheduler;

    constructor(private host: SchedulerHost) {
        this.stores = new SchedulerStores(host.workspaceFolder);
        this.stores.onWorkspaceChange = () => this.workspaceChanged();
        this.rules.on('hits', () => this.host.broadcast({ type: 'mockStats', stats: this.mockStats() }));
        this.rules.on('event', (event: InterceptEvent) => this.recorded(event));
        this.applyMocks().catch(err => Logger.error(`[Scheduler] Cannot apply mocks: ${errorMessage(err)}`));
        this.host.onInspectorChange(() => this.announceInspector());
        useClientCertificates(() => this.stores.listClientCertificates());
        this.monitors = new MonitorScheduler({
            now: () => Date.now(),
            setTimer: (callback, ms) => setTimeout(callback, ms),
            clearTimer: timer => clearTimeout(timer as NodeJS.Timeout),
            load: () => this.stores.listMonitors(),
            save: monitors => this.stores.saveMonitors(monitors),
            workflowExists: id => !!this.stores.getWorkflow(id),
            workflowName: id => this.stores.getWorkflow(id)?.name || 'Workflow',
            isRunning: id => Array.from(this.runs.values()).some(run => run.record.workflowId === id && run.record.status === 'running'),
            run: monitor => this.start(monitor.workflowId, { environmentId: monitor.environmentId }).then(started => started.finished),
            notify: (title, body, run) => this.host.notify?.(title, body, run),
            changed: monitors => this.host.broadcast({ type: 'monitors', monitors })
        });
    }

    /** Starts running monitored workflows on their schedules; the app does, the command line does not. */
    startMonitors(): void {
        this.monitors.start();
    }

    // ── Workflows ───────────────────────────────────────────────────────────

    async listWorkflows(): Promise<Workflow[]> {
        return this.stores.listWorkflows();
    }

    async saveWorkflow(workflow: Workflow): Promise<Workflow> {
        return this.stores.saveWorkflow(workflow);
    }

    async deleteWorkflow(id: string): Promise<void> {
        for (const run of this.runs.values()) {
            if (run.record.workflowId === id) run.stop();
        }
        this.stores.deleteWorkflow(id);
        if (this.stores.listMonitors().some(m => m.workflowId === id)) this.monitors.remove(id);
    }

    async exportWorkflow(id: string): Promise<boolean> {
        const workflow = this.stores.getWorkflow(id);
        if (!workflow) throw new Error('Workflow not found');
        return this.saveFile(`${safeFileName(workflow.name)}.workflow.json`, JSON.stringify({ kind: 'flowtap-workflow', workflow }, null, 2), 'Workflow', ['json']);
    }

    async importWorkflow(): Promise<Workflow | null> {
        const text = await this.openFile('Import workflow', ['json']);
        if (text === null) return null;
        let raw: { kind?: string; workflow?: unknown };
        try {
            raw = JSON.parse(text);
        } catch {
            throw new Error('The file is not valid JSON');
        }
        const workflow = normalizeWorkflow(raw.kind === 'flowtap-workflow' ? raw.workflow : raw);
        workflow.id = globalThis.crypto.randomUUID();
        clearUploadPaths(workflow.nodes.flatMap(node => node.type === 'request' ? [node.data.request] : []));
        if (this.stores.listWorkflows().some(w => w.name === workflow.name)) workflow.name = `${workflow.name} (imported)`;
        return this.stores.saveWorkflow(workflow);
    }

    // ── Collections ─────────────────────────────────────────────────────────

    async listCollections(): Promise<Collection[]> {
        return this.stores.listCollections();
    }

    async saveCollection(collection: Collection): Promise<Collection> {
        return this.stores.saveCollection(collection);
    }

    async deleteCollection(id: string): Promise<void> {
        this.stores.deleteCollection(id);
    }

    async importCollection(format: ImportFormat, text?: string): Promise<ImportResult | null> {
        const source = text ?? await this.openFile('Import collection', ['json', 'yaml', 'yml']);
        if (source === null) return null;
        const result = importCollection(text === undefined && format !== 'curl' ? 'auto' : format, source);
        // Pasted text is the user's own command; a file may come from anyone.
        if (text === undefined) {
            const cleared = clearUploadPaths(collectionRequests(result.collection.items));
            if (cleared) result.warnings.push(UPLOADS_CLEARED(cleared));
        }
        this.stores.saveCollection(result.collection);
        return result;
    }

    /** Adds a request made elsewhere, such as on the Traffic page, to a collection or a new one, and tells open pages. */
    addToCollection(target: { collectionId?: string; newName?: string }, item: CollectionRequest): Collection {
        const existing = target.collectionId ? this.stores.listCollections().find(c => c.id === target.collectionId) : undefined;
        if (target.collectionId && !existing) throw new Error('Collection not found');
        const collection: Collection = existing
            ? { ...existing, items: [...existing.items, item] }
            : { id: createId(), name: (target.newName || '').trim() || 'Captured requests', description: '', items: [item] };
        const saved = this.stores.saveCollection(collection);
        this.workspaceChanged();
        return saved;
    }

    async exportCollection(id: string): Promise<boolean> {
        const collection = this.stores.listCollections().find(c => c.id === id);
        if (!collection) throw new Error('Collection not found');
        return this.saveFile(`${safeFileName(collection.name)}.collection.json`, JSON.stringify({ kind: 'flowtap-collection', collection }, null, 2), 'Collection', ['json']);
    }

    async sendRequest(options: SendRequestOptions): Promise<SendRequestResult> {
        const { values, secrets } = environmentValues(this.stores.getEnvironment(options.environmentId));
        const scope = { ...values, env: values };
        const mask = (text: string) => maskSecrets(text, secrets);
        let exchange: SendRequestResult['exchange'] = { request: { method: options.request.method, url: mask(options.request.url), headers: {}, body: '' } };
        try {
            const { transport } = await this.host.connect(sendSession(options));
            const send = (request: PreparedRequest) => transport.send(request, { timeoutMs: 30_000 });
            const auth = options.request.auth;
            const accessToken = auth.type === 'oauth2'
                ? await this.tokens.accessToken(resolveOAuth(auth, text => interpolate(text, scope).text), this.oauthDeps(send))
                : undefined;
            if (accessToken) secrets.push(accessToken);
            const unsigned = prepareRequest(options.request, scope, { accessToken });
            const prepared = { ...unsigned, request: signRequest(unsigned.request) };
            if (prepared.request.signing?.sessionToken) secrets.push(prepared.request.signing.sessionToken);
            const record = requestRecord(prepared.request);
            exchange = {
                request: {
                    ...record,
                    url: mask(record.url),
                    headers: Object.fromEntries(Object.entries(record.headers).map(([k, v]) => [k, mask(v)])),
                    body: mask(record.body)
                }
            };
            const stream = options.request.stream?.enabled ? await sendEventStream(transport, prepared.request, options.request.stream, { timeoutMs: 30_000 }) : null;
            const response = stream ? stream.response : await send(prepared.request);
            exchange.response = { ...response, body: mask(response.body) };
            const assertions = (stream ? streamCheck(stream) : []).concat(runAssertions(options.assertions, {
                status: response.status,
                durationMs: response.durationMs,
                headers: response.headers,
                bodyText: response.body,
                json: parseJsonBody(response.body)
            }));
            return { exchange, assertions, error: prepared.problems.length ? prepared.problems.join('; ') : undefined };
        } catch (err) {
            return { exchange, assertions: [], error: errorMessage(err) };
        }
    }

    /**
     * Sends a saved WebSocket or gRPC call once. It runs as a workflow of its own, a Session
     * node and the call, so cookies, certificates, checks and scripts work as in any run;
     * it is not kept in the run history.
     */
    async sendCall(options: SendCallOptions): Promise<SendRequestResult> {
        const workflow = newWorkflow('Send');
        const [start] = workflow.nodes;
        const session: WorkflowNode = { id: 'session', type: 'session', name: 'Session', x: 0, y: 0, data: sendSession(options) };
        const call = { id: 'call', type: options.call.type, name: options.call.type === 'grpc' ? 'gRPC call' : 'WebSocket', x: 0, y: 0, data: options.call.data } as WorkflowNode;
        workflow.nodes.push(session, call);
        workflow.links.push({ id: 'l1', from: start.id, fromPort: 'out', to: session.id }, { id: 'l2', from: session.id, fromPort: 'out', to: call.id });
        const record = await new WorkflowRun(workflow, this.stores.getEnvironment(options.environmentId), this.runHost(), () => undefined).execute({});
        const step = record.steps.find(s => s.nodeId === call.id);
        const failure = record.logs.find(entry => entry.level === 'error')?.message;
        return {
            exchange: step?.exchange || { request: { method: options.call.type === 'grpc' ? 'gRPC' : 'GET', url: '', headers: {}, body: '' } },
            assertions: step?.assertions || [],
            error: step?.error || step?.message || (step ? undefined : failure)
        };
    }

    async copyAsCurl(options: SendRequestOptions): Promise<string> {
        const { values } = environmentValues(this.stores.getEnvironment(options.environmentId));
        const scope = { ...values, env: values };
        const auth = options.request.auth;
        // Copying never fetches a token: use the one from the last send, or a placeholder to fill in.
        let accessToken: string | undefined;
        if (auth.type === 'oauth2') {
            try {
                accessToken = this.tokens.cached(resolveOAuth(auth, text => interpolate(text, scope).text));
            } catch {
                // Incomplete settings: the placeholder below says what to fill in.
            }
            accessToken ||= '<access-token>';
        }
        return toCurl(prepareRequest(options.request, scope, { accessToken }).request);
    }

    // ── Environments ────────────────────────────────────────────────────────

    async listEnvironments(): Promise<Environment[]> {
        return this.stores.listEnvironments();
    }

    async saveEnvironment(environment: Environment): Promise<Environment> {
        const saved = this.stores.saveEnvironment(environment);
        await this.applyMocks();
        return saved;
    }

    async deleteEnvironment(id: string): Promise<void> {
        this.stores.deleteEnvironment(id);
        await this.applyMocks();
    }

    async getActiveEnvironment(): Promise<string | null> {
        return this.stores.getActiveEnvironmentId();
    }

    async setActiveEnvironment(id: string | null): Promise<void> {
        this.stores.setActiveEnvironmentId(id);
        await this.applyMocks();
    }

    // ── Mocks ───────────────────────────────────────────────────────────────

    async listMocks(): Promise<MockRule[]> {
        return this.stores.listMocks();
    }

    async saveMocks(mocks: MockRule[]): Promise<MockRule[]> {
        const wasOn = new Set(this.stores.listMocks().filter(mock => mock.enabled).map(mock => mock.id));
        const saved = this.stores.saveMocks(mocks);
        // Turning a mock on starts the inspector; editing one does not undo a deliberate Stop.
        if (saved.some(mock => mock.enabled && !wasOn.has(mock.id))) await this.host.ensureInspector();
        await this.applyMocks();
        this.announceInspector();
        return saved;
    }

    async getMockStats(): Promise<MockStats> {
        return this.mockStats();
    }

    private mockStats(): MockStats {
        return { hits: { ...this.rules.hits }, inspectorRunning: this.host.isInspectorRunning() };
    }

    /** Writes enabled library mocks into the inspector rules, resolved with the active environment. */
    private async applyMocks(): Promise<void> {
        const { values } = environmentValues(this.stores.getEnvironment(this.stores.getActiveEnvironmentId()));
        const scope = { ...values, env: values };
        const rules = this.stores.listMocks()
            .filter(mock => mock.enabled)
            .map(mock => toAddonRule(`mock:${mock.id}`, mock, text => interpolate(text, scope).text));
        await this.rules.setMockRules(rules);
    }

    // ── Runs ────────────────────────────────────────────────────────────────

    async run(workflowId: string, options: RunOptions): Promise<RunRecord> {
        return (await this.start(workflowId, options)).record;
    }

    /** Starts a run; finished resolves with its record once it ends. */
    private async start(workflowId: string, options: RunOptions): Promise<{ record: RunRecord; finished: Promise<RunRecord> }> {
        const workflow = this.stores.getWorkflow(workflowId);
        if (!workflow) throw new Error('Workflow not found');
        const environment = this.stores.getEnvironment(options.environmentId ?? this.stores.getActiveEnvironmentId());

        const needsInspector = workflow.nodes.some(n => n.type === 'intercept' && !n.disabled);
        if (needsInspector) await this.host.ensureInspector();

        const run = new WorkflowRun(workflow, environment, this.runHost(), record => this.queueUpdate(record));
        this.runs.set(run.record.id, run);
        if (run.usesInterception) this.announceInspector();
        const finished = run.execute(options)
            .then(record => {
                this.stores.addRun(JSON.parse(JSON.stringify(record)));
                this.flushUpdate(record);
                return record;
            })
            .catch(err => {
                Logger.error(`[Scheduler] Run crashed: ${errorMessage(err)}`);
                return run.record;
            })
            .finally(() => {
                this.runs.delete(run.record.id);
                if (run.usesInterception) this.announceInspector();
            });
        return { record: run.record, finished };
    }

    /** Runs a workflow to completion; used by the command-line runner. */
    async runToCompletion(workflow: Workflow, environment: Environment | null): Promise<RunRecord> {
        if (workflow.nodes.some(n => n.type === 'intercept' && !n.disabled)) await this.host.ensureInspector();
        const run = new WorkflowRun(workflow, environment, this.runHost(), () => undefined);
        return run.execute({});
    }

    /** What runs use of the app: its sessions, script sandbox, OAuth tokens and inspector. */
    private runHost(): RunHost {
        return {
            connect: source => this.host.connect(source),
            scripts: this.scripts,
            tokens: this.tokens,
            inspector: { isRunning: () => this.host.isInspectorRunning(), rules: this.rules },
            authorize: this.host.authorize?.bind(this.host)
        };
    }

    async stop(runId: string): Promise<void> {
        this.runs.get(runId)?.stop();
    }

    async listRuns(workflowId?: string): Promise<RunRecord[]> {
        const active = Array.from(this.runs.values())
            .map(run => run.record)
            .filter(record => !workflowId || record.workflowId === workflowId);
        const activeIds = new Set(active.map(r => r.id));
        return [...active, ...this.stores.listRuns(workflowId).filter(r => !activeIds.has(r.id))];
    }

    async deleteRuns(workflowId?: string): Promise<void> {
        this.stores.deleteRuns(workflowId);
    }

    async exportRun(runId: string, format: ReportFormat): Promise<boolean> {
        const run = this.runs.get(runId)?.record || this.stores.getRun(runId);
        if (!run) throw new Error('Run not found');
        const base = `${safeFileName(run.workflowName)}-${new Date(run.startedAt).toISOString().replace(/[:.]/g, '-')}`;
        switch (format) {
            case 'junit':
                return this.saveFile(`${base}.xml`, toJUnit(run), 'JUnit XML', ['xml']);
            case 'html':
                return this.saveFile(`${base}.html`, toHtml(run), 'HTML report', ['html']);
            default:
                return this.saveFile(`${base}.json`, JSON.stringify(run, null, 2), 'JSON', ['json']);
        }
    }

    private queueUpdate(record: RunRecord): void {
        if (this.pendingUpdates.has(record.id)) return;
        this.pendingUpdates.set(record.id, setTimeout(() => this.flushUpdate(record), updateDelay(record)));
    }

    private flushUpdate(record: RunRecord): void {
        const pending = this.pendingUpdates.get(record.id);
        if (pending) clearTimeout(pending);
        this.pendingUpdates.delete(record.id);
        this.host.broadcast({ type: 'run', run: record });
    }

    // ── Application ─────────────────────────────────────────────────────────

    async listProfiles() {
        return this.host.listProfiles().map(p => ({ id: p.id, name: p.name, color: p.color, intercept: p.intercept }));
    }

    async listTabs() {
        return this.host.listTabs()
            .filter(t => t.url && !t.url.startsWith('flowtap://'))
            .map(t => ({ id: t.id, title: t.label || t.title || t.url, url: t.url, profileId: t.profileId }));
    }

    async openInspector(): Promise<void> {
        await this.host.openInspector();
    }

    async getInspectorInfo(): Promise<InspectorInfo> {
        return this.inspectorInfo();
    }

    async startInspector(): Promise<InspectorInfo> {
        if (!await this.host.ensureInspector()) throw new Error('The traffic inspector could not start; see the log for details');
        return this.inspectorInfo();
    }

    async stopInspector(): Promise<InspectorInfo> {
        this.host.stopInspector();
        return this.inspectorInfo();
    }

    private inspectorInfo(): InspectorInfo {
        const interceptingRuns = Array.from(this.runs.values())
            .filter(run => run.record.status === 'running' && run.usesInterception).length;
        return { ...this.host.inspectorInfo(), enabledMocks: this.stores.listMocks().filter(m => m.enabled).length, interceptingRuns };
    }

    /** Tells every open page the inspector's state, e.g. after it starts or the mocks change. */
    announceInspector(): void {
        this.host.broadcast({ type: 'inspector', info: this.inspectorInfo() });
    }

    async showCertificate(): Promise<void> {
        await this.host.showCertificate();
    }

    // ── Monitors ────────────────────────────────────────────────────────────

    async listMonitors(): Promise<MonitorStatus[]> {
        return this.monitors.list();
    }

    async saveMonitor(monitor: Monitor): Promise<MonitorStatus[]> {
        if (!this.stores.getWorkflow(monitor?.workflowId)) throw new Error('Workflow not found');
        return this.monitors.save(monitor);
    }

    async deleteMonitor(workflowId: string): Promise<MonitorStatus[]> {
        return this.monitors.remove(workflowId);
    }

    // ── Recording ───────────────────────────────────────────────────────────

    async startRecording(options: RecordingOptions): Promise<RecordingState> {
        if (this.recording) throw new Error('A recording is already running; stop it first');
        if (!await this.host.ensureInspector()) throw new Error('The traffic inspector could not start; see the log for details');
        const ruleId = `record:${createId()}`;
        const state: RecordingState = { options: { url: options.url.trim(), apiOnly: options.apiOnly }, startedAt: Date.now(), count: 0, skipped: 0, full: false };
        this.recording = { ruleId, state, events: [], announce: null };
        await this.rules.setWorkflowRule({ id: ruleId, match: { url: state.options.url || '*', methods: [], bodyContains: '' }, action: 'record' });
        this.host.broadcast({ type: 'recording', recording: state });
        return state;
    }

    async stopRecording(save: boolean): Promise<RecordingResult | null> {
        const recording = this.recording;
        if (!recording) return null;
        this.recording = null;
        if (recording.announce) clearTimeout(recording.announce);
        await this.rules.removeWorkflowRules(recording.ruleId);
        this.host.broadcast({ type: 'recording', recording: null });
        if (!save || !recording.events.length) return null;
        const { workflow, notes } = recordedWorkflow(recording.events, `Recording ${localTime(recording.state.startedAt)}`);
        return { workflow: this.stores.saveWorkflow(workflow), notes };
    }

    async getRecording(): Promise<RecordingState | null> {
        return this.recording?.state || null;
    }

    private recorded(event: InterceptEvent): void {
        const recording = this.recording;
        if (!recording || event.ruleId !== recording.ruleId) return;
        const { state } = recording;
        if (state.options.apiOnly && !isApiCall(event)) state.skipped++;
        else if (recording.events.length >= MAX_RECORDED) {
            state.skipped++;
            state.full = true;
        } else {
            recording.events.push(event);
            state.count++;
        }
        // Pages make many requests at once; one update per moment is enough.
        recording.announce ||= setTimeout(() => {
            recording.announce = null;
            if (this.recording === recording) this.host.broadcast({ type: 'recording', recording: state });
        }, 250);
    }

    async openPage(page: InternalPage): Promise<void> {
        if (page !== 'profiles' && page !== 'settings') throw new Error(`Unknown page "${page}"`);
        await this.host.openPage(page);
    }

    async chooseFile(title?: string): Promise<string | null> {
        const parent = this.host.dialogParent();
        const options: Electron.OpenDialogOptions = { title: typeof title === 'string' && title ? title : 'Choose a file to upload', properties: ['openFile', 'showHiddenFiles'] };
        const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
        return result.canceled ? null : result.filePaths[0] || null;
    }

    // ── Workspace ───────────────────────────────────────────────────────────

    async getWorkspace(): Promise<WorkspaceInfo> {
        return this.stores.workspaceInfo();
    }

    async chooseWorkspaceFolder(): Promise<WorkspaceFolder | null> {
        const parent = this.host.dialogParent();
        const options: Electron.OpenDialogOptions = {
            title: 'Choose a workspace folder',
            message: 'Workflows, collections, environments and mocks are saved here as files you can keep in git.',
            buttonLabel: 'Use Folder',
            properties: ['openDirectory', 'createDirectory', 'showHiddenFiles']
        };
        const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
        const folder = result.canceled ? null : result.filePaths[0];
        return folder ? checkFolder(folder) : null;
    }

    async openWorkspaceFolder(folder: string, copyCurrent: boolean): Promise<WorkspaceInfo> {
        if (typeof folder !== 'string' || !folder) throw new Error('Choose a folder');
        this.stores.openWorkspaceFolder(folder, copyCurrent === true);
        return this.workspaceChanged();
    }

    async useLocalWorkspace(): Promise<WorkspaceInfo> {
        this.stores.useLocalWorkspace();
        return this.workspaceChanged();
    }

    async revealWorkspace(): Promise<void> {
        const { folder } = this.stores.workspaceInfo();
        if (folder) await shell.openPath(folder);
    }

    /** Tells open pages to reload, and applies the mocks the workspace now holds. */
    private workspaceChanged(): WorkspaceInfo {
        const info = this.stores.workspaceInfo();
        this.applyMocks().catch(err => Logger.error(`[Scheduler] Cannot apply mocks: ${errorMessage(err)}`));
        this.host.broadcast({ type: 'workspace', info });
        // Monitors of workflows that are not in this workspace wait until it is opened again.
        this.monitors.refresh();
        return info;
    }

    // ── OAuth 2.0 and certificates ──────────────────────────────────────────

    private oauthDeps(send: OAuthDeps['send']): OAuthDeps {
        return { send, authorize: this.host.authorize?.bind(this.host) };
    }

    /** The OAuth configuration of an auth setting, with the environment's values. */
    private oauthConfig(auth: OAuth2Auth, environmentId: string | null) {
        if (auth?.type !== 'oauth2') throw new Error('Not an OAuth 2.0 setting');
        const { values } = environmentValues(this.stores.getEnvironment(environmentId));
        const scope = { ...values, env: values };
        return resolveOAuth(withAuthDefaults(auth) as OAuth2Auth, text => interpolate(text, scope).text);
    }

    async oauthStatus(auth: OAuth2Auth, environmentId: string | null): Promise<OAuthStatus> {
        try {
            return this.tokens.status(this.oauthConfig(auth, environmentId));
        } catch {
            return { hasToken: false, expiresAt: null, refreshable: false };
        }
    }

    async oauthRenew(auth: OAuth2Auth, environmentId: string | null): Promise<OAuthStatus> {
        const config = this.oauthConfig(auth, environmentId);
        const { transport } = await this.host.connect({ source: 'profile', profileId: 'default', tabId: '' });
        await this.tokens.renew(config, this.oauthDeps(request => transport.send(request, { timeoutMs: 30_000 })));
        return this.tokens.status(config);
    }

    async oauthForget(auth: OAuth2Auth, environmentId: string | null): Promise<OAuthStatus> {
        const config = this.oauthConfig(auth, environmentId);
        this.tokens.forget(config);
        return this.tokens.status(config);
    }

    async grpcDescribe(source: GrpcSource): Promise<GrpcServiceInfo[]> {
        const { values } = environmentValues(this.stores.getEnvironment(this.stores.getActiveEnvironmentId()));
        const scope = { ...values, env: values };
        const resolved = normalizeGrpcSource<GrpcSource>({
            address: interpolate(source.address || '', scope).text,
            tls: !!source.tls,
            protoSource: source.protoSource === 'file' ? 'file' : 'reflection',
            protoPath: interpolate(source.protoPath || '', scope).text,
            importPaths: source.importPaths || ''
        });
        const definition = await loadDefinition(resolved, resolved.tls ? tlsFor(`https://${resolved.address}`) : null);
        const services = describeGrpc(definition);
        if (!services.length) throw new Error(resolved.protoSource === 'file' ? 'The .proto file defines no services' : 'The server lists no services');
        return services;
    }

    async listClientCertificates(): Promise<ClientCertificate[]> {
        return this.stores.listClientCertificates();
    }

    async saveClientCertificates(certificates: ClientCertificate[]): Promise<ClientCertificate[]> {
        const saved = this.stores.saveClientCertificates(certificates);
        // Other open Scheduler pages show the list too and would otherwise save over this change.
        this.host.broadcast({ type: 'certificates', certificates: saved });
        return saved;
    }

    stopAll(): void {
        this.monitors.stop();
        for (const run of this.runs.values()) run.stop();
    }

    // ── Files ───────────────────────────────────────────────────────────────

    private async saveFile(defaultPath: string, content: string, label: string, extensions: string[]): Promise<boolean> {
        const parent = this.host.dialogParent();
        const options = { defaultPath, filters: [{ name: label, extensions }] };
        const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) return false;
        await fs.promises.writeFile(result.filePath, content, 'utf-8');
        return true;
    }

    private async openFile(title: string, extensions: string[]): Promise<string | null> {
        const parent = this.host.dialogParent();
        const options: Electron.OpenDialogOptions = { title, properties: ['openFile'], filters: [{ name: 'Supported files', extensions }, { name: 'All files', extensions: ['*'] }] };
        const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
        if (result.canceled || !result.filePaths[0]) return null;
        return fs.promises.readFile(result.filePaths[0], 'utf-8');
    }
}
