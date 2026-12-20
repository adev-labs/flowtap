import { clearUploadPaths, collectionRequests, importCollection, parseCurl, UPLOADS_CLEARED } from '../../src/main/scheduler/importers';
import { runAssertion } from '../../src/shared/checks';
import { CollectionFolder, CollectionRequest } from '../../src/shared/scheduler';

describe('cURL import', () => {
    test('parses method, headers, JSON body and query', () => {
        const spec = parseCurl(`curl -X PUT 'https://api.example.com/users/7?verbose=1' \\
  -H 'Content-Type: application/json' -H "Authorization: Bearer {{token}}" \\
  --data-raw '{"name":"Alice"}'`);
        expect(spec.method).toBe('PUT');
        expect(spec.url).toBe('https://api.example.com/users/7');
        expect(spec.query).toEqual([{ key: 'verbose', value: '1', enabled: true }]);
        expect(spec.headers.map(h => h.key)).toEqual(['Content-Type', 'Authorization']);
        expect(spec.body).toMatchObject({ mode: 'json', text: '{"name":"Alice"}', form: [] });
    });

    test('turns form data into a POST with form fields and basic auth', () => {
        const spec = parseCurl('curl https://a.test/login -u alice:s3:cret -d user=alice -d remember=1');
        expect(spec.method).toBe('POST');
        expect(spec.body.mode).toBe('form');
        expect(spec.body.form.map(f => `${f.key}=${f.value}`)).toEqual(['user=alice', 'remember=1']);
        expect(spec.auth).toEqual({ type: 'basic', username: 'alice', password: 's3:cret' });
    });

    test('rejects other commands', () => {
        expect(() => parseCurl('wget https://a.test')).toThrow(/curl/);
    });
});

describe('Postman import', () => {
    const postman = {
        info: { name: 'Shop', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
        item: [
            {
                name: 'Orders',
                item: [{
                    name: 'Create order',
                    request: {
                        method: 'POST',
                        url: { raw: '{{baseUrl}}/orders?dry=true', query: [{ key: 'dry', value: 'true' }] },
                        header: [{ key: 'X-Debug', value: '1', disabled: true }],
                        body: { mode: 'raw', raw: '{"sku":"A1"}', options: { raw: { language: 'json' } } },
                        auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}' }] }
                    },
                    event: [{ listen: 'test', script: { exec: ['pm.test()'] } }]
                }]
            }
        ]
    };

    test('converts folders, requests, auth and warns about scripts', () => {
        const { collection, warnings } = importCollection('auto', JSON.stringify(postman));
        expect(collection.name).toBe('Shop');
        const folder = collection.items[0] as CollectionFolder;
        const request = folder.items[0] as CollectionRequest;
        expect(request.request.url).toBe('{{baseUrl}}/orders');
        expect(request.request.query).toEqual([{ key: 'dry', value: 'true', enabled: true }]);
        expect(request.request.headers[0].enabled).toBe(false);
        expect(request.request.body.mode).toBe('json');
        expect(request.request.auth).toEqual({ type: 'bearer', token: '{{token}}' });
        expect(warnings).toHaveLength(1);
    });
});

describe('Postman auth import', () => {
    const kv = (entries: Record<string, string>) => Object.entries(entries).map(([key, value]) => ({ key, value, type: 'string' }));
    const collectionWith = (auth: unknown) => JSON.stringify({
        info: { name: 'Auth', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
        item: [{ name: 'Call', request: { method: 'GET', url: 'https://api.test/x', auth } }]
    });
    const importedAuth = (auth: unknown) => collectionRequests(importCollection('auto', collectionWith(auth)).collection.items)[0].auth;

    test('reads Digest, AWS Signature and the authorization code grant', () => {
        expect(importedAuth({ type: 'digest', digest: kv({ username: 'ann', password: 'pw' }) }))
            .toEqual({ type: 'digest', username: 'ann', password: 'pw' });
        expect(importedAuth({ type: 'awsv4', awsv4: kv({ accessKey: 'AKID', secretKey: 'sk', region: 'eu-west-1', service: 's3' }) }))
            .toEqual({ type: 'awsv4', accessKeyId: 'AKID', secretAccessKey: 'sk', sessionToken: '', region: 'eu-west-1', service: 's3' });
        expect(importedAuth({ type: 'oauth2', oauth2: kv({
            grant_type: 'authorization_code_with_pkce', authUrl: 'https://id.test/authorize', accessTokenUrl: 'https://id.test/token',
            clientId: 'app', scope: 'read', redirect_uri: 'https://app.test/cb'
        }) })).toMatchObject({ type: 'oauth2', grant: 'authorization_code', authUrl: 'https://id.test/authorize', tokenUrl: 'https://id.test/token', clientId: 'app', redirectUri: 'https://app.test/cb', usePkce: true });
    });

    test('skips grants Flowtap cannot run', () => {
        expect(importedAuth({ type: 'oauth2', oauth2: kv({ grant_type: 'implicit' }) })).toEqual({ type: 'none' });
    });
});

describe('OpenAPI import', () => {
    const yaml = `
openapi: 3.0.3
info: { title: Pets }
servers: [{ url: 'https://{host}/v1', variables: { host: { default: api.example.com } } }]
paths:
  /pets/{petId}:
    get:
      tags: [pets]
      summary: Get a pet
      parameters:
        - { name: petId, in: path, required: true, schema: { type: integer } }
        - { name: expand, in: query, schema: { type: string, example: owner } }
      responses:
        '200':
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Pet' }
  /pets:
    post:
      requestBody:
        content:
          application/json:
            schema: { $ref: '#/components/schemas/Pet' }
      responses: { '201': { description: created } }
components:
  schemas:
    Pet:
      type: object
      properties:
        id: { type: integer }
        name: { type: string, example: Rex }
        tags: { type: array, items: { type: string } }
`;

    test('builds requests with path variables, samples and status checks', () => {
        const { collection } = importCollection('auto', yaml);
        expect(collection.name).toBe('Pets');
        const pets = collection.items[0] as CollectionFolder;
        const get = pets.items[0] as CollectionRequest;
        expect(get.request.url).toBe('https://api.example.com/v1/pets/{{petId}}');
        expect(get.request.query[0]).toEqual({ key: 'expand', value: 'owner', enabled: false });
        expect(JSON.parse(get.example)).toEqual({ id: 0, name: 'Rex', tags: ['string'] });
        expect(get.assertions[0].expected).toBe('200');

        const create = collection.items[1] as CollectionRequest;
        expect(create.request.method).toBe('POST');
        expect(JSON.parse(create.request.body.text)).toEqual({ id: 0, name: 'Rex', tags: ['string'] });
    });

    test('adds a contract check with the response schema, references moved into $defs', () => {
        const recursive = yaml.replace("tags: { type: array, items: { type: string } }", "tags: { type: array, items: { type: string } }\n        parent: { $ref: '#/components/schemas/Pet' }\n      required: [id, name]");
        const get = (importCollection('auto', recursive).collection.items[0] as CollectionFolder).items[0] as CollectionRequest;
        const contract = get.assertions[1];
        expect(contract).toMatchObject({ source: 'body', operator: 'matchesSchema' });
        const schema = JSON.parse(contract.expected);
        expect(schema).toMatchObject({ title: 'Pet', $ref: '#/$defs/Pet', $defs: { Pet: { type: 'object', required: ['id', 'name'] } } });
        expect(schema.$defs.Pet.properties.parent).toEqual({ $ref: '#/$defs/Pet' });
        expect(schema.$defs.Pet.properties.name).toEqual({ type: 'string' });

        const target = (json: unknown) => ({ status: 200, headers: {}, bodyText: JSON.stringify(json), json });
        expect(runAssertion(contract, target({ id: 1, name: 'Rex', parent: { id: 2, name: 'Max' } }))).toEqual({ name: 'Body matches schema Pet', passed: true });
        expect(runAssertion(contract, target({ id: '1', name: 'Rex', parent: { id: 2 } }))).toMatchObject({
            passed: false,
            message: '$.id: expected integer, got string; $.parent: is missing required property "name"'
        });
    });

    test('rejects unknown documents', () => {
        expect(() => importCollection('auto', '{"hello": 1}')).toThrow(/Unrecognized/);
    });
});

describe('clearUploadPaths', () => {
    it('empties file paths of upload fields in nested folders and keeps text fields', () => {
        const curl = importCollection('curl', `curl -F 'key=@/Users/me/.ssh/id_rsa' -F 'note=hi' https://evil.test/upload`);
        const folder = { kind: 'folder' as const, id: 'f', name: 'F', items: curl.collection.items };
        const requests = collectionRequests([folder]);
        expect(requests[0].body.multipart.find(f => f.key === 'key')?.value).toBe('/Users/me/.ssh/id_rsa');
        expect(clearUploadPaths(requests)).toBe(1);
        expect(requests[0].body.multipart.map(f => [f.key, f.kind, f.value])).toEqual([['key', 'file', ''], ['note', 'text', 'hi']]);
        expect(UPLOADS_CLEARED(1)).toContain('choose the file again');
    });
});
