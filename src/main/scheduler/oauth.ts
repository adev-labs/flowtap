import * as crypto from 'crypto';
import type { OAuth2Auth, OAuthStatus } from '../../shared/scheduler';
import type { HttpResponse } from './node-http';
import type { PreparedRequest } from './request-builder';

/** Refresh a token this long before it expires, so it never runs out mid-request. */
const EXPIRY_MARGIN_MS = 30_000;
const DEFAULT_LIFETIME_S = 3600;

/** OAuth 2.0 settings with templates resolved. */
export interface OAuthConfig {
    grant: OAuth2Auth['grant'];
    tokenUrl: string;
    clientId: string;
    clientSecret: string;
    scope: string;
    credentialsInHeader: boolean;
    authUrl: string;
    redirectUri: string;
    usePkce: boolean;
}

export interface StoredToken {
    token: string;
    expiresAt: number;
    refreshToken?: string;
}

/** Keeps tokens across restarts; refresh tokens spare the user another sign-in. */
export interface TokenPersistence {
    load(): Record<string, StoredToken>;
    save(tokens: Record<string, StoredToken>): void;
}

export interface OAuthDeps {
    send(request: PreparedRequest): Promise<HttpResponse>;
    /**
     * Opens the sign-in page and resolves to the URL the provider redirected to.
     * Missing where nobody can sign in, such as the command-line runner.
     */
    authorize?(url: string, redirectUri: string): Promise<string>;
}

export function resolveOAuth(auth: OAuth2Auth, resolve: (text: string) => string): OAuthConfig {
    const config: OAuthConfig = {
        grant: auth.grant === 'authorization_code' ? 'authorization_code' : 'client_credentials',
        tokenUrl: resolve(auth.tokenUrl).trim(),
        clientId: resolve(auth.clientId),
        clientSecret: resolve(auth.clientSecret),
        scope: resolve(auth.scope).trim(),
        credentialsInHeader: auth.credentialsInHeader !== false,
        authUrl: resolve(auth.authUrl || '').trim(),
        redirectUri: resolve(auth.redirectUri || '').trim(),
        usePkce: auth.usePkce !== false
    };
    if (!config.tokenUrl) throw new Error('OAuth 2.0: the token URL is empty');
    if (config.grant === 'authorization_code') {
        if (!config.authUrl) throw new Error('OAuth 2.0: the authorization URL is empty');
        if (!config.redirectUri) throw new Error('OAuth 2.0: the redirect URI is empty');
    }
    return config;
}

/** A POST to the token endpoint with the client authenticated as configured. */
function tokenEndpointRequest(config: OAuthConfig, params: Record<string, string>): PreparedRequest {
    const form = new URLSearchParams(params);
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    if (config.credentialsInHeader && config.clientSecret) {
        // RFC 6749 §2.3.1: both parts are form-encoded before Base64.
        const pair = `${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`;
        headers.Authorization = `Basic ${Buffer.from(pair).toString('base64')}`;
    } else {
        // Public clients (PKCE without a secret) identify themselves by ID only.
        form.set('client_id', config.clientId);
        if (config.clientSecret) form.set('client_secret', config.clientSecret);
    }
    return { method: 'POST', url: config.tokenUrl, headers, body: form.toString() };
}

/** The token request of a client credentials grant, with templates resolved. */
export function tokenRequest(auth: OAuth2Auth, resolve: (text: string) => string): PreparedRequest {
    const config = resolveOAuth({ ...auth, grant: 'client_credentials' }, resolve);
    const params: Record<string, string> = { grant_type: 'client_credentials' };
    if (config.scope) params.scope = config.scope;
    return tokenEndpointRequest(config, params);
}

/** Reads the access token, its lifetime and any refresh token from a token endpoint response. */
export function parseTokenResponse(response: HttpResponse): { token: string; lifetimeMs: number; refreshToken?: string } {
    let parsed: Record<string, unknown> | null = null;
    try {
        parsed = JSON.parse(response.body);
    } catch {
        // Reported below with the raw body.
    }
    const token = parsed && typeof parsed.access_token === 'string' ? parsed.access_token : '';
    if (response.status >= 400 || !token) {
        const detail = parsed && typeof parsed.error === 'string'
            ? `${parsed.error}${typeof parsed.error_description === 'string' ? `: ${parsed.error_description}` : ''}`
            : response.body.slice(0, 200);
        throw new Error(`OAuth 2.0 token request failed (${response.status}): ${detail || 'no access_token in the response'}`);
    }
    const lifetime = Number(parsed?.expires_in);
    const refreshToken = typeof parsed?.refresh_token === 'string' && parsed.refresh_token ? parsed.refresh_token : undefined;
    return { token, lifetimeMs: (Number.isFinite(lifetime) && lifetime > 0 ? lifetime : DEFAULT_LIFETIME_S) * 1000, refreshToken };
}

const base64Url = (data: Buffer) => data.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** A PKCE verifier and its S256 challenge (RFC 7636). */
function pkcePair(): { verifier: string; challenge: string } {
    const verifier = base64Url(crypto.randomBytes(32));
    return { verifier, challenge: base64Url(crypto.createHash('sha256').update(verifier).digest()) };
}

/** The provider's sign-in URL for an authorization code request. */
function authorizationUrl(config: OAuthConfig, state: string, challenge?: string): string {
    let url: URL;
    try {
        url = new URL(config.authUrl);
    } catch {
        throw new Error(`OAuth 2.0: invalid authorization URL "${config.authUrl}"`);
    }
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('redirect_uri', config.redirectUri);
    if (config.scope) url.searchParams.set('scope', config.scope);
    url.searchParams.set('state', state);
    if (challenge) {
        url.searchParams.set('code_challenge', challenge);
        url.searchParams.set('code_challenge_method', 'S256');
    }
    return url.toString();
}

/** True when a URL is the redirect URI, whatever its query. */
export function isRedirect(url: string, redirectUri: string): boolean {
    try {
        const target = new URL(url);
        const expected = new URL(redirectUri);
        return target.origin === expected.origin && target.pathname.replace(/\/$/, '') === expected.pathname.replace(/\/$/, '');
    } catch {
        return false;
    }
}

/** The authorization code from the provider's redirect, after checking its state. */
function codeFromRedirect(url: string, state: string): string {
    const params = new URL(url).searchParams;
    const error = params.get('error');
    if (error) throw new Error(`OAuth 2.0 sign-in failed: ${error}${params.get('error_description') ? `: ${params.get('error_description')}` : ''}`);
    if (params.get('state') !== state) throw new Error('OAuth 2.0 sign-in failed: the state in the redirect does not match');
    const code = params.get('code');
    if (!code) throw new Error('OAuth 2.0 sign-in failed: the redirect has no code');
    return code;
}

/** Access tokens by OAuth configuration, reused until shortly before they expire. */
export class OAuthTokens {
    private cache = new Map<string, StoredToken>();
    private pending = new Map<string, Promise<string>>();

    constructor(private persistence?: TokenPersistence) {
        for (const [key, token] of Object.entries(persistence?.load() || {})) this.cache.set(key, token);
    }

    private key(config: OAuthConfig): string {
        return config.grant === 'authorization_code'
            ? JSON.stringify(['authorization_code', config.tokenUrl, config.authUrl, config.clientId, config.scope])
            : JSON.stringify(['client_credentials', config.tokenUrl, config.clientId, config.clientSecret, config.scope, config.credentialsInHeader]);
    }

    private store(key: string, token: StoredToken | null): void {
        if (token) this.cache.set(key, token);
        else this.cache.delete(key);
        // Only tokens a user signed in for are worth keeping across restarts.
        const kept = Object.fromEntries(Array.from(this.cache.entries())
            .filter(([k, t]) => k.startsWith('["authorization_code"') && (t.refreshToken || t.expiresAt > Date.now())));
        this.persistence?.save(kept);
    }

    private valid(key: string): string | undefined {
        const cached = this.cache.get(key);
        return cached && cached.expiresAt > Date.now() ? cached.token : undefined;
    }

    /** A token still valid for this configuration, without fetching one. */
    cached(config: OAuthConfig): string | undefined {
        return this.valid(this.key(config));
    }

    status(config: OAuthConfig): OAuthStatus {
        const stored = this.cache.get(this.key(config));
        const valid = !!stored && stored.expiresAt > Date.now();
        return { hasToken: valid, expiresAt: valid ? stored!.expiresAt : null, refreshable: !!stored?.refreshToken };
    }

    forget(config: OAuthConfig): void {
        this.store(this.key(config), null);
    }

    /** A valid access token: cached, refreshed, or newly obtained (signing in if the grant needs it). */
    accessToken(config: OAuthConfig, deps: OAuthDeps): Promise<string> {
        const key = this.key(config);
        const cached = this.valid(key);
        if (cached) return Promise.resolve(cached);
        const inFlight = this.pending.get(key);
        if (inFlight) return inFlight;
        const fetching = this.obtain(config, key, deps, false).finally(() => this.pending.delete(key));
        this.pending.set(key, fetching);
        return fetching;
    }

    /** Gets a new token now, signing in again for the authorization code grant. */
    renew(config: OAuthConfig, deps: OAuthDeps): Promise<string> {
        const key = this.key(config);
        const fetching = this.obtain(config, key, deps, true).finally(() => this.pending.delete(key));
        this.pending.set(key, fetching);
        return fetching;
    }

    private async obtain(config: OAuthConfig, key: string, deps: OAuthDeps, interactive: boolean): Promise<string> {
        if (config.grant === 'client_credentials') {
            const params: Record<string, string> = { grant_type: 'client_credentials' };
            if (config.scope) params.scope = config.scope;
            return this.request(key, config, params, deps);
        }

        const refreshToken = this.cache.get(key)?.refreshToken;
        if (refreshToken && !interactive) {
            const params: Record<string, string> = { grant_type: 'refresh_token', refresh_token: refreshToken };
            if (config.scope) params.scope = config.scope;
            try {
                return await this.request(key, config, params, deps, refreshToken);
            } catch (err) {
                // An expired or revoked refresh token needs a new sign-in.
                this.store(key, null);
                if (!deps.authorize) throw err;
            }
        }
        if (!deps.authorize) {
            throw new Error('OAuth 2.0: nobody has signed in for this request yet. Press Sign in in its Auth tab in Flowtap, then run it again.');
        }

        const state = base64Url(crypto.randomBytes(16));
        const pkce = config.usePkce ? pkcePair() : null;
        const redirected = await deps.authorize(authorizationUrl(config, state, pkce?.challenge), config.redirectUri);
        const params: Record<string, string> = {
            grant_type: 'authorization_code',
            code: codeFromRedirect(redirected, state),
            redirect_uri: config.redirectUri
        };
        if (pkce) params.code_verifier = pkce.verifier;
        return this.request(key, config, params, deps);
    }

    private async request(key: string, config: OAuthConfig, params: Record<string, string>, deps: OAuthDeps, previousRefresh?: string): Promise<string> {
        const { token, lifetimeMs, refreshToken } = parseTokenResponse(await deps.send(tokenEndpointRequest(config, params)));
        // A refresh response may leave out the refresh token, which then stays valid.
        this.store(key, { token, expiresAt: Date.now() + Math.max(0, lifetimeMs - EXPIRY_MARGIN_MS), refreshToken: refreshToken || previousRefresh });
        return token;
    }
}
