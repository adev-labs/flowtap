import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { importCollection, parseCurl } from '../../src/main/scheduler/importers';
import { isRedirect, OAuthTokens, parseTokenResponse, resolveOAuth, StoredToken, tokenRequest } from '../../src/main/scheduler/oauth';
import { prepareRequest, requestRecord, toCurl } from '../../src/main/scheduler/request-builder';
import { CollectionRequest, OAuth2Auth } from '../../src/shared/scheduler';
import { emptyRequest, withDefaults, withRequestDefaults } from '../../src/shared/scheduler-defaults';

const response = (status: number, body: unknown) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return { status, headers: {}, body: text, sizeBytes: text.length, durationMs: 1 };
};

describe('GraphQL bodies', () => {
    test('send the query and parsed variables as JSON', () => {
        const spec = { ...emptyRequest(), method: 'POST' as const, url: 'https://api.test/graphql' };
        spec.body = { ...spec.body, mode: 'graphql', graphql: { query: 'query ($id: ID!) { user(id: $id) { name } }', variables: '{"id": "{{userId}}"}' } };
        const { request } = prepareRequest(spec, { userId: 7 });
        expect(JSON.parse(request.body)).toEqual({ query: 'query ($id: ID!) { user(id: $id) { name } }', variables: { id: '7' } });
        expect(request.headers['Content-Type']).toBe('application/json');
    });

    test('reject variables that are not JSON', () => {
        const spec = { ...emptyRequest(), method: 'POST' as const, url: 'https://api.test/graphql' };
        spec.body = { ...spec.body, mode: 'graphql', graphql: { query: '{ me { id } }', variables: '{ id: 1 }' } };
        expect(() => prepareRequest(spec, {})).toThrow(/not valid JSON/);
    });
});

describe('multipart bodies', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtap-multipart-'));
    const file = path.join(dir, 'avatar.png');
    fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    test('encode text fields and files with a boundary', () => {
        const spec = { ...emptyRequest(), method: 'POST' as const, url: 'https://api.test/upload' };
        spec.headers = [{ key: 'Content-Type', value: 'application/json', enabled: true }];
        spec.body = {
            ...spec.body, mode: 'multipart', multipart: [
                { key: 'name', value: '{{user}}', enabled: true, kind: 'text' },
                { key: 'avatar', value: file, enabled: true, kind: 'file' },
                { key: 'skipped', value: 'x', enabled: false, kind: 'text' }
            ]
        };
        const { request } = prepareRequest(spec, { user: 'Alice' });
        const boundary = /boundary=(.+)$/.exec(request.headers['Content-Type'])![1];
        expect(Object.keys(request.headers)).toEqual(['Content-Type']);
        const payload = request.payload!.toString('latin1');
        expect(payload).toContain(`--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\nAlice\r\n`);
        expect(payload).toContain('Content-Disposition: form-data; name="avatar"; filename="avatar.png"\r\nContent-Type: image/png\r\n\r\n\x89PNG\r\n');
        expect(payload.endsWith(`--${boundary}--\r\n`)).toBe(true);
        expect(request.body).toBe(`name: Alice\navatar: @${file} (4 bytes, image/png)`);
        expect(requestRecord(request)).not.toHaveProperty('payload');
        expect(toCurl(request)).toContain(`--form-string 'name=Alice'`);
        expect(toCurl(request)).toContain(`-F 'avatar=@${file}'`);
        expect(toCurl(request)).not.toContain('Content-Type');
    });

    test('name a missing file in the error', () => {
        const spec = { ...emptyRequest(), method: 'POST' as const, url: 'https://api.test/upload' };
        spec.body = { ...spec.body, mode: 'multipart', multipart: [{ key: 'doc', value: path.join(dir, 'missing.pdf'), enabled: true, kind: 'file' }] };
        expect(() => prepareRequest(spec, {})).toThrow(/form field "doc"/);
    });
});

describe('redirects', () => {
    test('are followed unless turned off', () => {
        expect(prepareRequest({ ...emptyRequest(), url: 'https://a.test' }, {}).request.followRedirects).toBeUndefined();
        const manual = prepareRequest({ ...emptyRequest(), url: 'https://a.test', followRedirects: false }, {}).request;
        expect(manual.followRedirects).toBe(false);
        expect(toCurl(manual)).not.toContain(' -L');
    });
});

describe('OAuth 2.0 client credentials', () => {
    const auth: OAuth2Auth = { type: 'oauth2', tokenUrl: '{{auth}}/token', clientId: 'app', clientSecret: 's:cret', scope: 'read write', credentialsInHeader: true, grant: 'client_credentials', authUrl: '', redirectUri: '', usePkce: false };

    test('builds the token request with the credentials in a Basic header or the body', () => {
        const inHeader = tokenRequest(auth, text => text.replace('{{auth}}', 'https://id.test'));
        expect(inHeader.url).toBe('https://id.test/token');
        expect(inHeader.headers.Authorization).toBe(`Basic ${Buffer.from('app:s%3Acret').toString('base64')}`);
        expect(inHeader.body).toBe('grant_type=client_credentials&scope=read+write');
        const inBody = tokenRequest({ ...auth, credentialsInHeader: false }, text => text);
        expect(inBody.headers.Authorization).toBeUndefined();
        expect(new URLSearchParams(inBody.body).get('client_secret')).toBe('s:cret');
    });

    test('reports token endpoint errors', () => {
        expect(() => parseTokenResponse(response(401, { error: 'invalid_client', error_description: 'Unknown client' }))).toThrow('OAuth 2.0 token request failed (401): invalid_client: Unknown client');
        expect(() => parseTokenResponse(response(200, '<html>'))).toThrow(/no access_token|<html>/);
    });

    test('reuses a token until it expires and adds it as a Bearer header', async () => {
        const tokens = new OAuthTokens();
        const send = jest.fn(async () => response(200, { access_token: 'tok-1', expires_in: 3600 }));
        const config = resolveOAuth(auth, text => text);
        expect(tokens.cached(config)).toBeUndefined();
        expect(await tokens.accessToken(config, { send })).toBe('tok-1');
        expect(tokens.cached(config)).toBe('tok-1');
        expect(await tokens.accessToken(config, { send })).toBe('tok-1');
        expect(send).toHaveBeenCalledTimes(1);

        const spec = { ...emptyRequest(), url: 'https://api.test/me', auth };
        expect(prepareRequest(spec, {}, { accessToken: 'tok-1' }).request.headers.Authorization).toBe('Bearer tok-1');
    });
});

describe('OAuth 2.0 authorization code', () => {
    const auth: OAuth2Auth = {
        type: 'oauth2', grant: 'authorization_code', tokenUrl: 'https://id.test/token', authUrl: 'https://id.test/authorize',
        clientId: 'app', clientSecret: '', scope: 'openid', credentialsInHeader: true, redirectUri: 'http://localhost:8765/callback', usePkce: true
    };
    const config = resolveOAuth(auth, text => text);

    test('signs in with PKCE and state, then exchanges the code', async () => {
        let signInUrl = '';
        const authorize = jest.fn(async (url: string) => {
            signInUrl = url;
            const state = new URL(url).searchParams.get('state');
            return `http://localhost:8765/callback?code=abc&state=${state}`;
        });
        const sent: string[] = [];
        const send = jest.fn(async (request: { body: string; headers: Record<string, string> }) => {
            sent.push(request.body);
            expect(request.headers.Authorization).toBeUndefined();
            return response(200, { access_token: 'user-token', refresh_token: 'refresh-1', expires_in: 60 });
        });
        const tokens = new OAuthTokens();
        expect(await tokens.accessToken(config, { send, authorize })).toBe('user-token');

        const params = new URL(signInUrl).searchParams;
        expect(params.get('response_type')).toBe('code');
        expect(params.get('redirect_uri')).toBe('http://localhost:8765/callback');
        expect(params.get('code_challenge_method')).toBe('S256');
        const body = new URLSearchParams(sent[0]);
        expect(body.get('grant_type')).toBe('authorization_code');
        expect(body.get('code')).toBe('abc');
        expect(body.get('client_id')).toBe('app');
        // The verifier hashes to the challenge sent at sign-in.
        const verifier = body.get('code_verifier')!;
        expect(createHash('sha256').update(verifier).digest('base64url')).toBe(params.get('code_challenge'));
        expect(tokens.status(config)).toMatchObject({ hasToken: true, refreshable: true });
    });

    test('rejects a redirect with the wrong state or an error', async () => {
        const send = jest.fn();
        await expect(new OAuthTokens().accessToken(config, { send, authorize: async () => 'http://localhost:8765/callback?code=x&state=forged' }))
            .rejects.toThrow('state in the redirect does not match');
        await expect(new OAuthTokens().accessToken(config, { send, authorize: async () => 'http://localhost:8765/callback?error=access_denied' }))
            .rejects.toThrow('access_denied');
        expect(send).not.toHaveBeenCalled();
    });

    test('refreshes an expired token without signing in and keeps tokens across restarts', async () => {
        let saved: Record<string, StoredToken> = {};
        const persistence = { load: () => saved, save: (tokens: Record<string, StoredToken>) => { saved = tokens; } };
        const first = new OAuthTokens(persistence);
        const authorize = async (url: string) => `http://localhost:8765/callback?code=c&state=${new URL(url).searchParams.get('state')}`;
        await first.accessToken(config, { send: async () => response(200, { access_token: 'a1', refresh_token: 'r1', expires_in: 1 }), authorize });

        // After a restart, with the access token expired, only the refresh token is left.
        const second = new OAuthTokens(persistence);
        const send = jest.fn(async (_request: { body: string }) => response(200, { access_token: 'a2', expires_in: 3600 }));
        expect(await second.accessToken(config, { send })).toBe('a2');
        expect(new URLSearchParams(send.mock.calls[0][0].body).get('grant_type')).toBe('refresh_token');
        expect(second.status(config).refreshable).toBe(true);
    });

    test('asks to sign in where nobody can', async () => {
        await expect(new OAuthTokens().accessToken(config, { send: jest.fn() })).rejects.toThrow('Press Sign in');
    });

    test('isRedirect ignores the query and a trailing slash', () => {
        expect(isRedirect('http://localhost:8765/callback/?code=1', 'http://localhost:8765/callback')).toBe(true);
        expect(isRedirect('http://localhost:8766/callback?code=1', 'http://localhost:8765/callback')).toBe(false);
    });
});

describe('stored requests', () => {
    test('get the new fields when they are missing', () => {
        const old = { method: 'POST', url: 'u', query: [], headers: [], body: { mode: 'json', text: '{}', form: [] }, auth: { type: 'none' } } as never;
        const filled = withRequestDefaults(old);
        expect(filled.body).toEqual({ mode: 'json', text: '{}', form: [], multipart: [], graphql: { query: '', variables: '' } });
        expect(filled.followRedirects).toBe(true);
        const node = withDefaults('request', { request: old } as never);
        expect(node.request.body.multipart).toEqual([]);
        expect(node.retries).toBe(0);
    });
});

describe('imports', () => {
    test('cURL -F becomes a multipart body', () => {
        const spec = parseCurl(`curl https://api.test/upload -F 'title=Hello' -F 'file=@/tmp/a.png;type=image/png' --form-string 'raw=@literal'`);
        expect(spec.method).toBe('POST');
        expect(spec.body.mode).toBe('multipart');
        expect(spec.body.multipart).toEqual([
            { key: 'title', value: 'Hello', enabled: true, kind: 'text' },
            { key: 'file', value: '/tmp/a.png', enabled: true, kind: 'file' },
            { key: 'raw', value: '@literal', enabled: true, kind: 'text' }
        ]);
    });

    test('Postman form data, GraphQL, OAuth 2.0 and redirects', () => {
        const doc = {
            info: { name: 'API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
            item: [
                { name: 'Upload', request: { method: 'POST', url: 'https://a.test/up', body: { mode: 'formdata', formdata: [{ key: 'f', type: 'file', src: '/tmp/x.txt' }, { key: 'n', value: '1', type: 'text' }] } } },
                { name: 'Query', request: { method: 'POST', url: 'https://a.test/gql', body: { mode: 'graphql', graphql: { query: '{ me { id } }', variables: '{"a":1}' } } } },
                {
                    name: 'Secure', protocolProfileBehavior: { followRedirects: false }, request: {
                        method: 'GET', url: 'https://a.test/me',
                        auth: { type: 'oauth2', oauth2: [{ key: 'grant_type', value: 'client_credentials' }, { key: 'accessTokenUrl', value: 'https://id.test/token' }, { key: 'clientId', value: 'app' }, { key: 'clientSecret', value: 's' }, { key: 'scope', value: 'read' }] }
                    }
                }
            ]
        };
        const { collection } = importCollection('auto', JSON.stringify(doc));
        const [upload, query, secure] = collection.items as CollectionRequest[];
        expect(upload.request.body.multipart).toEqual([
            { key: 'f', value: '/tmp/x.txt', enabled: true, kind: 'file' },
            { key: 'n', value: '1', enabled: true, kind: 'text' }
        ]);
        expect(query.request.body).toMatchObject({ mode: 'graphql', graphql: { query: '{ me { id } }', variables: '{\n  "a": 1\n}' } });
        expect(secure.request.auth).toMatchObject({ grant: 'client_credentials', usePkce: false }); expect(secure.request.auth).toMatchObject({ type: 'oauth2', tokenUrl: 'https://id.test/token', clientId: 'app', clientSecret: 's', scope: 'read', credentialsInHeader: true });
        expect(secure.request.followRedirects).toBe(false);
    });
});
