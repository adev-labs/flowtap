import { AssertionResult, HttpExchange } from '../../shared/scheduler';
import { formatJson } from './code-editor';
import { formatBytes, h } from '../components/dom';
import { icon } from '../components/icons';
import { iconButton, tabs, toast } from '../components/ui';

function statusTone(status: number): string {
    if (status >= 500) return 'danger';
    if (status >= 400) return 'warn';
    if (status >= 300) return 'info';
    return 'success';
}

function pretty(body: string): string {
    if (!body.trim()) return '';
    return formatJson(body) ?? body;
}

function codeBlock(text: string, empty: string): HTMLElement {
    if (!text) return h('p', { class: 'hint' }, empty);
    return h('div', { class: 'code-block-wrap' },
        iconButton('copy', 'Copy', () => {
            navigator.clipboard.writeText(text).then(() => toast('Copied', 'success'));
        }),
        h('pre', { class: 'code-block' }, text));
}

function headerTable(headers: Record<string, string>): HTMLElement {
    const entries = Object.entries(headers);
    if (!entries.length) return h('p', { class: 'hint' }, 'No headers');
    return h('table', { class: 'header-table' }, h('tbody', null, ...entries.map(([name, value]) =>
        h('tr', null, h('th', null, name), h('td', null, value)))));
}

export function assertionList(assertions: AssertionResult[]): HTMLElement {
    if (!assertions.length) return h('p', { class: 'hint' }, 'No checks ran for this step.');
    return h('ul', { class: 'assertion-list' }, ...assertions.map(a => h('li', { class: a.passed ? 'pass' : 'fail' },
        icon(a.passed ? 'check' : 'x', 14),
        h('span', null, a.name),
        a.message ? h('span', { class: 'assertion-message' }, a.message) : null)));
}

/** Status line plus tabs for the response body, headers, request and checks. */
export function exchangeView(exchange: HttpExchange, assertions: AssertionResult[] = []): HTMLElement {
    const response = exchange.response;
    const failed = assertions.filter(a => !a.passed).length;
    const meta = h('div', { class: 'exchange-meta' },
        response
            ? exchange.request.method === 'gRPC'
                // gRPC status codes: 0 is OK, anything else an error.
                ? h('span', { class: ['status-pill', `tone-${response.status === 0 ? 'success' : 'danger'}`] }, `${response.status} ${response.headers['grpc-status-name'] || ''}`.trim())
                : h('span', { class: ['status-pill', `tone-${statusTone(response.status)}`] }, String(response.status))
            : h('span', { class: 'status-pill tone-muted' }, 'No response'),
        response?.durationMs !== undefined ? h('span', null, `${response.durationMs} ms`) : null,
        response ? h('span', null, formatBytes(response.sizeBytes)) : null,
        h('span', { class: 'exchange-url mono', title: exchange.request.url }, `${exchange.request.method} ${exchange.request.url}`)
    );
    return h('div', { class: 'exchange' }, meta, tabs([
        ...(assertions.length ? [{ id: 'checks', label: 'Checks', badge: failed ? `${failed} failed` : assertions.length, render: () => assertionList(assertions) }] : []),
        { id: 'body', label: 'Response', render: () => codeBlock(pretty(response?.body || ''), response ? 'Empty body' : 'No response was received') },
        { id: 'headers', label: 'Headers', badge: response ? Object.keys(response.headers).length : '', render: () => headerTable(response?.headers || {}) },
        {
            id: 'request', label: 'Request', render: () => h('div', { class: 'stack' },
                headerTable(exchange.request.headers),
                codeBlock(pretty(exchange.request.body), 'No request body'))
        }
    ], failed ? 'checks' : 'body'));
}
