# Contributing

Thanks for helping improve Flowtap. Bug reports, fixes and features are all welcome; for larger changes, please open an issue first so we can agree on the approach.

## Setup

You need Node.js 22.12 or later and [uv](https://docs.astral.sh/uv/).

```bash
npm install
npm run setup:proxy   # Python environment with mitmproxy, in proxy/.venv
npm run dev           # build with source maps and start the app
```

## Scripts

| Command | What it does |
| --- | --- |
| `npm start` | Build and start the app |
| `npm run dev` | Build with source maps and start the app |
| `npm run lint` | ESLint over `src` and `tests` |
| `npm run typecheck` | TypeScript over the app and the tests |
| `npm test` | Unit tests (Jest) |
| `npm run test:proxy` | Tests of the mitmproxy addons (pytest) |
| `npm run test:e2e` | End-to-end tests: Playwright drives the built app (run `npm run build` first) |
| `npm run build:backend` | Bundle mitmweb with PyInstaller into `proxy/dist/mitmweb`, then run `check:backend` |
| `npm run check:backend` | Start the bundled mitmweb with every addon and fail if one does not load (the bundle has its own Python) |
| `npm run dist` | Build an installer for the current platform |

Please run `npm run lint`, `npm run typecheck`, `npm test` and `npm run test:proxy` before you open a pull request. CI runs the same checks, and the end-to-end tests too.

The end-to-end tests in `tests/e2e` start the app with a fresh user-data folder for each test, next to a small local API that the fixtures start, so they never touch your own data. They need no browser download: Playwright drives the Electron of `node_modules`. The recording, capture and traffic tests also need the traffic inspector (`npm run setup:proxy`) and are skipped without it. On Linux without a display, run them under `xvfb-run -a`. A failed test keeps a trace in `test-results`; open it with `npx playwright show-trace`.

## Layout

```
src/
  main/            Electron main process
    controllers/   IPC handlers, application menu, per-profile networking
    managers/      tabs, views, profiles, settings, the mitmproxy process
    scheduler/     workflow engine, HTTP/WebSocket/gRPC clients, auth (OAuth, Digest, SigV4),
                   script sandbox, importers, reports, storage (encrypted or a workspace folder), CLI
    utils/         encrypted storage, the flowtap:// protocol
  preload/         bridges between pages and the main process
  renderer/        main window (tabs, address bar) and the app's pages
    components/    DOM helpers, icons and controls shared by the pages
    pages/         Profiles, Settings, Capture traffic and Traffic
    scheduler/     the Scheduler page: canvas, inspector, panels, run panel
  shared/          code used by both processes: types, expressions, checks, data sets
proxy/
  addons/          mitmproxy addons: rules and events, app capture (local mode), flow limit, parent watch, background helper (keeps the process out of the macOS Dock)
  tests/           pytest suite for the addons
tests/unit/        Jest suite
tests/e2e/         Playwright tests of the built app
docs/              user documentation
```

## How the pieces talk

- The Scheduler page calls the main process through one IPC channel, `scheduler:invoke`, limited to the methods listed in `SCHEDULER_METHODS` and to the `flowtap://scheduler` page. Run updates come back as `scheduler:event` messages.
- The workflow engine (`src/main/scheduler/engine/`) has no Electron imports. `run.ts` walks the graph, `context.ts` holds what every node shares (the run record, log, templates, scripts, checks and secret masking), and `nodes/` has one runner per node type, registered in `nodes/index.ts`. A new node type does not compile until it has a runner there.
- What a run needs from where it runs is the `RunHost` in `engine/host.ts`: a connection per Session node (an HTTP transport and a cookie jar), the script sandbox, OAuth tokens and, optionally, the traffic inspector.
- In the app, `electron-http.ts` sends requests with Electron's `net` module in the session of the chosen profile, so cookies and proxies are shared with that profile's tabs. Hosts with a client certificate are the exception: Chromium takes client certificates only from the system store, so they go through Node (`node-http.ts`), carrying the session's cookies in and out. WebSocket (`ws-client.ts`, the `ws` package) and gRPC (`grpc-client.ts`, `@grpc/grpc-js`) run in Node too.
- Digest challenges are answered by Flowtap (`node-http.ts`), not through Chromium's `login` event, because Chromium would cache the credentials for the host and send them with later requests.
- Intercept nodes and mocks are written as rules (`addon-rules.ts`) to a JSON file that the `flowtap_rules` addon in mitmweb reloads (`inspector-rules.ts`); the addon reports matches as JSON lines that the engine reads.
- The Capture traffic page (`pages/capture.ts`) calls `capture:invoke`, limited to `CAPTURE_METHODS` and the `flowtap://capture` page (`capture-controller.ts`). `capture/capture-service.ts` writes the apps to capture as a mitmproxy local-mode spec to `capture.json`; the `flowtap_capture` addon applies it to the running mitmweb and reports back in `capture-status.json`, so capturing an app never restarts the inspector.
- Requests of inspected tabs and profiles carry an `x-flowtap-source` header (`network-controller.ts`) that `flowtap_rules` removes and turns into the flow's comment, which mitmweb's `~comment` filter finds. `flowtap_capture` gives requests of captured apps the app's name as their comment, from the process the macOS redirector reports.
- The Traffic page (`pages/traffic.ts`, `flowtap://traffic`) calls `traffic:invoke` (`traffic-controller.ts`). `traffic/traffic-service.ts` follows the running mitmweb through its API, `/flows` once and then the `/updates` WebSocket, turns flows into rows (`traffic/flows.ts`) and reads where each came from out of its comment (`parseSource` in `shared/traffic.ts`). Send again duplicates a flow and replays the copy through mitmweb's API; Save to collection reuses the recorder's request cleanup (`requestFromExchange` in `recording.ts`); HAR export is built in `traffic/flows.ts`.
- Recording uses a `record` rule of the same addon, which reports every matching exchange without taking part in choosing the rule; `recording.ts` turns the exchanges into a workflow and finds the values that one response hands to a later request.
- Scripts run in QuickJS compiled to WebAssembly (`script-sandbox.ts`), a fresh interpreter per script with a time and memory limit and no access to Node.js, files or the network. `script-runtime.ts` is passed into it as source text, so it must not import anything.
- There are two command-line runners over the same core (`cli-core.ts`): `flowtap --run` inside the app (`cli.ts`), with its profiles, inspector and saved data, and `flowtap-cli` (`src/cli/flowtap-cli.ts`), plain Node bundled into one file by `npm run build:cli`, with in-memory cookies and no inspector.

## Code style

- TypeScript in strict mode; no `any` outside the code that reads imported or stored files.
- User-facing text is plain, short English in sentence case.
- Comments explain why something is done, not what the next line does.
- Keep the renderer free of frameworks: the pages use the small helpers in `src/renderer/components`.
