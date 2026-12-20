// What scripts and expressions can use. One source for autocompletion, the snippet menu
// and the syntax reference, so the three never disagree.

export interface ApiMember {
    name: string;
    kind: 'property' | 'method';
    /** How it reads in docs, e.g. "test(name, fn)". */
    signature?: string;
    info: string;
    /** Inserted on completion; defaults to the name. */
    apply?: string;
    /** Known members of this value. */
    members?: ApiMember[];
    /** Members filled in from the workflow: variable names, step keys or data-set columns. */
    dynamic?: 'vars' | 'env' | 'row' | 'steps';
}

export const STEP_FIELDS: ApiMember[] = [
    { name: 'status', kind: 'property', info: 'HTTP status code' },
    { name: 'body', kind: 'property', info: 'Parsed JSON body, or the text when it is not JSON' },
    { name: 'headers', kind: 'property', info: 'Response headers, lower-case names' },
    { name: 'durationMs', kind: 'property', info: 'Time until the full response, in ms' }
];

const RESPONSE_MEMBERS: ApiMember[] = [
    ...STEP_FIELDS,
    { name: 'text', kind: 'property', info: 'The body as text' }
];

const REQUEST_MEMBERS: ApiMember[] = [
    { name: 'method', kind: 'property', info: 'GET, POST… Before-request scripts may change it' },
    { name: 'url', kind: 'property', info: 'Full URL with query. Before-request scripts may change it' },
    { name: 'headers', kind: 'property', info: 'Header object; set or delete entries to change them' },
    { name: 'body', kind: 'property', info: 'Body text; assign an object to send it as JSON' }
];

export const CTX_MEMBERS: ApiMember[] = [
    { name: 'vars', kind: 'property', info: 'Run variables. Read and assign: ctx.vars.token = …', dynamic: 'vars' },
    { name: 'env', kind: 'property', info: 'Values of the active environment (read-only)', dynamic: 'env' },
    { name: 'row', kind: 'property', info: 'Current data-set row, or null without a data set', dynamic: 'row' },
    { name: 'steps', kind: 'property', info: 'Results of earlier requests and intercepts, by name', dynamic: 'steps' },
    { name: 'request', kind: 'property', info: 'The outgoing request', members: REQUEST_MEMBERS },
    { name: 'response', kind: 'property', info: 'The response (after-response scripts and intercepts)', members: RESPONSE_MEMBERS },
    { name: 'test', kind: 'method', signature: 'test(name, fn)', info: 'Records a named check; it fails when fn throws', apply: "test('${name}', () => {\n\t${}\n});" },
    { name: 'expect', kind: 'method', signature: 'expect(value)', info: 'Starts an assertion: ctx.expect(x).toBe(1)', apply: 'expect(${value})' },
    { name: 'log', kind: 'method', signature: 'log(...values)', info: 'Writes to the run log; objects are shown as JSON', apply: 'log(${value})' },
    { name: 'uuid', kind: 'method', signature: 'uuid()', info: 'A random UUID v4', apply: 'uuid()' },
    { name: 'hash', kind: 'method', signature: "hash(algorithm, text, encoding = 'hex')", info: "Digest of text: md5, sha1, sha256, sha384 or sha512, as 'hex' or 'base64'", apply: "hash('sha256', ${text})" },
    { name: 'hmac', kind: 'method', signature: "hmac(algorithm, key, text, encoding = 'hex')", info: "HMAC of text with key, e.g. a request signature", apply: "hmac('sha256', ${key}, ${text})" },
    { name: 'get', kind: 'method', signature: 'get(value, path)', info: "Reads a nested value safely: ctx.get(ctx.response.body, '$.items[0].id')", apply: "get(${value}, '${$.path}')" }
];

export interface Matcher {
    name: string;
    signature: string;
    info: string;
    apply: string;
}

export const MATCHERS: Matcher[] = [
    { name: 'toBe', signature: 'toBe(expected)', info: 'Strictly equal (===)', apply: 'toBe(${expected})' },
    { name: 'toEqual', signature: 'toEqual(expected)', info: 'Deeply equal; for objects and arrays', apply: 'toEqual(${expected})' },
    { name: 'toContain', signature: 'toContain(item)', info: 'Text contains a substring, or a list contains an item', apply: 'toContain(${item})' },
    { name: 'toBeGreaterThan', signature: 'toBeGreaterThan(n)', info: 'Number is greater than n', apply: 'toBeGreaterThan(${n})' },
    { name: 'toBeLessThan', signature: 'toBeLessThan(n)', info: 'Number is less than n', apply: 'toBeLessThan(${n})' },
    { name: 'toBeDefined', signature: 'toBeDefined()', info: 'Value is not undefined', apply: 'toBeDefined()' },
    { name: 'toBeTruthy', signature: 'toBeTruthy()', info: 'Value is truthy', apply: 'toBeTruthy()' },
    { name: 'toMatch', signature: 'toMatch(pattern)', info: 'Text matches a regular expression', apply: 'toMatch(/${pattern}/)' },
    { name: 'toHaveLength', signature: 'toHaveLength(n)', info: 'Text or list has length n', apply: 'toHaveLength(${n})' },
    { name: 'toHaveProperty', signature: 'toHaveProperty(path)', info: "Object has a value at path, e.g. 'data.id'", apply: "toHaveProperty('${path}')" },
    { name: 'toBeType', signature: 'toBeType(type)', info: 'string, number, integer, boolean, array, object, null; also string[], number? and A|B', apply: "toBeType('${type}')" },
    { name: 'toMatchSchema', signature: 'toMatchSchema(schema)', info: "Shape check: { id: 'integer', tags: ['string'], 'note?': 'string' }", apply: "toMatchSchema({ ${id}: '${integer}' })" }
];

export type SnippetGroup = 'Checks' | 'Variables' | 'Request' | 'Debugging';

export interface Snippet {
    group: SnippetGroup;
    label: string;
    /** Where the snippet makes sense; "any" shows it everywhere. */
    when: 'response' | 'request' | 'any';
    /** CodeMirror snippet syntax: ${name} marks a field to fill in. */
    code: string;
}

export const SNIPPETS: Snippet[] = [
    { group: 'Checks', label: 'Status code is 200', when: 'response', code: "ctx.test('status is 200', () => {\n\tctx.expect(ctx.response.status).toBe(${200});\n});" },
    { group: 'Checks', label: 'Status code is 2xx', when: 'response', code: "ctx.test('status is 2xx', () => {\n\tctx.expect(ctx.response.status).toBeGreaterThan(199);\n\tctx.expect(ctx.response.status).toBeLessThan(300);\n});" },
    { group: 'Checks', label: 'Response time is below 500 ms', when: 'response', code: "ctx.test('responds in time', () => {\n\tctx.expect(ctx.response.durationMs).toBeLessThan(${500});\n});" },
    { group: 'Checks', label: 'JSON value equals', when: 'response', code: "ctx.test('${name} is correct', () => {\n\tctx.expect(ctx.response.body.${field}).toBe(${'expected value'});\n});" },
    { group: 'Checks', label: 'Body contains text', when: 'response', code: "ctx.test('body mentions ${text}', () => {\n\tctx.expect(ctx.response.text).toContain('${text}');\n});" },
    { group: 'Checks', label: 'Header is present', when: 'response', code: "ctx.test('has ${content-type}', () => {\n\tctx.expect(ctx.response.headers['${content-type}']).toBeDefined();\n});" },
    { group: 'Checks', label: 'Content-Type is JSON', when: 'response', code: "ctx.test('returns JSON', () => {\n\tctx.expect(ctx.response.headers['content-type']).toContain('application/json');\n});" },
    { group: 'Checks', label: 'List is not empty', when: 'response', code: "ctx.test('has ${items}', () => {\n\tctx.expect(ctx.response.body.${items}).not.toHaveLength(0);\n});" },
    { group: 'Checks', label: 'Every item has a field', when: 'response', code: "ctx.test('every item has ${id}', () => {\n\tfor (const item of ctx.response.body.${items}) {\n\t\tctx.expect(item).toHaveProperty('${id}');\n\t}\n});" },
    { group: 'Checks', label: 'Body matches a schema', when: 'response', code: "ctx.test('matches the schema', () => {\n\tctx.expect(ctx.response.body).toMatchSchema({\n\t\tid: 'integer',\n\t\tname: 'string',\n\t\t'email?': 'string'\n\t});\n});" },
    { group: 'Checks', label: 'Value equals a variable', when: 'response', code: "ctx.test('${name} matches', () => {\n\tctx.expect(ctx.response.body.${field}).toBe(ctx.vars.${variable});\n});" },
    { group: 'Variables', label: 'Save a JSON value', when: 'response', code: 'ctx.vars.${token} = ctx.response.body.${token};' },
    { group: 'Variables', label: 'Save a header', when: 'response', code: "ctx.vars.${requestId} = ctx.response.headers['${x-request-id}'];" },
    { group: 'Variables', label: 'Save a value from a list', when: 'response', code: "ctx.vars.${firstId} = ctx.get(ctx.response.body, '${$.items[0].id}');" },
    { group: 'Variables', label: 'Read an environment value', when: 'any', code: 'const ${baseUrl} = ctx.env.${baseUrl};' },
    { group: 'Variables', label: 'Count calls in a loop', when: 'any', code: 'ctx.vars.${attempts} = (ctx.vars.${attempts} || 0) + 1;' },
    { group: 'Request', label: 'Set a header', when: 'request', code: "ctx.request.headers['${X-Request-Id}'] = ${ctx.uuid()};" },
    { group: 'Request', label: 'Change a JSON body field', when: 'request', code: 'const body = JSON.parse(ctx.request.body);\nbody.${field} = ${"new value"};\nctx.request.body = body;' },
    { group: 'Request', label: 'Unique id and timestamp', when: 'any', code: 'ctx.vars.${id} = ctx.uuid();\nctx.vars.${createdAt} = new Date().toISOString();' },
    { group: 'Debugging', label: 'Log the response', when: 'response', code: 'ctx.log(ctx.response.status, ctx.response.body);' },
    { group: 'Debugging', label: 'Log all variables', when: 'any', code: 'ctx.log(ctx.vars);' }
];

export interface ReferenceRow {
    code: string;
    text: string;
}

/** Template and expression syntax, for the reference. */
export const EXPRESSION_REFERENCE: ReferenceRow[] = [
    { code: '{{token}}', text: 'A variable from the environment, workflow defaults, saved values or a Variables node' },
    { code: '{{steps.Login.body.token}}', text: 'A value from an earlier step; steps are named after their node' },
    { code: '{{prev.status}}', text: 'The step that ran just before' },
    { code: '{{row.email}}', text: 'A column of the current data-set row' },
    { code: '{{env.baseUrl}}', text: 'An environment value, even when a variable has the same name' },
    { code: '{{iteration}}', text: 'The data-set row number, from 1' },
    { code: '{{items[0].id}}  {{items.length}}', text: 'Index lists and read their length' },
    { code: '{{user?.name ?? "guest"}}', text: 'Optional chaining and a fallback value' },
    { code: '{{count > 0 ? "some" : "none"}}', text: 'Comparisons, && || ! and the ternary operator' },
    { code: '{{name.toUpperCase()}}', text: 'Safe text, list and number methods: includes, startsWith, slice, split, trim, replace, join, toFixed…' }
];
