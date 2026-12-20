import { bodyFor, harEntry, MAX_BODY_CHARS, MitmFlow, summarize } from '../../src/main/traffic/flows';
import { curlCommand, inspectorFilter, matchesSource, parseSource, sourceKeys, TrafficDetails, trafficPageUrl } from '../../src/shared/traffic';

describe('parseSource', () => {
    it('reads the comments the inspector addons write', () => {
        expect(parseSource('Tab "Shop · cart" (tab-1a2b3c4d) · profile "Work"')).toEqual({ kind: 'tab', key: 'tab-1a2b3c4d', label: 'Shop · cart', profile: 'Work' });
        expect(parseSource('Profile "Work" · request from Flowtap')).toEqual({ kind: 'profile', key: 'profile:Work', label: 'Profile “Work”', profile: 'Work' });
        expect(parseSource('App "Slack" (pid 812)')).toEqual({ kind: 'app', key: 'app:Slack', label: 'Slack' });
        expect(parseSource('App "curl"')).toEqual({ kind: 'app', key: 'app:curl', label: 'curl' });
    });

    it('falls back to the proxy client address', () => {
        expect(parseSource('', '192.168.1.20')).toEqual({ kind: 'proxy', key: 'proxy:192.168.1.20', label: 'Proxy client 192.168.1.20' });
        expect(parseSource('something else').kind).toBe('proxy');
    });
});

describe('matchesSource', () => {
    const tab = parseSource('Tab "Shop" (tab-1a2b3c4d) · profile "Work"');
    it('matches a source by its key, and a profile takes in its tabs', () => {
        expect(matchesSource(tab, 'tab-1a2b3c4d')).toBe(true);
        expect(matchesSource(tab, sourceKeys.profile('Work'))).toBe(true);
        expect(matchesSource(tab, sourceKeys.profile('Home'))).toBe(false);
        expect(matchesSource(parseSource('App "Slack" (pid 1)'), sourceKeys.app('Slack'))).toBe(true);
    });
});

describe('inspectorFilter', () => {
    it('builds mitmweb filters that survive quotes and regex characters in names', () => {
        expect(inspectorFilter(sourceKeys.tab('1a2b3c4d-5e6f'))).toBe('~comment tab-1a2b3c4d');
        expect(inspectorFilter(sourceKeys.profile('Work'))).toBe("~comment '[Pp]rofile .Work.'");
        expect(inspectorFilter(sourceKeys.app("Bob's (beta)"))).toBe("~comment '^App .Bob.s .beta..'");
        expect(inspectorFilter('proxy:127.0.0.1')).toBe('');
    });
});

it('trafficPageUrl', () => {
    expect(trafficPageUrl()).toBe('flowtap://traffic/');
    expect(trafficPageUrl('app:Visual Studio Code')).toBe('flowtap://traffic/?source=app%3AVisual%20Studio%20Code');
});

describe('summarize', () => {
    const flow: MitmFlow = {
        id: 'f1',
        type: 'http',
        comment: 'App "curl" (pid 9)',
        timestamp_created: 1700000000,
        client_conn: { peername: ['127.0.0.1', 50000] },
        request: {
            method: 'GET', scheme: 'https', host: 'api.example.com', port: 443, path: '/v1/items?page=2', pretty_host: 'api.example.com',
            http_version: 'HTTP/2.0', headers: [['accept', '*/*']], contentLength: 0, timestamp_start: 1700000000.5
        },
        response: { status_code: 200, reason: 'OK', headers: [['Content-Type', 'application/json; charset=utf-8']], contentLength: 42, timestamp_end: 1700000000.75 }
    };

    it('lists an HTTP flow', () => {
        expect(summarize(flow)).toEqual({
            id: 'f1', startedAt: 1700000000500, method: 'GET', url: 'https://api.example.com/v1/items?page=2', host: 'api.example.com', path: '/v1/items?page=2',
            status: 200, contentType: 'application/json', responseBytes: 42, durationMs: 250, error: undefined,
            source: { kind: 'app', key: 'app:curl', label: 'curl' }
        });
    });

    it('keeps a port that is not the default, and skips flows that are not HTTP', () => {
        const local = { ...flow, request: { ...flow.request!, scheme: 'http', port: 3000, pretty_host: 'localhost' }, response: undefined, error: { msg: 'Connection refused' } };
        expect(summarize(local)).toMatchObject({ url: 'http://localhost:3000/v1/items?page=2', host: 'localhost:3000', status: undefined, error: 'Connection refused' });
        expect(summarize({ ...flow, type: 'tcp' })).toBeNull();
    });
});

describe('bodyFor', () => {
    it('shows text, cuts long text and leaves binary bodies out', () => {
        expect(bodyFor(Buffer.from('{"a":1}'), 'application/json', 7)).toEqual({ text: '{"a":1}', sizeBytes: 7, contentType: 'application/json', truncated: false });
        const long = bodyFor(Buffer.from('x'.repeat(MAX_BODY_CHARS + 10)), 'text/plain', MAX_BODY_CHARS + 10);
        expect(long.truncated).toBe(true);
        expect(long.text).toHaveLength(MAX_BODY_CHARS);
        expect(bodyFor(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]), 'image/png', 5)).toMatchObject({ text: null, note: 'Binary body' });
        expect(bodyFor(Buffer.from([1, 2, 0, 3]), '', 4)).toMatchObject({ text: null });
    });
});

describe('curlCommand', () => {
    const details = (patch: Partial<TrafficDetails['request']> = {}, method = 'POST'): TrafficDetails => ({
        flow: { id: 'f', startedAt: 0, method, url: 'https://api.example.com/v1/items?q=it\'s', host: 'api.example.com', path: '/v1/items', source: parseSource('') },
        httpVersion: 'HTTP/2.0',
        request: {
            headers: [[':authority', 'api.example.com'], ['content-type', 'application/json'], ['content-length', '9'], ['authorization', 'Bearer t']],
            body: { text: '{"a":"b"}', sizeBytes: 9, contentType: 'application/json', truncated: false },
            ...patch
        }
    });

    it('sends the same method, headers and body, quoted for the shell', () => {
        expect(curlCommand(details())).toBe([
            "curl -X POST 'https://api.example.com/v1/items?q=it'\\''s'",
            "-H 'content-type: application/json'",
            "-H 'authorization: Bearer t'",
            `--data-raw '{"a":"b"}'`
        ].join(' \\\n  '));
    });

    it('leaves out a body that was cut short, and the method of a plain GET', () => {
        const cut = curlCommand(details({ headers: [], body: { text: 'x', sizeBytes: 9_000_000, contentType: 'text/plain', truncated: true } }, 'GET'));
        expect(cut).toBe("curl 'https://api.example.com/v1/items?q=it'\\''s'");
    });
});

describe('harEntry', () => {
    const raw: MitmFlow = {
        id: 'f1', type: 'http', comment: '', timestamp_created: 1700000000,
        request: {
            method: 'POST', scheme: 'https', host: 'api.example.com', port: 443, path: '/v1/items?page=2', pretty_host: 'api.example.com',
            http_version: 'HTTP/1.1', headers: [['content-type', 'application/json']], contentLength: 7, timestamp_start: 1700000000
        },
        response: { status_code: 201, reason: 'Created', headers: [['content-type', 'image/png']], contentLength: 4, timestamp_end: 1700000000.1 }
    };

    it('describes the exchange as HAR 1.2, with binary bodies in base64', () => {
        const entry = harEntry(summarize(raw)!, raw, Buffer.from('{"a":1}'), Buffer.from([0x89, 0x50, 0, 0x47])) as { startedDateTime: string; time: number; request: unknown; response: unknown };
        expect(entry.startedDateTime).toBe('2023-11-14T22:13:20.000Z');
        expect(entry.time).toBe(100);
        expect(entry.request).toMatchObject({ method: 'POST', url: 'https://api.example.com/v1/items?page=2', queryString: [{ name: 'page', value: '2' }], postData: { mimeType: 'application/json', text: '{"a":1}' } });
        expect(entry.response).toMatchObject({ status: 201, statusText: 'Created', content: { size: 4, mimeType: 'image/png', encoding: 'base64', text: Buffer.from([0x89, 0x50, 0, 0x47]).toString('base64') } });
    });
});
