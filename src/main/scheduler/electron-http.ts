import { net, Session } from 'electron';
import type { ProxyConfig } from '../../shared/types';
import { collector, CookieJar, digestAnswer, flattenHeaders, HttpResponse, HttpTransport, MAX_RESPONSE_BYTES, SendOptions, sendWithNode, settle, tlsFor } from './node-http';
import type { PreparedRequest } from './request-builder';

/*
 * HTTP in the app: requests go through Chromium in a profile's session, with its cookies,
 * proxy and certificate rules. A host with a client certificate goes through Node, still
 * with the session's cookies, because Chromium takes certificates only from the system store.
 */

/** The cookies of an Electron session, for requests made outside Chromium. */
export function sessionCookieJar(session: Session): CookieJar {
    return {
        async header(url) {
            const cookies = await session.cookies.get({ url });
            return cookies.length ? cookies.map(c => `${c.name}=${c.value}`).join('; ') : undefined;
        },
        async store(url, setCookie) {
            for (const header of setCookie) await storeCookie(session, new URL(url), header);
        }
    };
}

/** Reads a Set-Cookie header into the session, so later Chromium requests send the cookie. */
async function storeCookie(session: Session, url: URL, header: string): Promise<void> {
    const [pair, ...attributes] = header.split(';');
    const separator = pair.indexOf('=');
    if (separator <= 0) return;
    const cookie: Electron.CookiesSetDetails = { url: url.origin, name: pair.slice(0, separator).trim(), value: pair.slice(separator + 1).trim() };
    for (const attribute of attributes) {
        const [rawName, ...rest] = attribute.split('=');
        const name = rawName.trim().toLowerCase();
        const value = rest.join('=').trim();
        if (name === 'domain' && value) cookie.domain = value;
        else if (name === 'path' && value) cookie.path = value;
        else if (name === 'secure') cookie.secure = true;
        else if (name === 'httponly') cookie.httpOnly = true;
        else if (name === 'max-age' && Number.isFinite(Number(value))) cookie.expirationDate = Date.now() / 1000 + Number(value);
        else if (name === 'expires' && !cookie.expirationDate && !Number.isNaN(Date.parse(value))) cookie.expirationDate = Date.parse(value) / 1000;
    }
    await session.cookies.set(cookie).catch(() => undefined);
}

/** Requests in a profile's session; proxy credentials answer an upstream proxy that asks for them. */
export function sessionTransport(session: Session, proxy?: ProxyConfig | null): HttpTransport {
    const cookies = sessionCookieJar(session);
    return {
        async send(request, options) {
            if (tlsFor(request.url)) return sendWithNode(request, cookies, options);
            const first = await sendWithChromium(request, session, proxy, options);
            const authorization = digestAnswer(first.status, first.headers['www-authenticate'], request, new URL(request.url));
            if (!authorization) return first;
            const second = await sendWithChromium(
                { ...request, headers: { ...request.headers, Authorization: authorization } }, session, proxy,
                { ...options, timeoutMs: Math.max(1000, options.timeoutMs - first.durationMs) });
            return { ...second, durationMs: first.durationMs + second.durationMs };
        }
    };
}

function sendWithChromium(request: PreparedRequest, session: Session, proxy: ProxyConfig | null | undefined, options: SendOptions): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
        const startedAt = Date.now();
        const client = net.request({
            method: request.method,
            url: request.url,
            session,
            useSessionCookies: true,
            redirect: request.followRedirects === false ? 'manual' : 'follow'
        });
        const { finish, abort, streaming } = settle<HttpResponse>(options, resolve, reject, () => client.abort());

        // Server challenges come back as the 401 itself; sendRequest answers Digest ones.
        client.on('login', (authInfo, callback) => {
            if (authInfo.isProxy && proxy?.username) callback(proxy.username, proxy.password || '');
            else callback();
        });

        // Electron emits "redirect" in follow mode too, and a handled redirect stops unless
        // followed synchronously; listen only when the redirect itself is the response.
        if (request.followRedirects === false) {
            client.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
                const headers = flattenHeaders(responseHeaders);
                if (!headers.location) headers.location = redirectUrl;
                finish(null, { status: statusCode, headers, body: '', sizeBytes: 0, durationMs: Date.now() - startedAt });
                client.abort();
            });
        }

        client.on('response', response => {
            const result = (endedBy?: 'stop' | 'timeout'): HttpResponse => ({
                status: response.statusCode,
                headers: flattenHeaders(response.headers),
                body: body.body().toString('utf-8'),
                sizeBytes: body.size,
                durationMs: Date.now() - startedAt,
                ...(endedBy ? { endedBy } : {})
            });
            const body = collector(response.statusCode, options, endedBy => { finish(null, result(endedBy)); client.abort(); },
                () => abort(`The response is larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MB`));
            if (body.streamed) streaming(() => result('timeout'));
            response.on('data', chunk => body.data(chunk));
            response.on('error', (err: Error) => finish(err));
            response.on('end', () => finish(null, result()));
        });
        client.on('error', err => finish(err));

        try {
            for (const [name, value] of Object.entries(request.headers)) client.setHeader(name, value);
            if (request.payload) client.write(request.payload);
            else if (request.body) client.write(request.body);
            client.end();
        } catch (err) {
            client.abort();
            finish(err instanceof Error ? err : new Error(String(err)));
        }
    });
}
