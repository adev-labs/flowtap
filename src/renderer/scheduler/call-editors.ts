import { GrpcNodeData, GrpcServiceInfo, WebSocketNodeData } from '../../shared/scheduler';
import { h, mount } from '../components/dom';
import { select } from '../components/dropdown';
import { button, contextMenu, field, filePicker, input, keyValueEditor, listEditor, numberInput, reportError, segmented, tabs, textarea, toast } from '../components/ui';
import { codeEditor } from './code-editor';
import { bodyEditor, checksEditor, extractEditor } from './editors';
import { openReference } from './reference';
import { Snippet, SNIPPETS } from './script-help';
import { api, store } from './state';
import { headerNames, templates } from './suggest';

/*
 * Editors shared by workflow nodes and collection items: WebSocket and gRPC calls and scripts.
 * They edit data through a Bound, which records each change where the data lives.
 */

/** Data an editor changes, and how: a node of the open workflow, or an item of a collection. */
export interface Bound<T> {
    data: T;
    /** Changes the data; key groups typing in one field into one undo step. */
    change(key: string, mutate: (data: T) => void): void;
    /** Tabs that remember which one was open, per group. */
    tabs(group: string, specs: Parameters<typeof tabs>[0]): HTMLElement;
}

export function scriptEditor(value: string, onChange: (value: string) => void, placeholder: string, kind: Snippet['when'] = 'any'): HTMLElement {
    const editor = codeEditor({ value, language: 'javascript', onChange, placeholder, minLines: 8, names: () => store.scopeNames(), scriptKind: kind });
    const snippets = SNIPPETS.filter(snippet => kind === 'any' || snippet.when === 'any' || snippet.when === kind);
    const groups = [...new Set(snippets.map(snippet => snippet.group))];
    const showSnippets = (event: MouseEvent) => contextMenu(event.currentTarget as HTMLElement, groups.flatMap(group => [
        { heading: group },
        ...snippets.filter(snippet => snippet.group === group).map(snippet => ({ label: snippet.label, onClick: () => editor.insert(snippet.code) }))
    ]));
    return h('div', { class: 'script-editor' },
        h('div', { class: 'script-toolbar' },
            button('Snippets', { icon: 'braces', small: true, variant: 'ghost', title: 'Insert ready-made code', onClick: showSnippets }),
            h('span', { class: 'hint' }, 'Ctrl+Space for suggestions'),
            h('span', { class: 'spacer' }),
            button('Reference', { icon: 'code', small: true, variant: 'ghost', onClick: () => openReference(kind === 'request' ? 'scripts' : 'checks') })),
        editor.el);
}

/** Checks, Variables and Script tabs, as on intercept nodes. */
function resultTabs(bound: Bound<WebSocketNodeData | GrpcNodeData>, scriptPlaceholder: string): HTMLElement {
    const data = bound.data;
    return bound.tabs('results', [
        { id: 'checks', label: 'Checks', badge: data.assertions.filter(a => a.enabled).length, render: () => checksEditor(data.assertions, assertions => bound.change('checks', d => { d.assertions = assertions; })) },
        { id: 'extract', label: 'Variables', badge: data.extract.length, render: () => extractEditor(data.extract, extract => bound.change('extract', d => { d.extract = extract; })) },
        { id: 'script', label: 'Script', badge: data.script.trim() ? 1 : '', render: () => scriptEditor(data.script, script => bound.change('script', d => { d.script = script; }), scriptPlaceholder, 'response') }
    ]);
}

export function websocketFields(bound: Bound<WebSocketNodeData>): Node[] {
    const data = bound.data;
    const waitHost = h('div', { class: 'stack' });
    const renderWait = () => mount(waitHost,
        field('Wait for', segmented([
            { value: 'count', label: 'Messages', title: 'A number of messages from the server' },
            { value: 'match', label: 'A message containing…', title: 'The first message that contains some text' },
            { value: 'close', label: 'The server to close', title: 'The server closing the connection' }
        ], data.waitFor, waitFor => { bound.change('waitFor', d => { d.waitFor = waitFor as WebSocketNodeData['waitFor']; }); renderWait(); })),
        data.waitFor === 'count' ? field('Messages to receive', numberInput(data.count, count => bound.change('count', d => { d.count = Math.max(0, Math.floor(count)); }), { min: 0, max: 1000 }), '0 continues as soon as the messages are sent.') : null,
        data.waitFor === 'match' ? field('Text to look for', input({ value: data.matchText, mono: true, placeholder: '"type":"ready"', suggest: templates, onInput: matchText => bound.change('matchText', d => { d.matchText = matchText; }) })) : null,
        h('div', { class: 'row' },
            field('Timeout (seconds)', numberInput(data.timeoutSec, timeoutSec => bound.change('timeoutSec', d => { d.timeoutSec = timeoutSec; }), { min: 1, max: 3600 })),
            field('On timeout', select([{ value: 'fail', label: 'Fail the step' }, { value: 'continue', label: 'Check what arrived' }], data.onTimeout, onTimeout => bound.change('onTimeout', d => { d.onTimeout = onTimeout as 'fail' | 'continue'; })))));
    renderWait();
    return [
        field('URL', input({ value: data.url, mono: true, placeholder: 'wss://echo.example.com/socket', suggest: templates, onInput: url => bound.change('url', d => { d.url = url; }) })),
        field('Messages to send', listEditor(data.messages, messages => bound.change('messages', d => { d.messages = messages; }), '{"type":"subscribe","channel":"{{channel}}"}'), 'Sent in order once connected. {{templates}} work here.'),
        waitHost,
        bound.tabs('settings', [
            { id: 'headers', label: 'Headers', badge: data.headers.filter(x => x.enabled && x.key).length, render: () => keyValueEditor(data.headers, headers => bound.change('headers', d => { d.headers = headers; }), { keyPlaceholder: 'Header', valuePlaceholder: 'Value', keySuggest: headerNames, valueSuggest: templates }) },
            { id: 'protocols', label: 'Subprotocols', badge: data.protocols.trim() ? 1 : '', render: () => field('Subprotocols', input({ value: data.protocols, mono: true, placeholder: 'graphql-transport-ws, json', onInput: protocols => bound.change('protocols', d => { d.protocols = protocols; }) }), 'Offered in Sec-WebSocket-Protocol, comma-separated.') }
        ]),
        h('p', { class: 'hint' }, 'Checks see the received messages as JSON: messages (all of them, parsed when they are JSON), last, count and closeCode. Status is 101 once connected. The profile’s cookies are sent along.'),
        resultTabs(bound, "ctx.test('got a pong', () => {\n    ctx.expect(ctx.response.body.last.type).toBe('pong');\n});")
    ];
}

/** Services loaded with "Load methods", by source, kept while the page is open. */
const grpcServices = new Map<string, GrpcServiceInfo[]>();
const grpcKey = (data: GrpcNodeData) => JSON.stringify([data.protoSource, data.protoSource === 'file' ? data.protoPath : data.address, data.tls]);

export function grpcFields(bound: Bound<GrpcNodeData>): Node[] {
    const data = bound.data;
    const sourceHost = h('div', { class: 'stack' });
    const methodHost = h('div', { class: 'stack' });
    const messageEditorHost = h('div');
    const renderMessage = () => mount(messageEditorHost, bodyEditor(data.message, 'json', message => bound.change('message', d => { d.message = message; }), '{\n  "name": "{{userName}}"\n}', 6));

    const load = async (quiet = false) => {
        try {
            const services = await api.grpcDescribe({ address: data.address, tls: data.tls, protoSource: data.protoSource, protoPath: data.protoPath, importPaths: data.importPaths });
            grpcServices.set(grpcKey(data), services);
            // A single service or method needs no choosing.
            if (!data.service || !services.some(s => s.name === data.service)) {
                if (services.length === 1) bound.change('service', d => { d.service = services[0].name; d.method = services[0].methods[0]?.name || ''; });
            }
            renderMethod();
            if (!quiet) toast(`${services.reduce((n, s) => n + s.methods.length, 0)} methods in ${services.length} service${services.length === 1 ? '' : 's'}`, 'success');
        } catch (err) {
            if (!quiet) reportError(err);
        }
    };

    const renderSource = () => mount(sourceHost,
        h('div', { class: 'row' },
            field('Address', input({ value: data.address, mono: true, placeholder: 'localhost:50051', suggest: templates, onInput: address => bound.change('address', d => { d.address = address; }) })),
            field('Connection', select([{ value: 'plain', label: 'Plaintext' }, { value: 'tls', label: 'TLS' }], data.tls ? 'tls' : 'plain', tls => { bound.change('tls', d => { d.tls = tls === 'tls'; }); }))),
        field('Service definitions', segmented([
            { value: 'reflection', label: 'Server reflection', title: 'Ask the server which services it offers' },
            { value: 'file', label: '.proto file', title: 'Read the services from a .proto file' }
        ], data.protoSource, protoSource => { bound.change('protoSource', d => { d.protoSource = protoSource as GrpcNodeData['protoSource']; }); renderSource(); renderMethod(); })),
        data.protoSource === 'file' ? h('div', { class: 'stack' },
            field('.proto file', filePicker({
                value: data.protoPath,
                placeholder: '~/project/proto/service.proto',
                choose: () => api.chooseFile('Choose a .proto file'),
                onChange: protoPath => bound.change('protoPath', d => { d.protoPath = protoPath; }),
                onChosen: () => load()
            })),
            field('Import folders', textarea({ value: data.importPaths, rows: 2, mono: true, placeholder: 'One folder per line; the file’s own folder is always searched', onInput: importPaths => bound.change('importPaths', d => { d.importPaths = importPaths; }) }))) : null);

    const renderMethod = () => {
        const services = grpcServices.get(grpcKey(data));
        const service = services?.find(s => s.name === data.service);
        const method = service?.methods.find(m => m.name === data.method);
        const kind = method ? (method.requestStream && method.responseStream ? 'Bidirectional streaming' : method.requestStream ? 'Client streaming' : method.responseStream ? 'Server streaming' : 'Unary') : '';
        const serviceOptions = services ? services.map(s => ({ value: s.name, label: s.name })) : data.service ? [{ value: data.service, label: data.service }] : [];
        const methodOptions = service ? service.methods.map(m => ({ value: m.name, label: m.name, description: `${m.requestType} → ${m.responseType}` })) : data.method ? [{ value: data.method, label: data.method }] : [];
        mount(methodHost,
            h('div', { class: 'row align-end' },
                field('Service', serviceOptions.length
                    ? select(serviceOptions, data.service, name => { bound.change('service', d => { d.service = name; d.method = services?.find(s => s.name === name)?.methods[0]?.name || ''; }); renderMethod(); })
                    : h('p', { class: 'hint' }, 'Load the methods first.')),
                field('Method', methodOptions.length
                    ? select(methodOptions, data.method, name => { bound.change('method', d => { d.method = name; }); renderMethod(); })
                    : h('span')),
                button(services ? 'Reload' : 'Load methods', { small: true, icon: 'reload', onClick: () => load() })),
            method ? h('div', { class: 'grpc-method-info' },
                h('span', { class: 'pill' }, kind),
                h('span', { class: 'hint mono' }, `${method.requestType} → ${method.responseType}`),
                h('span', { class: 'spacer' }),
                button('Use example message', { small: true, variant: 'ghost', onClick: () => {
                    const example = method.requestStream ? `[\n${method.example.replace(/^/gm, '  ')}\n]` : method.example;
                    bound.change('message', d => { d.message = example; });
                    renderMessage();
                } })) : null,
            method?.requestStream ? h('p', { class: 'hint' }, 'A JSON array sends one message per element; the stream then closes.') : null);
    };

    renderSource();
    renderMethod();
    renderMessage();
    // Methods of a configured node are fetched in the background, so the selects show every choice.
    if (data.service && !grpcServices.has(grpcKey(data)) && (data.protoSource === 'file' ? data.protoPath : data.address)) load(true);
    return [
        sourceHost,
        methodHost,
        field('Message', messageEditorHost),
        bound.tabs('settings', [
            { id: 'metadata', label: 'Metadata', badge: data.metadata.filter(x => x.enabled && x.key).length, render: () => keyValueEditor(data.metadata, metadata => bound.change('metadata', d => { d.metadata = metadata; }), { keyPlaceholder: 'Key', valuePlaceholder: 'Value', valueSuggest: templates }) },
            { id: 'settings', label: 'Settings', render: () => field('Deadline (seconds)', numberInput(data.timeoutSec, timeoutSec => bound.change('timeoutSec', d => { d.timeoutSec = timeoutSec; }), { min: 1, max: 3600 })) }
        ]),
        h('p', { class: 'hint' }, 'Status is the gRPC status code: 0 is OK. Checks read the response as JSON; a streaming response is an array. Response metadata and trailers are headers. TLS uses the client certificate set for the host.'),
        resultTabs(bound, "ctx.test('greets the user', () => {\n    ctx.expect(ctx.response.body.message).toContain('Hello');\n});")
    ];
}

