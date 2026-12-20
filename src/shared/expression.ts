// A small, side-effect-free expression language for {{ templates }}, conditions and switches.
// It covers JavaScript expression syntax (member access, calls, arithmetic, comparison,
// logic, ternaries) but can only read the scope it is given and call whitelisted helpers.

type Node =
    | { kind: 'literal'; value: unknown }
    | { kind: 'identifier'; name: string }
    | { kind: 'array'; items: Node[] }
    | { kind: 'member'; object: Node; property: Node; computed: boolean }
    | { kind: 'call'; callee: Node; args: Node[] }
    | { kind: 'unary'; operator: string; argument: Node }
    | { kind: 'binary'; operator: string; left: Node; right: Node }
    | { kind: 'conditional'; test: Node; consequent: Node; alternate: Node };

interface Token {
    type: 'number' | 'string' | 'identifier' | 'operator' | 'end';
    value: string;
    position: number;
}

class ExpressionError extends Error {}

const OPERATORS = ['===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '<', '>', '+', '-', '*', '/', '%', '!', '?', ':', '.', ',', '(', ')', '[', ']'];
const FORBIDDEN_PROPERTIES = new Set(['__proto__', 'prototype', 'constructor', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']);
const STRING_METHODS = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'slice', 'substring', 'split', 'trim', 'toLowerCase', 'toUpperCase', 'replace', 'replaceAll', 'padStart', 'padEnd', 'at', 'charAt', 'concat', 'repeat']);
const ARRAY_METHODS = new Set(['includes', 'indexOf', 'join', 'slice', 'at', 'concat']);
const NUMBER_METHODS = new Set(['toFixed', 'toString']);

function tokenize(source: string): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    while (i < source.length) {
        const ch = source[i];
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] || ''))) {
            const match = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(i))!;
            tokens.push({ type: 'number', value: match[0], position: i });
            i += match[0].length;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            let value = '';
            let j = i + 1;
            while (j < source.length && source[j] !== ch) {
                if (source[j] === '\\' && j + 1 < source.length) {
                    const next = source[j + 1];
                    value += next === 'n' ? '\n' : next === 't' ? '\t' : next;
                    j += 2;
                } else {
                    value += source[j++];
                }
            }
            if (j >= source.length) throw new ExpressionError(`Unterminated string at ${i}`);
            tokens.push({ type: 'string', value, position: i });
            i = j + 1;
            continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
            const match = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(source.slice(i))!;
            tokens.push({ type: 'identifier', value: match[0], position: i });
            i += match[0].length;
            continue;
        }
        const operator = OPERATORS.find(op => source.startsWith(op, i));
        if (!operator) throw new ExpressionError(`Unexpected character "${ch}" at ${i}`);
        tokens.push({ type: 'operator', value: operator, position: i });
        i += operator.length;
    }
    tokens.push({ type: 'end', value: '', position: source.length });
    return tokens;
}

const BINARY_PRECEDENCE: Record<string, number> = {
    '??': 1, '||': 2, '&&': 3,
    '==': 4, '!=': 4, '===': 4, '!==': 4,
    '<': 5, '>': 5, '<=': 5, '>=': 5,
    '+': 6, '-': 6,
    '*': 7, '/': 7, '%': 7
};

class Parser {
    private index = 0;

    constructor(private tokens: Token[]) {}

    parse(): Node {
        const node = this.expression();
        if (this.peek().type !== 'end') this.fail(`Unexpected "${this.peek().value}"`);
        return node;
    }

    private peek(): Token {
        return this.tokens[this.index];
    }

    private next(): Token {
        return this.tokens[this.index++];
    }

    private isOperator(value: string): boolean {
        const token = this.peek();
        return token.type === 'operator' && token.value === value;
    }

    private expect(value: string) {
        if (!this.isOperator(value)) this.fail(`Expected "${value}"`);
        this.index++;
    }

    private fail(message: string): never {
        throw new ExpressionError(`${message} at ${this.peek().position}`);
    }

    private expression(): Node {
        const test = this.binary(1);
        if (!this.isOperator('?')) return test;
        this.index++;
        const consequent = this.expression();
        this.expect(':');
        const alternate = this.expression();
        return { kind: 'conditional', test, consequent, alternate };
    }

    private binary(minPrecedence: number): Node {
        let left = this.unary();
        for (;;) {
            const token = this.peek();
            const precedence = token.type === 'operator' ? BINARY_PRECEDENCE[token.value] : undefined;
            if (precedence === undefined || precedence < minPrecedence) return left;
            this.index++;
            const right = this.binary(precedence + 1);
            left = { kind: 'binary', operator: token.value, left, right };
        }
    }

    private unary(): Node {
        if (this.isOperator('!') || this.isOperator('-') || this.isOperator('+')) {
            const operator = this.next().value;
            return { kind: 'unary', operator, argument: this.unary() };
        }
        return this.postfix();
    }

    private postfix(): Node {
        let node = this.primary();
        for (;;) {
            if (this.isOperator('.') || this.isOperator('?.')) {
                this.index++;
                const name = this.next();
                if (name.type !== 'identifier') this.fail('Expected a property name');
                node = { kind: 'member', object: node, property: { kind: 'literal', value: name.value }, computed: false };
            } else if (this.isOperator('[')) {
                this.index++;
                const property = this.expression();
                this.expect(']');
                node = { kind: 'member', object: node, property, computed: true };
            } else if (this.isOperator('(')) {
                this.index++;
                node = { kind: 'call', callee: node, args: this.list(')') };
            } else {
                return node;
            }
        }
    }

    private list(close: string): Node[] {
        const items: Node[] = [];
        while (!this.isOperator(close)) {
            items.push(this.expression());
            if (!this.isOperator(close)) this.expect(',');
        }
        this.index++;
        return items;
    }

    private primary(): Node {
        const token = this.next();
        switch (token.type) {
            case 'number':
                return { kind: 'literal', value: Number(token.value) };
            case 'string':
                return { kind: 'literal', value: token.value };
            case 'identifier':
                if (token.value === 'true') return { kind: 'literal', value: true };
                if (token.value === 'false') return { kind: 'literal', value: false };
                if (token.value === 'null') return { kind: 'literal', value: null };
                if (token.value === 'undefined') return { kind: 'literal', value: undefined };
                return { kind: 'identifier', name: token.value };
            case 'operator':
                if (token.value === '(') {
                    const inner = this.expression();
                    this.expect(')');
                    return inner;
                }
                if (token.value === '[') return { kind: 'array', items: this.list(']') };
                break;
        }
        this.index--;
        return this.fail(token.type === 'end' ? 'Unexpected end of expression' : `Unexpected "${token.value}"`);
    }
}

const cache = new Map<string, Node>();

function parseExpression(source: string): Node {
    let node = cache.get(source);
    if (!node) {
        node = new Parser(tokenize(source)).parse();
        if (cache.size > 500) cache.clear();
        cache.set(source, node);
    }
    return node;
}

// ── Helpers available in every expression ───────────────────────────────────

const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function randomInt(min: number, max: number): number {
    const low = Math.ceil(Math.min(min, max));
    const high = Math.floor(Math.max(min, max));
    return low + Math.floor(Math.random() * (high - low + 1));
}

function randomString(length = 12): string {
    let result = '';
    for (let i = 0; i < length; i++) result += ALPHANUMERIC[randomInt(0, ALPHANUMERIC.length - 1)];
    return result;
}

function toBase64(value: unknown): string {
    const bytes = new TextEncoder().encode(String(value ?? ''));
    let binary = '';
    bytes.forEach(byte => { binary += String.fromCharCode(byte); });
    return btoa(binary);
}

function fromBase64(value: unknown): string {
    const binary = atob(String(value ?? ''));
    return new TextDecoder().decode(Uint8Array.from(binary, ch => ch.charCodeAt(0)));
}

export const EXPRESSION_HELPERS: Record<string, { fn: (...args: never[]) => unknown; description: string }> = {
    $uuid: { fn: () => globalThis.crypto.randomUUID(), description: 'Random UUID v4' },
    $timestamp: { fn: () => Math.floor(Date.now() / 1000), description: 'Unix time in seconds' },
    $timestampMs: { fn: () => Date.now(), description: 'Unix time in milliseconds' },
    $now: { fn: () => new Date().toISOString(), description: 'Current time, ISO 8601' },
    $date: { fn: (offsetSeconds: number = 0) => new Date(Date.now() + Number(offsetSeconds) * 1000).toISOString(), description: 'ISO time shifted by N seconds, e.g. $date(-3600)' },
    $randomInt: { fn: (min: number = 0, max: number = 1000) => randomInt(Number(min), Number(max)), description: 'Random integer in [min, max]' },
    $randomString: { fn: (length: number = 12) => randomString(Number(length)), description: 'Random letters and digits' },
    $randomEmail: { fn: () => `user_${randomString(8).toLowerCase()}@example.com`, description: 'Random address at example.com' },
    $base64: { fn: (value: unknown) => toBase64(value), description: 'Base64-encode text' },
    $base64Decode: { fn: (value: unknown) => fromBase64(value), description: 'Decode Base64 text' },
    $json: { fn: (value: unknown) => JSON.stringify(value), description: 'Serialize a value as JSON' },
    $parse: { fn: (value: unknown) => JSON.parse(String(value)), description: 'Parse JSON text' },
    $number: { fn: (value: unknown) => Number(value), description: 'Convert to a number' },
    $string: { fn: (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value)), description: 'Convert to text' },
    $length: { fn: (value: unknown) => lengthOf(value), description: 'Length of text, a list or an object' },
    $keys: { fn: (value: unknown) => (value && typeof value === 'object' ? Object.keys(value) : []), description: 'Keys of an object' }
};

/** Only the helpers above: not toString or constructor, which every object has. */
function helperNamed(name: string) {
    return Object.hasOwn(EXPRESSION_HELPERS, name) ? EXPRESSION_HELPERS[name] : undefined;
}

function lengthOf(value: unknown): number {
    if (typeof value === 'string' || Array.isArray(value)) return value.length;
    if (value && typeof value === 'object') return Object.keys(value).length;
    return 0;
}

// ── Evaluation ───────────────────────────────────────────────────────────────

export type Scope = Record<string, unknown>;

function readProperty(object: unknown, key: unknown): unknown {
    if (object === null || object === undefined) return undefined;
    const name = String(key);
    if (FORBIDDEN_PROPERTIES.has(name)) throw new ExpressionError(`Access to "${name}" is not allowed`);
    if (typeof object === 'string' || Array.isArray(object)) {
        if (name === 'length') return object.length;
        if (/^-?\d+$/.test(name)) return (object as ArrayLike<unknown>)[Number(name) < 0 ? object.length + Number(name) : Number(name)];
        return undefined;
    }
    if (typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, name)) {
        return (object as Record<string, unknown>)[name];
    }
    return undefined;
}

function looseEquals(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a === null || a === undefined || b === null || b === undefined) return a == b;
    if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
    return String(a) === String(b);
}

function compare(operator: string, a: unknown, b: unknown): boolean {
    const bothText = typeof a === 'string' && typeof b === 'string' && (isNaN(Number(a)) || isNaN(Number(b)));
    const left = bothText ? a : Number(a);
    const right = bothText ? b : Number(b);
    switch (operator) {
        case '<': return left < right;
        case '>': return left > right;
        case '<=': return left <= right;
        default: return left >= right;
    }
}

function callMethod(receiver: unknown, name: string, args: unknown[]): unknown {
    const allowed = typeof receiver === 'string' ? STRING_METHODS
        : Array.isArray(receiver) ? ARRAY_METHODS
            : typeof receiver === 'number' ? NUMBER_METHODS
                : null;
    if (!allowed || !allowed.has(name)) {
        throw new ExpressionError(`"${name}" is not an allowed method of ${Array.isArray(receiver) ? 'array' : typeof receiver}`);
    }
    const method = (receiver as Record<string, (...a: unknown[]) => unknown>)[name];
    return method.apply(receiver, args);
}

function evaluateNode(node: Node, scope: Scope, unresolved: Set<string>): unknown {
    switch (node.kind) {
        case 'literal':
            return node.value;
        case 'array':
            return node.items.map(item => evaluateNode(item, scope, unresolved));
        case 'identifier':
            if (Object.prototype.hasOwnProperty.call(scope, node.name)) return scope[node.name];
            if (!helperNamed(node.name)) unresolved.add(node.name);
            return undefined;
        case 'member':
            return readProperty(
                evaluateNode(node.object, scope, unresolved),
                node.computed ? evaluateNode(node.property, scope, unresolved) : (node.property as { value: string }).value
            );
        case 'call': {
            const args = node.args.map(arg => evaluateNode(arg, scope, unresolved));
            if (node.callee.kind === 'identifier') {
                const helper = helperNamed(node.callee.name);
                if (!helper) throw new ExpressionError(`Unknown function "${node.callee.name}"`);
                return (helper.fn as (...a: unknown[]) => unknown)(...args);
            }
            if (node.callee.kind === 'member' && !node.callee.computed) {
                const receiver = evaluateNode(node.callee.object, scope, unresolved);
                return callMethod(receiver, (node.callee.property as { value: string }).value, args);
            }
            throw new ExpressionError('Only helpers and string or array methods can be called');
        }
        case 'unary': {
            const value = evaluateNode(node.argument, scope, unresolved);
            if (node.operator === '!') return !value;
            return node.operator === '-' ? -Number(value) : Number(value);
        }
        case 'binary': {
            const { operator } = node;
            if (operator === '&&') return evaluateNode(node.left, scope, unresolved) && evaluateNode(node.right, scope, unresolved);
            if (operator === '||') return evaluateNode(node.left, scope, unresolved) || evaluateNode(node.right, scope, unresolved);
            if (operator === '??') return evaluateNode(node.left, scope, unresolved) ?? evaluateNode(node.right, scope, unresolved);
            const left = evaluateNode(node.left, scope, unresolved);
            const right = evaluateNode(node.right, scope, unresolved);
            switch (operator) {
                case '===': return left === right;
                case '!==': return left !== right;
                case '==': return looseEquals(left, right);
                case '!=': return !looseEquals(left, right);
                case '<': case '>': case '<=': case '>=': return compare(operator, left, right);
                case '+': return typeof left === 'number' && typeof right === 'number' ? left + right : `${stringify(left)}${stringify(right)}`;
                case '-': return Number(left) - Number(right);
                case '*': return Number(left) * Number(right);
                case '/': return Number(left) / Number(right);
                default: return Number(left) % Number(right);
            }
        }
        case 'conditional':
            return evaluateNode(node.test, scope, unresolved)
                ? evaluateNode(node.consequent, scope, unresolved)
                : evaluateNode(node.alternate, scope, unresolved);
    }
}

export interface Evaluation {
    value: unknown;
    /** Names that were not found in the scope. */
    unresolved: string[];
}

export function evaluate(source: string, scope: Scope): Evaluation {
    const unresolved = new Set<string>();
    const trimmed = source.trim();
    const value = trimmed ? evaluateNode(parseExpression(trimmed), scope, unresolved) : undefined;
    return { value, unresolved: Array.from(unresolved) };
}

/** Converts a value for insertion into text: objects become JSON, null and undefined become empty. */
export function stringify(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
}

const TEMPLATE_PATTERN = /\{\{([\s\S]*?)\}\}/g;

export interface Interpolation {
    text: string;
    unresolved: string[];
    errors: string[];
}

/** Replaces every {{ expression }} in the text with its value. */
export function interpolate(text: string, scope: Scope): Interpolation {
    const unresolved = new Set<string>();
    const errors: string[] = [];
    const result = text.replace(TEMPLATE_PATTERN, (whole, source: string) => {
        try {
            const evaluation = evaluate(source, scope);
            evaluation.unresolved.forEach(name => unresolved.add(name));
            return stringify(evaluation.value);
        } catch (err) {
            errors.push(`${whole}: ${err instanceof Error ? err.message : String(err)}`);
            return '';
        }
    });
    return { text: result, unresolved: Array.from(unresolved), errors };
}

export function hasTemplate(text: string): boolean {
    return /\{\{[\s\S]*?\}\}/.test(text);
}
