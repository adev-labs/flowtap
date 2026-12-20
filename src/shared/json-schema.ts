/*
 * Validates JSON values against JSON Schema, as response contracts from OpenAPI documents
 * use it: draft 2020-12 and draft 4 keywords, plus OpenAPI 3.0's nullable and boolean
 * exclusiveMinimum/exclusiveMaximum. References are local (#/...) to the schema given.
 * Annotations such as title, description, example and readOnly are ignored.
 */

type Schema = boolean | { [keyword: string]: unknown };

const MAX_ERRORS = 5;
const MAX_DEPTH = 64;

const FORMATS: Record<string, RegExp> = {
    'date-time': /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})$/,
    date: /^\d{4}-\d{2}-\d{2}$/,
    time: /^\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})?$/,
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    uri: /^[a-z][a-z0-9+.-]*:\S*$/i,
    ipv4: /^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)$/
};

function typeOf(value: unknown): string {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
    return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
    const actual = typeOf(value);
    return actual === type || (type === 'number' && actual === 'integer');
}

function deepEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return keysA.length === keysB.length && keysA.every(key => deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

function childPath(path: string, key: string | number): string {
    if (typeof key === 'number') return `${path}[${key}]`;
    return /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function show(value: unknown): string {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

class Validator {
    readonly errors: string[] = [];

    constructor(private readonly root: Schema) {}

    private resolve(ref: string): Schema {
        if (!ref.startsWith('#')) throw new Error(`Only local references are supported, not "${ref}"`);
        const target = ref.slice(1).split('/').filter(Boolean)
            .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~')], this.root);
        if (target === undefined) throw new Error(`The schema has no "${ref}"`);
        return target as Schema;
    }

    private fail(path: string, message: string): void {
        this.errors.push(`${path}: ${message}`);
    }

    /** True when the value matches; records why not unless quiet. */
    check(value: unknown, schema: Schema, path: string, depth = 0, quiet = false): boolean {
        if (schema === true || schema === undefined) return true;
        if (schema === false) {
            if (!quiet) this.fail(path, 'no value is allowed here');
            return false;
        }
        if (depth > MAX_DEPTH) throw new Error('The schema nests too deeply or refers to itself without end');
        const sub = quiet ? new Validator(this.root) : this;
        const before = sub.errors.length;
        sub.checkKeywords(value, schema, path, depth);
        return sub.errors.length === before;
    }

    private checkKeywords(value: unknown, s: { [keyword: string]: unknown }, path: string, depth: number): void {
        if (typeof s.$ref === 'string') {
            this.check(value, this.resolve(s.$ref), path, depth + 1);
            // Draft 4 and OpenAPI 3.0 ignore keywords next to $ref; 2020-12 applies them, which is the same here.
        }

        if (value === null && s.nullable === true) return;
        const types = s.type === undefined ? null : ([] as unknown[]).concat(s.type).map(String);
        if (types && !types.some(type => matchesType(value, type))) {
            this.fail(path, `expected ${types.join(' or ')}${s.nullable === true ? ' or null' : ''}, got ${typeOf(value)}`);
            return;
        }
        if (Array.isArray(s.enum) && !s.enum.some(option => deepEqual(option, value))) this.fail(path, `${show(value)} is not one of ${show(s.enum)}`);
        if ('const' in s && !deepEqual(s.const, value)) this.fail(path, `expected ${show(s.const)}, got ${show(value)}`);

        if (typeof value === 'number') this.checkNumber(value, s, path);
        if (typeof value === 'string') this.checkString(value, s, path);
        if (Array.isArray(value)) this.checkArray(value, s, path, depth);
        else if (value !== null && typeof value === 'object') this.checkObject(value as Record<string, unknown>, s, path, depth);

        if (Array.isArray(s.allOf)) for (const part of s.allOf) this.check(value, part as Schema, path, depth + 1);
        if (Array.isArray(s.anyOf) && !s.anyOf.some(part => this.check(value, part as Schema, path, depth + 1, true))) {
            this.fail(path, 'matches none of the allowed schemas (anyOf)');
        }
        if (Array.isArray(s.oneOf)) {
            const matching = s.oneOf.filter(part => this.check(value, part as Schema, path, depth + 1, true)).length;
            if (matching !== 1) this.fail(path, matching ? `matches ${matching} schemas, but oneOf allows exactly one` : 'matches none of the allowed schemas (oneOf)');
        }
        if (s.not !== undefined && this.check(value, s.not as Schema, path, depth + 1, true)) this.fail(path, 'matches a schema it must not match');
    }

    private checkNumber(value: number, s: Record<string, unknown>, path: string): void {
        const num = (key: string) => (typeof s[key] === 'number' ? (s[key] as number) : undefined);
        const minimum = num('minimum');
        const maximum = num('maximum');
        // OpenAPI 3.0 and draft 4 make exclusiveMinimum a flag on minimum; later drafts a number of its own.
        const exclusiveMin = typeof s.exclusiveMinimum === 'number' ? s.exclusiveMinimum : s.exclusiveMinimum === true ? minimum : undefined;
        const exclusiveMax = typeof s.exclusiveMaximum === 'number' ? s.exclusiveMaximum : s.exclusiveMaximum === true ? maximum : undefined;
        if (exclusiveMin !== undefined && value <= exclusiveMin) this.fail(path, `${value} is not greater than ${exclusiveMin}`);
        else if (minimum !== undefined && value < minimum) this.fail(path, `${value} is less than ${minimum}`);
        if (exclusiveMax !== undefined && value >= exclusiveMax) this.fail(path, `${value} is not less than ${exclusiveMax}`);
        else if (maximum !== undefined && value > maximum) this.fail(path, `${value} is greater than ${maximum}`);
        const multipleOf = num('multipleOf');
        if (multipleOf && Math.abs(value / multipleOf - Math.round(value / multipleOf)) > 1e-9) this.fail(path, `${value} is not a multiple of ${multipleOf}`);
    }

    private checkString(value: string, s: Record<string, unknown>, path: string): void {
        const length = [...value].length;
        if (typeof s.minLength === 'number' && length < s.minLength) this.fail(path, `shorter than ${s.minLength} characters`);
        if (typeof s.maxLength === 'number' && length > s.maxLength) this.fail(path, `longer than ${s.maxLength} characters`);
        if (typeof s.pattern === 'string') {
            let pattern: RegExp | null = null;
            try {
                pattern = new RegExp(s.pattern, 'u');
            } catch {
                // A pattern JavaScript cannot read is skipped rather than failing every response.
            }
            if (pattern && !pattern.test(value)) this.fail(path, `${show(value)} does not match ${s.pattern}`);
        }
        const format = typeof s.format === 'string' ? FORMATS[s.format] : undefined;
        if (format && !format.test(value)) this.fail(path, `${show(value)} is not a valid ${s.format}`);
    }

    private checkArray(value: unknown[], s: Record<string, unknown>, path: string, depth: number): void {
        if (typeof s.minItems === 'number' && value.length < s.minItems) this.fail(path, `has ${value.length} items, fewer than ${s.minItems}`);
        if (typeof s.maxItems === 'number' && value.length > s.maxItems) this.fail(path, `has ${value.length} items, more than ${s.maxItems}`);
        if (s.uniqueItems === true && value.some((item, i) => value.findIndex(other => deepEqual(other, item)) !== i)) this.fail(path, 'has duplicate items');
        const prefix = Array.isArray(s.prefixItems) ? s.prefixItems : Array.isArray(s.items) ? s.items : [];
        const rest = Array.isArray(s.items) ? s.additionalItems : s.items;
        value.forEach((item, i) => {
            if (this.errors.length >= MAX_ERRORS) return;
            const schema = i < prefix.length ? prefix[i] : rest;
            if (schema !== undefined) this.check(item, schema as Schema, childPath(path, i), depth + 1);
        });
        if (s.contains !== undefined && !value.some(item => this.check(item, s.contains as Schema, path, depth + 1, true))) this.fail(path, 'has no item matching contains');
    }

    private checkObject(value: Record<string, unknown>, s: Record<string, unknown>, path: string, depth: number): void {
        const properties = (s.properties && typeof s.properties === 'object' ? s.properties : {}) as Record<string, Schema>;
        if (Array.isArray(s.required)) {
            for (const key of s.required) {
                // A response does not carry write-only properties, even required ones.
                const property = properties[key as string];
                const writeOnly = typeof property === 'object' && property.writeOnly === true;
                if (!Object.hasOwn(value, key as string) && !writeOnly) this.fail(path, `is missing required property "${key}"`);
            }
        }
        const keys = Object.keys(value);
        if (typeof s.minProperties === 'number' && keys.length < s.minProperties) this.fail(path, `has fewer than ${s.minProperties} properties`);
        if (typeof s.maxProperties === 'number' && keys.length > s.maxProperties) this.fail(path, `has more than ${s.maxProperties} properties`);
        const patterns = Object.entries((s.patternProperties || {}) as Record<string, Schema>).map(([pattern, schema]) => [new RegExp(pattern, 'u'), schema] as const);
        for (const key of keys) {
            if (this.errors.length >= MAX_ERRORS) return;
            const at = childPath(path, key);
            let known = false;
            if (Object.hasOwn(properties, key)) {
                known = true;
                this.check(value[key], properties[key], at, depth + 1);
            }
            for (const [pattern, schema] of patterns) {
                if (pattern.test(key)) {
                    known = true;
                    this.check(value[key], schema, at, depth + 1);
                }
            }
            if (!known && s.additionalProperties !== undefined) {
                if (s.additionalProperties === false) this.fail(at, 'is not allowed (additionalProperties is false)');
                else this.check(value[key], s.additionalProperties as Schema, at, depth + 1);
            }
        }
    }
}

/** Why a value does not match a schema: at most a few reasons, with JSON paths. Empty when it matches. */
export function validateJsonSchema(value: unknown, schema: unknown): string[] {
    if (typeof schema !== 'boolean' && (typeof schema !== 'object' || schema === null || Array.isArray(schema))) {
        throw new Error('A JSON Schema is an object or true/false');
    }
    const validator = new Validator(schema as Schema);
    validator.check(value, schema as Schema, '$');
    return validator.errors.slice(0, MAX_ERRORS);
}
