// The Traffic page: the requests that went through the traffic inspector, by where they came from.

export const TRAFFIC_INVOKE_CHANNEL = 'traffic:invoke';
export const TRAFFIC_EVENT_CHANNEL = 'traffic:event';
export const TRAFFIC_PAGE = 'flowtap://traffic';

/** Where a request came from: a Flowtap tab, a profile, a captured app, or another proxy client. */
export interface TrafficSource {
    kind: 'tab' | 'profile' | 'app' | 'proxy';
    /** Stable across requests of the same source; used to filter, e.g. "tab-1a2b3c4d", "app:Slack". */
    key: string;
    label: string;
    /** The profile of a tab. */
    profile?: string;
}

export interface TrafficFlow {
    id: string;
    /** Milliseconds since the epoch. */
    startedAt: number;
    method: string;
    url: string;
    host: string;
    path: string;
    status?: number;
    contentType?: string;
    responseBytes?: number;
    durationMs?: number;
    error?: string;
    /** Sent again from the Traffic page or mitmweb, not by its source. */
    replay?: boolean;
    source: TrafficSource;
}

export interface TrafficBody {
    /** The text, or null when the body is binary or could not be read. */
    text: string | null;
    sizeBytes: number;
    contentType: string;
    /** Only the first part of a long text is shown. */
    truncated: boolean;
    /** Why there is no text. */
    note?: string;
}

export interface TrafficMessage {
    headers: [string, string][];
    body: TrafficBody;
}

export interface TrafficDetails {
    flow: TrafficFlow;
    httpVersion: string;
    request: TrafficMessage;
    response?: TrafficMessage & { reason: string };
}

export interface TrafficState {
    running: boolean;
    flows: TrafficFlow[];
}

export type TrafficEvent =
    | { type: 'state'; running: boolean }
    | { type: 'flows'; flows: TrafficFlow[] }
    | { type: 'removed'; ids: string[] }
    | { type: 'reset' };

export interface TrafficApi {
    state(): Promise<TrafficState>;
    details(id: string): Promise<TrafficDetails | null>;
    /** Removes every request from the inspector. */
    clear(): Promise<void>;
    /** Opens mitmweb, showing only one source's requests when given. */
    openInspector(sourceKey?: string): Promise<void>;
    /** Sends a copy of a request again through the inspector; the copy is listed as a new request. */
    replay(id: string): Promise<void>;
    collections(): Promise<{ id: string; name: string }[]>;
    /** Keeps a request in a collection, or in a new one named newName; returns the collection's name. */
    saveToCollection(id: string, target: { collectionId?: string; newName?: string }, name: string): Promise<string>;
    /** Saves requests with their bodies as a HAR file; false when the user cancelled. */
    exportHar(ids: string[]): Promise<boolean>;
}

export const TRAFFIC_METHODS: readonly (keyof TrafficApi)[] = ['state', 'details', 'clear', 'openInspector', 'replay', 'collections', 'saveToCollection', 'exportHar'];

/** Headers that HTTP/2 or the connection adds, which a command line request sets itself. */
const CURL_SKIPPED = new Set(['host', 'content-length', 'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'accept-encoding']);

/** A curl command that sends the same request; bodies that are cut short or not text are left out. */
export function curlCommand(details: TrafficDetails): string {
    const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
    const body = details.request.body;
    const sendsBody = !!body.text && !body.truncated;
    const lines = [`curl${details.flow.method !== 'GET' || sendsBody ? ` -X ${details.flow.method}` : ''} ${quote(details.flow.url)}`];
    for (const [name, value] of details.request.headers) {
        if (name.startsWith(':') || CURL_SKIPPED.has(name.toLowerCase())) continue;
        lines.push(`-H ${quote(`${name}: ${value}`)}`);
    }
    if (sendsBody) lines.push(`--data-raw ${quote(body.text!)}`);
    return lines.join(' \\\n  ');
}

/** The address of the Traffic page, showing one source's requests when given. */
export function trafficPageUrl(sourceKey?: string): string {
    return sourceKey ? `${TRAFFIC_PAGE}/?source=${encodeURIComponent(sourceKey)}` : `${TRAFFIC_PAGE}/`;
}

/** Source keys of the things the Capture page lists. */
export const sourceKeys = {
    tab: (tabId: string) => `tab-${tabId.slice(0, 8)}`,
    profile: (name: string) => `profile:${name}`,
    app: (name: string) => `app:${name}`
};

const TAB_COMMENT = /^Tab "(.*)" \((tab-[0-9a-f-]+)\) · profile "(.*)"$/s;
const PROFILE_COMMENT = /^Profile "(.*)" · request from Flowtap$/s;
const APP_COMMENT = /^App "(.*?)"(?: \(pid (\d+)\))?$/s;

/**
 * The source of a request, from the comment the inspector's addons give it
 * (see proxy/addons/flowtap_rules.py and flowtap_capture.py), or else from the client's address.
 */
export function parseSource(comment: string, clientAddress?: string): TrafficSource {
    let m = TAB_COMMENT.exec(comment);
    if (m) return { kind: 'tab', key: m[2], label: m[1] || 'Untitled tab', profile: m[3] };
    m = PROFILE_COMMENT.exec(comment);
    if (m) return { kind: 'profile', key: sourceKeys.profile(m[1]), label: `Profile “${m[1]}”`, profile: m[1] };
    m = APP_COMMENT.exec(comment);
    if (m) return { kind: 'app', key: sourceKeys.app(m[1]), label: m[1] };
    const host = clientAddress || 'unknown';
    return { kind: 'proxy', key: `proxy:${host}`, label: `Proxy client ${host}` };
}

/** Whether a request belongs to a source; a profile takes in the requests of its tabs. */
export function matchesSource(source: TrafficSource, key: string): boolean {
    if (source.key === key) return true;
    const profile = key.startsWith('profile:') ? key.slice('profile:'.length) : null;
    return profile !== null && source.profile === profile;
}

/**
 * The mitmweb filter that shows one source's requests: a regular expression on the comment,
 * which ignores case only while the pattern has no capital letter.
 */
export function inspectorFilter(key: string): string {
    // Characters with a meaning in regular expressions or filter quoting match as any character.
    const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|'"]/g, '.');
    if (key.startsWith('tab-')) return `~comment ${key}`;
    // "Profile" opens a profile's comment and "profile" ends a tab's.
    if (key.startsWith('profile:')) return `~comment '[Pp]rofile .${literal(key.slice('profile:'.length))}.'`;
    if (key.startsWith('app:')) return `~comment '^App .${literal(key.slice('app:'.length))}.'`;
    return '';
}
