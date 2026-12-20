import { EXPRESSION_HELPERS } from '../../shared/expression';
import { h } from '../components/dom';
import { openModal, tabs } from '../components/ui';
import { ApiMember, CTX_MEMBERS, EXPRESSION_REFERENCE, MATCHERS } from './script-help';

// The syntax reference: templates, the script API and assertions, built from the same
// descriptions that drive autocompletion.

function table(rows: [string, string][]): HTMLElement {
    return h('table', { class: 'reference-table' }, h('tbody', null, ...rows.map(([code, text]) =>
        h('tr', null, h('td', null, h('code', null, code)), h('td', null, text)))));
}

function apiRows(members: ApiMember[], prefix: string): [string, string][] {
    return members.flatMap(member => {
        const path = `${prefix}.${member.signature || member.name}`;
        const row: [string, string] = [path, member.info];
        return member.members && !member.dynamic ? [row, ...apiRows(member.members, `${prefix}.${member.name}`)] : [row];
    });
}

function section(title: string, ...content: Node[]): HTMLElement {
    return h('section', { class: 'reference-section' }, h('h4', null, title), ...content);
}

const TIPS: [string, string][] = [
    ['Ctrl+Space', 'Shows suggestions anywhere: variables, step results, helpers, ctx members and snippets'],
    ['Tab', 'Accepts a suggestion; in a snippet it jumps to the next field to fill in'],
    ['{{', 'Typing it in any field lists what a template can use']
];

function templatesTab(): HTMLElement {
    return h('div', { class: 'stack' },
        h('p', { class: 'hint' }, 'Any field that sends or matches data accepts {{templates}}. Inside the braces is an expression; it is evaluated when the step runs.'),
        section('Templates and expressions', table(EXPRESSION_REFERENCE.map(row => [row.code, row.text]))),
        section('Helpers', table(Object.entries(EXPRESSION_HELPERS).map(([name, helper]) => [`${name}()`, helper.description]))),
        section('Conditions and switches', h('p', { class: 'hint' }, 'They take the same expressions without braces, e.g. steps.Login.status == 200 && row.role === "admin".')));
}

function scriptsTab(): HTMLElement {
    return h('div', { class: 'stack' },
        h('p', { class: 'hint' }, 'Scripts are JavaScript that runs in an isolated sandbox without network access, files or browser APIs, with a 2-second limit. Everything they can use is on ctx, plus console.log, btoa, atob and crypto.getRandomValues.'),
        section('ctx', table(apiRows(CTX_MEMBERS, 'ctx'))),
        section('Example', h('pre', { class: 'code-block' }, [
            "ctx.test('creates the order', () => {",
            '    ctx.expect(ctx.response.status).toBe(201);',
            "    ctx.expect(ctx.response.body).toMatchSchema({ id: 'integer', items: [{ sku: 'string' }] });",
            '});',
            'ctx.vars.orderId = ctx.response.body.id;'
        ].join('\n'))),
        section('Editing', table(TIPS)));
}

function checksTab(): HTMLElement {
    return h('div', { class: 'stack' },
        h('p', { class: 'hint' }, 'ctx.expect(value) followed by a matcher throws when the check fails; wrap it in ctx.test(name, fn) to record a named result. Put .not before a matcher to negate it.'),
        section('Matchers', table(MATCHERS.map(m => [`.${m.signature}`, m.info]))),
        section('Without code', h('p', { class: 'hint' }, 'The Checks tab of a request or intercept node covers status, time, headers, JSON paths and body text without writing a script. JSON paths look like $.data.items[0].id.')));
}

export function openReference(initial: 'templates' | 'scripts' | 'checks' = 'templates'): void {
    openModal({
        title: 'Syntax reference',
        wide: true,
        body: h('div', { class: 'reference' }, tabs([
            { id: 'templates', label: 'Templates', render: templatesTab },
            { id: 'scripts', label: 'Scripts', render: scriptsTab },
            { id: 'checks', label: 'Checks', render: checksTab }
        ], initial))
    });
}
