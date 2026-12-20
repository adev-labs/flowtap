import * as http from 'http';
import type { AddressInfo } from 'net';
import { EventStreamParser, sendEventStream, streamCheck } from '../../src/main/scheduler/event-stream';
import { memoryCookieJar, nodeTransport } from '../../src/main/scheduler/node-http';
import type { PreparedRequest } from '../../src/main/scheduler/request-builder';
import type { EventStreamSettings } from '../../src/shared/scheduler';

describe('event stream parser', () => {
    test('reads events split across chunks and line endings', () => {
        const parser = new EventStreamParser();
        parser.push(': comment\nevent: greet\ndata: {"a"');
        expect(parser.events).toEqual([]);
        parser.push(':1}\nid: 7\n\r\ndata: one\r\ndata: two\r');
        parser.push('\n\ndata:no-space\n\n');
        expect(parser.events).toEqual([
            { event: 'greet', data: '{"a":1}', id: '7' },
            { event: 'message', data: 'one\ntwo', id: '7' },
            { event: 'message', data: 'no-space', id: '7' }
        ]);
    });

    test('keeps multi-byte characters split between chunks', () => {
        const parser = new EventStreamParser();
        // "é" takes bytes 7 and 8: the first chunk ends in the middle of it.
        const bytes = Buffer.from('data: héllo ✓\n\n');
        parser.push(bytes.subarray(0, 8));
        parser.push(bytes.subarray(8));
        expect(parser.events[0].data).toBe('héllo ✓');
    });

    test('ignores events without data and an unfinished last event', () => {
        const parser = new EventStreamParser();
        parser.push('event: ping\n\nretry: 10\n\ndata: half');
        expect(parser.events).toEqual([]);
    });
});

describe('sending an event stream request', () => {
    let server: http.Server;
    let base: string;

    beforeAll(async () => {
        server = http.createServer((req, res) => {
            if (req.url === '/json') {
                res.writeHead(200, { 'content-type': 'application/json' });
                return res.end('{"not":"a stream"}');
            }
            if (req.url === '/missing') {
                res.writeHead(404, { 'content-type': 'text/plain' });
                return res.end('nope');
            }
            res.writeHead(200, { 'content-type': 'text/event-stream', 'x-accept': req.headers.accept || '' });
            if (req.url === '/short') {
                res.write('data: {"n":1}\n\n');
                return res.end('data: [DONE]\n\n');
            }
            // Endless: one event every 20 ms until the client goes away.
            let n = 0;
            const timer = setInterval(() => res.write(`event: tick\ndata: {"n":${++n}}\n\n`), 20);
            req.on('close', () => clearInterval(timer));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));

    const transport = nodeTransport(memoryCookieJar());
    const request = (path: string): PreparedRequest => ({ method: 'GET', url: `${base}${path}`, headers: {}, body: '', followRedirects: true }) as PreparedRequest;
    const settings = (patch: Partial<EventStreamSettings>): EventStreamSettings => ({ enabled: true, waitFor: 'count', count: 1, matchText: '', ...patch });

    test('stops after a number of events and asks for an event stream', async () => {
        const result = await sendEventStream(transport, request('/endless'), settings({ count: 3 }), { timeoutMs: 5000 });
        expect(result.problem).toBeUndefined();
        expect(result.response.endedBy).toBe('stop');
        expect(result.response.headers['x-accept']).toBe('text/event-stream');
        const body = JSON.parse(result.response.body);
        expect(body.count).toBeGreaterThanOrEqual(3);
        expect(body.events[0]).toEqual({ event: 'tick', data: { n: 1 } });
        expect(body.last).toEqual(body.events[body.count - 1].data);
        expect(streamCheck(result)).toEqual([{ name: 'Event stream', passed: true }]);
    });

    test('stops at the first event containing a text', async () => {
        const result = await sendEventStream(transport, request('/endless'), settings({ waitFor: 'match', matchText: '"n":2' }), { timeoutMs: 5000 });
        expect(JSON.parse(result.response.body).last).toEqual({ n: 2 });
    });

    test('reads to the end, and says when the stream ends too early', async () => {
        const ended = await sendEventStream(transport, request('/short'), settings({ waitFor: 'close' }), { timeoutMs: 5000 });
        expect(ended.problem).toBeUndefined();
        expect(JSON.parse(ended.response.body).last).toBe('[DONE]');
        const short = await sendEventStream(transport, request('/short'), settings({ count: 5 }), { timeoutMs: 5000 });
        expect(short.problem).toBe('Received 2 of 5 events before the stream ended');
    });

    test('a timeout keeps what arrived', async () => {
        const result = await sendEventStream(transport, request('/endless'), settings({ waitFor: 'close' }), { timeoutMs: 150 });
        expect(result.response.endedBy).toBe('timeout');
        expect(JSON.parse(result.response.body).count).toBeGreaterThan(0);
        expect(result.problem).toBe('The server did not end the stream within 0.15 s');
    });

    test('other responses keep their body; a non-stream success is a problem', async () => {
        const missing = await sendEventStream(transport, request('/missing'), settings({}), { timeoutMs: 5000 });
        expect(missing.response.body).toBe('nope');
        expect(streamCheck(missing)).toEqual([]);
        const json = await sendEventStream(transport, request('/json'), settings({}), { timeoutMs: 5000 });
        expect(json.problem).toBe('The response is not an event stream (Content-Type: application/json)');
    });
});
