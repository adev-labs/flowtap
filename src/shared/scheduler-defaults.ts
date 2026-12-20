import {
    Assertion,
    CollectionCall,
    CollectionItem,
    CollectionRequest,
    EventStreamSettings,
    Extraction,
    HttpRequestSpec,
    InterceptBehavior,
    MockRule,
    NodeDataByType,
    NodeType,
    RequestAuth,
    Workflow,
    WORKFLOW_SCHEMA_VERSION,
    WorkflowNode
} from './scheduler';

export function createId(): string {
    return globalThis.crypto.randomUUID();
}

export function emptyRequest(): HttpRequestSpec {
    return {
        method: 'GET',
        url: '',
        query: [],
        headers: [],
        body: { mode: 'none', text: '', form: [], multipart: [], graphql: { query: '', variables: '' } },
        auth: { type: 'none' },
        followRedirects: true,
        stream: newEventStream()
    };
}

export function newEventStream(): EventStreamSettings {
    return { enabled: false, waitFor: 'count', count: 1, matchText: '' };
}

/** A new auth setting of the given type with empty fields. */
export function newAuth(type: RequestAuth['type']): RequestAuth {
    switch (type) {
        case 'bearer': return { type, token: '' };
        case 'basic': return { type, username: '', password: '' };
        case 'apiKey': return { type, name: 'X-API-Key', value: '', in: 'header' };
        case 'digest': return { type, username: '', password: '' };
        case 'awsv4': return { type, accessKeyId: '', secretAccessKey: '', sessionToken: '', region: 'us-east-1', service: 'execute-api' };
        case 'oauth2': return {
            type, grant: 'client_credentials', tokenUrl: '', clientId: '', clientSecret: '', scope: '', credentialsInHeader: true,
            authUrl: '', redirectUri: 'http://localhost:8765/callback', usePkce: true
        };
        default: return { type: 'none' };
    }
}

/** Fills fields added to an auth type since it was stored. */
export function withAuthDefaults(auth: Partial<RequestAuth> | undefined): RequestAuth {
    if (!auth?.type) return { type: 'none' };
    return { ...newAuth(auth.type), ...auth } as RequestAuth;
}

/** Fills fields missing from a stored or imported request with their defaults. */
export function withRequestDefaults(request: Partial<HttpRequestSpec> | undefined): HttpRequestSpec {
    const base = emptyRequest();
    const body: Partial<HttpRequestSpec['body']> = request?.body || {};
    return {
        ...base,
        ...(request || {}),
        body: {
            ...base.body,
            ...body,
            graphql: { ...base.body.graphql, ...(body.graphql || {}) },
            multipart: (body.multipart || []).map(field => ({ ...field, kind: field.kind === 'file' ? 'file' : 'text' }))
        },
        auth: withAuthDefaults(request?.auth),
        followRedirects: request?.followRedirects !== false,
        stream: { ...newEventStream(), ...(request?.stream || {}) }
    };
}

function emptyBehavior(): InterceptBehavior {
    return {
        match: { url: '', methods: [], bodyContains: '' },
        action: 'observe',
        mock: { status: 200, headers: [], body: '' },
        request: { url: '', setQuery: [], setHeaders: [], removeHeaders: [], body: '', jsonSet: [] },
        response: { status: 0, setHeaders: [], removeHeaders: [], body: '', jsonSet: [] },
        delayMs: 1000
    };
}

export function newAssertion(partial: Partial<Assertion> = {}): Assertion {
    return { id: createId(), enabled: true, source: 'status', property: '', operator: 'equals', expected: '200', ...partial };
}

export function newExtraction(partial: Partial<Extraction> = {}): Extraction {
    return { id: createId(), enabled: true, variable: '', source: 'jsonPath', property: '', ...partial };
}

export function defaultNodeData<T extends NodeType>(type: T): NodeDataByType[T] {
    const defaults: NodeDataByType = {
        start: { script: '' },
        session: { source: 'profile', profileId: 'default', tabId: '' },
        request: {
            request: emptyRequest(),
            timeoutSec: 30,
            retries: 0,
            retryDelayMs: 1000,
            assertions: [newAssertion()],
            extract: [],
            scripts: { pre: '', post: '' }
        },
        intercept: {
            ...emptyBehavior(),
            waitForMatch: true,
            timeoutSec: 30,
            onTimeout: 'fail',
            assertions: [],
            extract: [],
            script: ''
        },
        websocket: {
            url: '',
            headers: [],
            protocols: '',
            messages: [],
            waitFor: 'count',
            count: 1,
            matchText: '',
            timeoutSec: 10,
            onTimeout: 'fail',
            assertions: [],
            extract: [],
            script: ''
        },
        grpc: {
            address: '',
            tls: false,
            protoSource: 'reflection',
            protoPath: '',
            importPaths: '',
            service: '',
            method: '',
            message: '{}',
            metadata: [],
            timeoutSec: 30,
            assertions: [newAssertion({ source: 'status', operator: 'equals', expected: '0' })],
            extract: [],
            script: ''
        },
        condition: { expression: '' },
        switch: { expression: '', cases: [] },
        variables: { assignments: [] },
        script: { script: '' },
        log: { message: '' },
        delay: { ms: 1000 },
        frame: { text: '' },
        note: { text: '' }
    };
    return defaults[type];
}

export function newMock(partial: Partial<MockRule> = {}): MockRule {
    return { ...emptyBehavior(), action: 'mock', id: createId(), name: 'New mock', enabled: true, ...partial };
}

export function newCollectionRequest(partial: Partial<CollectionRequest> = {}): CollectionRequest {
    return {
        kind: 'request',
        id: createId(),
        name: 'New request',
        description: '',
        request: emptyRequest(),
        assertions: [],
        example: '',
        ...partial
    };
}

export function newCollectionCall(kind: CollectionCall['kind']): CollectionCall {
    if (kind === 'request') return newCollectionRequest();
    const base = { id: createId(), description: '' };
    return kind === 'websocket'
        ? { ...base, kind, name: 'New WebSocket', data: defaultNodeData('websocket') }
        : { ...base, kind, name: 'New gRPC call', data: defaultNodeData('grpc') };
}

/** Fills fields missing from a stored or imported collection item with their defaults. */
export function collectionItemWithDefaults(item: CollectionItem): CollectionItem {
    switch (item.kind) {
        case 'folder': return { ...item, items: (item.items || []).map(collectionItemWithDefaults) };
        case 'websocket': return { ...item, description: item.description || '', data: withDefaults('websocket', item.data) };
        case 'grpc': return { ...item, description: item.description || '', data: withDefaults('grpc', item.data) };
        default: return { ...newCollectionRequest(), ...item, kind: 'request', request: withRequestDefaults(item.request) };
    }
}

export function newWorkflow(name: string): Workflow {
    const now = Date.now();
    const start: WorkflowNode = { id: createId(), type: 'start', name: 'Start', x: 80, y: 200, data: defaultNodeData('start') };
    return {
        id: createId(),
        schemaVersion: WORKFLOW_SCHEMA_VERSION,
        name,
        description: '',
        nodes: [start],
        links: [],
        variables: [],
        dataSet: null,
        createdAt: now,
        updatedAt: now
    };
}

/** Fills fields missing from stored or imported node data with their defaults. */
export function withDefaults<T extends NodeType>(type: T, data: Partial<NodeDataByType[T]> | undefined): NodeDataByType[T] {
    const base = defaultNodeData(type) as unknown as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...base, ...(data || {}) };
    for (const [key, value] of Object.entries(base)) {
        const current = merged[key];
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            merged[key] = { ...value, ...(current && typeof current === 'object' ? current : {}) };
        }
    }
    if (type === 'request') merged.request = withRequestDefaults((data as Partial<NodeDataByType['request']> | undefined)?.request);
    return merged as unknown as NodeDataByType[T];
}

/** Turns a node name into the identifier its results are published under: steps.<key>. */
export function stepKey(name: string): string {
    const key = name.trim().replace(/[^A-Za-z0-9_$]+/g, '_').replace(/^(\d)/, '_$1');
    return key || '_';
}
