# Third-party notices

Flowtap is built on and ships with the following open-source software. Their licenses apply to those parts.

## In the app

| Component | License | Used for |
| --- | --- | --- |
| [Electron](https://www.electronjs.org) and Chromium | MIT; Chromium under BSD-style licenses | Application shell and browser engine. Installers include `LICENSE.electron.txt` and `LICENSES.chromium.html`. |
| [CodeMirror 6](https://codemirror.net) and Lezer | MIT | Code and body editors in the Scheduler |
| [graphql-js](https://github.com/graphql/graphql-js), [cm6-graphql and graphql-language-service](https://github.com/graphql/graphiql), debounce-promise, vscode-languageserver-types | MIT | GraphQL schema loading, completion and checks in the query editor |
| [yaml](https://eemeli.org/yaml/) | ISC | Reading OpenAPI and Swagger files in YAML |
| [ws](https://github.com/websockets/ws) | MIT | WebSocket nodes |
| [@grpc/grpc-js](https://github.com/grpc/grpc-node) and [@grpc/proto-loader](https://github.com/grpc/grpc-node) | Apache-2.0 | gRPC nodes and server reflection |
| [protobuf.js](https://github.com/protobufjs/protobuf.js) and its `@protobufjs/*` modules | BSD-3-Clause | Reading `.proto` files and reflection descriptors |
| [long](https://github.com/dcodeIO/long.js) | Apache-2.0 | 64-bit integers in protobuf messages |
| [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten) (`quickjs-emscripten-core`, `@jitl/quickjs-singlefile-cjs-release-sync`), a WebAssembly build of [QuickJS](https://bellard.org/quickjs/) | MIT | The sandbox scripts run in |
| @js-sdsl/ordered-map, lodash.camelcase, yargs and its dependencies | MIT or ISC | Dependencies of the gRPC packages |

Each package's own license file ships with it inside the app (`resources/app.asar`, under `node_modules`).

The command-line runner `flowtap-cli.js` bundles the packages above that the workflow engine uses (ws, the gRPC and protobuf packages and quickjs-emscripten), with their license texts at the end of the file.

## In the traffic inspector

The inspector is [mitmproxy](https://mitmproxy.org) 12, bundled with PyInstaller together with a Python runtime and mitmproxy's dependencies.

mitmproxy is released under the MIT License:

```
Copyright (c) 2013, Aldo Cortesi. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

The bundle includes the Python runtime (Python Software Foundation License), OpenSSL (Apache License 2.0) and Python packages under MIT, BSD, Apache 2.0, MPL 2.0, PSF and LGPL licenses. `npm run build:backend` writes the full list with every license text to `THIRD_PARTY_LICENSES.txt` next to the bundled `mitmweb`, and installers ship it. The sources of all these packages are available from [PyPI](https://pypi.org).
