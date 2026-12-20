import type { AssertionResult } from '../../shared/scheduler';

export interface ScriptRequest {
    method: string;
    url: string;
    headers: Record<string, string>;
    /** Text body; scripts may also assign an object, which is sent as JSON. */
    body: unknown;
}

export interface ScriptResponse {
    status: number;
    headers: Record<string, string>;
    /** Parsed JSON, or the text when the body is not JSON. */
    body: unknown;
    text: string;
    durationMs?: number;
}

export interface ScriptInput {
    script: string;
    vars: Record<string, unknown>;
    env: Record<string, string>;
    row: Record<string, unknown> | null;
    steps: Record<string, unknown>;
    request?: ScriptRequest;
    response?: ScriptResponse;
}

export interface ScriptOutput {
    tests: AssertionResult[];
    logs: string[];
    vars: Record<string, unknown>;
    /** The request as the script left it; pre-request scripts may change it. */
    request: ScriptRequest | null;
    error?: string;
}

/**
 * Runs a user script against the `ctx` API:
 *
 *   ctx.vars       run variables, readable and writable
 *   ctx.env        environment values (read-only)
 *   ctx.row        the current data-set row, or null
 *   ctx.steps      results of earlier steps, by step key
 *   ctx.request    the outgoing request (pre-request scripts may change it)
 *   ctx.response   the response (post-response scripts)
 *   ctx.test(name, fn), ctx.expect(value), ctx.log(...values), ctx.get(value, path), ctx.uuid()
 *   ctx.hash(algorithm, text, encoding), ctx.hmac(algorithm, key, text, encoding)
 *
 * This function is serialized with toString() and evaluated inside the script
 * sandbox, so it must stay self-contained: no imports and no references to
 * anything outside its own body.
 */
export function runScript(input: ScriptInput): ScriptOutput {
    const tests: AssertionResult[] = [];
    const logs: string[] = [];
    const vars: Record<string, unknown> = input.vars || {};

    const format = (value: unknown): string => {
        if (typeof value === 'string') return value;
        try {
            return JSON.stringify(value, null, 2) ?? String(value);
        } catch {
            return String(value);
        }
    };
    const short = (value: unknown): string => {
        const text = typeof value === 'string' ? JSON.stringify(value) : format(value).replace(/\s+/g, ' ');
        return text.length > 120 ? `${text.slice(0, 120)}…` : text;
    };
    const typeOf = (value: unknown): string => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
    const deepEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

    const get = (value: unknown, path: string): unknown => {
        const parts = String(path).replace(/^\$\.?/, '').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
        let current: unknown = value;
        for (const part of parts) {
            if (current === null || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, part)) return undefined;
            current = (current as Record<string, unknown>)[part];
        }
        return current;
    };

    /** Type names: string, number, integer, boolean, array, object, null, any; with T[], T? and A|B. */
    const isType = (value: unknown, expression: string): boolean => expression.split('|').some(raw => {
        let type = raw.trim().toLowerCase();
        if (type.endsWith('?')) {
            if (value === null || value === undefined) return true;
            type = type.slice(0, -1);
        }
        if (type.endsWith('[]')) return Array.isArray(value) && value.every(item => isType(item, type.slice(0, -2)));
        if (type === 'any') return value !== undefined;
        if (type === 'integer') return Number.isInteger(value);
        return typeOf(value) === type;
    });

    /** Schema: a type string, [itemSchema] or { key: schema, "optional?": schema }. */
    const schemaErrors = (actual: unknown, schema: unknown, path: string): string[] => {
        const where = path || '$';
        if (typeof schema === 'string') return isType(actual, schema) ? [] : [`${where}: expected ${schema}, got ${typeOf(actual)}`];
        if (Array.isArray(schema)) {
            if (!Array.isArray(actual)) return [`${where}: expected array, got ${typeOf(actual)}`];
            return schema.length ? actual.flatMap((item, i) => schemaErrors(item, schema[0], `${where}[${i}]`)) : [];
        }
        if (schema && typeof schema === 'object') {
            if (typeOf(actual) !== 'object') return [`${where}: expected object, got ${typeOf(actual)}`];
            return Object.entries(schema).flatMap(([rawKey, child]) => {
                const optional = rawKey.endsWith('?');
                const key = optional ? rawKey.slice(0, -1) : rawKey;
                const value = (actual as Record<string, unknown>)[key];
                if (value === undefined) return optional ? [] : [`${where}.${key}: missing`];
                return schemaErrors(value, child, `${where}.${key}`);
            });
        }
        return [];
    };

    const expect = (actual: unknown) => {
        const build = (negate: boolean) => {
            const check = (passed: boolean, description: string, detail?: string) => {
                if (passed === negate) {
                    throw new Error(`Expected ${short(actual)} ${negate ? 'not ' : ''}${description}${detail ? ` (${detail})` : ''}`);
                }
            };
            return {
                toBe: (expected: unknown) => check(actual === expected, `to be ${short(expected)}`),
                toEqual: (expected: unknown) => check(deepEqual(actual, expected), `to equal ${short(expected)}`),
                toContain: (item: unknown) => check(
                    typeof actual === 'string' ? actual.includes(String(item)) : Array.isArray(actual) && actual.some(v => deepEqual(v, item)),
                    `to contain ${short(item)}`
                ),
                toBeGreaterThan: (n: number) => check(Number(actual) > n, `to be greater than ${n}`),
                toBeLessThan: (n: number) => check(Number(actual) < n, `to be less than ${n}`),
                toBeDefined: () => check(actual !== undefined, 'to be defined'),
                toBeTruthy: () => check(!!actual, 'to be truthy'),
                toMatch: (pattern: string | RegExp) => check(new RegExp(pattern).test(String(actual)), `to match ${pattern}`),
                toHaveLength: (n: number) => check((actual as { length?: number })?.length === n, `to have length ${n}`),
                toHaveProperty: (path: string) => check(get(actual, path) !== undefined, `to have property "${path}"`),
                toBeType: (type: string) => check(isType(actual, type), `to be of type ${type}`),
                toMatchSchema: (schema: unknown) => {
                    const errors = schemaErrors(actual, schema, '');
                    check(errors.length === 0, 'to match the schema', errors.slice(0, 5).join('; '));
                }
            };
        };
        return Object.assign(build(false), { not: build(true) });
    };

    const request = input.request ? { ...input.request, headers: { ...input.request.headers } } : null;

    type Host = { hash(...args: string[]): string; hmac(...args: string[]): string };
    const host = (): Host => {
        const found = (globalThis as { __host?: Host }).__host;
        if (!found) throw new Error('Hashing is not available here');
        return found;
    };

    const ctx = Object.freeze({
        vars,
        env: Object.freeze({ ...input.env }),
        row: input.row,
        steps: input.steps,
        request,
        response: input.response || null,
        get,
        expect,
        uuid(): string {
            const bytes = crypto.getRandomValues(new Uint8Array(16));
            bytes[6] = (bytes[6] & 0x0f) | 0x40;
            bytes[8] = (bytes[8] & 0x3f) | 0x80;
            const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
            return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        },
        test(name: string, fn: () => void) {
            try {
                fn();
                tests.push({ name: String(name), passed: true });
            } catch (err) {
                tests.push({ name: String(name), passed: false, message: err instanceof Error ? err.message : String(err) });
            }
        },
        log(...values: unknown[]) {
            logs.push(values.map(format).join(' '));
        },
        hash(algorithm: string, text: unknown, encoding = 'hex'): string {
            return host().hash(String(algorithm), format(text), String(encoding));
        },
        hmac(algorithm: string, key: unknown, text: unknown, encoding = 'hex'): string {
            return host().hmac(String(algorithm), format(key), format(text), String(encoding));
        }
    });
    const console = Object.freeze({ log: ctx.log, info: ctx.log, warn: ctx.log, error: ctx.log, debug: ctx.log });

    let error: string | undefined;
    try {
        new Function('ctx', 'console', `"use strict";\n${input.script}`)(ctx, console);
    } catch (err) {
        error = err instanceof Error ? err.message : String(err);
    }

    let outputVars: Record<string, unknown> = input.vars;
    try {
        outputVars = JSON.parse(JSON.stringify(vars));
    } catch (err) {
        error = error || `ctx.vars must hold JSON values: ${err instanceof Error ? err.message : String(err)}`;
    }

    let outputRequest: ScriptRequest | null = null;
    if (request) {
        outputRequest = {
            method: String(request.method).toUpperCase(),
            url: String(request.url),
            headers: Object.fromEntries(Object.entries(request.headers || {}).map(([k, v]) => [k, String(v)])),
            body: request.body
        };
    }
    return { tests, logs, vars: outputVars, request: outputRequest, error };
}
