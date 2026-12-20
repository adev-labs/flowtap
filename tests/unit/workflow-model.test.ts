import { normalizeWorkflow } from '../../src/main/scheduler/normalize';
import { toJUnit, summarize } from '../../src/main/scheduler/reports';
import { prepareRequest, maskSecrets } from '../../src/main/scheduler/request-builder';
import { parseCsv } from '../../src/shared/data-set';
import { emptyRequest } from '../../src/shared/scheduler-defaults';
import { RunRecord } from '../../src/shared/scheduler';

describe('workflow normalization', () => {
    test('drops unknown node types and links to missing nodes', () => {
        const workflow = normalizeWorkflow({
            schemaVersion: 2,
            nodes: [
                { id: 's', type: 'start', name: 'Start', x: 0, y: 0 },
                { id: 'x', type: 'teleport', name: 'Unknown', x: 0, y: 0 },
                { id: 'l', type: 'log', name: 'Log', x: 0, y: 0 }
            ],
            links: [
                { id: 'a', from: 's', fromPort: 'out', to: 'l' },
                { id: 'b', from: 's', fromPort: 'out', to: 'x' },
                { id: 'c', from: 'gone', fromPort: 'out', to: 'l' }
            ]
        });
        expect(workflow.nodes.map(n => n.id)).toEqual(['s', 'l']);
        expect(workflow.links).toEqual([{ id: 'a', from: 's', fromPort: 'out', to: 'l' }]);
    });

    test('fills missing fields of current workflows', () => {
        const workflow = normalizeWorkflow({ schemaVersion: 2, id: 'w', name: 'X', nodes: [{ id: 'r', type: 'request', name: 'R', x: 0, y: 0, data: { timeoutSec: 5 } }], links: [] });
        const node = workflow.nodes[0];
        expect(node.type === 'request' && node.data.request.method).toBe('GET');
        expect(node.type === 'request' && node.data.timeoutSec).toBe(5);
    });

    test('keeps WebSocket and gRPC nodes and fills their defaults', () => {
        const workflow = normalizeWorkflow({ nodes: [
            { id: 'w', type: 'websocket', name: 'WS', x: 0, y: 0, data: { url: 'ws://x' } },
            { id: 'g', type: 'grpc', name: 'gRPC', x: 0, y: 0, data: { address: 'x:1' } }
        ], links: [{ from: 'w', to: 'g' }] });
        expect(workflow.nodes.map(n => n.type)).toEqual(['websocket', 'grpc']);
        expect(workflow.links).toHaveLength(1);
        const [ws, grpc] = workflow.nodes;
        expect(ws.type === 'websocket' && ws.data.timeoutSec).toBe(10);
        expect(grpc.type === 'grpc' && grpc.data.protoSource).toBe('reflection');
    });

    test('reads hand-written workflows without a schema version as current ones', () => {
        const workflow = normalizeWorkflow({
            name: 'Hand-written',
            nodes: [{ id: 's', type: 'start', name: 'Start', x: 0, y: 0 }, { id: 'l', type: 'log', name: 'Log', x: 0, y: 0, data: { message: 'hi' } }],
            links: [{ from: 's', fromPort: 'out', to: 'l' }]
        });
        expect(workflow.links).toMatchObject([{ id: expect.any(String), from: 's', fromPort: 'out', to: 'l' }]);
        const log = workflow.nodes[1];
        expect(log.type === 'log' && log.data.message).toBe('hi');
    });
});

describe('request preparation', () => {
    test('resolves templates, query, auth and JSON bodies', () => {
        const spec = { ...emptyRequest(), method: 'POST' as const, url: '{{baseUrl}}/users' };
        spec.query = [{ key: 'page', value: '{{page}}', enabled: true }, { key: 'off', value: '1', enabled: false }];
        spec.headers = [{ key: 'X-Id', value: '{{$string(id)}}', enabled: true }];
        spec.body = { ...spec.body, mode: 'json', text: '{"name": "{{name}}"}' };
        spec.auth = { type: 'bearer', token: '{{token}}' };
        const { request, problems } = prepareRequest(spec, { baseUrl: 'https://api.example.com', page: 2, token: 't0k', name: 'Alice', id: 5 });
        expect(request).toEqual({
            method: 'POST',
            url: 'https://api.example.com/users?page=2',
            headers: { 'X-Id': '5', Authorization: 'Bearer t0k', 'Content-Type': 'application/json' },
            body: '{"name": "Alice"}'
        });
        expect(problems).toEqual([]);
    });

    test('reports unresolved variables and adds a scheme when missing', () => {
        const { request, problems } = prepareRequest({ ...emptyRequest(), url: 'example.com/{{id}}' }, {});
        expect(request.url).toBe('https://example.com/');
        expect(problems).toEqual(['Unresolved variable "id"']);
    });

    test('masks secrets', () => {
        expect(maskSecrets('Bearer abc123 and abc123', ['abc123'])).toBe('Bearer •••••• and ••••••');
        // A secret that contains a shorter one is masked whole.
        expect(maskSecrets('token abc123', ['abc', 'abc123'])).toBe('token ••••••');
    });
});

describe('data sets', () => {
    test('parses quoted CSV fields', () => {
        expect(parseCsv('email,note\r\na@x.test,"hello, ""world"""\nb@x.test,\n')).toEqual([
            { email: 'a@x.test', note: 'hello, "world"' },
            { email: 'b@x.test', note: '' }
        ]);
    });
});

describe('reports', () => {
    const run: RunRecord = {
        id: 'r', workflowId: 'w', workflowName: 'Checkout <smoke>', environmentName: 'staging', status: 'failed',
        startedAt: 0, finishedAt: 1500, iterations: 1, activeNodeIds: [], logs: [], variables: {},
        steps: [
            { id: '1', nodeId: 'a', nodeName: 'Login', nodeType: 'request', iteration: 0, status: 'passed', startedAt: 0, durationMs: 120, assertions: [{ name: 'Status equals 200', passed: true }], exchange: { request: { method: 'POST', url: 'https://a.test/login', headers: {}, body: '' }, response: { status: 200, headers: {}, body: '', sizeBytes: 0 } } },
            { id: '2', nodeId: 'b', nodeName: 'Cart', nodeType: 'request', iteration: 0, status: 'failed', startedAt: 0, durationMs: 80, assertions: [{ name: 'total equals 3', passed: false, message: 'Actual: 2' }] }
        ]
    };

    test('summarizes a run', () => {
        expect(summarize(run)).toEqual({ requests: 1, assertionsPassed: 1, assertionsFailed: 1, failedSteps: 1 });
    });

    test('writes escaped JUnit XML', () => {
        const xml = toJUnit(run);
        expect(xml).toContain('<testsuite name="Checkout &lt;smoke&gt;" tests="2" failures="1" errors="0"');
        expect(xml).toContain('<failure message="total equals 3">total equals 3: Actual: 2</failure>');
    });
});
