import { OPERATOR_LABELS, VALUELESS_OPERATORS } from '../../shared/checks';
import {
    Assertion,
    AssertionOperator,
    AssertionSource,
    BodyMode,
    Extraction,
    ExtractionSource,
    HTTP_METHODS,
    HttpMethod,
    HttpRequestSpec,
    InterceptAction,
    InterceptBehavior,
    JsonSetOperation,
    KeyValue,
    MessageChanges,
    MultipartField,
    OAuth2Auth,
    OAuthStatus,
    RequestAuth,
    StreamWait
} from '../../shared/scheduler';
import { newAssertion, newAuth, newExtraction } from '../../shared/scheduler-defaults';
import { buildClientSchema, getIntrospectionQuery, GraphQLSchema, IntrospectionQuery } from 'graphql';
import { updateSchema } from 'cm6-graphql';
import { codeEditor, EditorLanguage, formatJson } from './code-editor';
import { h, mount } from '../components/dom';
import { icon } from '../components/icons';
import { ACTION_LABELS } from './nodes';
import { api, store } from './state';
import { headerNames, templates } from './suggest';
import { button, checkbox, field, iconButton, input, keyValueEditor, listEditor, numberInput, reportError, segmented, tabs, toast, toggle } from '../components/ui';
import { select } from '../components/dropdown';

const names = () => store.scopeNames();

/** A code editor with a "Format" action for JSON. */
export function bodyEditor(value: string, language: EditorLanguage, onChange: (value: string) => void, placeholder = '', minLines = 8): HTMLElement {
    const editor = codeEditor({ value, language, onChange, placeholder, minLines, names });
    if (language !== 'json') return editor.el;
    const format = button('Format', {
        small: true,
        variant: 'ghost',
        onClick: () => {
            const formatted = formatJson(editor.view.state.doc.toString());
            if (formatted === null) toast('The body is not valid JSON', 'error');
            else editor.setValue(formatted);
        }
    });
    return h('div', { class: 'body-editor' }, h('div', { class: 'body-editor-tools' }, format), editor.el);
}

// ── Requests ─────────────────────────────────────────────────────────────────

function splitQuery(spec: HttpRequestSpec): boolean {
    const index = spec.url.indexOf('?');
    if (index === -1 || spec.url.includes('{{') && spec.url.indexOf('{{') < index && spec.url.indexOf('}}') > index) return false;
    const query = new URLSearchParams(spec.url.slice(index + 1));
    spec.url = spec.url.slice(0, index);
    for (const [key, value] of query) spec.query.push({ key, value, enabled: true });
    return true;
}

const AUTH_TYPES: { value: RequestAuth['type']; label: string; description?: string }[] = [
    { value: 'none', label: 'No auth' },
    { value: 'bearer', label: 'Bearer token' },
    { value: 'basic', label: 'Basic auth' },
    { value: 'digest', label: 'Digest auth', description: 'Answers the server’s Digest challenge' },
    { value: 'apiKey', label: 'API key' },
    { value: 'oauth2', label: 'OAuth 2.0', description: 'Client credentials or browser sign-in' },
    { value: 'awsv4', label: 'AWS Signature', description: 'Signature Version 4' }
];

function formatExpiry(expiresAt: number): string {
    const minutes = Math.round((expiresAt - Date.now()) / 60_000);
    if (minutes < 1) return 'less than a minute';
    if (minutes < 120) return `${minutes} min`;
    return new Date(expiresAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}

/** The token Flowtap holds for an OAuth setting, with the buttons that get or drop it. */
function oauthTokenRow(current: () => OAuth2Auth): HTMLElement {
    const root = h('div', { class: 'oauth-token' });
    let busy = false;
    const run = async (action: () => Promise<OAuthStatus>, done?: string) => {
        if (busy) return;
        busy = true;
        show(null, true);
        try {
            const status = await action();
            show(status);
            if (done) toast(done, 'success');
        } catch (err) {
            reportError(err);
            refresh();
        } finally {
            busy = false;
        }
    };
    const show = (status: OAuthStatus | null, pending = false) => {
        const auth = current();
        const signIn = auth.grant === 'authorization_code';
        const text = pending
            ? (signIn ? 'Waiting for the sign-in window…' : 'Getting a token…')
            : !status ? ''
                : status.hasToken ? `Token valid for ${formatExpiry(status.expiresAt!)}${status.refreshable ? '; it renews by itself' : ''}.`
                    : status.refreshable ? 'The token expired; it renews by itself on the next request.'
                        : signIn ? 'Not signed in. Sign in now, or the first run opens the sign-in window.'
                            : 'No token yet; it is fetched on the first request.';
        mount(root,
            h('span', { class: ['status-dot', status?.hasToken && 'on'] }),
            h('span', { class: 'oauth-token-text' }, text),
            h('span', { class: 'spacer' }),
            status && (status.hasToken || status.refreshable)
                ? button('Forget', { small: true, variant: 'ghost', title: 'Drop the token; the next request gets a new one', onClick: () => run(() => api.oauthForget(current(), store.activeEnvironmentId)) })
                : null,
            button(signIn ? (status?.hasToken || status?.refreshable ? 'Sign in again' : 'Sign in') : 'Get token', {
                small: true,
                icon: signIn ? 'external' : 'reload',
                variant: status?.hasToken ? undefined : 'primary',
                onClick: () => run(() => api.oauthRenew(current(), store.activeEnvironmentId), signIn ? 'Signed in' : 'Got a new token')
            }));
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => api.oauthStatus(current(), store.activeEnvironmentId).then(status => { if (!busy) show(status); }).catch(() => undefined), 300);
    };
    root.addEventListener('oauth-changed', refresh);
    refresh();
    return root;
}

function authEditor(auth: RequestAuth, onChange: (auth: RequestAuth) => void): HTMLElement {
    const root = h('div', { class: 'stack' });
    const render = (current: RequestAuth) => {
        const kind = select(AUTH_TYPES, current.type, type => {
            const next = newAuth(type as RequestAuth['type']);
            onChange(next);
            render(next);
        });
        const fields: Node[] = [];
        // Text fields edit a copy of the auth and report every change.
        const text = <A extends RequestAuth>(auth: A, label: string, key: keyof A & string, options: { placeholder?: string; secret?: boolean; after?: () => void } = {}) =>
            field(label, input({
                value: String(auth[key] ?? ''), mono: true, placeholder: options.placeholder, type: options.secret ? 'password' : undefined, suggest: templates,
                onInput: value => { (auth as Record<string, unknown>)[key] = value; onChange({ ...auth }); options.after?.(); }
            }));
        if (current.type === 'bearer') {
            const auth = { ...current };
            fields.push(text(auth, 'Token', 'token', { placeholder: '{{token}}' }));
        } else if (current.type === 'basic' || current.type === 'digest') {
            const auth = { ...current };
            fields.push(h('div', { class: 'row' }, text(auth, 'Username', 'username'), text(auth, 'Password', 'password', { secret: true })));
            if (current.type === 'digest') fields.push(h('p', { class: 'hint' }, 'The request goes out without credentials; when the server answers 401 with a Digest challenge, Flowtap answers it and sends the request again.'));
        } else if (current.type === 'apiKey') {
            const auth = { ...current };
            fields.push(h('div', { class: 'row' },
                text(auth, 'Name', 'name'),
                text(auth, 'Value', 'value', { placeholder: '{{apiKey}}' }),
                field('Send in', select([{ value: 'header', label: 'Header' }, { value: 'query', label: 'Query' }], auth.in, where => { auth.in = where as 'header' | 'query'; onChange({ ...auth }); }))));
        } else if (current.type === 'awsv4') {
            const auth = { ...current };
            fields.push(
                h('div', { class: 'row' }, text(auth, 'Access key ID', 'accessKeyId', { placeholder: '{{awsAccessKeyId}}' }), text(auth, 'Secret access key', 'secretAccessKey', { placeholder: '{{awsSecretAccessKey}}', secret: true })),
                h('div', { class: 'row' }, text(auth, 'Region', 'region', { placeholder: 'us-east-1' }), text(auth, 'Service', 'service', { placeholder: 'execute-api, s3, lambda…' })),
                text(auth, 'Session token', 'sessionToken', { placeholder: 'Only for temporary credentials', secret: true }),
                h('p', { class: 'hint' }, 'Flowtap signs the final request, after the pre-request script, and adds the X-Amz-Date and Authorization headers.'));
        } else if (current.type === 'oauth2') {
            const auth = { ...current };
            const signIn = auth.grant === 'authorization_code';
            const tokenRow = oauthTokenRow(() => auth);
            const changed = () => tokenRow.dispatchEvent(new Event('oauth-changed'));
            const oauthText = (label: string, key: keyof OAuth2Auth & string, placeholder: string, secret = false) => text(auth, label, key, { placeholder, secret, after: changed });
            fields.push(field('Grant', segmented([
                { value: 'client_credentials', label: 'Client credentials', title: 'Machine-to-machine: no user signs in' },
                { value: 'authorization_code', label: 'Authorization code', title: 'A user signs in once in a browser window' }
            ], auth.grant, grant => { const next = { ...auth, grant: grant as OAuth2Auth['grant'] }; onChange(next); render(next); })));
            if (signIn) {
                fields.push(
                    h('p', { class: 'hint' }, 'You sign in once in a Flowtap window; the access token is then sent as a Bearer token and renewed with the refresh token, so runs do not ask again.'),
                    oauthText('Authorization URL', 'authUrl', 'https://auth.example.com/authorize'),
                    oauthText('Token URL', 'tokenUrl', 'https://auth.example.com/oauth/token'),
                    h('div', { class: 'row' }, oauthText('Client ID', 'clientId', '{{clientId}}'), oauthText('Client secret', 'clientSecret', 'Empty for public clients', true)),
                    h('div', { class: 'row' }, oauthText('Scope', 'scope', 'openid profile'), oauthText('Redirect URI', 'redirectUri', 'http://localhost:8765/callback')),
                    h('div', { class: 'row' },
                        field('PKCE', toggle(auth.usePkce, on => { auth.usePkce = on; onChange({ ...auth }); }, 'Send a code challenge (S256)')),
                        field('Send credentials', select([
                            { value: 'header', label: 'Basic auth header' },
                            { value: 'body', label: 'In the request body' }
                        ], auth.credentialsInHeader ? 'header' : 'body', where => { auth.credentialsInHeader = where === 'header'; onChange({ ...auth }); }))),
                    h('p', { class: 'hint' }, 'Register the redirect URI with the provider exactly as written here. Nothing needs to run at that address: Flowtap reads the code from the redirect.'));
            } else {
                fields.push(
                    h('p', { class: 'hint' }, 'The access token is fetched before the request, sent as a Bearer token, and reused until it expires.'),
                    oauthText('Token URL', 'tokenUrl', 'https://auth.example.com/oauth/token'),
                    h('div', { class: 'row' }, oauthText('Client ID', 'clientId', '{{clientId}}'), oauthText('Client secret', 'clientSecret', '{{clientSecret}}', true)),
                    h('div', { class: 'row' },
                        oauthText('Scope', 'scope', 'Optional, space-separated'),
                        field('Send credentials', select([
                            { value: 'header', label: 'Basic auth header' },
                            { value: 'body', label: 'In the request body' }
                        ], auth.credentialsInHeader ? 'header' : 'body', where => { auth.credentialsInHeader = where === 'header'; onChange({ ...auth }); changed(); }))));
            }
            fields.push(tokenRow);
        }
        mount(root, field('Type', kind), ...fields, current.type !== 'none' ? h('p', { class: 'hint' }, 'Use {{variables}} from an environment to keep credentials out of the workflow.') : null);
    };
    render(auth);
    return root;
}

function multipartEditor(fields: MultipartField[], onChange: (fields: MultipartField[]) => void): HTMLElement {
    const root = h('div', { class: 'kv-table multipart-table' });
    const rows: MultipartField[] = fields.map(field => ({ ...field }));
    const emit = () => onChange(rows.filter(row => row.key.trim() || row.value.trim()).map(row => ({ ...row })));

    const render = () => {
        const all: MultipartField[] = [...rows, { key: '', value: '', enabled: true, kind: 'text' }];
        mount(root, ...all.map((row, index) => {
            const isNew = index === rows.length;
            // The empty last row becomes a real one on its first change.
            const change = (mutate: (row: MultipartField) => void, refocus?: number) => {
                mutate(row);
                if (!isNew) return emit();
                rows.push(row);
                emit();
                render();
                if (refocus === undefined) return;
                const target = root.querySelectorAll('.kv-row')[index]?.querySelectorAll<HTMLInputElement>('input.input')[refocus];
                target?.focus();
                target?.setSelectionRange(target.value.length, target.value.length);
            };
            const valueInput = input({
                value: row.value, mono: true, suggest: templates,
                placeholder: row.kind === 'file' ? 'Path of the file' : 'Value',
                onInput: value => change(r => { r.value = value; }, 1)
            });
            const value = row.kind === 'file'
                ? h('div', { class: 'file-pick' }, valueInput, button('Choose…', {
                    small: true, onClick: async () => {
                        const chosen = await api.chooseFile().catch(() => null);
                        if (!chosen) return;
                        change(r => {
                            r.value = chosen;
                            if (!r.key) r.key = 'file';
                        });
                        if (!isNew) render();
                    }
                }))
                : valueInput;
            return h('div', { class: ['kv-row', isNew && 'kv-row-new', !row.enabled && 'kv-row-disabled'] },
                isNew ? h('span', { class: 'kv-check-placeholder' }) : checkbox(row.enabled, enabled => { row.enabled = enabled; emit(); render(); }, 'Enabled'),
                input({ value: row.key, placeholder: 'Field', mono: true, onInput: key => change(r => { r.key = key; }, 0) }),
                select([{ value: 'text', label: 'Text' }, { value: 'file', label: 'File' }], row.kind, kind => {
                    change(r => { r.kind = kind as MultipartField['kind']; });
                    if (!isNew) render();
                }, 'kind-select'),
                value,
                isNew ? h('span', { class: 'kv-action-placeholder' }) : iconButton('x', 'Remove', () => { rows.splice(index, 1); emit(); render(); }));
        }));
    };
    render();
    return root;
}

/** Schemas loaded by introspection, by endpoint URL, so reopening a request keeps its completions. */
const graphqlSchemas = new Map<string, GraphQLSchema>();

function countTypes(schema: GraphQLSchema): number {
    return Object.keys(schema.getTypeMap()).filter(name => !name.startsWith('__')).length;
}

/** Asks the endpoint for its schema with the request's own URL, headers and auth. */
async function introspect(spec: HttpRequestSpec, sendAs: SendAs): Promise<GraphQLSchema> {
    const request: HttpRequestSpec = { ...JSON.parse(JSON.stringify(spec)), method: 'POST' };
    request.body = { ...request.body, mode: 'graphql', graphql: { query: getIntrospectionQuery(), variables: '' } };
    const result = await api.sendRequest({ request, assertions: [], environmentId: store.activeEnvironmentId, ...sendAs });
    const response = result.exchange.response;
    if (!response) throw new Error(result.error || 'No response');
    let json: { data?: IntrospectionQuery; errors?: { message?: string }[] };
    try {
        json = JSON.parse(response.body);
    } catch {
        throw new Error(`The endpoint did not answer with JSON (status ${response.status})`);
    }
    if (!json?.data?.__schema) {
        throw new Error(json?.errors?.[0]?.message ? `The endpoint refused introspection: ${json.errors[0].message}` : `No schema in the response (status ${response.status})`);
    }
    return buildClientSchema(json.data);
}

function graphqlEditor(spec: HttpRequestSpec, onChange: () => void, sendAs: () => SendAs): HTMLElement {
    const body = spec.body;
    const query = codeEditor({
        value: body.graphql.query,
        language: 'graphql',
        onChange: text => { body.graphql.query = text; onChange(); },
        placeholder: 'query User($id: ID!) {\n  user(id: $id) { id name }\n}',
        minLines: 8,
        names
    });
    const status = h('span', { class: 'hint graphql-status' });
    const apply = (schema: GraphQLSchema) => {
        updateSchema(query.view, schema);
        status.textContent = `Schema with ${countTypes(schema)} types: Ctrl+Space lists fields, and the query is checked as you type.`;
    };
    const load: HTMLButtonElement = button('Load schema', {
        small: true,
        variant: 'ghost',
        icon: 'reload',
        title: 'Ask the endpoint for its schema (introspection), using this request\'s URL, headers and auth',
        onClick: async () => {
            load.disabled = true;
            status.textContent = 'Loading the schema…';
            try {
                const schema = await introspect(spec, sendAs());
                graphqlSchemas.set(spec.url, schema);
                apply(schema);
            } catch (err) {
                status.textContent = '';
                reportError(err);
            } finally {
                load.disabled = false;
            }
        }
    });
    const cached = graphqlSchemas.get(spec.url);
    if (cached) apply(cached);
    else status.textContent = 'Load the schema for completions and checks.';
    return h('div', { class: 'stack' },
        h('div', { class: 'graphql-tools' }, load, status),
        field('Query', query.el),
        field('Variables', bodyEditor(body.graphql.variables, 'json', variables => { body.graphql.variables = variables; onChange(); }, '{\n  "id": "{{userId}}"\n}', 4)),
        h('p', { class: 'hint' }, 'Sent as a JSON POST body: {"query": …, "variables": …}.'));
}

export interface RequestEditorOptions {
    /** Controls next to the URL, such as a Send button. */
    actions?: Node;
    /** More fields for the Settings tab, such as a node's timeout and retries. */
    settings?: () => Node[];
    /** Who sends side requests such as GraphQL introspection; the default profile otherwise. */
    sendAs?: () => SendAs;
}

/** A profile, or one tab of it with its own cookies. */
export interface SendAs {
    profileId: string;
    tabId?: string;
}

/** Reading the response as server-sent events, and when to stop listening. */
function eventStreamSettings(current: HttpRequestSpec, emit: () => void): HTMLElement {
    const host = h('div', { class: 'stack' });
    const stream = current.stream;
    const render = () => mount(host,
        toggle(stream.enabled, enabled => { stream.enabled = enabled; emit(); render(); }, 'Read the response as an event stream (SSE)'),
        stream.enabled ? field('Stop listening after', segmented<StreamWait>([
            { value: 'count', label: 'Events', title: 'A number of events' },
            { value: 'match', label: 'An event containing…', title: 'The first event whose data contains some text' },
            { value: 'close', label: 'The stream ends', title: 'The server ending the response' }
        ], stream.waitFor, waitFor => { stream.waitFor = waitFor; emit(); render(); })) : null,
        stream.enabled && stream.waitFor === 'count' ? field('Events to receive', numberInput(stream.count, count => { stream.count = Math.max(1, Math.floor(count)); emit(); }, { min: 1, max: 10000 })) : null,
        stream.enabled && stream.waitFor === 'match' ? field('Text to look for', input({ value: stream.matchText, mono: true, placeholder: '[DONE]', suggest: templates, onInput: matchText => { stream.matchText = matchText; emit(); } })) : null,
        stream.enabled ? h('p', { class: 'hint' }, 'The request then listens until this happens or its timeout passes. Checks read { events: [{ event, data, id }], last, count }, with JSON data parsed, and an "Event stream" check fails when the stream ends too early.') : null);
    render();
    return host;
}

/** Method, URL and the request's params, headers, body, auth and settings. */
export function requestEditor(spec: HttpRequestSpec, onChange: (spec: HttpRequestSpec) => void, options: RequestEditorOptions = {}): HTMLElement {
    const actions = options.actions;
    const current: HttpRequestSpec = JSON.parse(JSON.stringify(spec));
    const emit = () => onChange(JSON.parse(JSON.stringify(current)));
    let activeTab = current.body.mode !== 'none' ? 'body' : 'params';

    const methodSelect = select(HTTP_METHODS.map(m => ({ value: m, label: m })), current.method, method => {
        current.method = method as HttpMethod;
        methodSelect.dataset.method = method.toLowerCase();
        emit();
    }, 'method-select');
    methodSelect.dataset.method = current.method.toLowerCase();

    const urlInput = input({ value: current.url, mono: true, placeholder: 'https://api.example.com/users/{{userId}}', class: 'url-input', suggest: templates, onInput: url => { current.url = url; emit(); } });
    const tabsHost = h('div');
    urlInput.addEventListener('change', () => {
        if (splitQuery(current)) {
            urlInput.value = current.url;
            emit();
            renderTabs();
        }
    });

    const bodySection = () => {
        const host = h('div');
        const renderBody = () => {
            const mode = segmented<BodyMode>([
                { value: 'none', label: 'None' },
                { value: 'json', label: 'JSON' },
                { value: 'text', label: 'Text' },
                { value: 'form', label: 'Form', title: 'application/x-www-form-urlencoded' },
                { value: 'multipart', label: 'Multipart', title: 'multipart/form-data, with files' },
                { value: 'graphql', label: 'GraphQL' }
            ], current.body.mode, value => {
                current.body.mode = value;
                emit();
                renderBody();
            });
            let content: Node | null = null;
            if (current.body.mode === 'json' || current.body.mode === 'text') {
                content = bodyEditor(current.body.text, current.body.mode === 'json' ? 'json' : 'text', text => { current.body.text = text; emit(); },
                    current.body.mode === 'json' ? '{\n  "name": "{{name}}"\n}' : '');
            } else if (current.body.mode === 'form') {
                content = keyValueEditor(current.body.form, form => { current.body.form = form; emit(); }, { keyPlaceholder: 'Field', valuePlaceholder: 'Value', valueSuggest: templates });
            } else if (current.body.mode === 'multipart') {
                content = multipartEditor(current.body.multipart, multipart => { current.body.multipart = multipart; emit(); });
            } else if (current.body.mode === 'graphql') {
                content = graphqlEditor(current, emit, options.sendAs || (() => ({ profileId: 'default' })));
            }
            mount(host, mode, content);
        };
        renderBody();
        return host;
    };

    const renderTabs = () => mount(tabsHost, tabs([
        { id: 'params', label: 'Params', badge: current.query.filter(q => q.enabled).length, render: () => keyValueEditor(current.query, query => { current.query = query; emit(); }, { keyPlaceholder: 'Parameter', valueSuggest: templates }) },
        { id: 'headers', label: 'Headers', badge: current.headers.filter(q => q.enabled).length, render: () => keyValueEditor(current.headers, headers => { current.headers = headers; emit(); }, { keyPlaceholder: 'Header', keySuggest: headerNames, valueSuggest: templates }) },
        { id: 'body', label: 'Body', badge: current.body.mode === 'none' ? '' : current.body.mode.toUpperCase(), render: bodySection },
        { id: 'auth', label: 'Auth', badge: current.auth.type === 'none' ? '' : '•', render: () => authEditor(current.auth, auth => { current.auth = auth; emit(); }) },
        {
            id: 'settings', label: 'Settings', render: () => h('div', { class: 'stack' },
                toggle(current.followRedirects, follow => { current.followRedirects = follow; emit(); }, 'Follow redirects'),
                h('p', { class: 'hint' }, 'When off, a 3xx response is the result, so checks can read its status and Location header.'),
                eventStreamSettings(current, emit),
                ...(options.settings?.() || []))
        }
    ], activeTab, id => { activeTab = id; }));
    renderTabs();

    return h('div', { class: 'request-editor' }, h('div', { class: 'request-line' }, methodSelect, urlInput, actions || null), tabsHost);
}

// ── Checks and extraction ────────────────────────────────────────────────────

const SOURCE_OPTIONS: { value: AssertionSource; label: string }[] = [
    { value: 'status', label: 'Status' },
    { value: 'jsonPath', label: 'JSON path' },
    { value: 'header', label: 'Header' },
    { value: 'body', label: 'Body text' },
    { value: 'duration', label: 'Time (ms)' }
];

const OPERATOR_OPTIONS = (Object.keys(OPERATOR_LABELS) as AssertionOperator[]).map(value => ({ value, label: OPERATOR_LABELS[value] }));

export function checksEditor(assertions: Assertion[], onChange: (assertions: Assertion[]) => void): HTMLElement {
    const root = h('div', { class: 'checks' });
    let items = assertions.map(a => ({ ...a }));
    // Schemas are long, so their editors open on request; a new schema check starts open.
    const openSchemas = new Set<string>();
    const toggleSchema = (id: string) => { if (!openSchemas.delete(id)) openSchemas.add(id); };
    const emit = () => onChange(items.map(a => ({ ...a })));
    const render = () => {
        const rows = items.map((assertion, index) => {
            const update = (patch: Partial<Assertion>, rerender = false) => {
                items[index] = { ...items[index], ...patch };
                emit();
                if (rerender) render();
            };
            const needsProperty = assertion.source === 'header' || assertion.source === 'jsonPath';
            const isSchema = assertion.operator === 'matchesSchema';
            const needsValue = !VALUELESS_OPERATORS.includes(assertion.operator) && !isSchema;
            const row = h('div', { class: ['check-row', !assertion.enabled && 'disabled'] },
                checkbox(assertion.enabled, enabled => update({ enabled }, true), 'Enabled'),
                select(SOURCE_OPTIONS, assertion.source, source => update({ source, property: source === 'jsonPath' ? '$.' : '' }, true)),
                needsProperty
                    ? input({ value: assertion.property, mono: true, placeholder: assertion.source === 'header' ? 'Content-Type' : '$.data.id', onInput: property => update({ property }) })
                    : h('span', { class: 'check-spacer' }),
                select(OPERATOR_OPTIONS, assertion.operator, operator => {
                    if (operator === 'matchesSchema') {
                        openSchemas.add(assertion.id);
                        const source = assertion.source === 'jsonPath' ? 'jsonPath' : 'body';
                        const expected = /^\s*[{]/.test(assertion.expected) ? assertion.expected : '{\n  "type": "object"\n}';
                        return update({ operator, source, property: source === 'body' ? '' : assertion.property, expected }, true);
                    }
                    update({ operator }, true);
                }),
                needsValue
                    ? input({ value: assertion.expected, mono: true, placeholder: assertion.operator === 'isType' ? 'string, number, array…' : 'Expected', suggest: assertion.operator === 'isType' ? undefined : templates, onInput: expected => update({ expected }) })
                    : isSchema
                        ? button('Schema', { small: true, variant: openSchemas.has(assertion.id) ? 'default' : 'ghost', icon: 'braces', title: openSchemas.has(assertion.id) ? 'Hide the schema' : 'Show and edit the schema', onClick: () => { toggleSchema(assertion.id); render(); } })
                        : h('span', { class: 'check-spacer' }),
                iconButton('x', 'Remove check', () => { items = items.filter((_, i) => i !== index); emit(); render(); })
            );
            if (!isSchema || !openSchemas.has(assertion.id)) return row;
            return h('div', { class: 'check-group' }, row,
                h('div', { class: 'check-schema' },
                    bodyEditor(assertion.expected, 'json', expected => update({ expected }), '{ "type": "object", "required": ["id"] }', 6),
                    h('p', { class: 'hint' }, 'A JSON Schema. Importing an OpenAPI or Swagger document adds this check with the schema of the success response.')));
        });
        mount(root,
            ...(rows.length ? rows : [h('p', { class: 'hint' }, 'No checks yet. Checks turn a step red when the response is not what you expect.')]),
            h('div', { class: 'row-actions' },
                button('Add check', { icon: 'plus', small: true, onClick: () => { items.push(newAssertion()); emit(); render(); } }),
                button('Status 2xx', { small: true, variant: 'ghost', onClick: () => { items.push(newAssertion({ operator: 'lessThan', expected: '300' })); emit(); render(); } }),
                button('Under 1 s', { small: true, variant: 'ghost', onClick: () => { items.push(newAssertion({ source: 'duration', operator: 'lessThan', expected: '1000' })); emit(); render(); } })
            )
        );
    };
    render();
    return root;
}

const EXTRACTION_SOURCES: { value: ExtractionSource; label: string }[] = [
    { value: 'jsonPath', label: 'JSON path' },
    { value: 'header', label: 'Header' },
    { value: 'status', label: 'Status' },
    { value: 'body', label: 'Body text' }
];

export function extractEditor(extractions: Extraction[], onChange: (extractions: Extraction[]) => void): HTMLElement {
    const root = h('div', { class: 'checks' });
    let items = extractions.map(e => ({ ...e }));
    const emit = () => onChange(items.map(e => ({ ...e })));
    const render = () => {
        const rows = items.map((extraction, index) => {
            const update = (patch: Partial<Extraction>, rerender = false) => {
                items[index] = { ...items[index], ...patch };
                emit();
                if (rerender) render();
            };
            const needsProperty = extraction.source === 'header' || extraction.source === 'jsonPath';
            return h('div', { class: ['extract-row', !extraction.enabled && 'disabled'] },
                checkbox(extraction.enabled, enabled => update({ enabled }, true), 'Enabled'),
                input({ value: extraction.variable, mono: true, placeholder: 'variable', onInput: variable => update({ variable: variable.replace(/[^\w$]/g, '_') }) }),
                h('span', { class: 'extract-arrow' }, '←'),
                select(EXTRACTION_SOURCES, extraction.source, source => update({ source, property: source === 'jsonPath' ? '$.' : '' }, true)),
                needsProperty
                    ? input({ value: extraction.property, mono: true, placeholder: extraction.source === 'header' ? 'Set-Cookie' : '$.data.token', onInput: property => update({ property }) })
                    : h('span', { class: 'check-spacer' }),
                iconButton('x', 'Remove', () => { items = items.filter((_, i) => i !== index); emit(); render(); })
            );
        });
        mount(root,
            ...(rows.length ? rows : [h('p', { class: 'hint' }, 'Save values from the response, then use them later as {{variable}}.')]),
            h('div', { class: 'row-actions' }, button('Add variable', { icon: 'plus', small: true, onClick: () => { items.push(newExtraction({ property: '$.' })); emit(); render(); } }))
        );
    };
    render();
    return root;
}

// ── Interception ─────────────────────────────────────────────────────────────

function jsonSetEditor(operations: JsonSetOperation[], onChange: (operations: JsonSetOperation[]) => void): HTMLElement {
    const asPairs: KeyValue[] = operations.map(op => ({ key: op.path, value: op.value, enabled: true }));
    return keyValueEditor(asPairs, pairs => onChange(pairs.filter(p => p.enabled).map(p => ({ path: p.key, value: p.value }))), {
        keyPlaceholder: 'items[*].read',
        valuePlaceholder: 'true, 42, "text", {{var}}',
        valueSuggest: templates
    });
}

function changesEditor<T extends MessageChanges>(changes: T, onChange: (changes: T) => void, extra: Node[]): HTMLElement {
    const current = { ...changes };
    const emit = () => onChange({ ...current });
    return h('div', { class: 'stack' },
        ...extra,
        field('Set headers', keyValueEditor(current.setHeaders, setHeaders => { current.setHeaders = setHeaders; emit(); }, { keyPlaceholder: 'Header', keySuggest: headerNames, valueSuggest: templates })),
        field('Remove headers', listEditor(current.removeHeaders, removeHeaders => { current.removeHeaders = removeHeaders; emit(); }, 'Header name')),
        field('Set JSON fields', jsonSetEditor(current.jsonSet, jsonSet => { current.jsonSet = jsonSet; emit(); }), 'Paths like data.user.role or items[*].read. Values are JSON; plain text becomes a string.'),
        field('Replace body', bodyEditor(current.body, 'text', body => { current.body = body; emit(); }, 'Leave empty to keep the body', 3))
    );
}

const ACTION_HINTS: Record<InterceptAction, string> = {
    observe: 'Wait until a matching request passes through the inspector, then run checks on it.',
    mock: 'Answer matching requests without contacting the server.',
    modify_request: 'Change matching requests before they reach the server.',
    modify_response: 'Change the server’s response before the app sees it.',
    block: 'Abort matching requests, as if the network failed.',
    delay: 'Hold matching requests to simulate a slow network.'
};

/** URL match and what to do with matching traffic; shared by intercept nodes and mocks. */
export function behaviorEditor(behavior: InterceptBehavior, onChange: (behavior: InterceptBehavior) => void, options: { allowObserve: boolean }): HTMLElement {
    const current: InterceptBehavior = JSON.parse(JSON.stringify(behavior));
    const emit = () => onChange(JSON.parse(JSON.stringify(current)));
    const actionHost = h('div', { class: 'stack' });

    const methods = h('div', { class: 'chips' });
    const renderMethods = () => mount(methods, ...HTTP_METHODS.filter(m => m !== 'HEAD' && m !== 'OPTIONS').map(method => h('button', {
        type: 'button',
        class: ['chip', current.match.methods.includes(method) && 'active'],
        onClick: () => {
            current.match.methods = current.match.methods.includes(method) ? current.match.methods.filter(m => m !== method) : [...current.match.methods, method];
            emit();
            renderMethods();
        }
    }, method)));
    renderMethods();

    const renderAction = () => {
        let content: Node[] = [];
        switch (current.action) {
            case 'mock':
                content = [
                    field('Status', numberInput(current.mock.status, status => { current.mock.status = status; emit(); }, { min: 100, max: 599 })),
                    field('Headers', keyValueEditor(current.mock.headers, headers => { current.mock.headers = headers; emit(); }, { keyPlaceholder: 'Header', keySuggest: headerNames, valueSuggest: templates })),
                    field('Body', bodyEditor(current.mock.body, 'json', body => { current.mock.body = body; emit(); }, '{\n  "ok": true\n}'))
                ];
                break;
            case 'modify_request':
                content = [changesEditor(current.request, request => { current.request = request; emit(); }, [
                    field('Redirect to URL', input({ value: current.request.url, mono: true, placeholder: 'Leave empty to keep the URL', suggest: templates, onInput: url => { current.request.url = url; emit(); } })),
                    field('Set query parameters', keyValueEditor(current.request.setQuery, setQuery => { current.request.setQuery = setQuery; emit(); }, { keyPlaceholder: 'Parameter', valueSuggest: templates }))
                ])];
                break;
            case 'modify_response':
                content = [changesEditor(current.response, response => { current.response = response; emit(); }, [
                    field('Status', numberInput(current.response.status, status => { current.response.status = status; emit(); }, { min: 0, max: 599 }), '0 keeps the original status')
                ])];
                break;
            case 'delay':
                content = [field('Latency (ms)', numberInput(current.delayMs, delayMs => { current.delayMs = delayMs; emit(); }, { min: 0, step: 100 }))];
                break;
        }
        mount(actionHost, h('p', { class: 'hint' }, ACTION_HINTS[current.action]), ...content);
    };
    renderAction();

    const actions = (Object.keys(ACTION_LABELS) as InterceptAction[])
        .filter(action => options.allowObserve || action !== 'observe')
        .map(value => ({ value, label: ACTION_LABELS[value] }));

    return h('div', { class: 'stack' },
        field('URL', input({ value: current.match.url, mono: true, placeholder: 'api.example.com/v1/orders or https://*.example.com/*', suggest: templates, onInput: url => { current.match.url = url; emit(); } }),
            'Without * or ? the URL only has to contain this text.'),
        h('div', { class: 'row' },
            field('Methods', methods, current.match.methods.length ? undefined : 'Any method'),
            field('Body contains', input({ value: current.match.bodyContains, mono: true, placeholder: 'Optional', suggest: templates, onInput: bodyContains => { current.match.bodyContains = bodyContains; emit(); } }))),
        field('Action', select(actions, current.action, action => { current.action = action; emit(); renderAction(); })),
        actionHost
    );
}

export function sectionHeader(title: string, extra?: Node): HTMLElement {
    return h('div', { class: 'subsection-header' }, h('h4', null, title), extra || null);
}

export function infoBox(text: string | Node, kind: 'info' | 'warn' = 'info'): HTMLElement {
    return h('div', { class: ['info-box', `info-${kind}`] }, icon(kind === 'warn' ? 'alert' : 'zap', 14), h('div', null, text));
}
