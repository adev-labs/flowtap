import type { Assertion, Extraction, HttpMethod, HttpRequestSpec, KeyValue, RequestBody, Workflow, WorkflowNodeOf } from '../../shared/scheduler';
import { HTTP_METHODS } from '../../shared/scheduler';
import { createId, defaultNodeData, emptyRequest, newAssertion, newExtraction, newWorkflow } from '../../shared/scheduler-defaults';
import type { InterceptEvent } from './addon-rules';

/*
 * Turns traffic recorded by the inspector into a workflow: one request node per exchange,
 * in order, each checking the status and the shape of the JSON it got back. A value that
 * a response returned and a later request sent, such as a token or an id, becomes a
 * variable: extracted where it first appeared and put in as a template where it was used.
 */

/** Headers the browser or the connection adds, and ones a run sends itself. */
const DROPPED_HEADERS = new Set([
    'host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'upgrade', 'priority',
    'accept-encoding', 'cookie', 'proxy-connection', 'proxy-authorization', 'upgrade-insecure-requests',
    // A replay should get the whole response, not "not modified".
    'if-none-match', 'if-modified-since'
]);
const DROPPED_HEADER_PREFIXES = ['sec-', ':'];

const STATIC_TYPES = /^(image|font|audio|video)\/|^text\/(css|html|javascript)|javascript|^application\/(wasm|manifest\+json)/;
const STATIC_PATHS = /\.(m?js|css|map|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wasm)$/i;
const BINARY_BODY = /^\[binary, \d+ bytes\]$/;
/** What the proxy appends to a body it cut short. */
const TRUNCATED = '…';

/** Names a template cannot use as a plain variable. */
const RESERVED = new Set(['vars', 'env', 'steps', 'prev', 'row', 'iteration', 'true', 'false', 'null', 'undefined', 'new', 'delete', 'typeof', 'in', 'this', 'function', 'return', 'var', 'let', 'const', 'class', 'default']);
/** Key names too generic to stand alone as a variable name. */
const GENERIC_KEYS = /^(id|uuid|key|token|value|code|ref)$/i;

const NODE_SPACING_X = 320;
const NODE_SPACING_Y = 170;
const NODES_PER_ROW = 4;
/** Values shorter than this are only matched when a whole field equals them. */
const MIN_SUBSTRING_LENGTH = 8;
const MIN_ID_LENGTH = 3;
const MAX_LEAVES = 2000;
const MAX_DEPTH = 8;

/** Whether an exchange is an API call rather than a page, script, style, image or font. */
export function isApiCall(event: InterceptEvent): boolean {
    if (event.method.toUpperCase() === 'OPTIONS') return false;
    const type = (event.responseHeaders?.['content-type'] || '').toLowerCase();
    if (STATIC_TYPES.test(type)) return false;
    try {
        return !STATIC_PATHS.test(new URL(event.url).pathname);
    } catch {
        return true;
    }
}

export interface RecordedWorkflow {
    workflow: Workflow;
    /** Things the user should know about the result, such as bodies that could not be kept. */
    notes: string[];
}

// ── Values that responses hand to later requests ───────────────────────────

interface Source {
    /** Index of the exchange whose response holds the value. */
    step: number;
    value: string;
    extraction: Pick<Extraction, 'source' | 'property'>;
    /** The key or header name, for naming the variable. */
    key: string;
    /** The key of the object that holds it, such as "user" for user.id. */
    parent?: string;
    /** Set once a later request uses the value. */
    variable?: string;
}

function parseJson(text: string | undefined): unknown {
    if (!text || text.endsWith(TRUNCATED)) return undefined;
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** Calls visit for every scalar in a JSON document, with its path in the app's JSON path syntax. */
function walkLeaves(value: unknown, visit: (leaf: string | number, path: string, key: string) => void): void {
    let count = 0;
    const walk = (node: unknown, path: string, key: string, depth: number) => {
        if (count >= MAX_LEAVES || depth > MAX_DEPTH) return;
        if (Array.isArray(node)) {
            node.forEach((item, index) => walk(item, `${path}[${index}]`, key, depth + 1));
        } else if (node && typeof node === 'object') {
            for (const [name, child] of Object.entries(node)) {
                if (IDENTIFIER.test(name)) walk(child, path ? `${path}.${name}` : name, name, depth + 1);
            }
        } else if (typeof node === 'string' || typeof node === 'number') {
            count++;
            visit(node, path, key);
        }
    };
    walk(value, '', '', 0);
}

/** Whether a response value is distinctive enough to recognize when a later request sends it. */
function isCandidate(value: string | number, key: string): boolean {
    const text = String(value);
    if (/\s/.test(text) || text.length > 4096) return false;
    // A short id must have a digit, so words such as "api" in a path are not taken for one.
    if (/id$/i.test(key) || GENERIC_KEYS.test(key)) return text.length >= MIN_SUBSTRING_LENGTH || (text.length >= MIN_ID_LENGTH && /\d/.test(text));
    return typeof value === 'string' && text.length >= MIN_SUBSTRING_LENGTH;
}

function sourcesOf(event: InterceptEvent, step: number): Source[] {
    const sources: Source[] = [];
    walkLeaves(parseJson(event.responseBody), (leaf, path, key) => {
        const parent = path.replace(/\[\d+\]/g, '').split('.').slice(-2, -1)[0];
        if (isCandidate(leaf, key)) sources.push({ step, value: String(leaf), extraction: { source: 'jsonPath', property: path }, key, parent });
    });
    for (const [name, value] of Object.entries(event.responseHeaders || {})) {
        if (/token|csrf|xsrf/i.test(name) && value.length >= MIN_SUBSTRING_LENGTH) {
            sources.push({ step, value, extraction: { source: 'header', property: name }, key: name.replace(/^x-/i, '') });
        }
    }
    return sources;
}

function camelCase(text: string): string {
    const words = text.split(/[^A-Za-z0-9]+/).filter(Boolean);
    return words.map((word, index) => index === 0 ? word.charAt(0).toLowerCase() + word.slice(1) : word.charAt(0).toUpperCase() + word.slice(1)).join('');
}

function singular(word: string): string {
    return word.replace(/ies$/, 'y').replace(/([^s])s$/, '$1');
}

/** "order" from /api/orders/42, for naming a generic "id" after what it identifies. */
function resourceName(url: string): string {
    try {
        const segments = new URL(url).pathname.split('/').filter(segment => segment && !/^\d+$/.test(segment) && !/^v\d+$/i.test(segment));
        return camelCase(singular(segments.at(-1) || ''));
    } catch {
        return '';
    }
}

class Variables {
    private names = new Set<string>();

    constructor(reserved: Iterable<string> = []) {
        for (const name of reserved) this.names.add(name);
    }

    add(base: string): string {
        let name = camelCase(base) || 'value';
        if (!/^[A-Za-z_]/.test(name)) name = `v${name}`;
        if (RESERVED.has(name)) name = `${name}Value`;
        let unique = name;
        for (let n = 2; this.names.has(unique); n++) unique = `${name}${n}`;
        this.names.add(unique);
        return unique;
    }
}

// ── Requests ───────────────────────────────────────────────────────────────

const template = (name: string) => `{{ ${name} }}`;

/** Finds the response value a request field holds, and marks it used. */
class Correlator {
    /** The latest source of each value seen so far. */
    private byValue = new Map<string, Source>();

    constructor(private readonly variables: Variables, private readonly urls: string[]) {}

    learn(sources: Source[]): void {
        // The first response to return a value defines it; a later one with the same value adds nothing.
        for (const source of sources) if (!this.byValue.has(source.value)) this.byValue.set(source.value, source);
    }

    /** The variable for a field that holds exactly a known value. */
    whole(value: string): string | undefined {
        const source = this.byValue.get(value);
        return source ? this.use(source) : undefined;
    }

    /** Text with every long known value inside it replaced by its template. */
    within(text: string): string {
        if (text.length < MIN_SUBSTRING_LENGTH) return text;
        const exact = this.whole(text);
        if (exact) return template(exact);
        const candidates = [...this.byValue.values()].filter(source => source.value.length >= MIN_SUBSTRING_LENGTH && text.includes(source.value));
        candidates.sort((a, b) => b.value.length - a.value.length);
        let result = text;
        for (const source of candidates) {
            if (result.includes(source.value)) result = result.split(source.value).join(template(this.use(source)));
        }
        return result;
    }

    used(): Source[] {
        return [...this.byValue.values()].filter(source => source.variable);
    }

    private use(source: Source): string {
        if (!source.variable) {
            const owner = source.parent ? singular(source.parent) : resourceName(this.urls[source.step]);
            const base = GENERIC_KEYS.test(source.key) ? `${owner} ${source.key}` : source.key;
            source.variable = this.variables.add(base);
        }
        return source.variable;
    }
}

function header(headers: Record<string, string> | undefined, name: string): string {
    return headers?.[name] || '';
}

/** A JSON document with known values swapped for templates; numbers stay unquoted. */
function correlateJson(value: unknown, correlate: Correlator): string {
    const markers: string[] = [];
    const swap = (node: unknown): unknown => {
        if (Array.isArray(node)) return node.map(swap);
        if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, swap(child)]));
        if (typeof node !== 'string' && typeof node !== 'number') return node;
        const variable = correlate.whole(String(node));
        if (variable) {
            markers.push(typeof node === 'number' ? template(variable) : JSON.stringify(template(variable)));
            return `\u0000${markers.length - 1}\u0000`;
        }
        return typeof node === 'string' ? correlate.within(node) : node;
    };
    return JSON.stringify(swap(value), null, 2).replace(/"\\u0000(\d+)\\u0000"/g, (_, index: string) => markers[Number(index)]);
}

function requestBody(event: InterceptEvent, correlate: Correlator, notes: Set<string>): { body: RequestBody; typeHandled: string } {
    const body = emptyRequest().body;
    const text = event.requestBody || '';
    const type = header(event.requestHeaders, 'content-type').toLowerCase();
    if (!text) return { body, typeHandled: '' };
    if (BINARY_BODY.test(text) || text.endsWith(TRUNCATED)) {
        notes.add('Some request bodies were binary or too large to keep; those requests send a placeholder text. Replace it before running them.');
        return { body: { ...body, mode: 'text', text }, typeHandled: '' };
    }
    if (type.includes('x-www-form-urlencoded')) {
        const form: KeyValue[] = [...new URLSearchParams(text)].map(([key, value]) => {
            const variable = correlate.whole(value);
            return { key, value: variable ? template(variable) : correlate.within(value), enabled: true };
        });
        return { body: { ...body, mode: 'form', form }, typeHandled: 'application/x-www-form-urlencoded' };
    }
    const json = parseJson(text);
    if (json !== undefined && (type.includes('json') || type.includes('graphql') || !type)) {
        const document = json as { query?: unknown; variables?: unknown; operationName?: unknown };
        const graphqlKeys = ['query', 'variables', 'operationName', 'extensions'];
        if (document && typeof document === 'object' && typeof document.query === 'string' && Object.keys(document).every(key => graphqlKeys.includes(key))) {
            const variables = document.variables && typeof document.variables === 'object' ? correlateJson(document.variables, correlate) : '';
            return { body: { ...body, mode: 'graphql', graphql: { query: document.query, variables } }, typeHandled: 'application/json' };
        }
        return { body: { ...body, mode: 'json', text: correlateJson(json, correlate) }, typeHandled: 'application/json' };
    }
    return { body: { ...body, mode: 'text', text: correlate.within(text) }, typeHandled: '' };
}

function requestSpec(event: InterceptEvent, correlate: Correlator, notes: Set<string>): HttpRequestSpec {
    const spec = emptyRequest();
    const method = event.method.toUpperCase();
    spec.method = (HTTP_METHODS as readonly string[]).includes(method) ? method as HttpMethod : 'GET';

    const url = new URL(event.url);
    url.pathname = url.pathname.split('/').map(segment => {
        const variable = segment ? correlate.whole(decodeURIComponent(segment)) : undefined;
        return variable ? template(variable) : segment;
    }).join('/');
    spec.query = [...url.searchParams].map(([key, value]) => {
        const variable = correlate.whole(value);
        return { key, value: variable ? template(variable) : correlate.within(value), enabled: true };
    });
    url.search = '';
    url.hash = '';
    // The URL class escapes the braces of templates in the path.
    spec.url = url.toString().replace(/%7B%7B%20(\w+)%20%7D%7D/g, (_, name: string) => template(name));

    const { body, typeHandled } = requestBody(event, correlate, notes);
    spec.body = body;
    spec.headers = Object.entries(event.requestHeaders || {})
        .filter(([name]) => !DROPPED_HEADERS.has(name) && !DROPPED_HEADER_PREFIXES.some(prefix => name.startsWith(prefix)))
        // The body mode sends this type itself.
        .filter(([name, value]) => !(name === 'content-type' && typeHandled && value.toLowerCase().startsWith(typeHandled)))
        .map(([name, value]) => ({ key: name, value: correlate.within(value), enabled: true }));
    // A recorded redirect is checked as a redirect; the request it led to was recorded on its own.
    spec.followRedirects = !(event.status && event.status >= 300 && event.status < 400);
    return spec;
}

// ── Checks ─────────────────────────────────────────────────────────────────

type Schema = Record<string, unknown>;

/**
 * A JSON Schema that the given value matches, loose enough to hold for similar responses:
 * the fields of the top level, or of the records in a top-level list, are required; deeper
 * down only the types of fields that are there are checked, since nested data such as
 * maps of headers or optional details differs from one response to the next.
 */
export function inferSchema(value: unknown): Schema {
    return finish(describe(value, 0, true));
}

/** The schema of one value; null stays a type of its own until merged or finished. */
function describe(value: unknown, depth: number, requireKeys: boolean): Schema {
    if (depth > MAX_DEPTH) return {};
    if (value === null) return { type: 'null' };
    if (Array.isArray(value)) {
        const items = value.slice(0, 20).map(item => describe(item, depth + 1, depth === 0));
        return items.length ? { type: 'array', items: items.reduce(mergeSchemas) } : { type: 'array' };
    }
    switch (typeof value) {
        case 'string': return { type: 'string' };
        // A whole number in one response may have a fraction in the next, as prices do.
        case 'number': return { type: 'number' };
        case 'boolean': return { type: 'boolean' };
        case 'object': {
            const entries = Object.entries(value as Record<string, unknown>);
            const properties = Object.fromEntries(entries.map(([key, child]) => [key, describe(child, depth + 1, false)]));
            return requireKeys
                ? { type: 'object', properties, required: entries.filter(([, child]) => child !== null).map(([key]) => key) }
                : { type: 'object', properties };
        }
        default: return {};
    }
}

/** A schema that both inputs match: shared keys stay required, differing types widen. */
function mergeSchemas(a: Schema, b: Schema): Schema {
    if (a.type === 'null') return b.type === 'null' ? a : { ...b, nullable: true };
    if (b.type === 'null') return { ...a, nullable: true };
    const nullable = a.nullable || b.nullable ? { nullable: true } : {};
    if (!a.type || !b.type || a.type !== b.type) return {};
    if (a.type === 'object') {
        const pa = (a.properties || {}) as Record<string, Schema>;
        const pb = (b.properties || {}) as Record<string, Schema>;
        const keys = [...new Set([...Object.keys(pa), ...Object.keys(pb)])];
        const properties = Object.fromEntries(keys.map(key => [key, pa[key] && pb[key] ? mergeSchemas(pa[key], pb[key]) : pa[key] || pb[key]]));
        if (!a.required || !b.required) return { type: 'object', properties, ...nullable };
        const required = (a.required as string[]).filter(key => (b.required as string[]).includes(key));
        return { type: 'object', properties, required, ...nullable };
    }
    if (a.type === 'array') {
        const items = a.items && b.items ? mergeSchemas(a.items as Schema, b.items as Schema) : a.items || b.items;
        return items ? { type: 'array', items, ...nullable } : { type: 'array', ...nullable };
    }
    return { ...a, ...nullable };
}

/** A lone null says nothing about the type a field has otherwise, so it allows anything. */
function finish(schema: Schema): Schema {
    if (schema.type === 'null') return {};
    if (schema.type === 'array' && schema.items) return { ...schema, items: finish(schema.items as Schema) };
    if (schema.type === 'object') {
        const properties = schema.properties as Record<string, Schema>;
        return { ...schema, properties: Object.fromEntries(Object.entries(properties).map(([key, child]) => [key, finish(child)])) };
    }
    return schema;
}

function checks(event: InterceptEvent, name: string): Assertion[] {
    if (!event.status) return [];
    // Without the browser's cache headers the replay gets the whole response, not 304.
    const status = event.status === 304
        ? newAssertion({ source: 'status', operator: 'lessThan', expected: '400' })
        : newAssertion({ source: 'status', operator: 'equals', expected: String(event.status) });
    const result = [status];
    const json = event.status < 300 && header(event.responseHeaders, 'content-type').includes('json') ? parseJson(event.responseBody) : undefined;
    if (json && typeof json === 'object') {
        const schema = { title: `${name} response`, ...inferSchema(json) };
        result.push(newAssertion({ source: 'body', operator: 'matchesSchema', expected: JSON.stringify(schema, null, 2) }));
    }
    return result;
}

// ── Workflow ───────────────────────────────────────────────────────────────

function nodeName(event: InterceptEvent, taken: Set<string>): string {
    let path: string;
    try {
        path = new URL(event.url).pathname;
    } catch {
        path = event.url;
    }
    const base = `${event.method.toUpperCase()} ${path.length > 40 ? `…${path.slice(-39)}` : path}`;
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base} (${n})`;
    taken.add(name);
    return name;
}

/** One captured exchange as a request to keep: the same cleaned-up request a recording makes, without variables. */
export function requestFromExchange(event: InterceptEvent): HttpRequestSpec {
    return requestSpec(event, new Correlator(new Variables(), [event.url]), new Set<string>());
}

/** Builds a workflow that sends the recorded API calls again, in order. */
export function recordedWorkflow(events: InterceptEvent[], name: string): RecordedWorkflow {
    const workflow = newWorkflow(name);
    const [start] = workflow.nodes;
    const notes = new Set<string>();
    const urls = events.map(event => event.url);
    const variables = new Variables();
    const correlate = new Correlator(variables, urls);
    const names = new Set<string>(['Start']);
    const nodes: WorkflowNodeOf<'request'>[] = [];

    events.forEach((event, index) => {
        const nodeNameText = nodeName(event, names);
        const data = defaultNodeData('request');
        data.request = requestSpec(event, correlate, notes);
        data.assertions = checks(event, nodeNameText);
        const column = (index + 1) % NODES_PER_ROW;
        const row = Math.floor((index + 1) / NODES_PER_ROW);
        nodes.push({ id: createId(), type: 'request', name: nodeNameText, x: start.x + column * NODE_SPACING_X, y: start.y + row * NODE_SPACING_Y, data });
        correlate.learn(sourcesOf(event, index));
    });

    for (const source of correlate.used()) {
        nodes[source.step].data.extract.push(newExtraction({ variable: source.variable!, ...source.extraction }));
    }

    // Credentials no response handed out were typed in or cached; keep them in one place.
    const credentials = new Map<string, string>();
    for (const node of nodes) {
        for (const item of node.data.request.headers) {
            if (item.key !== 'authorization' || item.value.includes('{{')) continue;
            let variable = credentials.get(item.value);
            if (!variable) {
                variable = variables.add('authorization');
                credentials.set(item.value, variable);
                workflow.variables.push({ key: variable, value: item.value, enabled: true });
            }
            item.value = template(variable);
        }
    }
    if (credentials.size) notes.add(`The recorded Authorization header is in the workflow variable ${[...credentials.values()].join(', ')}. Move it into an environment secret before sharing the workflow.`);

    workflow.nodes.push(...nodes);
    [start, ...nodes].slice(0, -1).forEach((node, index) => {
        workflow.links.push({ id: createId(), from: node.id, fromPort: 'out', to: nodes[index].id });
    });
    return { workflow, notes: [...notes] };
}
