# Workflow reference

- [How a run works](#how-a-run-works)
- [Nodes](#nodes)
- [Expressions](#expressions)
- [Checks and extraction](#checks-and-extraction)
- [Requests](#requests)
- [Server-sent events](#server-sent-events)
- [WebSocket](#websocket)
- [gRPC](#grpc)
- [Scripts](#scripts)
- [Intercepts and mocks](#intercepts-and-mocks)
- [Recording traffic](#recording-traffic)
- [Data sets](#data-sets)
- [Monitors](#monitors)
- [Environments and secrets](#environments-and-secrets)
- [Workspace folders](#workspace-folders)
- [Files and formats](#files-and-formats)

## How a run works

A run starts at the **Start** node, or at the node you chose with **Run from here**, and follows the links. **Run only this node** (in a node's menu, or the ▶ button in its editor) runs that one node and stops, to try out a request while you write it. Nodes reached at the same time run in parallel; a node with several outgoing links starts all of them.

- A request that cannot be sent (no connection, timeout, invalid URL) stops its branch. Other branches continue.
- A failed check marks its step and the run as failed, but the branch continues, so later steps still report.
- A disabled node passes execution through. A disabled **Condition** follows `false`, a disabled **Switch** follows `default`.
- Links may form loops. Put a **Condition** in the loop to end it; a run that executes more than 10,000 nodes in one iteration stops with an error.
- With a data set, the whole workflow runs once per row, each time with fresh variables.
- Request and response bodies are recorded up to 256 KB each. In a run with more than 1,000 steps, older steps that passed keep their status, headers and checks but not their bodies; failed steps always keep theirs. The run panel lists the last 500 steps plus every failure.
- History keeps the last 100 runs, fewer when together they pass 64 MB.

## Nodes

| Node | What it does |
| --- | --- |
| **Start** | Where a run begins. Can run a setup script. |
| **Session** | Sends the following requests with the cookies of a profile or an open tab, so they are signed in as that user. |
| **Request** | Sends an HTTP request: method, URL, query, headers, body and auth (see [Requests](#requests)). Has checks, extraction, settings (timeout, retries, redirects, [event streams](#server-sent-events)), and pre-request and post-response scripts. |
| **WebSocket** | Connects to a `ws://` or `wss://` URL, sends messages and waits for replies. See [WebSocket](#websocket). |
| **gRPC** | Calls a gRPC method, unary or streaming. See [gRPC](#grpc). |
| **Intercept** | Matches traffic that goes through the inspector and observes, mocks, rewrites, blocks or delays it. See [Intercepts and mocks](#intercepts-and-mocks). |
| **Condition** | Evaluates an expression and follows `true` or `false`. |
| **Switch** | Evaluates an expression and follows the case with the same text, or `default`. |
| **Set variables** | Assigns variables. `{{ expr }}` alone keeps the value's type; anything else is text. |
| **Script** | Runs JavaScript against the run context. |
| **Log** | Writes a message, with templates resolved, to the run log. |
| **Delay** | Waits the given number of milliseconds. |
| **Frame**, **Note** | Organize the canvas; they never run. |

The result of every request and intercept is published under `steps.<name>`, where the node name has characters other than letters, digits, `_` and `$` replaced by `_` (the editor shows the exact key). `prev` is the result of the step that ran just before.

```
steps.Login.status        200
steps.Login.headers       { "content-type": "application/json", ... }
steps.Login.body          parsed JSON, or the text when the body is not JSON
steps.Login.durationMs    182
steps.Login.request       { method, url, headers, body }
```

## Expressions

Every text field accepts templates: `{{ expression }}`. A field that holds only one template keeps the value's type, so `{{ steps.Login.body.id }}` stays a number.

**Names in scope**

| Name | Value |
| --- | --- |
| `x` | A variable set during the run, else the environment value, else the workflow variable `x` |
| `vars.x` | A variable set during the run (extraction, Set variables, `ctx.vars`) |
| `env.x` | A value of the active environment |
| `steps.<name>` | Results of earlier steps |
| `prev` | Result of the previous step |
| `row.<column>` | The current data-set row |
| `iteration` | Index of the current data-set row, from 0 |

Workflow variables, set in the workflow settings, are defaults: an environment value or a run variable with the same name takes precedence.

**Operators**: `.`, `?.` and `[ ]` access, `+ - * / %`, comparisons `== != === !== < <= > >=`, `&& || !`, `??`, the ternary `a ? b : c`, and list literals `[a, b]`.

**Methods**: on text `includes startsWith endsWith indexOf slice substring split trim toLowerCase toUpperCase replace replaceAll padStart padEnd at charAt concat repeat`; on lists `includes indexOf join slice at concat`; on numbers `toFixed toString`. `length` works on text and lists.

**Helpers**

| Helper | Result |
| --- | --- |
| `$uuid()` | Random UUID v4 |
| `$timestamp()`, `$timestampMs()` | Unix time in seconds or milliseconds |
| `$now()` | Current time, ISO 8601 |
| `$date(offsetSeconds)` | ISO time shifted by N seconds, e.g. `$date(-3600)` |
| `$randomInt(min, max)` | Random integer in `[min, max]` |
| `$randomString(length)` | Random letters and digits |
| `$randomEmail()` | Random address at example.com |
| `$base64(text)`, `$base64Decode(text)` | Base64 encoding |
| `$json(value)`, `$parse(text)` | JSON serialization and parsing |
| `$number(value)`, `$string(value)` | Conversions |
| `$length(value)`, `$keys(object)` | Size of text, lists or objects; keys of an object |

Expressions are evaluated by Flowtap's own parser. They cannot call arbitrary functions or reach `constructor`, `prototype` or `__proto__`.

## Checks and extraction

A check compares part of the response with an expected value. The expected value may contain templates, for example `{{ row.email }}`.

| Source | Property |
| --- | --- |
| Status | — |
| Duration | — (milliseconds) |
| Header | Header name, any case |
| JSON path | Path into the body, e.g. `data.items[0].id`, `items.length`, or `items[*].id` for all ids |
| Body | — (the raw text) |

Operators: equals, does not equal, contains, does not contain, is greater than, is less than, exists, does not exist, matches regex, is of type (`string`, `number`, `boolean`, `object`, `array`, `null`).

**Contract checks.** *matches JSON Schema* validates the body, or the value at a JSON path, against a JSON Schema and lists where it differs, such as `$.items[0].price: expected number, got string`. It understands JSON Schema 2020-12 and draft 4 keywords and OpenAPI's `nullable`; references must point inside the schema (`#/$defs/...`). Importing an OpenAPI 3 or Swagger 2 document adds this check to every request whose success response has a JSON schema, with the schema's references gathered under `$defs`, so the check keeps working on its own in workflows, collections and the command line. Re-import the document to pick up a changed contract.

**Extraction** stores part of the response (JSON path, header, status or body) in a variable for later steps.

## Requests

**Body**

| Mode | Sent as |
| --- | --- |
| JSON | The text, with `Content-Type: application/json` unless you set one |
| Text | The text as is |
| Form | `application/x-www-form-urlencoded` fields |
| Multipart | `multipart/form-data`: text fields and files. A file field holds a path; **Choose…** picks one. |
| GraphQL | A JSON body `{"query": …, "variables": …}`; variables must be JSON. **Load schema** asks the endpoint for its schema by introspection, with the request's own URL, headers and auth; the query editor then completes fields, arguments and types (Ctrl+Space) and marks fields the schema does not have. The schema is kept for the endpoint until the app restarts. |

**Auth**

| Type | Effect |
| --- | --- |
| Bearer token | `Authorization: Bearer <token>` |
| Basic auth | `Authorization: Basic …` from the username and password |
| Digest | Answers the server's `WWW-Authenticate: Digest` challenge with the username and password (MD5 or SHA-256, `qop=auth`). The first attempt goes out without credentials, so a step that uses Digest makes two requests. Credentials are never cached between requests: one without Digest auth gets the server's 401. |
| API key | A header or query parameter with the given name |
| AWS Signature | Signs the final request with Signature Version 4: access key, secret key, region, service and, for temporary credentials, the session token (sent as `X-Amz-Security-Token`). Signing happens after the pre-request script, so headers a script adds are signed too. For `s3`, `X-Amz-Content-Sha256` is added. |
| OAuth 2.0 | Sends `Authorization: Bearer <access_token>`, with a token from one of two grants. The token is masked in logs and history. |

**OAuth 2.0 grants**

- **Client credentials.** Flowtap posts to the token URL with the client ID and secret (as a Basic header or in the body) and the scope. The token is reused until shortly before `expires_in` runs out.
- **Authorization code.** The first time a token is needed, Flowtap opens a sign-in window on the authorization URL. When the provider redirects to the redirect URI, Flowtap takes the code from it (nothing has to listen on that address) and exchanges it at the token URL, with a PKCE verifier when **PKCE** is on. The token and refresh token are stored encrypted. When the token expires, the refresh token renews it without asking you to sign in again. The Auth tab shows whether a token is stored, and has **Sign in**, **Sign in again** and **Forget**. A run in the command line cannot open a window, so sign in from the app first. A public client leaves the secret empty and sends its client ID in the body.

An `Authorization` header you set yourself takes precedence over bearer, basic, Digest and OAuth 2.0 auth. **Copy as cURL** writes the stored token, or `<access-token>` when there is none, and uses `--digest` and `--aws-sigv4` for those types.

**Client certificates**

<a id="client-certificates"></a>Servers that require mutual TLS get a client certificate from the lock button in the left rail. Each entry has a host (`api.example.com`, `api.example.com:8443` or `*.example.com`), a certificate and key in PEM files or one PKCS#12 file, an optional passphrase, and an optional CA certificate for servers whose certificate a private CA issued. Requests, WebSocket and gRPC nodes to a listed host present the certificate. Such requests are made directly, with the profile's cookies, but without the profile's proxy or the traffic inspector. gRPC takes PEM files only.

**Settings**

- **Follow redirects** is on by default. When off, a 3xx response is the result, so checks can read its status and `Location` header.
- **Timeout** in seconds.
- **Retries** repeat the request after a network error or a 5xx response, up to 10 times, waiting **Retry delay** between attempts. The step shows how many attempts it took.

Response header names are lower-case: `steps.Login.headers['content-type']`, `ctx.response.headers['set-cookie']`.

## Server-sent events

Turn on **Read the response as an event stream (SSE)** in a request's **Settings** to test endpoints that stream `text/event-stream`, such as notification feeds or LLM APIs that stream tokens. The request is sent as usual, with its method, body and auth, and `Accept: text/event-stream` unless you set another. Flowtap then listens until:

- **Events**: the given number of events has arrived,
- **An event containing…**: an event's data contains the text, such as `[DONE]`, or
- **The stream ends**: the server ends the response,

or until the request's timeout passes. Reading stops there, so endless streams work too. The checks and the post-response script see the events as the body:

```json
{
  "events": [{ "event": "message", "data": { "delta": "Hel" }, "id": "1" }],
  "last": { "delta": "Hel" },
  "count": 1
}
```

`data` is parsed as JSON when it is JSON; events without an `event:` field are named `message`. An **Event stream** check comes first in the results and fails when the response is not an event stream or ended before the condition was met. A response with an error status keeps its own body. Streams work in workflows, collections and both command-line runners.

## WebSocket

A WebSocket node connects to its URL with the session's cookies and its own headers and subprotocols, sends its messages in order, and then waits for one of:

- **Messages**: the given number of messages from the server;
- **A message containing…**: a message that contains the given text;
- **The server to close** the connection.

If the wait does not end within the timeout, the step fails, or continues with what arrived when **On timeout** is set to continue. A connection that cannot be opened stops the branch like a request that cannot be sent. Flowtap then closes the connection.

The step's status is `101`, and its headers are the handshake response's. The body is JSON:

```
messages     every message from the server, parsed when it is JSON
last         the last of them
count        how many arrived
closeCode    the server's close code, or null
closeReason  its reason text
frames       sent and received frames in order, with milliseconds since connecting
```

So checks and extraction work as for requests: `$.last.type equals pong`, or extract `$.messages[0].sessionId`. Binary messages appear as base64 text. At most 1,000 messages are kept, each up to 256 KB.

## gRPC

A gRPC node calls one method on a server at `host:port`. A pasted `grpc://`, `grpcs://`, `http://` or `https://` URL works too; the secure ones turn on TLS. **Connection** chooses plaintext or TLS. TLS checks the server's certificate against the system's trusted roots, plus the CA and client certificate set for the host under [Client certificates](#client-certificates).

The services come from **server reflection** (v1, or v1alpha for older servers) or from a **.proto file** with its imports. Imports are looked up next to the file and in the listed folders. **Load methods** reads them; the method list shows each method's kind and message types, and **Use example message** fills in a message with every field.

- **Message** is JSON in the request type's shape and can use `{{ templates }}`. For client-streaming and bidirectional methods, a JSON array sends one message per element.
- **Metadata** is sent as request headers. The timeout is the call's deadline.
- **Status** is the gRPC status code: `0` is OK, `5` is NOT_FOUND, `14` is UNAVAILABLE, and so on. A call that ends with an error status is a result, not a failure to send, so a check such as `status equals 5` can expect it. New gRPC nodes check `status equals 0`.
- **Headers** are the response metadata and trailers, plus `grpc-status`, `grpc-status-name` and `grpc-message`.
- **Body** is the response message as JSON, or an array of messages for server-streaming and bidirectional methods (up to 1,000). It is empty when the call failed.

Collections keep WebSocket connections and gRPC calls next to requests: **Add WebSocket** and **Add gRPC call** in a collection's or folder's menu. They have the same fields as the nodes, are sent with **Send** as chosen in **Send as**: a profile, with the cookies its tabs share, or one open tab, with that tab's own cookies (a tab of the default profile keeps its own when **Isolate new tabs** is on in Settings), and are added to a workflow by dragging or with **Add to workflow**, as a copy.

## Scripts

Start, Script, Request (pre-request and post-response), Intercept, WebSocket and gRPC nodes can run JavaScript. Scripts run in QuickJS, a JavaScript interpreter compiled to WebAssembly: a fresh one for every script, without Node.js, browser APIs, files or network access. A script must finish within 2 seconds and 64 MB of memory, and behaves the same in the app and on the command line. Scripts are synchronous: `await` is not available. Besides `ctx`, scripts have `console.log` (written to the run log), `btoa`, `atob` and `crypto.getRandomValues`.

In the editor, Ctrl+Space lists `ctx` members, variables, step results and matchers; **Snippets** inserts ready-made checks such as "Status code is 200" or "Response matches a schema", with Tab moving between the fields to fill in; **Reference** opens the full list below.

```js
// Post-response script of a request named "Create user"
ctx.test('returns the new user', () => {
    ctx.expect(ctx.response.status).toBe(201);
    ctx.expect(ctx.response.body).toMatchSchema({ id: 'integer', email: 'string', 'nickname?': 'string' });
});
ctx.vars.userId = ctx.response.body.id;
```

| Member | Meaning |
| --- | --- |
| `ctx.vars` | Run variables; changes are kept for later steps. Values must be JSON. |
| `ctx.env` | The active environment, read-only |
| `ctx.row` | The current data-set row, or `null` |
| `ctx.steps` | Results of earlier steps |
| `ctx.request` | The request about to be sent. In a pre-request script you can change `method`, `url`, `headers` and `body` (an object is sent as JSON). |
| `ctx.response` | `{ status, headers, body, text, durationMs }` in post-response and intercept scripts |
| `ctx.get(value, path)` | Reads a nested value by path, or `undefined` when it is missing, e.g. `ctx.get(ctx.response.body, '$.items[0].id')` |
| `ctx.uuid()` | A random UUID (version 4) |
| `ctx.hash(algorithm, text, encoding)` | Digest of `text` with `md5`, `sha1`, `sha256`, `sha384` or `sha512`, as `hex` (the default) or `base64` |
| `ctx.hmac(algorithm, key, text, encoding)` | HMAC of `text` with `key`, for request signatures: `ctx.request.headers['X-Signature'] = ctx.hmac('sha256', ctx.env.secret, ctx.request.body)` |
| `ctx.test(name, fn)` | Records a passed test, or a failed one if `fn` throws |
| `ctx.expect(value)` | Assertions for use inside tests |
| `ctx.log(...values)` | Writes to the run log |

`ctx.expect(value)` provides `toBe`, `toEqual` (deep), `toContain`, `toBeGreaterThan`, `toBeLessThan`, `toBeDefined`, `toBeTruthy`, `toMatch(regex)`, `toHaveLength`, `toHaveProperty(path)`, `toBeType(type)` and `toMatchSchema(schema)`, each also as `.not`.

A type for `toBeType` and in schemas is `string`, `number`, `integer`, `boolean`, `object`, `array`, `null` or `any`; `type?` also allows `null` and a missing value, `type[]` is a list of that type, and `a|b` allows either. A schema is a type, `[itemSchema]` for lists, or an object of schemas where a key ending in `?` is optional.

## Intercepts and mocks

Both work on traffic that goes through the traffic inspector: inspected tabs and profiles, apps captured from the **Capture traffic** page, and other apps and devices that use the inspector's proxy. The inspector starts by itself when it is needed. The **Traffic source** card at the top of every intercept node and mock shows whether it runs and on which address, starts or stops it, lists which profiles use it, and explains how to connect anything else; the README has [the same steps](../README.md#intercepting-traffic).

**Match** a request by URL, methods and text in the body. A URL with `*` or `?` is a wildcard pattern (`*/api/orders/*`); without them, the URL only has to contain the text. The first matching rule wins.

**Actions**

| Action | Effect |
| --- | --- |
| Observe | Records the request and its response; changes nothing |
| Mock | Answers with your status, headers and body; the server is not contacted |
| Modify request | Changes URL, query, headers or body, or sets JSON fields, before the request is sent |
| Modify response | Changes status, headers or body, or sets JSON fields, before the page sees the response |
| Block | Drops the request |
| Delay | Holds the request for the given time |

JSON fields are set by path, and `[*]` applies a value to every list item: `items[*].read = true`.

An **Intercept node** can wait for the first matching request (with a timeout that either fails the step or continues) and publishes it as a step, so later nodes can use `steps.<name>.request` and `steps.<name>.body`. Without waiting, its rule stays active until the run ends.

**Mocks** in the side panel are rules that stay on while they are enabled, independent of any run. Their hit count shows how often they matched.

## Recording traffic

**Record traffic** (the round button above the workflow list) turns what an app or site does into a workflow. Choose which URLs to keep, start recording, use the app through the traffic inspector, then press **Stop** in the toolbar; the cross discards the recording.

- **API calls only** leaves out pages, scripts, styles, images, fonts and CORS preflights. A recording keeps at most 300 calls.
- Each call becomes a request node, linked in the order the calls finished. Headers the browser or the connection adds (`Host`, `Cookie`, `Sec-*`, `Accept-Encoding`, cache validators and the like) are left out: a run sends its session's cookies, including those that recorded responses set. Bodies keep their kind: JSON, form, GraphQL or text. A redirect is recorded as a redirect, with **follow redirects** off.
- Each node checks the status it got (`304` becomes "less than 400", since the replay sends no cache validators). A JSON response also gets a shape check: a JSON Schema with the types of every field, where the top-level fields, or those of the records in a top-level list, are required.
- When a later request sends a value that an earlier response returned, such as a token, an id or a CSRF header, the value becomes a variable: the response that returned it extracts it, and the request sends `{{ accessToken }}` instead. Values are matched in path segments, query and form fields, JSON fields, and anywhere inside a header or text body when they are at least 8 characters long.
- An `Authorization` header that no response handed out, such as a Basic login, goes into a workflow variable, so it is in one place. Move it into an environment secret before you share the workflow.
- Bodies the inspector could not keep as text (binary uploads, or more than 1 MB) are left as a placeholder to replace.

## Data sets

Attach a data set in the workflow settings, or pass `--data=<file>` on the command line.

- **CSV**: the first line holds column names. Quoted fields may contain commas, quotes (`""`) and line breaks.
- **JSON**: a list of objects.

Each row is available as `row.<column>` in expressions and as `ctx.row` in scripts.

## Monitors

**Monitor** in a workflow's settings runs it on a schedule while Flowtap is open. A clock next to the name in the workflow list marks monitored workflows.

- **When**: every 5, 15 or 30 minutes, every 1, 3, 6 or 12 hours, or every day at a time, on the days you keep on. Times are this computer's local time.
- **Environment**: the environment the runs use, which may differ from the one active in the editor.
- **Notify**: a system notification when a run fails, only when the result changes (a first failure, and passing again), or never. Clicking it opens the workflow and its latest run.

Monitored runs appear in the run history like any other. A turn is skipped while the workflow is still running from the turn before or by hand, and turns missed while the app was closed or the computer slept are not caught up. Monitors are kept on this computer, not in a workspace folder, so pulling a folder never starts runs on a teammate's machine. To monitor without the app, run the [command line](../README.md#running-from-the-command-line) from cron or a scheduled CI job.

## Environments and secrets

An environment is a set of named values, such as `baseUrl` or `apiKey`, that you switch between in the toolbar. Mark a value as secret to hide it in the editor and mask it as `••••••` in logs, run history, reports and recorded requests. Secrets of fewer than three characters are not masked, because masking them would hide unrelated text.

## Workspace folders

By default workflows, collections, environments and mocks are saved encrypted on your computer. **Use a folder…** under the Workflows heading saves them as files in a folder instead, so a team can keep them in git next to the code they test:

```
api-tests/
  flowtap.json                          marks the folder as a workspace
  workflows/checkout-flow.workflow.json
  collections/payments-api.collection.json
  environments/staging.environment.json
  mocks.json
```

- Each workflow, collection and environment is one pretty-printed JSON file named after it. Renaming the item renames the file. Two items with the same name get `-2`, `-3` and so on.
- Files hold no timestamps, so saving changes only the lines you edited.
- **Secret values stay on your computer.** A variable marked secret is written with an empty value. Its value is kept encrypted on this computer and filled in when the file is read, so each person enters their own secrets once.
- **File paths.** An upload file or a `.proto` file inside the folder is written relative to it and works on every clone. A path outside the folder is not written to the file; it is remembered on this computer only. A path in a file that leads outside the folder, such as `/Users/…/.ssh/id_rsa` or `../../secret`, is ignored, so a workflow from someone else cannot send or read files from your computer.
- Changes on disk are picked up while the app is open: after a `git pull` the lists update, and an open workflow reloads unless it has edits that are still being saved.
- The active environment, client certificates, OAuth tokens and run history stay on your computer.
- **Change → Stop using the folder** goes back to what was saved on this computer before. The folder keeps its files.
- When you choose a folder that is not a workspace yet, your current items are copied into it. A folder that already has a `flowtap.json` opens as it is.

The command line runs a workspace with `--workspace=<folder>`; secret values come from `--var` or `FLOWTAP_VAR_<name>` there, since the files hold none. Only open folders you trust with your secrets: a workflow's requests can send environment values to any address it names.

## Files and formats

- **Workflows** export as `.workflow.json`. Import accepts the same files.
- **Collections** import from Postman v2.0 and v2.1 (including form data, GraphQL bodies, Digest and AWS Signature auth, OAuth 2.0 client credentials and authorization code, and the follow-redirects setting), OpenAPI 3 and Swagger 2 (JSON or YAML, including multipart bodies, with a status check and a contract check per request), cURL commands (including `-F` form fields) and Flowtap's own collection export. Postman scripts are not imported; the import lists what it skipped.
- **Run reports** export as self-contained HTML, JUnit XML or JSON.
- **File uploads.** Importing a workflow or a collection from a file empties the file paths of upload fields, so a file from someone else cannot make a run send files from your computer; choose the files again. A cURL command you paste keeps its `-F field=@path` paths.
