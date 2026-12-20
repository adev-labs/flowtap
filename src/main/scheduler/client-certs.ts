import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as tls from 'tls';
import type { ClientCertificate } from '../../shared/scheduler';

/** TLS options for Node's https module. */
export interface TlsOptions {
    cert?: Buffer;
    key?: Buffer;
    pfx?: Buffer;
    passphrase?: string;
    ca?: (string | Buffer)[];
}

function expand(file: string): string {
    const trimmed = file.trim();
    return trimmed.startsWith('~') ? path.join(os.homedir(), trimmed.slice(1)) : trimmed;
}

function read(file: string, label: string, host: string): Buffer {
    try {
        return fs.readFileSync(expand(file));
    } catch (err) {
        throw new Error(`Cannot read the ${label} of the client certificate for ${host}: ${expand(file)} (${(err as NodeJS.ErrnoException).code || 'error'})`, { cause: err });
    }
}

/** True when a host pattern (host, host:port or *.domain) covers a URL. */
export function hostMatches(pattern: string, url: URL): boolean {
    const wanted = pattern.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '');
    if (!wanted) return false;
    const [wantedHost, wantedPort] = wanted.split(':');
    const port = url.port || (url.protocol === 'http:' || url.protocol === 'ws:' ? '80' : '443');
    if (wantedPort && wantedPort !== port) return false;
    const host = url.hostname.toLowerCase();
    if (wantedHost.startsWith('*.')) return host.endsWith(wantedHost.slice(1)) && host.length > wantedHost.length - 1;
    return host === wantedHost;
}

/** The certificate configured for a URL, loaded from disk, or null when none applies. */
export function certificateFor(url: string, certificates: ClientCertificate[]): TlsOptions | null {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'wss:') return null;
    const entry = certificates.find(c => c.enabled && hostMatches(c.host, parsed));
    if (!entry) return null;
    const host = entry.host.trim();
    const options: TlsOptions = {};
    if (entry.pfxPath.trim()) {
        options.pfx = read(entry.pfxPath, 'PKCS#12 file', host);
    } else {
        if (!entry.certPath.trim() || !entry.keyPath.trim()) throw new Error(`The client certificate for ${host} needs a certificate and a key file, or a PKCS#12 file`);
        options.cert = read(entry.certPath, 'certificate', host);
        options.key = read(entry.keyPath, 'key', host);
    }
    if (entry.passphrase) options.passphrase = entry.passphrase;
    // An extra CA adds to the public ones instead of replacing them.
    if (entry.caPath.trim()) options.ca = [...tls.rootCertificates, read(entry.caPath, 'CA certificate', host)];
    return options;
}
