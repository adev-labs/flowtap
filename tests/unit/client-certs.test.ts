import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as tls from 'tls';
import { certificateFor, hostMatches } from '../../src/main/scheduler/client-certs';
import { ClientCertificate } from '../../src/shared/scheduler';

describe('hostMatches', () => {
    const matches = (pattern: string, url: string) => hostMatches(pattern, new URL(url));

    test('matches a host on any port, or only the given port', () => {
        expect(matches('api.test', 'https://api.test/x')).toBe(true);
        expect(matches('api.test', 'https://api.test:8443/x')).toBe(true);
        expect(matches('API.test', 'https://api.test/')).toBe(true);
        expect(matches('api.test:8443', 'https://api.test:8443/')).toBe(true);
        expect(matches('api.test:8443', 'https://api.test/')).toBe(false);
        expect(matches('api.test:443', 'https://api.test/')).toBe(true);
        expect(matches('api.test:443', 'wss://api.test/')).toBe(true);
        expect(matches('other.test', 'https://api.test/')).toBe(false);
    });

    test('a wildcard covers subdomains but not the domain itself', () => {
        expect(matches('*.example.com', 'https://api.example.com/')).toBe(true);
        expect(matches('*.example.com', 'https://a.b.example.com/')).toBe(true);
        expect(matches('*.example.com', 'https://example.com/')).toBe(false);
        expect(matches('*.example.com', 'https://badexample.com/')).toBe(false);
    });

    test('an empty pattern matches nothing', () => {
        expect(matches('  ', 'https://api.test/')).toBe(false);
    });
});

describe('certificateFor', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtap-certs-'));
    const file = (name: string, content: string) => {
        const full = path.join(dir, name);
        fs.writeFileSync(full, content);
        return full;
    };
    const cert = file('client.crt', 'CERT');
    const key = file('client.key', 'KEY');
    const ca = file('ca.crt', 'CA');
    const entry = (fields: Partial<ClientCertificate>): ClientCertificate =>
        ({ id: 'c', enabled: true, host: 'api.test', certPath: '', keyPath: '', pfxPath: '', passphrase: '', caPath: '', ...fields });

    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    test('loads PEM files and adds a CA to the public roots', () => {
        const options = certificateFor('https://api.test/x', [entry({ certPath: cert, keyPath: key, caPath: ca, passphrase: 'pw' })]);
        expect(options?.cert?.toString()).toBe('CERT');
        expect(options?.key?.toString()).toBe('KEY');
        expect(options?.passphrase).toBe('pw');
        expect(options?.ca).toHaveLength(tls.rootCertificates.length + 1);
    });

    test('applies only to HTTPS and WSS URLs of an enabled, matching entry', () => {
        const list = [entry({ certPath: cert, keyPath: key })];
        expect(certificateFor('http://api.test/', list)).toBeNull();
        expect(certificateFor('wss://api.test/', list)).not.toBeNull();
        expect(certificateFor('https://other.test/', list)).toBeNull();
        expect(certificateFor('https://api.test/', [entry({ enabled: false, certPath: cert, keyPath: key })])).toBeNull();
        expect(certificateFor('not a url', list)).toBeNull();
    });

    test('explains a missing key or an unreadable file', () => {
        expect(() => certificateFor('https://api.test/', [entry({ certPath: cert })])).toThrow(/needs a certificate and a key file/);
        expect(() => certificateFor('https://api.test/', [entry({ pfxPath: path.join(dir, 'missing.p12') })])).toThrow(/Cannot read the PKCS#12 file .* \(ENOENT\)/);
    });
});
