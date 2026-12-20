/* eslint-disable @typescript-eslint/no-explicit-any -- walks third-party documents of arbitrary shape */
import { parse as parseYaml } from 'yaml';
import { collectionItemWithDefaults, createId, emptyRequest, newAssertion, newAuth, newCollectionRequest } from '../../shared/scheduler-defaults';
import {
    Collection,
    CollectionFolder,
    CollectionItem,
    CollectionRequest,
    HTTP_METHODS,
    HttpMethod,
    HttpRequestSpec,
    ImportFormat,
    ImportResult,
    KeyValue,
    MultipartField,
    OAuth2Auth,
    OAuth2Grant,
    RequestBody
} from '../../shared/scheduler';

function str(value: unknown): string {
    return value === undefined || value === null ? '' : String(value);
}

function toMethod(value: unknown): HttpMethod {
    const upper = str(value).toUpperCase();
    return (HTTP_METHODS as readonly string[]).includes(upper) ? upper as HttpMethod : 'GET';
}

/** Postman uses {{name}} too, so variables carry over unchanged. */
function postmanPairs(list: unknown): KeyValue[] {
    if (!Array.isArray(list)) return [];
    return list
        .filter(item => item && typeof item === 'object' && item.key !== undefined)
        .map(item => ({ key: str(item.key), value: str(item.value), enabled: !item.disabled }));
}

function body(partial: Partial<RequestBody>): RequestBody {
    return { ...emptyRequest().body, ...partial };
}

// ── Postman Collection v2.0 / v2.1 ──────────────────────────────────────────

function postmanRequest(raw: any): HttpRequestSpec {
    const spec = emptyRequest();
    if (typeof raw === 'string') {
        spec.url = raw;
        return spec;
    }
    spec.method = toMethod(raw?.method);
    const url = raw?.url;
    if (typeof url === 'string') {
        spec.url = url;
    } else if (url && typeof url === 'object') {
        spec.url = str(url.raw).split('?')[0];
        spec.query = postmanPairs(url.query);
    }
    spec.headers = postmanPairs(raw?.header);

    if (raw?.body?.mode === 'raw') {
        const language = raw.body.options?.raw?.language;
        spec.body = body({ mode: language === 'json' || /^\s*[{[]/.test(str(raw.body.raw)) ? 'json' : 'text', text: str(raw.body.raw) });
    } else if (raw?.body?.mode === 'urlencoded') {
        spec.body = body({ mode: 'form', form: postmanPairs(raw.body.urlencoded) });
    } else if (raw?.body?.mode === 'formdata') {
        spec.body = body({
            mode: 'multipart',
            multipart: (Array.isArray(raw.body.formdata) ? raw.body.formdata : [])
                .filter((part: any) => part && part.key !== undefined)
                .map((part: any): MultipartField => part.type === 'file'
                    ? { key: str(part.key), value: str(Array.isArray(part.src) ? part.src[0] : part.src), enabled: !part.disabled, kind: 'file' }
                    : { key: str(part.key), value: str(part.value), enabled: !part.disabled, kind: 'text' })
        });
    } else if (raw?.body?.mode === 'graphql') {
        const variables = str(raw.body.graphql?.variables);
        spec.body = body({ mode: 'graphql', graphql: { query: str(raw.body.graphql?.query), variables: variables.trim() ? JSON.stringify(parseVariables(variables), null, 2) : '' } });
    }

    const auth = raw?.auth;
    const authValue = (key: string) => str((auth?.[auth.type] || []).find?.((entry: any) => entry.key === key)?.value);
    if (auth?.type === 'bearer') spec.auth = { type: 'bearer', token: authValue('token') };
    else if (auth?.type === 'basic') spec.auth = { type: 'basic', username: authValue('username'), password: authValue('password') };
    else if (auth?.type === 'apikey') spec.auth = { type: 'apiKey', name: authValue('key'), value: authValue('value'), in: authValue('in') === 'query' ? 'query' : 'header' };
    else if (auth?.type === 'digest') spec.auth = { type: 'digest', username: authValue('username'), password: authValue('password') };
    else if (auth?.type === 'awsv4') {
        spec.auth = {
            type: 'awsv4',
            accessKeyId: authValue('accessKey'),
            secretAccessKey: authValue('secretKey'),
            sessionToken: authValue('sessionToken'),
            region: authValue('region') || 'us-east-1',
            service: authValue('service') || 'execute-api'
        };
    } else if (auth?.type === 'oauth2' && OAUTH_GRANTS[authValue('grant_type') || 'authorization_code']) {
        const grantType = authValue('grant_type') || 'authorization_code';
        spec.auth = {
            ...(newAuth('oauth2') as OAuth2Auth),
            grant: OAUTH_GRANTS[grantType],
            tokenUrl: authValue('accessTokenUrl'),
            clientId: authValue('clientId'),
            clientSecret: authValue('clientSecret'),
            scope: authValue('scope'),
            credentialsInHeader: authValue('client_authentication') !== 'body',
            authUrl: authValue('authUrl'),
            redirectUri: authValue('redirect_uri') || 'http://localhost:8765/callback',
            usePkce: grantType === 'authorization_code_with_pkce' || authValue('grant_type') === ''
        };
    }
    return spec;
}

/** Postman grant types Flowtap can run. */
const OAUTH_GRANTS: Record<string, OAuth2Grant> = {
    client_credentials: 'client_credentials',
    authorization_code: 'authorization_code',
    authorization_code_with_pkce: 'authorization_code'
};

function parseVariables(value: unknown): unknown {
    try {
        return value ? JSON.parse(str(value)) : {};
    } catch {
        return {};
    }
}

function postmanItems(items: unknown, warnings: string[]): CollectionItem[] {
    if (!Array.isArray(items)) return [];
    return items.map((item: any): CollectionItem => {
        if (Array.isArray(item.item)) {
            return { kind: 'folder', id: createId(), name: str(item.name) || 'Folder', items: postmanItems(item.item, warnings) };
        }
        if (item.event?.some((e: any) => e.script?.exec?.length)) {
            warnings.push(`"${str(item.name)}": Postman scripts were not imported`);
        }
        const example = item.response?.[0]?.body;
        return newCollectionRequest({
            name: str(item.name) || 'Request',
            description: typeof item.request?.description === 'string' ? item.request.description : str(item.request?.description?.content),
            request: { ...postmanRequest(item.request), followRedirects: item.protocolProfileBehavior?.followRedirects !== false },
            example: str(example)
        });
    });
}

function importPostman(doc: any, warnings: string[]): Collection {
    if (!doc?.info || !Array.isArray(doc.item)) throw new Error('This is not a Postman collection (v2.0 or v2.1)');
    return {
        id: createId(),
        name: str(doc.info.name) || 'Postman collection',
        description: typeof doc.info.description === 'string' ? doc.info.description : '',
        items: postmanItems(doc.item, warnings)
    };
}

// ── OpenAPI 3.x and Swagger 2.0 ─────────────────────────────────────────────

function resolveRef(doc: any, value: any, depth = 0): any {
    if (!value || typeof value !== 'object' || depth > 20) return value;
    if (typeof value.$ref === 'string' && value.$ref.startsWith('#/')) {
        const target = value.$ref.slice(2).split('/').reduce((node: any, key: string) => node?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], doc);
        return resolveRef(doc, target, depth + 1);
    }
    return value;
}

/** Builds an example value from a JSON schema. */
function sampleFromSchema(doc: any, schema: any, depth = 0): unknown {
    const resolved = resolveRef(doc, schema);
    if (!resolved || depth > 8) return null;
    if (resolved.example !== undefined) return resolved.example;
    if (resolved.default !== undefined) return resolved.default;
    if (Array.isArray(resolved.enum) && resolved.enum.length) return resolved.enum[0];
    const composite = resolved.allOf || resolved.oneOf || resolved.anyOf;
    if (Array.isArray(composite)) {
        if (resolved.allOf) return Object.assign({}, ...composite.map((part: any) => sampleFromSchema(doc, part, depth + 1)));
        return sampleFromSchema(doc, composite[0], depth + 1);
    }
    switch (resolved.type) {
        case 'object':
        case undefined:
            if (!resolved.properties) return resolved.type === 'object' ? {} : null;
            return Object.fromEntries(Object.entries(resolved.properties).map(([key, child]) => [key, sampleFromSchema(doc, child, depth + 1)]));
        case 'array':
            return [sampleFromSchema(doc, resolved.items, depth + 1)];
        case 'integer':
        case 'number':
            return 0;
        case 'boolean':
            return true;
        default:
            return resolved.format === 'date-time' ? new Date(0).toISOString() : resolved.format === 'uuid' ? '00000000-0000-0000-0000-000000000000' : 'string';
    }
}

/** Keywords that document a schema without constraining values; left out of contract checks. */
const ANNOTATIONS = new Set(['description', 'example', 'examples', 'xml', 'externalDocs', 'discriminator', 'deprecated']);

/**
 * A response schema as a self-contained JSON Schema for a contract check: what it refers
 * to in the document moves into $defs, which also keeps recursive schemas finite.
 */
function contractSchema(doc: any, schema: any): Record<string, unknown> | null {
    if (!schema || typeof schema !== 'object') return null;
    const defs: Record<string, unknown> = {};
    const keys = new Map<string, string>();
    const copy = (node: any): any => {
        if (Array.isArray(node)) return node.map(copy);
        if (!node || typeof node !== 'object') return node;
        if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
            const known = keys.get(node.$ref);
            if (known) return { $ref: `#/$defs/${known}` };
            const base = (node.$ref.split('/').pop() || 'schema').replace(/~1/g, '/').replace(/~0/g, '~').replace(/[^\w.-]/g, '_');
            let key = base;
            for (let n = 2; key in defs; n++) key = `${base}_${n}`;
            // Registered before copying, so a schema that refers to itself ends here.
            keys.set(node.$ref, key);
            defs[key] = {};
            defs[key] = copy(resolveRef(doc, { $ref: node.$ref }));
            return { $ref: `#/$defs/${key}` };
        }
        const result: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(node)) {
            if (ANNOTATIONS.has(name) || name.startsWith('x-')) continue;
            result[name] = name === 'properties' || name === 'patternProperties'
                ? Object.fromEntries(Object.entries(value as object).map(([key, child]) => [key, copy(child)]))
                : copy(value);
        }
        // Swagger 2 marks nullable values with an extension.
        if (node['x-nullable'] === true) result.nullable = true;
        return result;
    };
    const root = copy(schema);
    const title = typeof schema.$ref === 'string' ? keys.get(schema.$ref) : undefined;
    return { ...(title ? { title } : {}), ...root, ...(Object.keys(defs).length ? { $defs: defs } : {}) };
}

/** The JSON schema of a response: OpenAPI 3 keeps it under content, Swagger 2 on the response. */
function responseSchema(response: any): any {
    if (!response) return null;
    if (response.schema) return response.schema;
    const content = response.content || {};
    const type = Object.keys(content).find(name => /json/i.test(name)) ?? (content['*/*'] ? '*/*' : undefined);
    return type ? content[type]?.schema : null;
}

function openApiRequest(doc: any, path: string, method: string, operation: any, baseUrl: string, warnings: string[]): CollectionRequest {
    const spec = emptyRequest();
    spec.method = toMethod(method);
    spec.url = `${baseUrl}${path.replace(/\{([^}]+)\}/g, '{{$1}}')}`;

    const parameters = [...(doc.paths[path].parameters || []), ...(operation.parameters || [])].map(p => resolveRef(doc, p));
    for (const parameter of parameters) {
        const example = parameter.example ?? parameter.schema?.example ?? '';
        if (parameter.in === 'query') spec.query.push({ key: str(parameter.name), value: str(example), enabled: !!parameter.required });
        if (parameter.in === 'header') spec.headers.push({ key: str(parameter.name), value: str(example), enabled: !!parameter.required });
    }

    const content = resolveRef(doc, operation.requestBody)?.content;
    const bodyParameter = parameters.find(p => p.in === 'body');
    if (content?.['application/json'] || bodyParameter) {
        const media = content?.['application/json'];
        const sample = media?.example ?? sampleFromSchema(doc, media?.schema || bodyParameter?.schema);
        spec.body = body({ mode: 'json', text: JSON.stringify(sample, null, 2) });
    } else if (content?.['application/x-www-form-urlencoded']) {
        const schema = resolveRef(doc, content['application/x-www-form-urlencoded'].schema);
        spec.body = body({ mode: 'form', form: Object.keys(schema?.properties || {}).map(key => ({ key, value: '', enabled: true })) });
    } else if (content?.['multipart/form-data']) {
        const schema = resolveRef(doc, content['multipart/form-data'].schema);
        spec.body = body({
            mode: 'multipart',
            multipart: Object.entries<any>(schema?.properties || {}).map(([key, property]) => {
                const isFile = property?.format === 'binary' || property?.format === 'base64' || property?.type === 'file';
                return { key, value: '', enabled: true, kind: isFile ? 'file' : 'text' };
            })
        });
    } else if (content && Object.keys(content).length) {
        warnings.push(`${method.toUpperCase()} ${path}: request body type ${Object.keys(content)[0]} was not imported`);
    }

    const responses = operation.responses || {};
    const successCode = Object.keys(responses).find(code => /^2\d\d$/.test(code));
    const success = successCode ? resolveRef(doc, responses[successCode]) : null;
    const responseMedia = success?.content?.['application/json'];
    const example = responseMedia?.example ?? (responseMedia?.schema || success?.schema ? sampleFromSchema(doc, responseMedia?.schema || success.schema) : undefined);
    const contract = contractSchema(doc, responseSchema(success));

    return newCollectionRequest({
        name: str(operation.summary || operation.operationId) || `${method.toUpperCase()} ${path}`,
        description: str(operation.description),
        request: spec,
        assertions: [
            ...(successCode ? [newAssertion({ expected: successCode })] : []),
            ...(contract ? [newAssertion({ source: 'body', operator: 'matchesSchema', expected: JSON.stringify(contract, null, 2) })] : [])
        ],
        example: example === undefined ? '' : JSON.stringify(example, null, 2)
    });
}

function importOpenApi(doc: any, warnings: string[]): Collection {
    if (!doc?.paths || !(doc.openapi || doc.swagger)) throw new Error('This is not an OpenAPI 3 or Swagger 2 document');
    const baseUrl = doc.openapi
        ? str(doc.servers?.[0]?.url).replace(/\{([^}]+)\}/g, (_m: string, name: string) => str(doc.servers[0].variables?.[name]?.default) || `{{${name}}}`).replace(/\/$/, '')
        : `${(doc.schemes?.[0] || 'https')}://${str(doc.host)}${str(doc.basePath).replace(/\/$/, '')}`;

    const folders = new Map<string, CollectionFolder>();
    const loose: CollectionItem[] = [];
    for (const path of Object.keys(doc.paths)) {
        for (const method of Object.keys(doc.paths[path])) {
            if (!(HTTP_METHODS as readonly string[]).includes(method.toUpperCase())) continue;
            const operation = doc.paths[path][method];
            const request = openApiRequest(doc, path, method, operation, baseUrl, warnings);
            const tag = operation.tags?.[0];
            if (!tag) {
                loose.push(request);
                continue;
            }
            if (!folders.has(tag)) folders.set(tag, { kind: 'folder', id: createId(), name: str(tag), items: [] });
            folders.get(tag)!.items.push(request);
        }
    }
    return {
        id: createId(),
        name: str(doc.info?.title) || 'API',
        description: str(doc.info?.description),
        items: [...folders.values(), ...loose]
    };
}

// ── cURL ────────────────────────────────────────────────────────────────────

/** Splits a shell command line into arguments, honoring quotes and line continuations. */
function shellSplit(command: string): string[] {
    const args: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    let started = false;
    const source = command.replace(/\\\r?\n/g, ' ');
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (quote) {
            if (ch === quote) quote = null;
            else if (ch === '\\' && quote === '"' && i + 1 < source.length) current += source[++i];
            else current += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            started = true;
        } else if (ch === '\\' && i + 1 < source.length) {
            current += source[++i];
            started = true;
        } else if (/\s/.test(ch)) {
            if (started || current) args.push(current);
            current = '';
            started = false;
        } else {
            current += ch;
            started = true;
        }
    }
    if (started || current) args.push(current);
    return args;
}

export function parseCurl(command: string): HttpRequestSpec {
    const args = shellSplit(command.trim().replace(/^\$\s*/, ''));
    if (args[0] !== 'curl') throw new Error('The command must start with "curl"');
    const spec = emptyRequest();
    const dataParts: string[] = [];
    const formParts: MultipartField[] = [];
    let explicitMethod = false;
    let form = false;

    for (let i = 1; i < args.length; i++) {
        const arg = args[i];
        const value = () => args[++i] ?? '';
        if (arg === '-X' || arg === '--request') {
            spec.method = toMethod(value());
            explicitMethod = true;
        } else if (arg === '-H' || arg === '--header') {
            const header = value();
            const colon = header.indexOf(':');
            if (colon > 0) spec.headers.push({ key: header.slice(0, colon).trim(), value: header.slice(colon + 1).trim(), enabled: true });
        } else if (['-d', '--data', '--data-raw', '--data-binary', '--data-ascii'].includes(arg)) {
            dataParts.push(value());
        } else if (arg === '-F' || arg === '--form' || arg === '--form-string') {
            const part = value();
            const equals = part.indexOf('=');
            if (equals > 0) {
                const key = part.slice(0, equals);
                const raw = part.slice(equals + 1);
                const isFile = arg !== '--form-string' && raw.startsWith('@');
                formParts.push({ key, value: isFile ? raw.slice(1).split(';')[0] : raw, enabled: true, kind: isFile ? 'file' : 'text' });
            }
        } else if (arg === '--data-urlencode') {
            dataParts.push(value());
            form = true;
        } else if (arg === '-u' || arg === '--user') {
            const [username, ...rest] = value().split(':');
            spec.auth = { type: 'basic', username, password: rest.join(':') };
        } else if (arg === '-b' || arg === '--cookie') {
            spec.headers.push({ key: 'Cookie', value: value(), enabled: true });
        } else if (arg === '-A' || arg === '--user-agent') {
            spec.headers.push({ key: 'User-Agent', value: value(), enabled: true });
        } else if (arg === '--url') {
            spec.url = value();
        } else if (!arg.startsWith('-') && !spec.url) {
            spec.url = arg;
        } else if (['-o', '--output', '-w', '--write-out', '-e', '--referer', '--connect-timeout', '-m', '--max-time'].includes(arg)) {
            i++;
        }
    }

    if (formParts.length) {
        if (!explicitMethod) spec.method = 'POST';
        spec.body = body({ mode: 'multipart', multipart: formParts });
        spec.headers = spec.headers.filter(h => h.key.toLowerCase() !== 'content-type');
    } else if (dataParts.length) {
        if (!explicitMethod) spec.method = 'POST';
        const data = dataParts.join('&');
        const contentType = spec.headers.find(h => h.key.toLowerCase() === 'content-type')?.value || '';
        if (contentType.includes('json') || /^\s*[{[]/.test(data)) {
            spec.body = body({ mode: 'json', text: data });
        } else if (form || contentType.includes('x-www-form-urlencoded') || /^[^=&\s]+=/.test(data)) {
            spec.body = body({ mode: 'form', form: Array.from(new URLSearchParams(data)).map(([key, v]) => ({ key, value: v, enabled: true })) });
            spec.headers = spec.headers.filter(h => h.key.toLowerCase() !== 'content-type');
        } else {
            spec.body = body({ mode: 'text', text: data });
        }
    }

    try {
        const url = new URL(spec.url);
        spec.query = Array.from(url.searchParams).map(([key, v]) => ({ key, value: v, enabled: true }));
        url.search = '';
        spec.url = url.toString();
    } catch {
        // Keep the URL as written; it may contain {{variables}}.
    }
    return spec;
}

// ── Entry point ─────────────────────────────────────────────────────────────

function parseDocument(text: string): any {
    const trimmed = text.trim();
    if (!trimmed) throw new Error('The file is empty');
    try {
        return JSON.parse(trimmed);
    } catch {
        return parseYaml(trimmed);
    }
}

function reassignIds(items: CollectionItem[]): CollectionItem[] {
    return items.map(item => item.kind === 'folder'
        ? { ...item, id: createId(), items: reassignIds(item.items) }
        : { ...item, id: createId() });
}

/** Detects Postman and OpenAPI documents by content, so "auto" works for files of either kind. */
export function importCollection(format: ImportFormat | 'auto', text: string): ImportResult {
    const warnings: string[] = [];
    if (format === 'curl') {
        const spec = parseCurl(text);
        let name: string;
        try {
            name = `${spec.method} ${new URL(spec.url).pathname}`;
        } catch {
            name = `${spec.method} ${spec.url}`;
        }
        return { collection: { id: createId(), name: 'Imported from cURL', description: '', items: [newCollectionRequest({ name, request: spec })] }, warnings };
    }

    const doc = parseDocument(text);
    const kind = format !== 'auto' ? format
        : doc?.info?._postman_id || doc?.info?.schema?.includes?.('getpostman') ? 'postman'
            : doc?.openapi || doc?.swagger ? 'openapi'
                : doc?.kind === 'flowtap-collection' ? 'flowtap'
                    : null;

    switch (kind) {
        case 'postman':
            return { collection: importPostman(doc, warnings), warnings };
        case 'openapi':
            return { collection: importOpenApi(doc, warnings), warnings };
        case 'flowtap': {
            const source = doc.collection || doc;
            if (!Array.isArray(source.items)) throw new Error('This is not a Flowtap collection');
            return { collection: { id: createId(), name: str(source.name) || 'Collection', description: str(source.description), items: reassignIds(source.items.map(collectionItemWithDefaults)) }, warnings };
        }
        default:
            throw new Error('Unrecognized format. Supported: Postman v2.x, OpenAPI 3, Swagger 2, Flowtap collections and cURL.');
    }
}

/**
 * Empties file paths of upload fields in imported requests: a file from someone else
 * could otherwise make a run upload any file on this computer. Returns how many were cleared.
 */
export function clearUploadPaths(requests: HttpRequestSpec[]): number {
    let cleared = 0;
    for (const request of requests) {
        for (const field of request.body?.multipart || []) {
            if (field.kind === 'file' && field.value) {
                field.value = '';
                cleared++;
            }
        }
    }
    return cleared;
}

/** The HTTP requests of a collection, in folders too; WebSocket and gRPC calls are left out. */
export function collectionRequests(items: CollectionItem[]): HttpRequestSpec[] {
    return items.flatMap(item => item.kind === 'folder' ? collectionRequests(item.items || []) : item.kind === 'request' ? [item.request] : []);
}

export const UPLOADS_CLEARED = (count: number) =>
    `${count} file upload field${count === 1 ? '' : 's'} had a file path; choose the file${count === 1 ? '' : 's'} again before sending`;
