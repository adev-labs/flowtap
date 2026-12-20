# Flowtap

Flowtap is a desktop app for testing web APIs end to end. You draw a workflow of requests, checks and branches on a canvas, run it against an environment, and see every request, response and failed check. Because Flowtap is also a browser with isolated profiles and a built-in [mitmproxy](https://mitmproxy.org) inspector, a workflow can also catch, mock or change the traffic of a real web app while you click through it.

The same workflows run from the command line with nothing but Node.js, with JUnit and HTML reports for CI.

![A workflow of four requests runs: each node gets a check mark, the run passes, and the response of one step opens](docs/images/workflow-run.gif)

## Features

**Workflows**
- Visual editor with HTTP requests, WebSocket and gRPC calls, conditions, switches, variables, scripts, logs, delays, intercepts, frames and notes. Undo/redo, copy/paste, run from any node or run a single node on its own.
- `{{ expressions }}` in every field: variables, environment values, earlier responses (`steps.Login.body.token`), data-set rows, and helpers such as `$uuid()`, `$now()` and `$randomEmail()`. Expressions are parsed by a small safe evaluator, never by `eval`.
- Declarative checks on status, duration, headers, JSON paths and the body, and extraction of response values into variables.
- Pre-request and post-response JavaScript with a Postman-style `ctx` API (`ctx.test`, `ctx.expect`, `ctx.vars`). Scripts run in a sandbox with a time and memory limit (see [Security](#security)).
- Writing tests is guided: autocompletion for variables, earlier steps, helpers, `ctx` members and matchers (Ctrl+Space anywhere), a **Snippets** menu with ready-made checks, and a built-in syntax reference (the **?** button).
- Data-driven runs: attach a CSV or JSON file and the workflow runs once per row.
- Monitors: run a workflow every few minutes or hours, or daily at set times, while the app is open, with a system notification when a run fails or when the result changes.
- Run history with step-by-step request/response details, and export as HTML, JUnit XML or JSON.
- Workspace folders: keep workflows, collections, environments and mocks as JSON files in a folder you commit to git. Secret values stay encrypted on your computer, and changes on disk, such as a `git pull`, show up right away.

**Requests and environments**
- Bodies as JSON, text, URL-encoded form, multipart form data with file uploads, or GraphQL, with completion and checking from the endpoint's schema (introspection).
- Auth: bearer token, basic, Digest, API key, AWS Signature Version 4, and OAuth 2.0 with the client credentials or authorization code grant. For the authorization code grant you sign in once in a Flowtap window (PKCE included); the token is kept, renewed with the refresh token, and reused by runs.
- Client certificates (mutual TLS) per host, as PEM files or PKCS#12, with an optional CA for private servers.
- Server-sent events: a request can read a `text/event-stream` response as it arrives and stop after a number of events, at an event containing some text, or when the stream ends.
- WebSocket nodes connect, send messages and wait for a number of messages, one containing some text, or the server closing; checks read the messages as JSON.
- gRPC nodes call unary and streaming methods, with services read by server reflection or from `.proto` files; the status code, metadata and response messages can be checked.
- Per request: timeout, retries on network errors and 5xx responses, and whether to follow redirects.
- Collections of saved requests, WebSocket connections and gRPC calls, with folders. Import Postman collections (v2.0/v2.1), OpenAPI 3 and Swagger 2 (JSON or YAML) and cURL commands; copy any request as cURL.
- Contract checks: responses are validated against JSON Schema, and an imported OpenAPI document adds the check for every operation.
- Environments with secret values. Secrets are masked as `••••••` in logs, history and reports.

**Traffic**
- Profiles with their own cookies, storage, proxy, User-Agent, languages and time zone, so several accounts can stay signed in side by side. The address bar shows the profile of the open tab; its menu, and the arrow next to **+**, open a new tab in any profile.
- **Capture traffic** (the toolbar button next to the address bar, or ⇧⌘K / Ctrl+Shift+K) puts the tabs, profiles and apps you pick through the traffic inspector. **Traffic** lists their requests as they happen, by tab, profile or app, with headers and bodies; mitmweb is one click away. A single tab with its own session can be inspected without the rest of its profile; HTTPS is decrypted only for what you picked, without installing a certificate into the system.
- Capture a desktop app on macOS without changing its settings or the system proxy, whether it is running or not: **Launch & capture** starts it captured, to see its requests from the first one, and **Restart & capture** does the same for a running app.
- Command-line tools and phones can use the inspector too: point them at its proxy port and trust its certificate. The **Traffic source** card in every intercept node and mock shows the proxy address and opens a step-by-step guide.
- Intercept nodes wait for matching traffic and can observe, mock, block, delay or rewrite requests and responses (status, headers, body, JSON fields).
- Mocks: always-on rules that answer, rewrite or slow down matching requests while you test a front end.
- Record traffic into a workflow: the API calls an app makes become request nodes with status and shape checks, and tokens or ids that one response returns and a later request sends become variables.

Each node has its own editor, with checks and the result of its last run:

![The editor of a request node with three checks and the response of its last run](docs/images/request-editor.png)

Requests you send by hand live in collections, and drag onto the canvas as nodes:

![A collection with folders of requests and the response of one sent from it](docs/images/collections.png)

## Building from source

Requirements: Node.js 22.12 or later and [uv](https://docs.astral.sh/uv/) (it installs the Python that mitmproxy needs).

```bash
git clone https://github.com/adev-labs/flowtap.git
cd flowtap
npm install
npm run setup:proxy   # creates proxy/.venv with mitmproxy
npm start
```

On macOS the first launch asks for access to the keychain: Flowtap keeps the key that encrypts its data there.

To build an installer for the current platform (macOS `.dmg`, Windows installer and portable `.exe`, Linux `.AppImage` and `.deb`):

```bash
npm run dist
```

The installer is written to `dist/`. It is code-signed only when a signing certificate is set up on the computer that builds it; an unsigned build runs on the machine that built it.

## Intercepting traffic

Intercept nodes and mocks act on traffic that passes through the inspector (a bundled mitmproxy). It starts by itself when a workflow or mock needs it. **Capture traffic** (toolbar button, ⇧⌘K / Ctrl+Shift+K, or **Traffic › Capture Traffic…** in the menu) is where you choose what goes through it:

1. **Tabs in Flowtap.** Turn on a profile to inspect all its tabs, or a single tab that has a session of its own (**Settings › Isolate new tabs**). The profile chip in the address bar does the same for the open tab and shows **Inspected** while it is. Each request is labelled with its tab and profile, and **Show traffic** opens the Traffic page with only its requests. Nothing else to install.
2. **Apps on this computer (macOS).** Pick an app from the list of running and installed ones. **Capture** takes the connections it opens from now on; **Launch & capture** and **Restart & capture** start it captured, so its requests at startup are seen too. Flowtap starts the app only once the capture runs. To restart or **Quit** an app, Flowtap asks it to quit as ⌘Q does, and offers to force quit it if it is still running a few seconds later, as when it waits for you to confirm. Processes outside the list can be captured by name, or every app at once. This uses mitmproxy's local capture mode, which needs two things the page checks for you:
   - the **Mitmproxy Redirector** network extension, which macOS asks to allow on the first capture (System Settings › General › Login Items & Extensions › Network Extensions). VPN apps that also filter traffic may keep it from working.
   - the inspector's certificate trusted by macOS, for HTTPS. **Trust** adds it to your login keychain (macOS asks for your password); apps built on Node.js get it through `NODE_EXTRA_CA_CERTS` when Flowtap starts them.

   On Windows and Linux, capturing apps needs Flowtap to run as administrator or root; use the proxy instead.
3. **Command-line tools and anything that takes a proxy.** Use `127.0.0.1:8080` (the port is set in **Settings › Traffic inspector**) as the HTTP and HTTPS proxy, and trust the certificate shown by **Show certificate**:
   ```bash
   export HTTPS_PROXY=http://127.0.0.1:8080
   curl --cacert ~/.mitmproxy/mitmproxy-ca-cert.pem https://example.com
   ```
4. **Phones and other devices.** Turn on **Allow devices on the network**, set the device's Wi-Fi proxy to this computer's address and the port, and install the certificate from `http://mitm.it` on the device.

Apps that pin their certificates cannot be inspected over HTTPS.

![The Capture traffic page: the inspector running, one tab inspected, and an app ready to be launched captured](docs/images/capture.png)

**Seeing the requests.** **Traffic** (**Show traffic** on the Capture page, ⇧⌘Y / Ctrl+Shift+Y, or **Traffic › Show Traffic** in the menu) lists every request that goes through the inspector as it happens: time, method, status, host and path, type, size, duration and where it came from (a tab, a profile, a captured app, or a proxy client by its address). Pick a source, a status class (2xx to 5xx, or failed) or type words to narrow the list; click a column to sort by it. Select a request for its response, headers, request and query parameters (JSON is formatted; long bodies are cut, binary ones left out). From there, or from a row's context menu: **Send again** sends a copy through the inspector, **Save to collection** keeps it as a collection request (without cookies, with a check on its status and its response as an example), **Copy as curl**, filter to its host or source, and **Export HAR**, which the toolbar also does for the whole list. **Open in mitmweb** shows the same requests in mitmproxy's own interface. The list holds the latest 5,000 requests and empties when the inspector restarts.

![The Traffic page: the requests of an inspected tab, with the response of a selected order request](docs/images/traffic.png)

**Starting and stopping.** The green dot on the **Capture traffic** toolbar button and on the shield in the scheduler's rail shows that it runs. Start and stop it from **Capture traffic**, **Settings › Traffic inspector**, from the **Traffic source** card of an intercept node or a mock, or turn every mock off at once from the **Mocks** panel. Before stopping, Flowtap lists what stops working: inspected profiles and tabs, captured apps, mocks that are on, and running workflows with intercept nodes. A stopped inspector starts again by itself when a workflow with intercept nodes runs, a mock is turned on, or a tab of a routed profile opens. Tabs of a routed profile never fall back to a direct connection: if the inspector cannot start, their pages fail to load instead of leaving uninspected.

## A first workflow

1. Open **Scheduler** from the toolbar and create a workflow.
2. In **Environments**, add an environment with `baseUrl = https://api.example.com` and make it active.
3. Drag a **Request** node onto the canvas, connect it to **Start**, and set its URL to `{{baseUrl}}/users/1`.
4. Under **Checks**, keep `Status equals 200` and add `JSON path name exists`.
5. Press **Run** (⌘↵ / Ctrl+Enter). The run panel shows each step; select one to see its request, response and checks.

In any field, type `{{` or press Ctrl+Space for suggestions. ⌘B / Ctrl+B hides the side panel, and so does dragging its edge all the way to the left. The theme follows the system or can be set in **Settings › General**.

To use a response later, name the node (for example `Login`) and refer to it as `{{steps.Login.body.token}}`, or extract the value into a variable under **Variables**.

See the [workflow reference](docs/reference.md) for every node, the expression language, checks and the script API.

## Running from the command line

Two runners take the same options and write the same reports.

**`flowtap-cli`** needs only Node.js 22.12 or later: no display, no app data. It is one file, `out/cli/flowtap-cli.js`, built by `npm run build:cli`. Point it at a workspace folder in the repository the job checked out, and pass secrets as variables:

```bash
FLOWTAP_VAR_apiKey="$API_KEY" node flowtap-cli.js --workspace=api-tests --run="Checkout smoke test" --env=Staging --junit=report.xml
```

Requests go through Node, and each profile a Session node picks gets its own cookie jar for the run. Browser tabs, profile proxies, intercept nodes and OAuth 2.0 sign-in pages need the app.

**`flowtap --run`** runs inside the app without opening a window, with everything the app has: profiles with their cookies and proxies, the traffic inspector, saved workflows and environments, and OAuth sign-ins made in the app.

```bash
npm run build
npx electron . --run="Checkout smoke test" --env=Staging --junit=report.xml
```

An installed app accepts the same options, for example `/Applications/Flowtap.app/Contents/MacOS/Flowtap --run=...`. It uses the same saved data as the app, so close the app first or pass `--user-data-dir=<folder>` to keep them apart. On Linux machines without a display, run it under `xvfb-run`.

| Option | Meaning |
| --- | --- |
| `--run=<workflow>` | Workflow name or id, or a path to an exported `.workflow.json` |
| `--workspace=<folder>` | Use the workflows and environments of a workspace folder |
| `--env=<environment>` | Environment name or id, or a path to an `.environment.json`. `flowtap --run` uses the active environment by default. |
| `--var name=value` | Set a variable over the environment's value; repeat for more. `FLOWTAP_VAR_<name>` in the process environment does the same and is masked as a secret, so keys stay out of the command line. |
| `--data=<file>` | CSV or JSON data set; runs the workflow once per row |
| `--certificates=<file>` | JSON list of TLS client certificates (`host`, `certPath`, `keyPath`, `pfxPath`, `passphrase`, `caPath`); paths are relative to the file |
| `--report=<file>` | Write the run as JSON |
| `--junit=<file>` | Write a JUnit XML report |
| `--html=<file>` | Write a self-contained HTML report |

The exit code is `0` when the run passed, `1` when it failed and `2` for usage errors.

To monitor an API without the app, run the command line on a schedule. In GitHub Actions, with the workspace folder and `flowtap-cli.js` committed to the repository:

```yaml
on:
  schedule:
    - cron: '*/30 * * * *'
jobs:
  monitor:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: node flowtap-cli.js --workspace=api-tests --run="Checkout smoke test" --env=Production --junit=report.xml
        env:
          FLOWTAP_VAR_apiKey: ${{ secrets.API_KEY }}
```

## Security

- Workflows can come from other people, so nothing in them runs with access to your machine: expressions are evaluated without `eval`, and scripts run in a QuickJS interpreter compiled to WebAssembly, without Node.js, files or network access, with a 2-second and 64 MB limit.
- Saved data (workflows, environments, profiles, history) is encrypted with AES-256-GCM. The key is protected by the operating system's keychain where one is available.
- The inspector's proxy listens on `127.0.0.1` unless you allow devices on the network, and its web interface needs a random per-launch token.
- Only inspected profiles and tabs trust the inspector's certificate, and only for certificates the inspector issued.
- OAuth tokens from a sign-in and client certificate passphrases are stored encrypted like other saved data. The sign-in window uses its own browser storage, separate from your profiles.
- The app's own pages are the only ones that can reach the main process; websites opened in tabs cannot.

Please report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for the project layout, scripts and tests.

## License

Flowtap is released under the [MIT License](LICENSE). It bundles mitmproxy and other open-source software; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
