// Domain model of the workflow scheduler, shared by the main process and the scheduler page.

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export type HttpMethod = typeof HTTP_METHODS[number];

export interface KeyValue {
    key: string;
    value: string;
    enabled: boolean;
}

// ── HTTP requests ───────────────────────────────────────────────────────────

export type BodyMode = 'none' | 'json' | 'text' | 'form' | 'multipart' | 'graphql';

/** A multipart/form-data part: text, or a file whose path is the value. */
export interface MultipartField extends KeyValue {
    kind: 'text' | 'file';
}

export interface RequestBody {
    mode: BodyMode;
    /** Used by the json and text modes. */
    text: string;
    /** Used by the form mode (application/x-www-form-urlencoded). */
    form: KeyValue[];
    multipart: MultipartField[];
    graphql: { query: string; variables: string };
}

export type OAuth2Grant = 'client_credentials' | 'authorization_code';

/**
 * OAuth 2.0: the token is fetched before the request and reused until it expires.
 * With the authorization code grant the user signs in once in a browser window;
 * the refresh token then renews the access token without asking again.
 */
export interface OAuth2Auth {
    type: 'oauth2';
    grant: OAuth2Grant;
    tokenUrl: string;
    clientId: string;
    clientSecret: string;
    scope: string;
    /** Send the client credentials as a Basic header instead of in the form body. */
    credentialsInHeader: boolean;
    /** Authorization code grant: the provider's sign-in page. */
    authUrl: string;
    /** Authorization code grant: must match a redirect URI registered with the provider. */
    redirectUri: string;
    /** Authorization code grant: send a PKCE challenge (S256). */
    usePkce: boolean;
}

/** HTTP Digest authentication: the credentials answer the server's challenge. */
export interface DigestAuth {
    type: 'digest';
    username: string;
    password: string;
}

/** AWS Signature Version 4, computed over the final request. */
export interface AwsSigV4Auth {
    type: 'awsv4';
    accessKeyId: string;
    secretAccessKey: string;
    /** Temporary credentials only. */
    sessionToken: string;
    region: string;
    service: string;
}

export type RequestAuth =
    | { type: 'none' }
    | { type: 'bearer'; token: string }
    | { type: 'basic'; username: string; password: string }
    | { type: 'apiKey'; name: string; value: string; in: 'header' | 'query' }
    | DigestAuth
    | AwsSigV4Auth
    | OAuth2Auth;

export interface HttpRequestSpec {
    method: HttpMethod;
    url: string;
    query: KeyValue[];
    headers: KeyValue[];
    body: RequestBody;
    auth: RequestAuth;
    /** Follow 3xx responses; when off, the redirect itself is the response. */
    followRedirects: boolean;
    /** Read the response as server-sent events instead of waiting for all of it. */
    stream: EventStreamSettings;
}

/** How a request reads a text/event-stream response, and when it stops listening. */
export interface EventStreamSettings {
    enabled: boolean;
    /** Wait for this many events, for one containing matchText, or for the server to end the stream. */
    waitFor: StreamWait;
    count: number;
    matchText: string;
}

// ── Checks ──────────────────────────────────────────────────────────────────

export type AssertionSource = 'status' | 'duration' | 'header' | 'jsonPath' | 'body';
export type AssertionOperator =
    | 'equals' | 'notEquals'
    | 'contains' | 'notContains'
    | 'greaterThan' | 'lessThan'
    | 'exists' | 'notExists'
    | 'matches' | 'isType'
    /** Expected is a JSON Schema, such as a response schema from an OpenAPI document. */
    | 'matchesSchema';

export interface Assertion {
    id: string;
    enabled: boolean;
    source: AssertionSource;
    /** Header name or JSON path; unused for status, duration and body. */
    property: string;
    operator: AssertionOperator;
    expected: string;
}

export type ExtractionSource = 'jsonPath' | 'header' | 'status' | 'body';

/** Saves part of a response into a variable for later steps. */
export interface Extraction {
    id: string;
    enabled: boolean;
    variable: string;
    source: ExtractionSource;
    property: string;
}

export interface NodeScripts {
    pre: string;
    post: string;
}

// ── Interception ────────────────────────────────────────────────────────────

export type InterceptAction = 'observe' | 'mock' | 'modify_request' | 'modify_response' | 'block' | 'delay';

export interface InterceptMatch {
    /** Glob over the full URL, or a substring when it has no "*" or "?". */
    url: string;
    /** Empty means any method. */
    methods: HttpMethod[];
    bodyContains: string;
}

export interface JsonSetOperation {
    path: string;
    /** A JSON literal; plain text that is not valid JSON is used as a string. */
    value: string;
}

export interface MessageChanges {
    setHeaders: KeyValue[];
    removeHeaders: string[];
    /** Replaces the whole body when not empty. */
    body: string;
    jsonSet: JsonSetOperation[];
}

export interface RequestChanges extends MessageChanges {
    url: string;
    setQuery: KeyValue[];
}

export interface ResponseChanges extends MessageChanges {
    /** 0 keeps the original status. */
    status: number;
}

export interface MockResponse {
    status: number;
    headers: KeyValue[];
    body: string;
}

/** What to do with matching traffic; shared by intercept nodes and library mocks. */
export interface InterceptBehavior {
    match: InterceptMatch;
    action: InterceptAction;
    mock: MockResponse;
    request: RequestChanges;
    response: ResponseChanges;
    delayMs: number;
}

export interface MockRule extends InterceptBehavior {
    id: string;
    name: string;
    enabled: boolean;
}

// ── Workflows ───────────────────────────────────────────────────────────────

export interface StartNodeData {
    script: string;
}

export interface SessionNodeData {
    /** Requests after this node use a profile's cookies, or those of one open tab. */
    source: 'profile' | 'tab';
    profileId: string;
    tabId: string;
}

export interface RequestNodeData {
    request: HttpRequestSpec;
    timeoutSec: number;
    /** Extra attempts after a network error or a 5xx response. */
    retries: number;
    retryDelayMs: number;
    assertions: Assertion[];
    extract: Extraction[];
    scripts: NodeScripts;
}

export interface InterceptNodeData extends InterceptBehavior {
    /** Wait for the first matching request before continuing. Always true for observe. */
    waitForMatch: boolean;
    timeoutSec: number;
    onTimeout: 'continue' | 'fail';
    assertions: Assertion[];
    extract: Extraction[];
    script: string;
}

/** What a WebSocket or gRPC streaming node waits for before its checks run. */
export type StreamWait = 'count' | 'match' | 'close';

export interface WebSocketNodeData {
    url: string;
    headers: KeyValue[];
    /** Subprotocols offered in Sec-WebSocket-Protocol, comma-separated. */
    protocols: string;
    /** Sent in order once connected; each may use {{templates}}. */
    messages: string[];
    /** Wait for this many messages, for one containing matchText, or for the server to close. */
    waitFor: StreamWait;
    count: number;
    matchText: string;
    timeoutSec: number;
    onTimeout: 'continue' | 'fail';
    assertions: Assertion[];
    extract: Extraction[];
    script: string;
}

export interface GrpcNodeData {
    /** host:port */
    address: string;
    tls: boolean;
    /** Read the service definitions from the server, or from a .proto file. */
    protoSource: 'reflection' | 'file';
    protoPath: string;
    /** Folders searched for imports of the .proto file, one per line. */
    importPaths: string;
    /** Fully qualified, such as helloworld.Greeter */
    service: string;
    method: string;
    /** The request as JSON; a JSON array sends one message per element on client-streaming methods. */
    message: string;
    metadata: KeyValue[];
    timeoutSec: number;
    assertions: Assertion[];
    extract: Extraction[];
    script: string;
}

export interface ConditionNodeData {
    expression: string;
}

export interface SwitchNodeData {
    expression: string;
    cases: string[];
}

export interface SetVariablesNodeData {
    assignments: KeyValue[];
}

export interface ScriptNodeData {
    script: string;
}

export interface LogNodeData {
    message: string;
}

export interface DelayNodeData {
    ms: number;
}

export interface NoteNodeData {
    text: string;
}

export interface NodeDataByType {
    start: StartNodeData;
    session: SessionNodeData;
    request: RequestNodeData;
    intercept: InterceptNodeData;
    websocket: WebSocketNodeData;
    grpc: GrpcNodeData;
    condition: ConditionNodeData;
    switch: SwitchNodeData;
    variables: SetVariablesNodeData;
    script: ScriptNodeData;
    log: LogNodeData;
    delay: DelayNodeData;
    frame: NoteNodeData;
    note: NoteNodeData;
}

export type NodeType = keyof NodeDataByType;

export interface WorkflowNodeOf<T extends NodeType> {
    id: string;
    type: T;
    name: string;
    x: number;
    y: number;
    width?: number;
    height?: number;
    color?: string;
    /** Skipped nodes pass execution straight through. */
    disabled?: boolean;
    data: NodeDataByType[T];
}

export type WorkflowNode = { [T in NodeType]: WorkflowNodeOf<T> }[NodeType];

export interface WorkflowLink {
    id: string;
    from: string;
    /** "out" for most nodes; "true"/"false" for conditions; a case or "default" for switches. */
    fromPort: string;
    to: string;
}

export interface DataSet {
    name: string;
    format: 'csv' | 'json';
    content: string;
}

export const WORKFLOW_SCHEMA_VERSION = 2;

export interface Workflow {
    id: string;
    schemaVersion: number;
    name: string;
    description: string;
    nodes: WorkflowNode[];
    links: WorkflowLink[];
    /** Defaults that environments and scripts can override. */
    variables: KeyValue[];
    /** When set, a run repeats the workflow once per row. */
    dataSet: DataSet | null;
    createdAt: number;
    updatedAt: number;
}

// ── Collections and environments ────────────────────────────────────────────

export interface CollectionRequest {
    kind: 'request';
    id: string;
    name: string;
    description: string;
    request: HttpRequestSpec;
    assertions: Assertion[];
    /** A sample response kept for reference. */
    example: string;
}

export interface CollectionFolder {
    kind: 'folder';
    id: string;
    name: string;
    items: CollectionItem[];
}

/** A saved WebSocket conversation: what a WebSocket node does, kept in a collection. */
export interface CollectionWebSocket {
    kind: 'websocket';
    id: string;
    name: string;
    description: string;
    data: WebSocketNodeData;
}

/** A saved gRPC call: what a gRPC node does, kept in a collection. */
export interface CollectionGrpc {
    kind: 'grpc';
    id: string;
    name: string;
    description: string;
    data: GrpcNodeData;
}

/** Anything in a collection that can be sent and added to a workflow. */
export type CollectionCall = CollectionRequest | CollectionWebSocket | CollectionGrpc;

export type CollectionItem = CollectionCall | CollectionFolder;

export interface Collection {
    id: string;
    name: string;
    description: string;
    items: CollectionItem[];
}

export interface EnvironmentVariable extends KeyValue {
    /** Masked in the UI, logs and reports. */
    secret: boolean;
}

export interface Environment {
    id: string;
    name: string;
    variables: EnvironmentVariable[];
}

// ── Workspace ───────────────────────────────────────────────────────────────

export interface WorkspaceInfo {
    /** The folder in use, or null for this computer's encrypted storage. */
    folder: string | null;
    /** A remembered folder that was not found at startup; this computer's storage is used meanwhile. */
    missingFolder: string | null;
}

export interface WorkspaceFolder {
    folder: string;
    /** Already holds a Flowtap workspace (a flowtap.json file). */
    isWorkspace: boolean;
}

// ── Runs ────────────────────────────────────────────────────────────────────

export type RunStatus = 'running' | 'passed' | 'failed' | 'stopped' | 'error';
export type StepStatus = 'running' | 'passed' | 'failed' | 'error' | 'skipped' | 'done';

export interface AssertionResult {
    name: string;
    passed: boolean;
    message?: string;
}

export interface HttpExchange {
    request: {
        method: string;
        url: string;
        headers: Record<string, string>;
        body: string;
    };
    response?: {
        status: number;
        headers: Record<string, string>;
        body: string;
        durationMs?: number;
        sizeBytes: number;
    };
}

export interface StepRecord {
    id: string;
    nodeId: string;
    nodeName: string;
    nodeType: NodeType;
    iteration: number;
    status: StepStatus;
    startedAt: number;
    durationMs?: number;
    message?: string;
    error?: string;
    exchange?: HttpExchange;
    assertions: AssertionResult[];
}

export type LogLevel = 'info' | 'success' | 'warn' | 'error';

export interface LogEntry {
    time: number;
    level: LogLevel;
    message: string;
    nodeId?: string;
}

export interface RunRecord {
    id: string;
    workflowId: string;
    workflowName: string;
    environmentName: string | null;
    status: RunStatus;
    startedAt: number;
    finishedAt?: number;
    iterations: number;
    /** Nodes running right now. */
    activeNodeIds: string[];
    steps: StepRecord[];
    logs: LogEntry[];
    /** Final variable values, secrets masked. */
    variables: Record<string, unknown>;
}

export interface RunSummary {
    requests: number;
    assertionsPassed: number;
    assertionsFailed: number;
    failedSteps: number;
}

// ── Monitors ────────────────────────────────────────────────────────────────

/** When a monitor runs its workflow, in this computer's local time. */
export type MonitorSchedule =
    | { kind: 'interval'; minutes: number }
    /** At time (HH:MM) on the given days, 0 for Sunday; no days means every day. */
    | { kind: 'daily'; time: string; days: number[] };

export type MonitorNotify = 'failures' | 'changes' | 'never';

/** Runs a workflow on a schedule while the app is open. Kept on this computer, not in a workspace folder. */
export interface Monitor {
    workflowId: string;
    enabled: boolean;
    schedule: MonitorSchedule;
    environmentId: string | null;
    /** System notifications: for every failed run, only when the result changes, or none. */
    notify: MonitorNotify;
    /** When the schedule was last set; intervals count from here until the first run. */
    since: number;
    last?: { runId: string; at: number; status: RunStatus };
}

export interface MonitorStatus extends Monitor {
    /** null while the monitor is off or its workflow is missing. */
    nextRunAt: number | null;
}

export interface RunOptions {
    environmentId?: string | null;
    /** Start from this node instead of the start node. */
    startNodeId?: string;
    /** Run only the start node (or startNodeId), not what follows it. */
    onlyStartNode?: boolean;
}

// ── Single requests sent from the collection ────────────────────────────────

export interface SendRequestOptions {
    request: HttpRequestSpec;
    assertions: Assertion[];
    environmentId: string | null;
    profileId: string;
    /** Send with this tab's cookies instead of the profile's: a tab of the default profile can keep its own. */
    tabId?: string;
}

/** Sends a saved WebSocket or gRPC call once, outside any workflow. */
export interface SendCallOptions {
    call: { type: 'websocket'; data: WebSocketNodeData } | { type: 'grpc'; data: GrpcNodeData };
    environmentId: string | null;
    profileId: string;
    tabId?: string;
}

export interface SendRequestResult {
    exchange: HttpExchange;
    assertions: AssertionResult[];
    error?: string;
}

// ── Inspector state ─────────────────────────────────────────────────────────

export interface MockStats {
    /** Matches per mock id since the inspector started. */
    hits: Record<string, number>;
    inspectorRunning: boolean;
}

/** What the scheduler shows about the traffic inspector. */
export interface InspectorInfo {
    running: boolean;
    /** host:port of the proxy while it runs. */
    proxyAddress: string | null;
    /** Addresses devices on the local network use, when that is allowed. */
    networkAddresses: string[];
    /** The port the proxy uses when it starts. */
    preferredPort: number;
    /** Profiles whose tabs send their traffic through the inspector. */
    routedProfiles: string[];
    /** Tabs that go through the inspector on their own, by name. */
    routedTabs: string[];
    /** Apps on this computer it captures, by name. */
    capturedApps: string[];
    /** The inspector's root certificate; it is created on the first start. */
    certificatePath: string;
    certificateReady: boolean;
    /** Enabled mocks; they only work while the inspector runs. */
    enabledMocks: number;
    /** Runs in progress that have intercept nodes. */
    interceptingRuns: number;
}

export type InternalPage = 'profiles' | 'settings' | 'capture';

/** Which traffic a recording keeps. */
export interface RecordingOptions {
    /** A URL pattern as in intercept nodes; empty keeps every exchange. */
    url: string;
    /** Leave out pages, scripts, styles, images, fonts and CORS preflights. */
    apiOnly: boolean;
}

/** A recording of inspector traffic in progress. */
export interface RecordingState {
    options: RecordingOptions;
    startedAt: number;
    /** Exchanges kept so far. */
    count: number;
    /** Exchanges left out because they are not API calls, or past the limit. */
    skipped: number;
    /** No more exchanges are kept. */
    full: boolean;
}

/** The workflow made from a recording, and what to know about it. */
export interface RecordingResult {
    workflow: Workflow;
    notes: string[];
}

export type GrpcSource = Pick<GrpcNodeData, 'address' | 'tls' | 'protoSource' | 'protoPath' | 'importPaths'>;

export interface GrpcMethodInfo {
    name: string;
    requestStream: boolean;
    responseStream: boolean;
    requestType: string;
    responseType: string;
    /** A request with every field at its default value, as JSON. */
    example: string;
}

export interface GrpcServiceInfo {
    name: string;
    methods: GrpcMethodInfo[];
}

/** The token Flowtap holds for an OAuth 2.0 configuration. */
export interface OAuthStatus {
    hasToken: boolean;
    expiresAt: number | null;
    /** A refresh token renews the access token without signing in again. */
    refreshable: boolean;
}

/**
 * A TLS client certificate presented to matching hosts. Either a PEM certificate
 * and key, or a PKCS#12 (.p12/.pfx) file; the passphrase unlocks the key.
 */
export interface ClientCertificate {
    id: string;
    enabled: boolean;
    /** host, host:port or *.domain */
    host: string;
    certPath: string;
    keyPath: string;
    pfxPath: string;
    passphrase: string;
    /** Extra CA certificate (PEM) to trust for this host, such as a private CA. */
    caPath: string;
}

export type ImportFormat = 'postman' | 'openapi' | 'curl' | 'flowtap';

export interface ImportResult {
    collection: Collection;
    warnings: string[];
}

export type ReportFormat = 'json' | 'junit' | 'html';

/** The scheduler API exposed to the scheduler page. */
export interface SchedulerApi {
    listWorkflows(): Promise<Workflow[]>;
    saveWorkflow(workflow: Workflow): Promise<Workflow>;
    deleteWorkflow(id: string): Promise<void>;
    exportWorkflow(id: string): Promise<boolean>;
    importWorkflow(): Promise<Workflow | null>;

    listCollections(): Promise<Collection[]>;
    saveCollection(collection: Collection): Promise<Collection>;
    deleteCollection(id: string): Promise<void>;
    importCollection(format: ImportFormat, text?: string): Promise<ImportResult | null>;
    exportCollection(id: string): Promise<boolean>;
    sendRequest(options: SendRequestOptions): Promise<SendRequestResult>;
    sendCall(options: SendCallOptions): Promise<SendRequestResult>;
    copyAsCurl(options: SendRequestOptions): Promise<string>;

    listEnvironments(): Promise<Environment[]>;
    saveEnvironment(environment: Environment): Promise<Environment>;
    deleteEnvironment(id: string): Promise<void>;
    getActiveEnvironment(): Promise<string | null>;
    setActiveEnvironment(id: string | null): Promise<void>;

    listMocks(): Promise<MockRule[]>;
    saveMocks(mocks: MockRule[]): Promise<MockRule[]>;
    getMockStats(): Promise<MockStats>;

    run(workflowId: string, options: RunOptions): Promise<RunRecord>;
    stop(runId: string): Promise<void>;
    listRuns(workflowId?: string): Promise<RunRecord[]>;
    deleteRuns(workflowId?: string): Promise<void>;
    exportRun(runId: string, format: ReportFormat): Promise<boolean>;

    listProfiles(): Promise<{ id: string; name: string; color?: string; intercept?: boolean }[]>;
    listTabs(): Promise<{ id: string; title: string; url: string; profileId?: string }[]>;
    openInspector(): Promise<void>;
    getInspectorInfo(): Promise<InspectorInfo>;
    startInspector(): Promise<InspectorInfo>;
    /** Stops the inspector. Runs, enabled mocks and routed tabs start it again when they need it. */
    stopInspector(): Promise<InspectorInfo>;
    showCertificate(): Promise<void>;
    listMonitors(): Promise<MonitorStatus[]>;
    saveMonitor(monitor: Monitor): Promise<MonitorStatus[]>;
    deleteMonitor(workflowId: string): Promise<MonitorStatus[]>;
    /** Starts keeping the API calls that go through the inspector, starting it if needed. */
    startRecording(options: RecordingOptions): Promise<RecordingState>;
    /** Ends the recording; with save, makes and saves a workflow from it (null when nothing was kept). */
    stopRecording(save: boolean): Promise<RecordingResult | null>;
    getRecording(): Promise<RecordingState | null>;
    openPage(page: InternalPage): Promise<void>;
    /** Asks for a file and returns its path, or null when cancelled. */
    chooseFile(title?: string): Promise<string | null>;

    /** OAuth 2.0 auth of a request, resolved with the given environment. */
    oauthStatus(auth: OAuth2Auth, environmentId: string | null): Promise<OAuthStatus>;
    /** Gets a new token now; the authorization code grant opens the sign-in window. */
    oauthRenew(auth: OAuth2Auth, environmentId: string | null): Promise<OAuthStatus>;
    oauthForget(auth: OAuth2Auth, environmentId: string | null): Promise<OAuthStatus>;

    /** The services and methods a gRPC server or .proto file offers. */
    grpcDescribe(source: GrpcSource): Promise<GrpcServiceInfo[]>;

    listClientCertificates(): Promise<ClientCertificate[]>;
    saveClientCertificates(certificates: ClientCertificate[]): Promise<ClientCertificate[]>;

    /** Where workflows, collections, environments and mocks are kept. */
    getWorkspace(): Promise<WorkspaceInfo>;
    /** Asks for a folder; null when the dialog was cancelled. */
    chooseWorkspaceFolder(): Promise<WorkspaceFolder | null>;
    /** Uses a folder as the workspace; with copyCurrent, the current workspace's items are written into it. */
    openWorkspaceFolder(folder: string, copyCurrent: boolean): Promise<WorkspaceInfo>;
    useLocalWorkspace(): Promise<WorkspaceInfo>;
    revealWorkspace(): Promise<void>;
}

export type SchedulerEvent =
    | { type: 'run'; run: RunRecord }
    | { type: 'mockStats'; stats: MockStats }
    | { type: 'inspector'; info: InspectorInfo }
    | { type: 'recording'; recording: RecordingState | null }
    | { type: 'monitors'; monitors: MonitorStatus[] }
    /** Open this workflow, as after a click on a monitor's notification. */
    | { type: 'show'; workflowId: string }
    | { type: 'certificates'; certificates: ClientCertificate[] }
    /** The workspace changed: switched to another folder, or its files changed on disk. */
    | { type: 'workspace'; info: WorkspaceInfo };

/** Every API method; the record type makes the compiler reject a missing or unknown name. */
const METHOD_SET: Record<keyof SchedulerApi, true> = {
    listWorkflows: true, saveWorkflow: true, deleteWorkflow: true, exportWorkflow: true, importWorkflow: true,
    listCollections: true, saveCollection: true, deleteCollection: true, importCollection: true, exportCollection: true,
    sendRequest: true, sendCall: true, copyAsCurl: true,
    listEnvironments: true, saveEnvironment: true, deleteEnvironment: true, getActiveEnvironment: true, setActiveEnvironment: true,
    listMocks: true, saveMocks: true, getMockStats: true,
    run: true, stop: true, listRuns: true, deleteRuns: true, exportRun: true,
    listProfiles: true, listTabs: true, openInspector: true, getInspectorInfo: true, startInspector: true, stopInspector: true, showCertificate: true, startRecording: true, stopRecording: true, getRecording: true, listMonitors: true, saveMonitor: true, deleteMonitor: true, openPage: true, chooseFile: true,
    oauthStatus: true, oauthRenew: true, oauthForget: true,
    grpcDescribe: true, listClientCertificates: true, saveClientCertificates: true,
    getWorkspace: true, chooseWorkspaceFolder: true, openWorkspaceFolder: true, useLocalWorkspace: true, revealWorkspace: true
};
export const SCHEDULER_METHODS = Object.keys(METHOD_SET) as (keyof SchedulerApi)[];

export const SCHEDULER_INVOKE_CHANNEL = 'scheduler:invoke';
export const SCHEDULER_EVENT_CHANNEL = 'scheduler:event';
