import { EXPRESSION_HELPERS } from '../../shared/expression';
import { Suggestion, SuggestionProvider } from '../components/dropdown';
import { STEP_FIELDS } from './script-help';
import { store } from './state';

// Suggestions for plain text fields of the scheduler: {{templates}}, bare expressions and header names.

const LIMIT = 40;

function scopeSuggestions(): Suggestion[] {
    const scope = store.scopeNames();
    return [
        ...scope.vars.map(name => ({ label: name, detail: 'variable', kind: 'variable' as const })),
        ...scope.env.map(name => ({ label: name, detail: 'environment', kind: 'variable' as const })),
        ...scope.row.map(name => ({ label: `row.${name}`, detail: 'data-set column', kind: 'variable' as const })),
        ...scope.steps.flatMap(key => STEP_FIELDS.map(field => ({ label: `steps.${key}.${field.name}`, detail: field.info, kind: 'variable' as const }))),
        ...STEP_FIELDS.map(field => ({ label: `prev.${field.name}`, detail: `Previous step: ${field.info.toLowerCase()}`, kind: 'variable' as const })),
        { label: 'iteration', detail: 'Data-set row number, from 1', kind: 'variable' as const },
        ...Object.entries(EXPRESSION_HELPERS).map(([name, helper]) => ({ label: `${name}()`, detail: helper.description, kind: 'function' as const }))
    ];
}

function rank(items: Suggestion[], prefix: string): Suggestion[] {
    const query = prefix.toLowerCase();
    if (!query) return items.slice(0, LIMIT);
    const starts = items.filter(item => item.label.toLowerCase().startsWith(query));
    const contains = items.filter(item => !item.label.toLowerCase().startsWith(query) && item.label.toLowerCase().includes(query));
    return [...starts, ...contains].slice(0, LIMIT);
}

/** Inside "{{…": names and helpers, closing the braces when the template is a single name. */
export const templates: SuggestionProvider = (text, caret, explicit) => {
    const before = text.slice(0, caret);
    const open = before.lastIndexOf('{{');
    if (open === -1 || before.includes('}}', open)) {
        if (!explicit) return null;
        return { from: caret, to: caret, items: rank(scopeSuggestions(), '').map(item => ({ ...item, insert: `{{${item.label}}}` })) };
    }
    const inner = before.slice(open + 2);
    const prefix = /[\w.$]*$/.exec(inner)![0];
    const singleName = /^\s*[\w.$]*$/.test(inner);
    const closed = text.slice(caret).trimStart().startsWith('}}');
    const items = rank(scopeSuggestions(), prefix);
    if (items.length === 1 && items[0].label === prefix && closed) return null;
    return {
        from: caret - prefix.length,
        to: caret,
        items: items.map(item => ({ ...item, insert: singleName && !closed ? `${item.label}}}` : item.label }))
    };
};

/** Condition and switch fields hold a bare expression: names complete without braces. */
export const expressions: SuggestionProvider = (text, caret, explicit) => {
    const prefix = /[\w.$]*$/.exec(text.slice(0, caret))![0];
    if (!prefix && !explicit) return null;
    const items = rank(scopeSuggestions(), prefix);
    if (items.length === 1 && items[0].label === prefix) return null;
    return { from: caret - prefix.length, to: caret, items };
};

const REQUEST_HEADERS: [string, string][] = [
    ['Accept', 'Media types the client understands'],
    ['Accept-Encoding', 'gzip, br…'],
    ['Accept-Language', 'Preferred languages'],
    ['Authorization', 'Credentials; the Auth tab can build it'],
    ['Cache-Control', 'no-cache, max-age=…'],
    ['Content-Type', 'Media type of the body'],
    ['Cookie', 'Cookies; sessions add the profile’s cookies'],
    ['If-Match', 'Send only if the ETag matches'],
    ['If-None-Match', 'Conditional GET by ETag'],
    ['Idempotency-Key', 'Makes retries safe'],
    ['Origin', 'Origin of a cross-site request'],
    ['Referer', 'Page the request came from'],
    ['User-Agent', 'Client identification'],
    ['X-API-Key', 'API key'],
    ['X-Correlation-Id', 'Traces a request across services'],
    ['X-Request-Id', 'Unique id of the request'],
    ['X-Forwarded-For', 'Original client address']
];

/** Common header names for the key column of header tables. */
export const headerNames: SuggestionProvider = (text, caret, explicit) => {
    if (!text && !explicit) return null;
    const items = rank(REQUEST_HEADERS.map(([label, detail]) => ({ label, detail, kind: 'value' as const })), text.slice(0, caret));
    if (items.length === 1 && items[0].label.toLowerCase() === text.toLowerCase()) return null;
    return { from: 0, to: text.length, items };
};
