import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { interpolate, Scope } from '../../shared/expression';
import { HttpRequestSpec, KeyValue, MultipartField } from '../../shared/scheduler';

export interface PreparedRequest {
    method: string;
    url: string;
    headers: Record<string, string>;
    /** The body as text; for multipart it describes the parts, files included by name and size. */
    body: string;
    /** The bytes to send when they differ from body (multipart with files). */
    payload?: Buffer;
    /** The parts of a multipart body, files by path. */
    parts?: { name: string; value: string; file: boolean }[];
    /** Follow 3xx responses; true when left out. */
    followRedirects?: boolean;
    /** Digest auth: answers the server's challenge; never sent as a header of its own. */
    credentials?: { username: string; password: string };
    /** AWS Signature V4, applied by signRequest to the final request. */
    signing?: AwsSigning;
}

export interface AwsSigning {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
    region: string;
    service: string;
}

export interface PrepareOptions {
    /** The access token for OAuth 2.0 auth, fetched beforehand. */
    accessToken?: string;
}

export interface Prepared {
    request: PreparedRequest;
    /** Unresolved variables and template errors, worth showing to the user. */
    problems: string[];
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
    return Object.keys(headers).some(key => key.toLowerCase() === name.toLowerCase());
}

const CONTENT_TYPES: Record<string, string> = {
    '.json': 'application/json', '.txt': 'text/plain', '.csv': 'text/csv', '.xml': 'application/xml', '.html': 'text/html',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf', '.zip': 'application/zip', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4'
};

function readPartFile(name: string, filePath: string): { fileName: string; data: Buffer } {
    const resolved = filePath.startsWith('~') ? path.join(os.homedir(), filePath.slice(1)) : filePath;
    if (!filePath.trim()) throw new Error(`Choose a file for the form field "${name}"`);
    try {
        return { fileName: path.basename(resolved), data: fs.readFileSync(resolved) };
    } catch {
        throw new Error(`Cannot read the file for the form field "${name}": ${filePath}`);
    }
}

/** Encodes multipart/form-data, returning the bytes and a readable description of the parts. */
function encodeMultipart(fields: { key: string; value: string; kind: MultipartField['kind'] }[]): { boundary: string; payload: Buffer; description: string } {
    const boundary = `----FlowtapBoundary${crypto.randomBytes(12).toString('hex')}`;
    const quote = (text: string) => text.replace(/"/g, '%22').replace(/\r|\n/g, ' ');
    const chunks: Buffer[] = [];
    const lines: string[] = [];
    for (const field of fields) {
        if (field.kind === 'file') {
            const { fileName, data } = readPartFile(field.key, field.value);
            const type = CONTENT_TYPES[path.extname(fileName).toLowerCase()] || 'application/octet-stream';
            chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${quote(field.key)}"; filename="${quote(fileName)}"\r\nContent-Type: ${type}\r\n\r\n`), data, Buffer.from('\r\n'));
            lines.push(`${field.key}: @${field.value} (${data.length} bytes, ${type})`);
        } else {
            chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${quote(field.key)}"\r\n\r\n${field.value}\r\n`));
            lines.push(`${field.key}: ${field.value}`);
        }
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`));
    return { boundary, payload: Buffer.concat(chunks), description: lines.join('\n') };
}

/** Resolves templates in a request spec and applies its auth and body settings. */
export function prepareRequest(spec: HttpRequestSpec, scope: Scope, options: PrepareOptions = {}): Prepared {
    const problems = new Set<string>();
    const resolve = (text: string): string => {
        const result = interpolate(text, scope);
        result.unresolved.forEach(name => problems.add(`Unresolved variable "${name}"`));
        result.errors.forEach(error => problems.add(error));
        return result.text;
    };
    const pairs = (items: KeyValue[]) => items
        .filter(item => item.enabled && item.key.trim())
        .map(item => [resolve(item.key.trim()), resolve(item.value)] as const);

    const rawUrl = resolve(spec.url).trim();
    let url: URL;
    try {
        url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
    } catch {
        throw new Error(`Invalid URL "${rawUrl || spec.url}"`);
    }
    for (const [key, value] of pairs(spec.query)) url.searchParams.append(key, value);

    const headers: Record<string, string> = {};
    for (const [key, value] of pairs(spec.headers)) headers[key] = value;

    const auth = spec.auth;
    if (auth.type === 'bearer' && !hasHeader(headers, 'Authorization')) {
        headers.Authorization = `Bearer ${resolve(auth.token)}`;
    } else if (auth.type === 'basic' && !hasHeader(headers, 'Authorization')) {
        headers.Authorization = `Basic ${Buffer.from(`${resolve(auth.username)}:${resolve(auth.password)}`).toString('base64')}`;
    } else if (auth.type === 'apiKey' && auth.name.trim()) {
        if (auth.in === 'query') url.searchParams.set(resolve(auth.name), resolve(auth.value));
        else headers[resolve(auth.name)] = resolve(auth.value);
    } else if (auth.type === 'oauth2' && options.accessToken && !hasHeader(headers, 'Authorization')) {
        headers.Authorization = `Bearer ${options.accessToken}`;
    }
    let credentials: PreparedRequest['credentials'];
    let signing: AwsSigning | undefined;
    if (auth.type === 'digest') {
        credentials = { username: resolve(auth.username), password: resolve(auth.password) };
    } else if (auth.type === 'awsv4') {
        signing = {
            accessKeyId: resolve(auth.accessKeyId).trim(),
            secretAccessKey: resolve(auth.secretAccessKey).trim(),
            sessionToken: resolve(auth.sessionToken).trim(),
            region: resolve(auth.region).trim() || 'us-east-1',
            service: resolve(auth.service).trim()
        };
        if (!signing.accessKeyId || !signing.secretAccessKey) problems.add('AWS Signature: the access key ID or secret access key is empty');
        if (!signing.service) problems.add('AWS Signature: the service name is empty');
    }

    let body = '';
    let payload: Buffer | undefined;
    let parts: PreparedRequest['parts'];
    const method = spec.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
        if (spec.body.mode === 'json' || spec.body.mode === 'text') {
            body = resolve(spec.body.text);
            if (spec.body.mode === 'json' && body.trim() && !hasHeader(headers, 'Content-Type')) headers['Content-Type'] = 'application/json';
        } else if (spec.body.mode === 'form') {
            body = new URLSearchParams(pairs(spec.body.form).map(([k, v]) => [k, v])).toString();
            if (!hasHeader(headers, 'Content-Type')) headers['Content-Type'] = 'application/x-www-form-urlencoded';
        } else if (spec.body.mode === 'graphql') {
            const variablesText = resolve(spec.body.graphql.variables).trim();
            let variables: unknown;
            try {
                variables = variablesText ? JSON.parse(variablesText) : undefined;
            } catch {
                throw new Error('GraphQL variables are not valid JSON');
            }
            body = JSON.stringify(variables === undefined ? { query: resolve(spec.body.graphql.query) } : { query: resolve(spec.body.graphql.query), variables });
            if (!hasHeader(headers, 'Content-Type')) headers['Content-Type'] = 'application/json';
        } else if (spec.body.mode === 'multipart') {
            const fields = spec.body.multipart
                .filter(field => field.enabled && field.key.trim())
                .map(field => ({ key: resolve(field.key.trim()), value: resolve(field.value), kind: field.kind }));
            const encoded = encodeMultipart(fields);
            body = encoded.description;
            payload = encoded.payload;
            parts = fields.map(field => ({ name: field.key, value: field.value, file: field.kind === 'file' }));
            // A Content-Type without the boundary would make the body unreadable.
            for (const name of Object.keys(headers)) if (name.toLowerCase() === 'content-type') delete headers[name];
            headers['Content-Type'] = `multipart/form-data; boundary=${encoded.boundary}`;
        }
    }

    const request: PreparedRequest = { method, url: url.toString(), headers, body };
    if (payload) Object.assign(request, { payload, parts });
    if (spec.followRedirects === false) request.followRedirects = false;
    if (credentials) request.credentials = credentials;
    if (signing) request.signing = signing;
    return { request, problems: Array.from(problems) };
}

// ── AWS Signature Version 4 ─────────────────────────────────────────────────

const sha256Hex = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => crypto.createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding as AWS wants it: everything but A-Z a-z 0-9 - _ . ~ */
function awsEncode(text: string): string {
    return encodeURIComponent(text).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function amzDate(now: Date): string {
    return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/**
 * Adds the AWS Signature V4 headers (x-amz-date, Authorization and, for temporary
 * credentials, x-amz-security-token) to a request that asks for them. Sign the final
 * request: any later change to its URL, headers or body breaks the signature.
 */
export function signRequest(request: PreparedRequest, now = new Date()): PreparedRequest {
    const signing = request.signing;
    if (!signing) return request;
    const url = new URL(request.url);
    const date = amzDate(now);
    const day = date.slice(0, 8);
    const headers: Record<string, string> = {};
    // Signing again (a retry) replaces the previous signature.
    for (const [name, value] of Object.entries(request.headers)) {
        if (!['authorization', 'x-amz-date', 'x-amz-security-token', 'x-amz-content-sha256'].includes(name.toLowerCase())) headers[name] = value;
    }
    const payloadHash = sha256Hex(request.payload ?? request.body);
    headers['X-Amz-Date'] = date;
    if (signing.sessionToken) headers['X-Amz-Security-Token'] = signing.sessionToken;
    if (signing.service === 's3') headers['X-Amz-Content-Sha256'] = payloadHash;

    const canonical: Record<string, string> = { host: url.host };
    for (const [name, value] of Object.entries(headers)) {
        const lower = name.toLowerCase();
        if (lower.startsWith('x-amz-') || lower === 'content-type' || lower === 'content-md5') canonical[lower] = value.trim().replace(/\s+/g, ' ');
    }
    const signedNames = Object.keys(canonical).sort();
    const segments = url.pathname.split('/').map(segment => awsEncode(decodeURIComponent(segment)));
    // S3 encodes the path once; every other service encodes it twice.
    const path = (signing.service === 's3' ? segments : segments.map(awsEncode)).join('/') || '/';
    const query = Array.from(url.searchParams.entries())
        .map(([key, value]) => [awsEncode(key), awsEncode(value)])
        .sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
        .map(([key, value]) => `${key}=${value}`)
        .join('&');
    const canonicalRequest = [
        request.method.toUpperCase(),
        path,
        query,
        signedNames.map(name => `${name}:${canonical[name]}\n`).join(''),
        signedNames.join(';'),
        payloadHash
    ].join('\n');

    const scope = `${day}/${signing.region}/${signing.service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', date, scope, sha256Hex(canonicalRequest)].join('\n');
    const key = hmac(hmac(hmac(hmac(`AWS4${signing.secretAccessKey}`, day), signing.region), signing.service), 'aws4_request');
    const signature = crypto.createHmac('sha256', key).update(stringToSign).digest('hex');
    headers.Authorization = `AWS4-HMAC-SHA256 Credential=${signing.accessKeyId}/${scope}, SignedHeaders=${signedNames.join(';')}, Signature=${signature}`;
    return { ...request, headers };
}

/** The parts of a prepared request that are shown and stored: no raw payload. */
export function requestRecord(request: PreparedRequest): { method: string; url: string; headers: Record<string, string>; body: string } {
    return { method: request.method, url: request.url, headers: { ...request.headers }, body: request.body };
}

/** Replaces secret values in text so they never reach logs or reports. */
export function maskSecrets(text: string, secrets: string[]): string {
    let result = text;
    // Longest first, so a secret that contains another is not left half visible.
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
        if (secret.length >= 3) result = result.split(secret).join('••••••');
    }
    return result;
}

/** Renders a prepared request as a cURL command. */
export function toCurl(request: PreparedRequest): string {
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    const parts = [`curl -X ${request.method} ${quote(request.url)}`];
    if (request.followRedirects !== false) parts[0] += ' -L';
    if (request.credentials) parts.push(`--digest -u ${quote(`${request.credentials.username}:${request.credentials.password}`)}`);
    if (request.signing) {
        // curl signs the request itself.
        parts.push(`--aws-sigv4 ${quote(`aws:amz:${request.signing.region}:${request.signing.service}`)} -u ${quote(`${request.signing.accessKeyId}:${request.signing.secretAccessKey}`)}`);
        if (request.signing.sessionToken) parts.push(`-H ${quote(`x-amz-security-token: ${request.signing.sessionToken}`)}`);
    }
    for (const [name, value] of Object.entries(request.headers)) {
        // curl writes its own multipart Content-Type with a new boundary.
        if (request.parts && name.toLowerCase() === 'content-type') continue;
        parts.push(`-H ${quote(`${name}: ${value}`)}`);
    }
    if (request.parts) {
        for (const part of request.parts) parts.push(part.file ? `-F ${quote(`${part.name}=@${part.value}`)}` : `--form-string ${quote(`${part.name}=${part.value}`)}`);
    } else if (request.body) {
        parts.push(`--data-raw ${quote(request.body)}`);
    }
    return parts.join(' \\\n  ');
}
