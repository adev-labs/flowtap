import * as http from 'http';
import type { AddressInfo } from 'net';
import { memoryCookieJar, parseSetCookie, sendWithNode } from '../../src/main/scheduler/node-http';
import type { PreparedRequest } from '../../src/main/scheduler/request-builder';

describe('memory cookie jar', () => {
    test('sends cookies by domain, path and scheme, longer paths first', async () => {
        const jar = memoryCookieJar();
        await jar.store('https://api.test/login', [
            'sid=1; Path=/',
            'deep=2; Path=/app',
            'safe=3; Secure',
            'wide=4; Domain=api.test'
        ]);
        expect(await jar.header('https://api.test/app/x')).toBe('deep=2; sid=1; safe=3; wide=4');
        expect(await jar.header('http://api.test/other')).toBe('sid=1; wide=4');
        expect(await jar.header('https://v2.api.test/')).toBe('wide=4');
        expect(await jar.header('https://elsewhere.test/')).toBeUndefined();
    });

    test('replaces a cookie and forgets expired ones', async () => {
        const jar = memoryCookieJar();
        await jar.store('http://a.test/', ['sid=1', 'old=x']);
        await jar.store('http://a.test/', ['sid=2', 'old=; Max-Age=0']);
        expect(await jar.header('http://a.test/')).toBe('sid=2');
    });

    test('refuses cookies for another domain', () => {
        expect(parseSetCookie('x=1; Domain=evil.test', new URL('http://a.test/'))).toBeNull();
        expect(parseSetCookie('x=1; Domain=.a.test', new URL('http://www.a.test/'))).toMatchObject({ domain: 'a.test', includeSubdomains: true });
        expect(parseSetCookie('novalue', new URL('http://a.test/'))).toBeNull();
    });
});

describe('Node transport', () => {
    let server: http.Server;
    let base: string;
    const seen: { url: string; cookie?: string; authorization?: string; method: string }[] = [];

    beforeAll(async () => {
        server = http.createServer((req, res) => {
            seen.push({ url: req.url || '', cookie: req.headers.cookie, authorization: req.headers.authorization, method: req.method || '' });
            if (req.url === '/login') {
                res.writeHead(303, { 'set-cookie': 'sid=abc; Path=/', location: '/home' });
                return res.end();
            }
            if (req.url === '/away') {
                res.writeHead(302, { location: `http://localhost:${(server.address() as AddressInfo).port}/home` });
                return res.end();
            }
            res.writeHead(200, { 'content-type': 'text/plain', 'x-multi': ['a', 'b'] });
            res.end(`home ${req.headers.cookie || ''}`);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
    beforeEach(() => { seen.length = 0; });

    const request = (url: string, extra: Partial<PreparedRequest> = {}): PreparedRequest =>
        ({ method: 'POST', url, headers: { 'Content-Type': 'text/plain' }, body: 'data', followRedirects: true, ...extra }) as PreparedRequest;

    test('follows a 303 as a GET and keeps the cookie it set', async () => {
        const jar = memoryCookieJar();
        const response = await sendWithNode(request(`${base}/login`), jar, { timeoutMs: 5000 });
        expect(response.status).toBe(200);
        expect(response.body).toBe('home sid=abc');
        expect(response.headers['x-multi']).toBe('a, b');
        expect(seen.map(s => `${s.method} ${s.url}`)).toEqual(['POST /login', 'GET /home']);
        expect(await jar.header(`${base}/`)).toBe('sid=abc');
    });

    test('drops credentials on a redirect to another host', async () => {
        await sendWithNode(request(`${base}/away`, { method: 'GET', body: undefined, headers: { Authorization: 'Bearer t' } }), memoryCookieJar(), { timeoutMs: 5000 });
        expect(seen[0].authorization).toBe('Bearer t');
        expect(seen[1].authorization).toBeUndefined();
    });

    test('stops at a redirect when asked to', async () => {
        const response = await sendWithNode(request(`${base}/login`, { followRedirects: false }), memoryCookieJar(), { timeoutMs: 5000 });
        expect(response.status).toBe(303);
    });

    test('a cancelled request rejects', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(sendWithNode(request(`${base}/home`), memoryCookieJar(), { timeoutMs: 5000, signal: controller.signal })).rejects.toThrow('Cancelled');
    });
});
