import * as crypto from 'crypto';
import ScriptSandbox from '../../src/main/scheduler/script-sandbox';
import { ScriptInput } from '../../src/main/scheduler/script-runtime';

const sandbox = new ScriptSandbox();
const run = (script: string, extra: Partial<ScriptInput> = {}) =>
    sandbox.run({ script, vars: {}, env: { region: 'eu' }, row: null, steps: {}, ...extra });

describe('ScriptSandbox', () => {
    test('runs tests, logs and variables through ctx', async () => {
        const output = await run(`
            ctx.vars.count = 2;
            ctx.test('passes', () => ctx.expect(ctx.env.region).toBe('eu'));
            ctx.test('fails', () => ctx.expect(1).toBe(2));
            console.log('hello', { a: 1 });
        `);
        expect(output.error).toBeUndefined();
        expect(output.vars).toEqual({ count: 2 });
        expect(output.tests.map(t => [t.name, t.passed])).toEqual([['passes', true], ['fails', false]]);
        expect(output.logs).toEqual(['hello {\n  "a": 1\n}']);
    });

    test('lets a pre-request script change the request', async () => {
        const output = await run(`ctx.request.headers['X-Sig'] = ctx.hmac('sha256', 'key', ctx.request.body); ctx.request.body = { ok: true };`, {
            request: { method: 'post', url: 'https://api.test', headers: {}, body: 'payload' }
        });
        expect(output.request).toEqual({
            method: 'POST',
            url: 'https://api.test',
            headers: { 'X-Sig': crypto.createHmac('sha256', 'key').update('payload').digest('hex') },
            body: { ok: true }
        });
    });

    test('offers hashing, base64 and random values', async () => {
        const output = await run(`
            ctx.vars.md5 = ctx.hash('md5', 'abc');
            ctx.vars.sha = ctx.hash('SHA-256', 'abc', 'base64');
            ctx.vars.b64 = btoa('hi');
            ctx.vars.text = atob('aGk=');
            ctx.vars.uuid = ctx.uuid();
        `);
        expect(output.error).toBeUndefined();
        expect(output.vars.md5).toBe('900150983cd24fb0d6963f7d28e17f72');
        expect(output.vars.sha).toBe(crypto.createHash('sha256').update('abc').digest('base64'));
        expect(output.vars.b64).toBe('aGk=');
        expect(output.vars.text).toBe('hi');
        expect(output.vars.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect((await run(`ctx.hash('whirlpool', 'x')`)).error).toMatch(/Unknown hash/);
    });

    test('has no way out to Node.js, files or the network', async () => {
        const probes = [
            'typeof require', 'typeof process', 'typeof fetch', 'typeof XMLHttpRequest', 'typeof module', 'typeof Buffer',
            "typeof globalThis.process",
            "ctx.constructor.constructor('return typeof process')()"
        ];
        const output = await run(probes.map((probe, i) => `ctx.vars.p${i} = ${probe};`).join('\n'));
        expect(output.error).toBeUndefined();
        expect(Object.values(output.vars).every(value => value === 'undefined' || value === 'string')).toBe(true);
        expect(output.vars.p7).toBe('undefined');
    });

    test('stops an endless loop at the time limit', async () => {
        const started = Date.now();
        const output = await run('while (true) {}');
        expect(output.error).toMatch(/timed out after 2000 ms/);
        expect(Date.now() - started).toBeLessThan(5000);
        // The next script runs normally.
        expect((await run('ctx.vars.ok = true')).vars).toEqual({ ok: true });
    });

    test('stops a script that uses too much memory', async () => {
        const output = await run('const parts = []; while (true) parts.push("x".repeat(1e6));');
        expect(output.error).toBeTruthy();
        expect((await run('ctx.vars.ok = 1')).vars).toEqual({ ok: 1 });
    });

    test('reports syntax errors and keeps the variables it had', async () => {
        const output = await run('ctx.vars.a = ;', { vars: { kept: 1 } });
        expect(output.error).toBeTruthy();
        expect(output.vars).toEqual({ kept: 1 });
    });
});
