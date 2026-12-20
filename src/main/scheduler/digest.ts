import * as crypto from 'crypto';

// HTTP Digest authentication (RFC 7616) for requests that Chromium's network stack does not send.

/** The parameters of a "WWW-Authenticate: Digest …" challenge, or null for other schemes. */
export function parseDigestChallenge(header: string | undefined): Record<string, string> | null {
    if (!header) return null;
    const start = header.search(/\bDigest\s/i);
    if (start === -1) return null;
    const params: Record<string, string> = {};
    const pattern = /([a-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/gi;
    let match: RegExpExecArray | null;
    const text = header.slice(start + 'Digest'.length);
    while ((match = pattern.exec(text))) {
        const name = match[1].toLowerCase();
        // Another scheme's challenge may follow in the same header.
        if (params[name] !== undefined) break;
        params[name] = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3];
    }
    return params.nonce ? params : null;
}

/** The Authorization header answering a Digest challenge, for qop "auth" or no qop. */
export function digestAuthorization(
    challenge: Record<string, string>,
    request: { method: string; uri: string },
    credentials: { username: string; password: string },
    cnonce = crypto.randomBytes(8).toString('hex'),
    nc = 1
): string {
    const algorithm = (challenge.algorithm || 'MD5').toUpperCase();
    const hashName = algorithm.startsWith('SHA-256') ? 'sha256' : 'md5';
    const hash = (text: string) => crypto.createHash(hashName).update(text).digest('hex');
    const qops = (challenge.qop || '').split(',').map(q => q.trim().toLowerCase()).filter(Boolean);
    const qop = qops.includes('auth') ? 'auth' : '';
    if (qops.length && !qop) throw new Error(`Digest auth: the server asks for qop "${challenge.qop}", which Flowtap does not support`);
    const count = nc.toString(16).padStart(8, '0');

    let ha1 = hash(`${credentials.username}:${challenge.realm || ''}:${credentials.password}`);
    if (algorithm.endsWith('-SESS')) ha1 = hash(`${ha1}:${challenge.nonce}:${cnonce}`);
    const ha2 = hash(`${request.method.toUpperCase()}:${request.uri}`);
    const response = qop ? hash(`${ha1}:${challenge.nonce}:${count}:${cnonce}:${qop}:${ha2}`) : hash(`${ha1}:${challenge.nonce}:${ha2}`);

    const quote = (value: string) => `"${value.replace(/(["\\])/g, '\\$1')}"`;
    const parts = [
        `username=${quote(credentials.username)}`,
        `realm=${quote(challenge.realm || '')}`,
        `nonce=${quote(challenge.nonce)}`,
        `uri=${quote(request.uri)}`,
        `algorithm=${challenge.algorithm || 'MD5'}`,
        `response=${quote(response)}`
    ];
    if (challenge.opaque !== undefined) parts.push(`opaque=${quote(challenge.opaque)}`);
    if (qop) parts.push(`qop=${qop}`, `nc=${count}`, `cnonce=${quote(cnonce)}`);
    return `Digest ${parts.join(', ')}`;
}
