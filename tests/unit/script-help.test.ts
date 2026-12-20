import { runScript } from '../../src/main/scheduler/script-runtime';
import { CTX_MEMBERS, MATCHERS, SNIPPETS } from '../../src/renderer/scheduler/script-help';

/** Fills snippet fields with their placeholder text, as accepting a snippet does. */
const fill = (code: string) => code.replace(/\$\{([^}]*)\}/g, (_m, text) => text);

describe('script help', () => {
    test('every snippet runs against a sample request and response', () => {
        for (const snippet of SNIPPETS) {
            const output = runScript({
                script: fill(snippet.code),
                vars: {},
                env: { secret: 's', baseUrl: 'https://api.example.com' },
                row: null,
                steps: {},
                request: { method: 'POST', url: 'https://api.example.com', headers: {}, body: '{"field":1}' },
                response: { status: 200, headers: { 'content-type': 'application/json' }, body: { items: [{ id: 1 }], token: 't' }, text: '{}', durationMs: 5 }
            });
            expect({ snippet: snippet.label, error: output.error }).toEqual({ snippet: snippet.label, error: undefined });
        }
    });

    test('documents every matcher and ctx method the runtime offers', () => {
        const output = runScript({
            script: `ctx.vars.ctx = Object.keys(ctx).sort(); ctx.vars.matchers = Object.keys(ctx.expect(1)).filter(k => k !== 'not').sort();`,
            vars: {}, env: {}, row: null, steps: {}
        });
        expect(output.vars.ctx).toEqual(CTX_MEMBERS.map(m => m.name).sort());
        expect(output.vars.matchers).toEqual(MATCHERS.map(m => m.name).sort());
    });

    test('ctx.uuid returns version 4 UUIDs', () => {
        const output = runScript({ script: 'ctx.vars.a = ctx.uuid(); ctx.vars.b = ctx.uuid();', vars: {}, env: {}, row: null, steps: {} });
        expect(output.vars.a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(output.vars.a).not.toBe(output.vars.b);
    });
});
