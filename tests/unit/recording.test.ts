import { InterceptEvent } from '../../src/main/scheduler/addon-rules';
import { inferSchema, isApiCall, recordedWorkflow } from '../../src/main/scheduler/recording';
import { validateJsonSchema } from '../../src/shared/json-schema';
import { WorkflowNodeOf } from '../../src/shared/scheduler';

function exchange(partial: Partial<InterceptEvent>): InterceptEvent {
    return {
        ruleId: 'record:1', action: 'record', timestamp: 0, method: 'GET', url: 'https://api.test/', requestHeaders: {}, requestBody: '',
        status: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: '', ...partial
    };
}

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.c2Vzc2lvbg.c2lnbmF0dXJl';

const session: InterceptEvent[] = [
    exchange({
        method: 'POST', url: 'https://api.test/v1/login',
        requestHeaders: { 'content-type': 'application/json', 'user-agent': 'Chrome', cookie: 'a=b', 'sec-fetch-mode': 'cors', accept: 'application/json' },
        requestBody: '{"user":"ann","password":"pw"}',
        responseBody: JSON.stringify({ access_token: TOKEN, user: { id: 'u-1842', name: 'Ann' } })
    }),
    exchange({
        method: 'POST', url: 'https://api.test/v1/orders',
        requestHeaders: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json; charset=utf-8' },
        requestBody: '{"owner":"u-1842","items":[{"sku":"A1","qty":2}]}',
        status: 201, responseBody: JSON.stringify({ id: 90211, total: 19.5, note: null })
    }),
    exchange({
        url: 'https://api.test/v1/orders/90211?expand=items&owner=u-1842',
        requestHeaders: { authorization: `Bearer ${TOKEN}`, 'if-none-match': '"abc"' },
        status: 304, responseHeaders: {}, responseBody: ''
    })
];

describe('recording traffic into a workflow', () => {
    test('keeps API calls and skips pages, scripts, styles, images and preflights', () => {
        expect(isApiCall(exchange({ url: 'https://api.test/v1/users' }))).toBe(true);
        expect(isApiCall(exchange({ url: 'https://api.test/graphql', method: 'POST', responseHeaders: { 'content-type': 'application/graphql-response+json' } }))).toBe(true);
        expect(isApiCall(exchange({ url: 'https://api.test/v1/users', responseHeaders: {}, status: 204 }))).toBe(true);
        expect(isApiCall(exchange({ url: 'https://app.test/', responseHeaders: { 'content-type': 'text/html; charset=utf-8' } }))).toBe(false);
        expect(isApiCall(exchange({ url: 'https://app.test/main.4f2a.js', responseHeaders: {} }))).toBe(false);
        expect(isApiCall(exchange({ url: 'https://cdn.test/logo', responseHeaders: { 'content-type': 'image/png' } }))).toBe(false);
        expect(isApiCall(exchange({ method: 'OPTIONS', url: 'https://api.test/v1/users' }))).toBe(false);
    });

    test('chains one request node per exchange from Start, with checks', () => {
        const { workflow } = recordedWorkflow(session, 'Checkout');
        const [start, login, create, read] = workflow.nodes as WorkflowNodeOf<'request'>[];
        expect(workflow.name).toBe('Checkout');
        expect(workflow.nodes.map(node => node.name)).toEqual(['Start', 'POST /v1/login', 'POST /v1/orders', 'GET /v1/orders/90211']);
        expect(workflow.links.map(link => [link.from, link.to])).toEqual([[start.id, login.id], [login.id, create.id], [create.id, read.id]]);
        expect(create.data.assertions[0]).toMatchObject({ source: 'status', operator: 'equals', expected: '201' });
        // A 304 came from the browser's cache headers, which the replay leaves out.
        expect(read.data.assertions).toEqual([expect.objectContaining({ source: 'status', operator: 'lessThan', expected: '400' })]);
        expect(read.data.request.headers.map(h => h.key)).toEqual(['authorization']);
    });

    test('leaves out headers the browser or the run adds, and the type the body mode sends', () => {
        const { workflow } = recordedWorkflow(session, 'Checkout');
        const login = workflow.nodes[1] as WorkflowNodeOf<'request'>;
        expect(login.data.request.headers.map(h => h.key)).toEqual(['user-agent', 'accept']);
        expect(login.data.request.body.mode).toBe('json');
        expect(JSON.parse(login.data.request.body.text)).toEqual({ user: 'ann', password: 'pw' });
    });

    test('turns values from responses into variables where later requests send them', () => {
        const { workflow, notes } = recordedWorkflow(session, 'Checkout');
        const [, login, create, read] = workflow.nodes as WorkflowNodeOf<'request'>[];
        expect(login.data.extract.map(e => [e.variable, e.source, e.property])).toEqual([
            ['accessToken', 'jsonPath', 'access_token'],
            ['userId', 'jsonPath', 'user.id']
        ]);
        expect(create.data.extract.map(e => [e.variable, e.property])).toEqual([['orderId', 'id']]);
        expect(create.data.request.headers[0].value).toBe('Bearer {{ accessToken }}');
        expect(create.data.request.body.text).toContain('"owner": "{{ userId }}"');
        expect(read.data.request.url).toBe('https://api.test/v1/orders/{{ orderId }}');
        expect(read.data.request.query).toEqual([
            { key: 'expand', value: 'items', enabled: true },
            { key: 'owner', value: '{{ userId }}', enabled: true }
        ]);
        // Nothing was left for a workflow variable.
        expect(workflow.variables).toEqual([]);
        expect(notes).toEqual([]);
    });

    test('keeps numbers numbers when a JSON body sends a recorded id', () => {
        const { workflow } = recordedWorkflow([
            session[1],
            exchange({ method: 'POST', url: 'https://api.test/v1/payments', requestHeaders: { 'content-type': 'application/json' }, requestBody: '{"order":90211,"note":"order 90211"}' })
        ], 'Pay');
        const pay = workflow.nodes[2] as WorkflowNodeOf<'request'>;
        expect(pay.data.request.body.text).toBe('{\n  "order": {{ orderId }},\n  "note": "order 90211"\n}');
    });

    test('moves an Authorization no response handed out into one workflow variable', () => {
        const { workflow, notes } = recordedWorkflow([
            exchange({ url: 'https://api.test/a', requestHeaders: { authorization: 'Basic YW5uOnB3' } }),
            exchange({ url: 'https://api.test/b', requestHeaders: { authorization: 'Basic YW5uOnB3' } })
        ], 'Basic');
        expect(workflow.variables).toEqual([{ key: 'authorization', value: 'Basic YW5uOnB3', enabled: true }]);
        expect(workflow.nodes.slice(1).map(node => (node as WorkflowNodeOf<'request'>).data.request.headers[0].value)).toEqual(['{{ authorization }}', '{{ authorization }}']);
        expect(notes[0]).toContain('environment secret');
    });

    test('keeps forms, GraphQL and redirects as they were sent', () => {
        const { workflow, notes } = recordedWorkflow([
            exchange({ method: 'POST', url: 'https://api.test/login', requestHeaders: { 'content-type': 'application/x-www-form-urlencoded' }, requestBody: 'user=ann&next=%2Fhome', status: 302, responseHeaders: { location: '/home' } }),
            exchange({ method: 'POST', url: 'https://api.test/graphql', requestHeaders: { 'content-type': 'application/json' }, requestBody: '{"query":"query { me { id } }","variables":{"x":1}}' }),
            exchange({ method: 'PUT', url: 'https://api.test/upload', requestHeaders: { 'content-type': 'image/png' }, requestBody: '[binary, 2048 bytes]' })
        ], 'Mixed');
        const [, login, graphql, upload] = workflow.nodes as WorkflowNodeOf<'request'>[];
        expect(login.data.request.body).toMatchObject({ mode: 'form', form: [{ key: 'user', value: 'ann', enabled: true }, { key: 'next', value: '/home', enabled: true }] });
        expect(login.data.request.headers).toEqual([]);
        expect(login.data.request.followRedirects).toBe(false);
        expect(graphql.data.request.body).toMatchObject({ mode: 'graphql', graphql: { query: 'query { me { id } }', variables: '{\n  "x": 1\n}' } });
        expect(upload.data.request.body).toMatchObject({ mode: 'text', text: '[binary, 2048 bytes]' });
        expect(upload.data.request.headers).toEqual([{ key: 'content-type', value: 'image/png', enabled: true }]);
        expect(notes[0]).toContain('placeholder');
    });

    test('checks that JSON responses keep their shape', () => {
        const { workflow } = recordedWorkflow([session[0]], 'Login');
        const login = workflow.nodes[1] as WorkflowNodeOf<'request'>;
        const schema = JSON.parse(login.data.assertions[1].expected);
        expect(schema.title).toBe('POST /v1/login response');
        expect(validateJsonSchema({ access_token: 'other', user: { id: 'u-2', name: 'Bob' } }, schema)).toEqual([]);
        expect(validateJsonSchema({ user: { id: 7, name: 'Bob' } }, schema).join('\n')).toMatch(/access_token[\s\S]*expected string/);
    });

    test('infers array items from every element, widening where they differ', () => {
        const schema = inferSchema([{ id: 1, tag: 'a', price: 2 }, { id: 2, tag: null, price: 2.5 }, { id: 3, tag: 'b' }]);
        expect(schema).toEqual({
            type: 'array',
            items: {
                type: 'object',
                properties: { id: { type: 'number' }, tag: { type: 'string', nullable: true }, price: { type: 'number' } },
                required: ['id']
            }
        });
        expect(inferSchema({ a: null })).toEqual({ type: 'object', properties: { a: {} }, required: [] });
    });

    test('requires only top-level fields, and checks the types of nested ones that are there', () => {
        const schema = inferSchema({ id: 1, headers: { accept: '*/*', 'x-extra': '1' }, items: [{ sku: 'A', meta: { color: 'red' } }] });
        expect(validateJsonSchema({ id: 2, headers: { accept: 'json' }, items: [{ meta: {} }] }, schema)).toEqual([]);
        expect(validateJsonSchema({ id: 2, headers: { accept: 5 }, items: [] }, schema)).toEqual(['$.headers.accept: expected string, got integer']);
        expect(validateJsonSchema({ headers: {}, items: [] }, schema)[0]).toContain('id');
        // Records of a top-level list keep their fields required.
        expect(validateJsonSchema([{ id: 1 }, {}], inferSchema([{ id: 1 }, { id: 2 }]))[0]).toContain('id');
    });
});
