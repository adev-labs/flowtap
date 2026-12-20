// mitmweb's description of a flow, turned into what the Traffic page shows.
import { parseSource, TrafficBody, TrafficFlow } from '../../shared/traffic';

/** Longer bodies are cut to this many characters for display. */
export const MAX_BODY_CHARS = 512 * 1024;

export type Header = [string, string];

/** A flow as mitmweb's API describes it (mitmproxy/tools/web/app.py, flow_to_json). */
export interface MitmFlow {
    id: string;
    type: string;
    comment: string;
    timestamp_created: number;
    is_replay?: string | null;
    client_conn?: { peername?: [string, number] | null };
    error?: { msg: string };
    request?: {
        method: string; scheme: string; host: string; port: number; path: string; pretty_host: string;
        http_version: string; headers: Header[]; contentLength: number | null; timestamp_start: number;
    };
    response?: {
        status_code: number; reason: string; headers: Header[]; contentLength: number | null; timestamp_end: number | null;
    };
}

export function header(headers: Header[], name: string): string | undefined {
    const lower = name.toLowerCase();
    return headers.find(([key]) => key.toLowerCase() === lower)?.[1];
}

function defaultPort(scheme: string, port: number): boolean {
    return (scheme === 'https' && port === 443) || (scheme === 'http' && port === 80);
}

/** What the Traffic page lists of a flow; null for flows that are not HTTP. */
export function summarize(flow: MitmFlow): TrafficFlow | null {
    const request = flow.request;
    if (flow.type !== 'http' || !request) return null;
    const host = defaultPort(request.scheme, request.port) ? request.pretty_host : `${request.pretty_host}:${request.port}`;
    const response = flow.response;
    const peer = flow.client_conn?.peername?.[0];
    return {
        id: flow.id,
        startedAt: Math.round((request.timestamp_start || flow.timestamp_created) * 1000),
        method: request.method,
        url: `${request.scheme}://${host}${request.path}`,
        host,
        path: request.path,
        status: response?.status_code,
        contentType: response ? header(response.headers, 'content-type')?.split(';')[0].trim() : undefined,
        responseBytes: response?.contentLength ?? undefined,
        durationMs: response?.timestamp_end && request.timestamp_start ? Math.round((response.timestamp_end - request.timestamp_start) * 1000) : undefined,
        error: flow.error?.msg,
        replay: flow.is_replay ? true : undefined,
        source: parseSource(flow.comment || '', peer)
    };
}

const TEXT_TYPES = /json|text|xml|html|javascript|ecmascript|x-www-form-urlencoded|graphql|yaml|csv|svg/i;

/** A body for display: text when it reads as text, cut when long. */
export function bodyFor(bytes: Buffer, contentType: string, sizeBytes: number): TrafficBody {
    if (!bytes.length) return { text: '', sizeBytes, contentType, truncated: false };
    const sample = bytes.subarray(0, 4096);
    const looksBinary = sample.includes(0) || (!!contentType && !TEXT_TYPES.test(contentType) && /^(image|audio|video|font)\/|octet-stream|protobuf|zip|pdf/i.test(contentType));
    if (looksBinary) return { text: null, sizeBytes, contentType, truncated: false, note: 'Binary body' };
    const text = bytes.toString('utf8');
    return text.length > MAX_BODY_CHARS
        ? { text: text.slice(0, MAX_BODY_CHARS), sizeBytes, contentType, truncated: true }
        : { text, sizeBytes, contentType, truncated: false };
}

// ── HAR ─────────────────────────────────────────────────────────────────────

type HarPair = { name: string; value: string };

function pairs(headers: Header[]): HarPair[] {
    return headers.map(([name, value]) => ({ name, value }));
}

/** A body as HAR keeps it: text as it is, anything else in base64. */
function harText(bytes: Buffer | null): { text?: string; encoding?: 'base64' } {
    if (!bytes?.length) return {};
    return bytes.subarray(0, 4096).includes(0) || !bytes.equals(Buffer.from(bytes.toString('utf8'), 'utf8'))
        ? { text: bytes.toString('base64'), encoding: 'base64' }
        : { text: bytes.toString('utf8') };
}

/** One request of a HAR 1.2 log (http://www.softwareishard.com/blog/har-12-spec/). */
export function harEntry(flow: TrafficFlow, raw: MitmFlow, requestBody: Buffer | null, responseBody: Buffer | null): Record<string, unknown> {
    const request = raw.request!;
    const response = raw.response;
    const url = new URL(flow.url);
    const requestType = header(request.headers, 'content-type');
    const responseText = harText(responseBody);
    const requestText = harText(requestBody);
    return {
        startedDateTime: new Date(flow.startedAt).toISOString(),
        // HAR allows no unknown total or wait time; a request without a response counts as 0.
        time: flow.durationMs ?? 0,
        request: {
            method: flow.method,
            url: flow.url,
            httpVersion: request.http_version,
            cookies: [],
            headers: pairs(request.headers),
            queryString: [...url.searchParams].map(([name, value]) => ({ name, value })),
            ...(requestBody?.length ? { postData: { mimeType: requestType || '', text: requestText.encoding ? '' : requestText.text, ...(requestText.encoding ? { comment: 'Binary body left out' } : {}) } } : {}),
            headersSize: -1,
            bodySize: requestBody?.length ?? 0
        },
        response: response ? {
            status: response.status_code,
            statusText: response.reason,
            httpVersion: request.http_version,
            cookies: [],
            headers: pairs(response.headers),
            content: { size: responseBody?.length ?? 0, mimeType: header(response.headers, 'content-type') || '', ...responseText },
            redirectURL: header(response.headers, 'location') || '',
            headersSize: -1,
            bodySize: response.contentLength ?? -1
        } : {
            status: 0, statusText: '', httpVersion: request.http_version, cookies: [], headers: [],
            content: { size: 0, mimeType: '' }, redirectURL: '', headersSize: -1, bodySize: -1
        },
        cache: {},
        timings: { send: 0, wait: flow.durationMs ?? 0, receive: 0 },
        ...(flow.error ? { comment: flow.error } : {})
    };
}

export function harLog(entries: Record<string, unknown>[], version: string): Record<string, unknown> {
    return { log: { version: '1.2', creator: { name: 'Flowtap', version }, entries } };
}
