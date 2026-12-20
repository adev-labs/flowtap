import WebSocket from 'ws';
import type { StreamWait } from '../../shared/scheduler';
import type { TlsOptions } from './client-certs';
import type { CookieJar } from './node-http';

const MAX_MESSAGES = 1_000;
const MAX_MESSAGE_CHARS = 256 * 1024;

export interface WsSpec {
    url: string;
    headers: Record<string, string>;
    protocols: string[];
    messages: string[];
    waitFor: StreamWait;
    count: number;
    matchText: string;
    timeoutMs: number;
}

export interface WsFrame {
    direction: 'sent' | 'received';
    data: string;
    /** Milliseconds since the connection opened. */
    at: number;
}

export interface WsResult {
    /** 101 once the handshake succeeded; the HTTP status when the server refused it. */
    status: number;
    headers: Record<string, string>;
    frames: WsFrame[];
    /** The wait ended because its condition was met, rather than by the timeout. */
    satisfied: boolean;
    closeCode: number | null;
    closeReason: string;
    durationMs: number;
}

function flatten(headers: Record<string, string | string[] | undefined>): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) if (value !== undefined) result[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
    return result;
}

function text(data: WebSocket.RawData, binary: boolean): string {
    const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    const value = binary ? `(binary, ${buffer.length} bytes) ${buffer.toString('base64')}` : buffer.toString('utf-8');
    return value.length > MAX_MESSAGE_CHARS ? `${value.slice(0, MAX_MESSAGE_CHARS)}… truncated` : value;
}

/**
 * Connects, sends the messages in order and collects what the server sends until the
 * wait condition is met, the server closes, or the timeout passes. Sends the jar's cookies.
 */
export async function runWebSocket(spec: WsSpec, options: { cookies: CookieJar; tls: TlsOptions | null; signal?: AbortSignal }): Promise<WsResult> {
    const url = new URL(spec.url.replace(/^http/i, 'ws'));
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error(`A WebSocket URL starts with ws:// or wss://, not "${spec.url}"`);
    const headers = { ...spec.headers };
    if (!Object.keys(headers).some(name => name.toLowerCase() === 'cookie')) {
        const cookie = await options.cookies.header(url.toString().replace(/^ws/, 'http'));
        if (cookie) headers.Cookie = cookie;
    }

    return new Promise((resolve, reject) => {
        const startedAt = Date.now();
        let openedAt = startedAt;
        const result: WsResult = { status: 0, headers: {}, frames: [], satisfied: false, closeCode: null, closeReason: '', durationMs: 0 };
        let finished = false;
        const socket = new WebSocket(url, spec.protocols, {
            headers,
            handshakeTimeout: spec.timeoutMs,
            followRedirects: true,
            ...(url.protocol === 'wss:' && options.tls ? options.tls : {})
        });

        const finish = (error?: Error) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
            result.durationMs = Date.now() - startedAt;
            if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
                try {
                    socket.close(1000);
                } catch {
                    socket.terminate();
                }
            }
            // Close frames that do not come back promptly are not waited for.
            setTimeout(() => socket.terminate(), 1000).unref?.();
            if (error) reject(error);
            else resolve(result);
        };
        const onAbort = () => finish(new Error('Cancelled'));
        const timer = setTimeout(() => {
            if (result.status === 0) finish(new Error(`Could not connect within ${spec.timeoutMs / 1000} s`));
            else finish();
        }, spec.timeoutMs);
        if (options.signal?.aborted) return finish(new Error('Cancelled'));
        options.signal?.addEventListener('abort', onAbort);

        const received = () => result.frames.filter(frame => frame.direction === 'received');
        const check = () => {
            const messages = received();
            if (spec.waitFor === 'count' && messages.length >= Math.max(1, spec.count)) {
                result.satisfied = true;
                finish();
            } else if (spec.waitFor === 'match' && spec.matchText && messages.some(m => m.data.includes(spec.matchText))) {
                result.satisfied = true;
                finish();
            }
        };

        socket.on('upgrade', response => {
            result.status = response.statusCode || 101;
            result.headers = flatten(response.headers);
        });
        socket.on('unexpected-response', (_request, response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf-8').slice(0, 500);
                finish(new Error(`The server refused the WebSocket connection with ${response.statusCode}${body ? `: ${body}` : ''}`));
            });
        });
        socket.on('open', async () => {
            openedAt = Date.now();
            for (const message of spec.messages) {
                if (finished || socket.readyState !== WebSocket.OPEN) return;
                await new Promise<void>((done, fail) => socket.send(message, err => (err ? fail(err) : done()))).catch(err => finish(err));
                result.frames.push({ direction: 'sent', data: message, at: Date.now() - openedAt });
            }
            if (spec.waitFor === 'count' && spec.count <= 0) {
                result.satisfied = true;
                finish();
            }
        });
        socket.on('message', (data, isBinary) => {
            if (result.frames.length < MAX_MESSAGES) result.frames.push({ direction: 'received', data: text(data, isBinary), at: Date.now() - openedAt });
            check();
        });
        socket.on('close', (code, reason) => {
            result.closeCode = code;
            result.closeReason = reason.toString('utf-8');
            if (spec.waitFor === 'close') result.satisfied = true;
            finish();
        });
        socket.on('error', err => {
            if (result.status === 0) return finish(new Error(`Could not connect: ${err.message}`));
            // Once connected, what arrived so far is still the result.
            result.closeReason ||= err.message;
            finish();
        });
    });
}
