import * as http from 'http';
import * as https from 'https';
import type { ClientCertificate } from '../../shared/scheduler';
import { certificateFor, TlsOptions } from './client-certs';
import { digestAuthorization, parseDigestChallenge } from './digest';
import type { PreparedRequest } from './request-builder';

/*
 * HTTP without Electron: the transport of the command-line runner, and of the app for
 * hosts with a client certificate (Chromium takes those only from the system store).
 */

export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECTS = 10;

export interface HttpResponse {
    status: number;
    headers: Record<string, string>;
    body: string;
    sizeBytes: number;
    durationMs: number;
    /** A streamed response read only in part: onChunk asked to stop, or the timeout passed. */
    endedBy?: 'stop' | 'timeout';
}

export interface SendOptions {
    timeoutMs: number;
    signal?: AbortSignal;
    /**
     * Reads a successful response as it arrives, such as an event stream. Returning true
     * stops reading; the response is then what arrived so far, as it is when the timeout passes.
     */
    onChunk?: (chunk: Buffer) => boolean;
}

/** Sends prepared requests: Chromium's network stack in the app, Node's in the command line. */
export interface HttpTransport {
    send(request: PreparedRequest, options: SendOptions): Promise<HttpResponse>;
}

/** The cookies requests send and receive: a profile's session in the app, memory in the command line. */
export interface CookieJar {
    /** The Cookie header for a URL, if any cookie applies. */
    header(url: string): Promise<string | undefined>;
    /** Stores the Set-Cookie headers of a response from url. */
    store(url: string, setCookie: string[]): Promise<void>;
}

// ── Client certificates ─────────────────────────────────────────────────────

let clientCertificates: () => ClientCertificate[] = () => [];

/** Where requests look up the TLS client certificate of their host. */
export function useClientCertificates(provider: () => ClientCertificate[]): void {
    clientCertificates = provider;
}

/** The TLS client certificate configured for a URL's host, if any. */
export function tlsFor(url: string): TlsOptions | null {
    return certificateFor(url, clientCertificates());
}

// ── Shared helpers ──────────────────────────────────────────────────────────

/** Joins repeated headers and lower-cases names, so scripts read ctx.response.headers['content-type'] for any server. */
export function flattenHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
        if (value !== undefined) result[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
    }
    return result;
}

/**
 * Calls back once with an error or a response; handles timeout and cancellation.
 * Once streaming, a timeout settles with what partial() returns instead of an error.
 */
export function settle<T>(options: SendOptions, resolve: (r: T) => void, reject: (e: Error) => void, cancel: () => void) {
    let settled = false;
    let partial: (() => T) | null = null;
    const finish = (error: Error | null, response?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(response!);
    };
    const abort = (reason: string) => {
        cancel();
        finish(new Error(reason));
    };
    const onAbort = () => abort('Cancelled');
    const onTimeout = () => {
        if (!partial) return abort(`No response within ${options.timeoutMs / 1000} s`);
        cancel();
        finish(null, partial());
    };
    const timer = setTimeout(onTimeout, options.timeoutMs);
    if (options.signal?.aborted) queueMicrotask(onAbort);
    else options.signal?.addEventListener('abort', onAbort);
    return { finish, abort, streaming: (read: () => T) => { partial = read; } };
}

/**
 * The response data handler: collects chunks up to the size limit and hands them to
 * onChunk for a streamed 2xx response, which may end the response early.
 */
export function collector(status: number, options: SendOptions, done: (endedBy?: 'stop' | 'timeout') => void, tooLarge: () => void) {
    const chunks: Buffer[] = [];
    let size = 0;
    const streamed = !!options.onChunk && status >= 200 && status < 300;
    return {
        streamed,
        get size() { return size; },
        body: () => Buffer.concat(chunks),
        data(chunk: Buffer) {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) return tooLarge();
            chunks.push(chunk);
            if (streamed && options.onChunk!(chunk)) done('stop');
        }
    };
}

/**
 * The Authorization header that answers a Digest challenge, if the request has credentials.
 * Answered by Flowtap rather than by Chromium, which would cache the credentials for the
 * host and send them with later requests too, even ones with other credentials or none.
 */
export function digestAnswer(status: number, challengeHeader: string | string[] | undefined, request: Pick<PreparedRequest, 'method' | 'credentials'>, url: URL): string | null {
    if (status !== 401 || !request.credentials || !challengeHeader) return null;
    const challenge = parseDigestChallenge(([] as string[]).concat(challengeHeader).join(', '));
    return challenge ? digestAuthorization(challenge, { method: request.method, uri: url.pathname + url.search }, request.credentials) : null;
}

// ── Node transport ──────────────────────────────────────────────────────────

interface RawResponse {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
    endedBy?: 'stop' | 'timeout';
}

/** One HTTP exchange through Node, without redirects or auth. */
function exchange(url: URL, method: string, headers: Record<string, string>, body: Buffer | string | undefined, tls: TlsOptions, options: SendOptions): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
        const transport = url.protocol === 'http:' ? http : https;
        const client = transport.request(url, { method, headers, agent: false, ...(url.protocol === 'https:' ? tls : {}) });
        const { finish, abort, streaming } = settle<RawResponse>(options, resolve, reject, () => client.destroy());
        client.on('response', response => {
            const status = response.statusCode || 0;
            const result = (endedBy?: 'stop' | 'timeout'): RawResponse => ({ status, headers: response.headers, body: body.body(), endedBy });
            const body = collector(status, options, endedBy => { finish(null, result(endedBy)); client.destroy(); },
                () => abort(`The response is larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MB`));
            if (body.streamed) streaming(() => result('timeout'));
            response.on('data', (chunk: Buffer) => body.data(chunk));
            response.on('error', err => finish(err));
            response.on('end', () => finish(null, result()));
        });
        client.on('error', err => finish(err));
        if (body !== undefined && body.length) client.write(body);
        client.end();
    });
}

/** Sends a request through Node with a cookie jar: redirects, Digest auth and client certificates included. */
export async function sendWithNode(request: PreparedRequest, cookies: CookieJar, options: SendOptions): Promise<HttpResponse> {
    const startedAt = Date.now();
    let url = new URL(request.url);
    let method = request.method;
    let body: Buffer | string | undefined = request.payload ?? request.body;
    let headers = { ...request.headers };
    let tls = tlsFor(url.toString()) || {};
    let digestTried = false;

    for (let redirects = 0; ; ) {
        const sent: Record<string, string> = { ...headers };
        if (!Object.keys(sent).some(name => name.toLowerCase() === 'cookie')) {
            const cookie = await cookies.header(url.toString());
            if (cookie) sent.Cookie = cookie;
        }
        const response = await exchange(url, method, sent, body, tls, options);
        await cookies.store(url.toString(), ([] as string[]).concat(response.headers['set-cookie'] || []));

        const authorization = digestTried ? null : digestAnswer(response.status, response.headers['www-authenticate'], { ...request, method }, url);
        if (authorization) {
            digestTried = true;
            headers = { ...headers, Authorization: authorization };
            continue;
        }

        const location = response.headers.location;
        if (request.followRedirects !== false && location && [301, 302, 303, 307, 308].includes(response.status)) {
            if (++redirects > MAX_REDIRECTS) throw new Error(`More than ${MAX_REDIRECTS} redirects`);
            const next = new URL(location, url);
            // 303, and 301/302 after a POST, continue as a GET without the body.
            if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
                method = 'GET';
                body = undefined;
                headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !/^content-(type|length)$/i.test(name)));
            }
            // Credentials and cookies set by hand are not sent to another host.
            if (next.host !== url.host) headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !/^(authorization|proxy-authorization|cookie)$/i.test(name)));
            url = next;
            // Each host gets its own certificate, or none.
            tls = tlsFor(url.toString()) || {};
            continue;
        }

        return {
            status: response.status,
            headers: flattenHeaders(response.headers),
            body: response.body.toString('utf-8'),
            sizeBytes: response.body.length,
            durationMs: Date.now() - startedAt,
            ...(response.endedBy ? { endedBy: response.endedBy } : {})
        };
    }
}

export function nodeTransport(cookies: CookieJar): HttpTransport {
    return { send: (request, options) => sendWithNode(request, cookies, options) };
}

// ── Cookies in memory ───────────────────────────────────────────────────────

interface StoredCookie {
    name: string;
    value: string;
    domain: string;
    /** Sent to subdomains too (a Domain attribute was given). */
    includeSubdomains: boolean;
    path: string;
    secure: boolean;
    expiresAt: number | null;
}

/** The parts of a Set-Cookie header that decide where the cookie goes and for how long. */
export function parseSetCookie(header: string, url: URL): StoredCookie | null {
    const [pair, ...attributes] = header.split(';');
    const separator = pair.indexOf('=');
    if (separator <= 0) return null;
    const cookie: StoredCookie = {
        name: pair.slice(0, separator).trim(),
        value: pair.slice(separator + 1).trim(),
        domain: url.hostname.toLowerCase(),
        includeSubdomains: false,
        path: url.pathname.replace(/\/[^/]*$/, '') || '/',
        secure: false,
        expiresAt: null
    };
    for (const attribute of attributes) {
        const [rawName, ...rest] = attribute.split('=');
        const name = rawName.trim().toLowerCase();
        const value = rest.join('=').trim();
        if (name === 'domain' && value) {
            const domain = value.replace(/^\./, '').toLowerCase();
            // A server may only set cookies for its own domain.
            if (cookie.domain !== domain && !cookie.domain.endsWith(`.${domain}`)) return null;
            cookie.domain = domain;
            cookie.includeSubdomains = true;
        } else if (name === 'path' && value.startsWith('/')) cookie.path = value;
        else if (name === 'secure') cookie.secure = true;
        else if (name === 'max-age' && Number.isFinite(Number(value))) cookie.expiresAt = Date.now() + Number(value) * 1000;
        else if (name === 'expires' && cookie.expiresAt === null && !Number.isNaN(Date.parse(value))) cookie.expiresAt = Date.parse(value);
    }
    return cookie;
}

/** A cookie jar for one command-line run: cookies set by responses go with later requests. */
export function memoryCookieJar(): CookieJar {
    let cookies: StoredCookie[] = [];
    const live = () => {
        const now = Date.now();
        cookies = cookies.filter(c => c.expiresAt === null || c.expiresAt > now);
        return cookies;
    };
    return {
        async header(raw) {
            const url = new URL(raw);
            const host = url.hostname.toLowerCase();
            const matching = live().filter(c =>
                (host === c.domain || (c.includeSubdomains && host.endsWith(`.${c.domain}`)))
                && (url.pathname === c.path || url.pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`))
                && (!c.secure || url.protocol === 'https:' || url.protocol === 'wss:'));
            // Longer paths first, as browsers send them.
            matching.sort((a, b) => b.path.length - a.path.length);
            return matching.length ? matching.map(c => `${c.name}=${c.value}`).join('; ') : undefined;
        },
        async store(raw, setCookie) {
            const url = new URL(raw);
            for (const header of setCookie) {
                const cookie = parseSetCookie(header, url);
                if (!cookie) continue;
                cookies = cookies.filter(c => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path));
                if (cookie.expiresAt === null || cookie.expiresAt > Date.now()) cookies.push(cookie);
            }
        }
    };
}
