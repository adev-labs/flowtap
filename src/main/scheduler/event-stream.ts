import { parseJsonBody } from '../../shared/checks';
import type { AssertionResult, EventStreamSettings } from '../../shared/scheduler';
import type { HttpResponse, HttpTransport, SendOptions } from './node-http';
import type { PreparedRequest } from './request-builder';

/*
 * Server-sent events: a request with stream.enabled reads its text/event-stream response
 * as it arrives and stops once its wait condition is met. The body checks then see
 * { events: [{ event, data, id }], last, count }, with data parsed as JSON when it is JSON.
 */

export interface StreamEvent {
    event: string;
    data: unknown;
    id?: string;
}

export interface EventStreamResult {
    response: HttpResponse;
    /** Why the stream did not give what the request waits for; absent when it did. */
    problem?: string;
}

/** Splits event-stream text into events as chunks arrive (the WHATWG EventSource rules). */
export class EventStreamParser {
    readonly events: { event: string; data: string; id?: string }[] = [];
    private readonly decoder = new TextDecoder();
    private buffer = '';
    private data: string[] = [];
    private type = '';
    private id: string | undefined;

    /** Adds a chunk; returns the events it completed. */
    push(chunk: Uint8Array | string): number {
        const before = this.events.length;
        this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
        let end: number;
        while ((end = this.buffer.search(/\r\n|\r|\n/)) >= 0) {
            // A lone \r at the end of a chunk may be the first half of \r\n.
            if (this.buffer[end] === '\r' && end === this.buffer.length - 1) break;
            const line = this.buffer.slice(0, end);
            this.buffer = this.buffer.slice(end + (this.buffer.startsWith('\r\n', end) ? 2 : 1));
            this.line(line);
        }
        return this.events.length - before;
    }

    private line(line: string): void {
        if (line === '') {
            if (this.data.length) this.events.push({ event: this.type || 'message', data: this.data.join('\n'), ...(this.id !== undefined ? { id: this.id } : {}) });
            this.data = [];
            this.type = '';
            return;
        }
        if (line.startsWith(':')) return;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'data') this.data.push(value);
        else if (field === 'event') this.type = value;
        else if (field === 'id' && !value.includes('\0')) this.id = value;
    }
}

/** The response body the checks read: the events, with JSON data parsed. */
function eventsBody(events: EventStreamParser['events']): { events: StreamEvent[]; last: unknown; count: number } {
    const parsed = events.map(e => ({ ...e, data: parseJsonBody(e.data) ?? e.data }));
    return { events: parsed, last: parsed.length ? parsed[parsed.length - 1].data : null, count: parsed.length };
}

/**
 * Sends a request and reads its response as server-sent events until the stream's wait
 * condition is met, the server ends the stream, or the timeout passes.
 */
export async function sendEventStream(transport: HttpTransport, request: PreparedRequest, settings: EventStreamSettings, options: SendOptions): Promise<EventStreamResult> {
    const headers = { ...request.headers };
    if (!Object.keys(headers).some(name => name.toLowerCase() === 'accept')) headers.Accept = 'text/event-stream';
    const parser = new EventStreamParser();
    const count = Math.max(1, Math.floor(Number(settings.count) || 1));
    const satisfied = () => settings.waitFor === 'count' ? parser.events.length >= count
        : settings.waitFor === 'match' ? parser.events.some(e => e.data.includes(settings.matchText))
            : false;
    const response = await transport.send({ ...request, headers }, {
        ...options,
        onChunk: chunk => parser.push(chunk) > 0 && satisfied()
    });

    // An error status or a redirect left as it is keeps its own body.
    if (response.status < 200 || response.status >= 300) return { response };
    const text = JSON.stringify(eventsBody(parser.events), null, 2);
    const result: HttpResponse = { ...response, body: text };
    const seconds = options.timeoutMs / 1000;
    const contentType = response.headers['content-type'] || '';
    let problem: string | undefined;
    if (!/text\/event-stream/i.test(contentType)) problem = `The response is not an event stream (Content-Type: ${contentType || 'none'})`;
    else if (settings.waitFor === 'close' && response.endedBy === 'timeout') problem = `The server did not end the stream within ${seconds} s`;
    else if (settings.waitFor !== 'close' && !satisfied()) {
        problem = settings.waitFor === 'count'
            ? `Received ${parser.events.length} of ${count} events ${response.endedBy === 'timeout' ? `within ${seconds} s` : 'before the stream ended'}`
            : `No event containing "${settings.matchText}" ${response.endedBy === 'timeout' ? `within ${seconds} s` : 'before the stream ended'}`;
    }
    return { response: result, problem };
}

/** The check a streamed request reports first: whether the stream gave what it waits for. */
export function streamCheck(result: EventStreamResult): AssertionResult[] {
    const { status } = result.response;
    if (status < 200 || status >= 300) return [];
    return [result.problem ? { name: 'Event stream', passed: false, message: result.problem } : { name: 'Event stream', passed: true }];
}
