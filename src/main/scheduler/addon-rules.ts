import type { InterceptBehavior, KeyValue, MessageChanges } from '../../shared/scheduler';

/*
 * The rules the flowtap_rules mitmproxy addon applies, and the events it reports.
 * Kept apart from InspectorRules, which talks to the running proxy, so the workflow
 * engine can build rules without depending on the desktop app.
 */

/** A match reported by the proxy addon. */
export interface InterceptEvent {
    ruleId: string;
    action: string;
    timestamp: number;
    method: string;
    url: string;
    requestHeaders: Record<string, string>;
    requestBody: string;
    status?: number;
    responseHeaders?: Record<string, string>;
    responseBody?: string;
    durationMs?: number;
    error?: string;
}

/** A rule in the format the flowtap_rules addon reads. */
export interface AddonRule {
    id: string;
    match: { url: string; methods: string[]; bodyContains: string };
    action: string;
    mock?: { status: number; headers: Record<string, string>; body: string };
    request?: Record<string, unknown>;
    response?: Record<string, unknown>;
    delayMs?: number;
}

function toObject(items: KeyValue[], resolve: (text: string) => string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const item of items) {
        if (item.enabled && item.key.trim()) result[resolve(item.key.trim())] = resolve(item.value);
    }
    return result;
}

/** JSON literal when the text parses as JSON, otherwise the text itself. */
function jsonValue(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

function messageChanges(changes: MessageChanges, resolve: (text: string) => string): Record<string, unknown> {
    const result: Record<string, unknown> = {
        setHeaders: toObject(changes.setHeaders, resolve),
        removeHeaders: changes.removeHeaders.map(name => name.trim()).filter(Boolean),
        jsonSet: changes.jsonSet
            .filter(op => op.path.trim())
            .map(op => ({ path: op.path.trim(), value: jsonValue(resolve(op.value)) }))
    };
    if (changes.body.trim()) result.body = resolve(changes.body);
    return result;
}

/** Converts an intercept behavior into an addon rule, resolving templates with the given function. */
export function toAddonRule(id: string, behavior: InterceptBehavior, resolve: (text: string) => string): AddonRule {
    const rule: AddonRule = {
        id,
        match: {
            url: resolve(behavior.match.url).trim() || '*',
            methods: behavior.match.methods,
            bodyContains: resolve(behavior.match.bodyContains)
        },
        action: behavior.action
    };
    switch (behavior.action) {
        case 'mock':
            rule.mock = { status: behavior.mock.status || 200, headers: toObject(behavior.mock.headers, resolve), body: resolve(behavior.mock.body) };
            break;
        case 'modify_request':
            rule.request = { ...messageChanges(behavior.request, resolve), url: resolve(behavior.request.url).trim(), setQuery: toObject(behavior.request.setQuery, resolve) };
            break;
        case 'modify_response':
            rule.response = { ...messageChanges(behavior.response, resolve), status: behavior.response.status || 0 };
            break;
        case 'delay':
            rule.delayMs = Math.max(0, behavior.delayMs);
            break;
    }
    return rule;
}
