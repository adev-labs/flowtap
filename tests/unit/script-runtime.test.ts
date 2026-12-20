import { runScript, ScriptInput } from '../../src/main/scheduler/script-runtime';

const input = (overrides: Partial<ScriptInput>): ScriptInput => ({
    script: '',
    vars: {},
    env: { baseUrl: 'https://api.example.com' },
    row: null,
    steps: {},
    ...overrides
});

const response = {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    body: { user: { id: 7, name: 'Alice', tags: ['a', 'b'] } },
    text: '{"user":{"id":7}}',
    durationMs: 120
};

describe('runScript', () => {
    test('records tests written with ctx.test and ctx.expect', () => {
        const output = runScript(input({
            response,
            script: `
                ctx.test('status is 200', () => ctx.expect(ctx.response.status).toBe(200));
                ctx.test('has a name', () => ctx.expect(ctx.response.body).toHaveProperty('user.name'));
                ctx.test('matches schema', () => ctx.expect(ctx.response.body).toMatchSchema({ user: { id: 'integer', name: 'string', tags: 'string[]', 'email?': 'string' } }));
                ctx.test('is fast', () => ctx.expect(ctx.response.durationMs).toBeLessThan(100));
                ctx.test('negation', () => ctx.expect(ctx.response.body.user.tags).not.toContain('z'));
            `
        }));
        expect(output.error).toBeUndefined();
        expect(output.tests.map(t => t.passed)).toEqual([true, true, true, false, true]);
        expect(output.tests[3].message).toContain('less than 100');
    });

    test('writes variables and logs', () => {
        const output = runScript(input({
            response,
            script: `ctx.vars.userId = ctx.response.body.user.id; ctx.log('id', ctx.vars.userId, { ok: true });`
        }));
        expect(output.vars).toEqual({ userId: 7 });
        expect(output.logs[0]).toContain('id 7');
    });

    test('lets pre-request scripts change the request', () => {
        const output = runScript(input({
            request: { method: 'post', url: 'https://a.test', headers: {}, body: '' },
            script: `ctx.request.headers['X-Trace'] = 'abc'; ctx.request.body = { name: ctx.env.baseUrl };`
        }));
        expect(output.request).toEqual({ method: 'POST', url: 'https://a.test', headers: { 'X-Trace': 'abc' }, body: { name: 'https://api.example.com' } });
    });

    test('reports script errors without throwing', () => {
        const output = runScript(input({ script: 'ctx.missing.call();' }));
        expect(output.error).toMatch(/undefined/);
    });

    test('rejects variables that are not JSON', () => {
        const output = runScript(input({ script: 'ctx.vars.loop = {}; ctx.vars.loop.self = ctx.vars.loop;' }));
        expect(output.error).toMatch(/JSON/);
    });

    test('is self-contained so it can be serialized into the sandbox', () => {
        const rebuilt = new Function(`return (${runScript.toString()})`)() as typeof runScript;
        expect(rebuilt(input({ script: 'ctx.vars.a = 1' })).vars).toEqual({ a: 1 });
    });
});
