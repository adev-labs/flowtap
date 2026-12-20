import { prepareRequest, signRequest, toCurl, PreparedRequest } from '../../src/main/scheduler/request-builder';
import { digestAuthorization, parseDigestChallenge } from '../../src/main/scheduler/digest';
import { emptyRequest, newAuth, withRequestDefaults } from '../../src/shared/scheduler-defaults';

// AWS Signature V4 test suite: https://docs.aws.amazon.com/general/latest/gr/signature-v4-test-suite.html
const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', sessionToken: '', region: 'us-east-1', service: 'service' };
const at = new Date('2015-08-30T12:36:00Z');
const vector = (url: string, extra: Partial<PreparedRequest> = {}): PreparedRequest => ({ method: 'GET', url, headers: {}, body: '', signing: credentials, ...extra });

describe('AWS Signature V4', () => {
    test('get-vanilla', () => {
        const signed = signRequest(vector('https://example.amazonaws.com/'), at);
        expect(signed.headers['X-Amz-Date']).toBe('20150830T123600Z');
        expect(signed.headers.Authorization).toBe('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
    });

    test('get-vanilla-query-order-key-case', () => {
        const signed = signRequest(vector('https://example.amazonaws.com/?Param2=value2&Param1=value1'), at);
        expect(signed.headers.Authorization).toContain('Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500');
    });

    test('signs again on a retry and adds the session token', () => {
        const request = vector('https://example.amazonaws.com/', { signing: { ...credentials, sessionToken: 'tok' } });
        const once = signRequest(request, at);
        const twice = signRequest(once, new Date('2015-08-30T12:40:00Z'));
        expect(Object.keys(twice.headers).filter(name => name.toLowerCase() === 'authorization')).toHaveLength(1);
        expect(twice.headers['X-Amz-Date']).toBe('20150830T124000Z');
        expect(twice.headers['X-Amz-Security-Token']).toBe('tok');
        expect(twice.headers.Authorization).toContain('SignedHeaders=host;x-amz-date;x-amz-security-token');
    });

    test('comes from the awsv4 auth of a request, with templates resolved', () => {
        const spec = { ...emptyRequest(), url: 'https://api.test/x', auth: { ...newAuth('awsv4'), accessKeyId: '{{key}}', secretAccessKey: 's' } as never };
        const { request, problems } = prepareRequest(spec, { key: 'AK' });
        expect(problems).toEqual([]);
        expect(request.signing).toMatchObject({ accessKeyId: 'AK', region: 'us-east-1', service: 'execute-api' });
        expect(request.headers.Authorization).toBeUndefined();
        expect(toCurl(request)).toContain("--aws-sigv4 'aws:amz:us-east-1:execute-api' -u 'AK:s'");
    });
});

describe('Digest auth', () => {
    test('keeps the credentials for the challenge instead of sending a header', () => {
        const spec = { ...emptyRequest(), url: 'https://api.test/x', auth: { type: 'digest' as const, username: 'ann', password: '{{pw}}' } };
        const { request } = prepareRequest(spec, { pw: 'secret' });
        expect(request.credentials).toEqual({ username: 'ann', password: 'secret' });
        expect(request.headers).toEqual({});
        expect(toCurl(request)).toContain("--digest -u 'ann:secret'");
    });

    test('stored OAuth settings get the fields added for the authorization code grant', () => {
        const old = withRequestDefaults({ auth: { type: 'oauth2', tokenUrl: 't', clientId: 'c', clientSecret: 's', scope: '', credentialsInHeader: true } as never });
        expect(old.auth).toMatchObject({ type: 'oauth2', grant: 'client_credentials', tokenUrl: 't', usePkce: true });
    });
});

describe('Digest response', () => {
    // RFC 2617 §3.5
    test('matches the RFC example', () => {
        const challenge = parseDigestChallenge('Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"');
        expect(challenge).toMatchObject({ realm: 'testrealm@host.com', nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093' });
        const header = digestAuthorization(challenge!, { method: 'GET', uri: '/dir/index.html' }, { username: 'Mufasa', password: 'Circle Of Life' }, '0a4f113b');
        expect(header).toContain('response="6629fae49393a05397450978507c4ef1"');
        expect(header).toContain('qop=auth, nc=00000001, cnonce="0a4f113b"');
        expect(header).toContain('opaque="5ccc069c403ebaf9f0171e9517f40e41"');
    });

    test('ignores other schemes and reads the Digest part of a combined header', () => {
        expect(parseDigestChallenge('Basic realm="x"')).toBeNull();
        expect(parseDigestChallenge('Basic realm="x", Digest realm="y", nonce="n"')).toMatchObject({ realm: 'y', nonce: 'n' });
    });
});
