import { NodeDataByType, NodeType, WorkflowNode, WorkflowNodeOf } from '../../shared/scheduler';
import { stepKey } from '../../shared/scheduler-defaults';
import { openReference } from './reference';
import { trafficSource } from './traffic-source';
import { expressions, templates } from './suggest';
import { h, mount } from '../components/dom';
import { behaviorEditor, checksEditor, extractEditor, infoBox, requestEditor, sectionHeader } from './editors';
import { Bound, grpcFields, scriptEditor, websocketFields } from './call-editors';
import { exchangeView } from './exchange-view';
import { icon } from '../components/icons';
import { NODE_KINDS } from './nodes';
import { api, store } from './state';
import { button, field, iconButton, input, keyValueEditor, listEditor, numberInput, segmented, tabs, textarea, toggle } from '../components/ui';
import { select } from '../components/dropdown';

const COLORS = ['', '#818cf8', '#34d399', '#a78bfa', '#fb7185', '#fbbf24', '#38bdf8', '#f472b6', '#94a3b8'];

let activeTabs: Record<string, string> = {};

function update<T extends NodeType>(node: WorkflowNodeOf<T>, key: string, mutate: (data: NodeDataByType[T]) => void): void {
    store.changeNode(node.id, n => mutate(n.data as NodeDataByType[T]), key);
}

function colorPicker(node: WorkflowNode): HTMLElement {
    return h('div', { class: 'swatches' }, ...COLORS.map(color => h('button', {
        type: 'button',
        class: ['swatch', (node.color || '') === color && 'active', !color && 'swatch-default'],
        style: color ? { background: color } : {},
        title: color ? color : 'Default',
        onClick: () => {
            store.changeNode(node.id, n => { n.color = color || undefined; });
            store.emit('editor');
        }
    })));
}

function lastResult(node: WorkflowNode): HTMLElement | null {
    const run = store.runs.find(r => r.id === store.shownRunId && r.workflowId === store.workflow?.id);
    const step = run && [...run.steps].reverse().find(s => s.nodeId === node.id);
    if (!step) return null;
    return h('div', { class: 'stack' },
        sectionHeader('Last run', h('span', { class: `status-text status-${step.status}` }, step.status)),
        step.error ? infoBox(step.error, 'warn') : null,
        step.message ? h('p', { class: 'hint' }, step.message) : null,
        step.exchange ? exchangeView(step.exchange, step.assertions) : null);
}

/** The data of a node, bound to the workflow's undoable changes. */
function bind<T extends 'websocket' | 'grpc'>(node: WorkflowNodeOf<T>): Bound<NodeDataByType[T]> {
    return {
        data: node.data,
        change: (key, mutate) => update(node, key, mutate),
        tabs: (group, specs) => tabs(specs, activeTabs[`${node.type}:${group}`] || specs[0].id, id => { activeTabs = { ...activeTabs, [`${node.type}:${group}`]: id }; })
    };
}

function tabbed(node: WorkflowNode, specs: Parameters<typeof tabs>[0]): HTMLElement {
    const key = node.type;
    return tabs(specs, activeTabs[key] || specs[0].id, id => { activeTabs = { ...activeTabs, [key]: id }; });
}

function sessionFields(node: WorkflowNodeOf<'session'>): Node[] {
    const host = h('div', { class: 'stack' });
    const render = () => {
        const data = node.data;
        const source = segmented([{ value: 'profile', label: 'Profile' }, { value: 'tab', label: 'Open tab' }], data.source, value => {
            update(node, 'source', d => { d.source = value as 'profile' | 'tab'; });
            render();
        });
        let picker: Node;
        if (data.source === 'profile') {
            picker = field('Profile', select(store.profiles.map(p => ({ value: p.id, label: p.name + (p.intercept ? ' · inspected' : '') })), data.profileId, profileId => update(node, 'profile', d => { d.profileId = profileId; })));
        } else {
            const options = store.tabs.map(t => ({ value: t.id, label: t.title }));
            picker = h('div', { class: 'row align-end' },
                field('Tab', options.length ? select([{ value: '', label: 'Choose a tab' }, ...options], data.tabId, tabId => update(node, 'tab', d => { d.tabId = tabId; })) : h('p', { class: 'hint' }, 'No web pages are open.')),
                button('Refresh', { small: true, variant: 'ghost', onClick: async () => { store.tabs = await api.listTabs(); render(); } }));
        }
        mount(host, field('Use cookies of', source), picker, infoBox(data.source === 'profile'
            ? 'Requests after this node are sent with the profile’s cookies, proxy and network settings.'
            : 'Requests after this node use the cookies of this tab. Tabs exist only in the app, so command-line runs cannot use them.'));
    };
    render();
    return [host];
}

/** Asks the page to run one node on its own; main.ts owns running. */
export const RUN_NODE_EVENT = 'flowtap:run-node';

function nodeFields(node: WorkflowNode): Node[] {
    switch (node.type) {
        case 'start':
            return [field('Setup script', scriptEditor(node.data.script, script => update(node, 'script', d => { d.script = script; }), '// Runs once at the start of each iteration\nctx.vars.startedAt = Date.now();'))];
        case 'session':
            return sessionFields(node);
        case 'request':
            return [
                requestEditor(node.data.request, request => update(node, 'request', d => { d.request = request; }), {
                    settings: () => [
                        h('div', { class: 'row' },
                            field('Timeout (seconds)', numberInput(node.data.timeoutSec, timeoutSec => update(node, 'timeout', d => { d.timeoutSec = timeoutSec; }), { min: 1, max: 600 })),
                            field('Retries', numberInput(node.data.retries, retries => update(node, 'retries', d => { d.retries = Math.max(0, Math.min(10, Math.floor(retries))); }), { min: 0, max: 10 })),
                            field('Retry delay (ms)', numberInput(node.data.retryDelayMs, delay => update(node, 'retryDelay', d => { d.retryDelayMs = Math.max(0, delay); }), { min: 0, max: 60000, step: 100 }))),
                        h('p', { class: 'hint' }, 'Retries repeat the request after a network error or a 5xx response.')
                    ]
                }),
                tabbed(node, [
                    { id: 'checks', label: 'Checks', badge: node.data.assertions.filter(a => a.enabled).length, render: () => checksEditor(node.data.assertions, assertions => update(node, 'checks', d => { d.assertions = assertions; })) },
                    { id: 'extract', label: 'Variables', badge: node.data.extract.length, render: () => extractEditor(node.data.extract, extract => update(node, 'extract', d => { d.extract = extract; })) },
                    {
                        id: 'scripts', label: 'Scripts', badge: [node.data.scripts.pre, node.data.scripts.post].filter(s => s.trim()).length, render: () => h('div', { class: 'stack' },
                            field('Before request', scriptEditor(node.data.scripts.pre, pre => update(node, 'pre', d => { d.scripts.pre = pre; }), '// ctx.request can be changed here\nctx.request.headers["X-Request-Id"] = ctx.uuid();', 'request')),
                            field('After response', scriptEditor(node.data.scripts.post, post => update(node, 'post', d => { d.scripts.post = post; }), "ctx.test('has items', () => {\n    ctx.expect(ctx.response.body.items).not.toHaveLength(0);\n});", 'response')))
                    }
                ])
            ];
        case 'intercept': {
            const waitFields = () => {
                const observe = node.data.action === 'observe';
                return h('div', { class: 'stack' },
                    observe ? null : toggle(node.data.waitForMatch, waitForMatch => { update(node, 'wait', d => { d.waitForMatch = waitForMatch; }); store.emit('editor'); }, 'Wait for the first match before continuing'),
                    observe || node.data.waitForMatch ? h('div', { class: 'row' },
                        field('Timeout (seconds)', numberInput(node.data.timeoutSec, timeoutSec => update(node, 'timeoutSec', d => { d.timeoutSec = timeoutSec; }), { min: 1, max: 3600 })),
                        field('On timeout', select([{ value: 'fail', label: 'Fail the step' }, { value: 'continue', label: 'Skip and continue' }], node.data.onTimeout, onTimeout => update(node, 'onTimeout', d => { d.onTimeout = onTimeout as 'fail' | 'continue'; })))) : null,
                    observe || node.data.waitForMatch ? null : h('p', { class: 'hint' }, 'The rule stays active until the run ends.'));
            };
            return [
                trafficSource('node'),
                behaviorEditor(node.data, behavior => {
                    const actionChanged = behavior.action !== node.data.action;
                    update(node, 'behavior', d => Object.assign(d, behavior));
                    if (actionChanged) store.emit('editor');
                }, { allowObserve: true }),
                waitFields(),
                tabbed(node, [
                    { id: 'checks', label: 'Checks', badge: node.data.assertions.filter(a => a.enabled).length, render: () => checksEditor(node.data.assertions, assertions => update(node, 'checks', d => { d.assertions = assertions; })) },
                    { id: 'extract', label: 'Variables', badge: node.data.extract.length, render: () => extractEditor(node.data.extract, extract => update(node, 'extract', d => { d.extract = extract; })) },
                    { id: 'script', label: 'Script', badge: node.data.script.trim() ? 1 : '', render: () => scriptEditor(node.data.script, script => update(node, 'script', d => { d.script = script; }), "// Runs on the caught request and its response\nctx.vars.orderId = ctx.response.body.id;", 'response') }
                ])
            ].filter(Boolean) as Node[];
        }
        case 'websocket':
            return websocketFields(bind(node));
        case 'grpc':
            return grpcFields(bind(node));
        case 'condition':
            return [
                field('Expression', input({ value: node.data.expression, mono: true, placeholder: 'steps.Login.status == 200', suggest: expressions, onInput: expression => update(node, 'expression', d => { d.expression = expression; }) })),
                examples(['steps.Login.status == 200', 'prev.body.items.length > 0', 'row.role === "admin" && !skip'])
            ];
        case 'switch':
            return [
                field('Expression', input({ value: node.data.expression, mono: true, placeholder: 'prev.body.status', suggest: expressions, onInput: expression => update(node, 'expression', d => { d.expression = expression; }) })),
                field('Cases', listEditor(node.data.cases, cases => update(node, 'cases', d => { d.cases = cases; }), 'Value'), 'Each case becomes an output. Anything else goes to “default”.')
            ];
        case 'variables':
            return [
                keyValueEditor(node.data.assignments, assignments => update(node, 'assignments', d => { d.assignments = assignments; }), { keyPlaceholder: 'name', valuePlaceholder: '{{prev.body.id}} or text', valueSuggest: templates }),
                h('p', { class: 'hint' }, 'A value that is a single {{expression}} keeps its type (number, object…); anything else is text.')
            ];
        case 'script':
            return [scriptEditor(node.data.script, script => update(node, 'script', d => { d.script = script; }), "ctx.vars.total = ctx.steps.Cart.body.items.reduce((sum, item) => sum + item.price, 0);")];
        case 'log':
            return [field('Message', textarea({ value: node.data.message, rows: 3, mono: true, placeholder: 'User {{userId}} has {{prev.body.items.length}} items', suggest: templates, onInput: message => update(node, 'message', d => { d.message = message; }) }))];
        case 'delay':
            return [field('Duration (ms)', numberInput(node.data.ms, ms => update(node, 'ms', d => { d.ms = ms; }), { min: 0, step: 100 }))];
        case 'note':
            return [field('Text', textarea({ value: node.data.text, rows: 8, onInput: text => update(node, 'text', d => { d.text = text; }) }))];
        case 'frame':
            return [];
    }
}

function examples(items: string[]): HTMLElement {
    return h('div', { class: 'examples' }, h('span', { class: 'hint' }, 'Examples'), ...items.map(text => h('code', null, text)),
        h('button', { type: 'button', class: 'link-btn', onClick: () => openReference('templates') }, 'Syntax reference'));
}

export function nodeInspector(node: WorkflowNode): HTMLElement {
    const kind = NODE_KINDS[node.type];
    const nameInput = input({
        value: node.name,
        class: 'title-input',
        onInput: name => store.changeNode(node.id, n => { n.name = name || kind.label; }, 'name')
    });
    const usesKey = node.type === 'request' || node.type === 'intercept';
    const keyHint = h('span', { class: 'hint mono-hint' }, usesKey ? `steps.${stepKey(node.name)}` : '');
    nameInput.addEventListener('input', () => { if (usesKey) keyHint.textContent = `steps.${stepKey(nameInput.value || kind.label)}`; });

    // Notes, frames and the start node cannot be skipped, so they have no switch.
    const runs = !kind.annotation && node.type !== 'start';
    const disabledNote = h('div');
    const setEnabled = (enabled: boolean) => store.changeNode(node.id, n => { n.disabled = !enabled; });
    const showDisabled = (disabled: boolean) => mount(disabledNote, disabled
        ? infoBox(h('span', null, 'This node is off; runs pass straight through it. ',
            h('button', { type: 'button', class: 'link-btn', onClick: () => { const box = enabledToggle.querySelector('input')!; box.checked = true; box.dispatchEvent(new Event('change')); } }, 'Turn it on')), 'warn')
        : null);
    const enabledToggle = toggle(!node.disabled, enabled => { setEnabled(enabled); showDisabled(!enabled); }, ['On', 'Off']);
    enabledToggle.title = 'Off: runs skip this node and pass straight through it';
    showDisabled(!!node.disabled && runs);

    return h('div', { class: 'inspector' },
        h('header', { class: 'inspector-header', style: { '--node-color': node.color || kind.color } },
            h('span', { class: 'node-icon large' }, icon(kind.icon, 16)),
            h('div', { class: 'inspector-heading' }, h('span', { class: 'eyebrow' }, kind.label), nameInput, usesKey ? keyHint : null),
            runs ? iconButton('play', 'Run only this node', () => window.dispatchEvent(new CustomEvent(RUN_NODE_EVENT, { detail: node.id }))) : null,
            runs ? enabledToggle : null),
        h('p', { class: 'hint' }, kind.description),
        disabledNote,
        h('div', { class: 'stack' }, ...nodeFields(node)),
        h('div', { class: 'node-result' }, lastResult(node)),
        h('div', { class: 'inspector-footer' }, field('Color', colorPicker(node)))
    );
}

/** Updates the "Last run" section in place, so a running workflow never steals focus from a field. */
export function refreshNodeResult(root: HTMLElement, node: WorkflowNode): void {
    const host = root.querySelector('.node-result');
    if (host) mount(host, lastResult(node));
}
