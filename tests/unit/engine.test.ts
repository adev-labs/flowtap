import { EventEmitter } from 'events';
import WorkflowRun, { MAX_NODE_RUNS, MAX_STEPS_WITH_BODIES, RunHost } from '../../src/main/scheduler/engine';
import { HttpResponse, memoryCookieJar, SendOptions } from '../../src/main/scheduler/node-http';
import type { PreparedRequest } from '../../src/main/scheduler/request-builder';
import { OAuthTokens } from '../../src/main/scheduler/oauth';
import { runScript } from '../../src/main/scheduler/script-runtime';
import { Environment, HttpRequestSpec, NodeType, RunRecord, Workflow, WorkflowNode } from '../../src/shared/scheduler';
import { defaultNodeData, emptyRequest, newAssertion, newExtraction, newWorkflow } from '../../src/shared/scheduler-defaults';

const send = jest.fn<Promise<HttpResponse>, [PreparedRequest, SendOptions]>();

type Handler = (request: { method: string; url: string; headers: Record<string, string>; body: string }) => { status: number; body: unknown; headers?: Record<string, string> };

function serve(handler: Handler): void {
    send.mockImplementation(async request => {
        const { status, body, headers } = handler(request);
        const text = typeof body === 'string' ? body : JSON.stringify(body);
        return { status, headers: { 'content-type': 'application/json', ...headers }, body: text, sizeBytes: text.length, durationMs: 5 };
    });
}

function host(): RunHost {
    const rules = Object.assign(new EventEmitter(), {
        setWorkflowRule: jest.fn(async () => undefined),
        removeWorkflowRules: jest.fn(async () => undefined)
    });
    return {
        connect: async () => ({ transport: { send }, cookies: memoryCookieJar(), label: 'profile "Default"' }),
        scripts: { run: async input => runScript(input) },
        inspector: { isRunning: () => false, rules },
        tokens: new OAuthTokens()
    };
}

class Builder {
    readonly workflow: Workflow = newWorkflow('Test');
    readonly start: WorkflowNode = this.workflow.nodes[0];

    add<T extends NodeType>(type: T, name: string, data: Partial<ReturnType<typeof defaultNodeData<T>>> = {}, extra: Partial<WorkflowNode> = {}): WorkflowNode {
        const node = { id: `${name}-id`, type, name, x: 0, y: 0, data: { ...defaultNodeData(type), ...data }, ...extra } as WorkflowNode;
        this.workflow.nodes.push(node);
        return node;
    }

    link(from: WorkflowNode, to: WorkflowNode, fromPort = 'out'): this {
        this.workflow.links.push({ id: `${from.id}->${to.id}:${fromPort}`, from: from.id, fromPort, to: to.id });
        return this;
    }

    request(name: string, method: HttpRequestSpec['method'], url: string, extra: Record<string, unknown> = {}): WorkflowNode {
        return this.add('request', name, { request: { ...emptyRequest(), method, url }, assertions: [newAssertion()], ...extra });
    }
}

async function run(builder: Builder, environment: Environment | null = null): Promise<RunRecord> {
    return new WorkflowRun(builder.workflow, environment, host(), () => undefined).execute({});
}

const stepNames = (record: RunRecord) => record.steps.map(s => s.nodeName);

beforeEach(() => send.mockReset());

describe('WorkflowRun', () => {
    it('passes extracted values to later steps and resolves templates in checks', async () => {
        serve(request => request.url.endsWith('/login')
            ? { status: 200, body: { token: 'abc' } }
            : { status: 200, body: { auth: request.headers.Authorization } });
        const b = new Builder();
        b.workflow.variables = [{ key: 'baseUrl', value: 'https://api.test', enabled: true }];
        const login = b.request('Login', 'POST', '{{baseUrl}}/login', { extract: [newExtraction({ variable: 'token', property: 'token' })] });
        const me = b.request('Me', 'GET', '{{baseUrl}}/me', {
            request: { ...emptyRequest(), url: '{{baseUrl}}/me', auth: { type: 'bearer', token: '{{token}}' } },
            assertions: [newAssertion({ source: 'jsonPath', property: 'auth', expected: 'Bearer {{token}}' })]
        });
        b.link(b.start, login).link(login, me);

        const record = await run(b);
        expect(record.status).toBe('passed');
        expect(send.mock.calls[1][0].url).toBe('https://api.test/me');
        expect(record.steps.find(s => s.nodeName === 'Me')!.assertions).toEqual([{ name: 'auth equals Bearer abc', passed: true }]);
        expect(record.variables).toEqual({ token: 'abc' });
    });

    it('fails the run on a failed check but keeps running the branch', async () => {
        serve(() => ({ status: 500, body: {} }));
        const b = new Builder();
        const first = b.request('First', 'GET', 'https://api.test/a');
        const log = b.add('log', 'After', { message: 'still here' });
        b.link(b.start, first).link(first, log);

        const record = await run(b);
        expect(record.status).toBe('failed');
        expect(stepNames(record)).toEqual(['First', 'After']);
        expect(record.steps[1].message).toBe('still here');
    });

    it('retries network errors and 5xx responses as configured', async () => {
        let calls = 0;
        serve(() => (++calls === 1 ? { status: 503, body: {} } : { status: 200, body: { ok: true } }));
        send.mockRejectedValueOnce(new Error('socket hang up'));
        const b = new Builder();
        const flaky = b.request('Flaky', 'GET', 'https://api.test/flaky', { retries: 2, retryDelayMs: 0 });
        b.link(b.start, flaky);

        const record = await run(b);
        expect(record.status).toBe('passed');
        expect(send).toHaveBeenCalledTimes(3);
        expect(record.logs.filter(entry => entry.message.startsWith('Attempt')).map(entry => entry.message)).toEqual([
            'Attempt 1 of 3 failed (socket hang up); retrying in 0 ms',
            'Attempt 2 of 3 failed (status 503); retrying in 0 ms'
        ]);
        expect(record.steps[0].message).toBe('Response after 3 attempts');
    });

    it('fetches an OAuth 2.0 token once and sends it as a Bearer header', async () => {
        serve(request => request.url === 'https://id.test/token'
            ? { status: 200, body: { access_token: 'secret-token', expires_in: 600 } }
            : { status: 200, body: { auth: request.headers.Authorization } });
        const b = new Builder();
        const auth = { type: 'oauth2' as const, tokenUrl: 'https://id.test/token', clientId: 'app', clientSecret: 's', scope: '', credentialsInHeader: true, grant: 'client_credentials' as const, authUrl: '', redirectUri: '', usePkce: false };
        const first = b.add('request', 'First', { request: { ...emptyRequest(), url: 'https://api.test/a', auth }, assertions: [newAssertion({ source: 'jsonPath', property: 'auth', expected: 'Bearer secret-token' })] });
        const second = b.add('request', 'Second', { request: { ...emptyRequest(), url: 'https://api.test/b', auth }, assertions: [] });
        b.link(b.start, first).link(first, second);

        const record = await run(b);
        expect(record.status).toBe('passed');
        expect(send.mock.calls.map(call => call[0].url)).toEqual(['https://id.test/token', 'https://api.test/a', 'https://api.test/b']);
        expect(record.steps[0].exchange!.request.headers.Authorization).toBe('Bearer ••••••');
    });

    it('stops a branch when a request cannot be sent', async () => {
        send.mockRejectedValue(new Error('connect ECONNREFUSED'));
        const b = new Builder();
        const first = b.request('First', 'GET', 'https://api.test/a');
        const after = b.add('log', 'After', { message: 'unreachable' });
        b.link(b.start, first).link(first, after);

        const record = await run(b);
        expect(record.status).toBe('failed');
        expect(stepNames(record)).toEqual(['First']);
        expect(record.steps[0].error).toContain('ECONNREFUSED');
    });

    it('follows only the matching condition branch, and the false branch when disabled', async () => {
        const build = (disabled: boolean) => {
            const b = new Builder();
            const condition = b.add('condition', 'Check', { expression: '1 + 1 == 2' }, { disabled });
            b.link(b.start, condition)
                .link(condition, b.add('log', 'Yes', { message: 'yes' }), 'true')
                .link(condition, b.add('log', 'No', { message: 'no' }), 'false');
            return b;
        };
        expect(stepNames(await run(build(false)))).toEqual(['Yes']);
        expect(stepNames(await run(build(true)))).toEqual(['No']);
    });

    it('routes a switch by value with a default port', async () => {
        const b = new Builder();
        b.workflow.variables = [{ key: 'plan', value: 'gold', enabled: true }];
        const sw = b.add('switch', 'Plan', { expression: 'vars.plan || env.plan', cases: ['free', 'pro'] });
        b.link(b.start, sw)
            .link(sw, b.add('log', 'Free', { message: 'f' }), 'free')
            .link(sw, b.add('log', 'Other', { message: 'o' }), 'default');
        const record = await run(b, { id: 'e', name: 'E', variables: [{ key: 'plan', value: 'free', enabled: true, secret: false }] });
        expect(stepNames(record)).toEqual(['Free']);
    });

    it('runs once per data-set row with the row in scope', async () => {
        serve(request => ({ status: 200, body: { echo: JSON.parse(request.body).user } }));
        const b = new Builder();
        b.workflow.dataSet = { name: 'users.csv', format: 'csv', content: 'user\nann\nbob\n' };
        const req = b.request('Echo', 'POST', 'https://api.test/echo', {
            request: { ...emptyRequest(), method: 'POST', url: 'https://api.test/echo', body: { mode: 'json', text: '{"user": "{{row.user}}"}', form: [] } },
            assertions: [newAssertion({ source: 'jsonPath', property: 'echo', expected: '{{row.user}}' })]
        });
        b.link(b.start, req);

        const record = await run(b);
        expect(record.status).toBe('passed');
        expect(record.iterations).toBe(2);
        expect(record.steps.map(s => s.iteration)).toEqual([0, 1]);
    });

    it('masks secret environment values in exchanges, logs and variables', async () => {
        serve(() => ({ status: 200, body: { echoed: 's3cr3t-value' } }));
        const b = new Builder();
        const req = b.request('Login', 'POST', 'https://api.test/login?key={{apiKey}}', { extract: [newExtraction({ variable: 'copy', property: 'echoed' })] });
        b.link(b.start, req);

        const record = await run(b, { id: 'e', name: 'E', variables: [{ key: 'apiKey', value: 's3cr3t-value', enabled: true, secret: true }] });
        expect(send.mock.calls[0][0].url).toContain('s3cr3t-value');
        expect(JSON.stringify(record)).not.toContain('s3cr3t-value');
    });

    it('masks secrets in final variables without breaking their JSON', async () => {
        serve(() => ({ status: 200, body: { count: 123, note: 'a "123" b' } }));
        const b = new Builder();
        const req = b.request('Count', 'GET', 'https://api.test/count', { extract: [newExtraction({ variable: 'count', property: 'count' }), newExtraction({ variable: 'note', property: 'note' })] });
        b.link(b.start, req);

        const record = await run(b, { id: 'e', name: 'E', variables: [{ key: 'pin', value: '123', enabled: true, secret: true }] });
        expect(record.status).toBe('passed');
        expect(record.variables).toMatchObject({ count: '••••••', note: 'a "••••••" b' });
    });

    it('runs script nodes with tests and shared variables', async () => {
        const b = new Builder();
        const script = b.add('script', 'Compute', { script: 'ctx.vars.total = 2 * 21; ctx.test("answer", () => ctx.expect(ctx.vars.total).toBe(42));' });
        const log = b.add('log', 'Show', { message: 'total={{vars.total}}' });
        b.link(b.start, script).link(script, log);

        const record = await run(b);
        expect(record.status).toBe('passed');
        expect(record.steps[0].assertions).toEqual([{ name: 'answer', passed: true }]);
        expect(record.steps[1].message).toBe('total=42');
    });

    it('fails an intercept step when the inspector is not running', async () => {
        const b = new Builder();
        b.link(b.start, b.add('intercept', 'Catch', { match: { url: '*/api/*', methods: [], bodyContains: '' } }));
        const record = await run(b);
        expect(record.status).toBe('failed');
        expect(record.steps[0].status).toBe('error');
        expect(record.steps[0].error).toContain('not running');
    });

    it('explains intercept nodes where there is no inspector at all', async () => {
        const b = new Builder();
        b.link(b.start, b.add('intercept', 'Catch', { match: { url: '*', methods: [], bodyContains: '' } }));
        const { inspector: _none, ...headless } = host();
        const record = await new WorkflowRun(b.workflow, null, headless, () => undefined).execute({});
        expect(record.status).toBe('failed');
        expect(record.steps[0].error).toContain('command-line runner');
    });

    it('stops a loop that never exits', async () => {
        const b = new Builder();
        const a = b.add('variables', 'A', { assignments: [] });
        const c = b.add('variables', 'B', { assignments: [] });
        b.link(b.start, a).link(a, c).link(c, a);

        const record = await run(b);
        expect(record.status).toBe('error');
        expect(record.logs.some(l => l.message.includes(String(MAX_NODE_RUNS)))).toBe(true);
    });

    it('drops bodies of old passed steps in long runs but keeps them for failures', async () => {
        serve(request => request.url.endsWith('/1') ? { status: 500, body: { row: 1 } } : { status: 200, body: { ok: true } });
        const b = new Builder();
        const rows = MAX_STEPS_WITH_BODIES + 5;
        b.workflow.dataSet = { name: 'ids.csv', format: 'csv', content: `id\n${Array.from({ length: rows }, (_, i) => i).join('\n')}\n` };
        const item = b.request('Item', 'GET', 'https://api.test/items/{{row.id}}');
        b.link(b.start, item);
        const record = await run(b);
        expect(record.steps).toHaveLength(rows);
        expect(record.steps[0].exchange?.response?.body).toContain('not kept');
        expect(record.steps[1].status).toBe('failed');
        expect(record.steps[1].exchange?.response?.body).toBe('{"row":1}');
        expect(record.steps[rows - 1].exchange?.response?.body).toBe('{"ok":true}');
    });
});
