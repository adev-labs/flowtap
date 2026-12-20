import { EventEmitter } from 'events';
import * as crypto from 'crypto';
import WebSocket from 'ws';
import { Logger, errorMessage } from '../../shared/logger';
import { TrafficDetails, TrafficEvent, TrafficFlow, TrafficMessage } from '../../shared/traffic';
import { bodyFor, Header, header, harEntry, harLog, MitmFlow, summarize } from './flows';
import type { InterceptEvent } from '../scheduler/addon-rules';
import MitmproxyManager from '../managers/mitmproxy-manager';

/** The newest requests kept for the Traffic page; mitmweb itself keeps more. */
const MAX_FLOWS = 5000;
/** Changes are sent to the page in batches, at most this often. */
const BATCH_MS = 150;
const RECONNECT_MS = 1000;
/** The name mitmweb gives its cross-site request forgery cookie. */
const XSRF_COOKIE = '_mitmproxy_xsrf';

interface MitmUpdate {
    type: string;
    /** The flow for flows/add and flows/update, its id for flows/remove. */
    payload?: { flow?: MitmFlow } | string;
}

/**
 * Follows the requests of the running traffic inspector through mitmweb's API: the list at
 * start, then its live updates. Emits 'event' with TrafficEvents for the Traffic page.
 */
export default class TrafficService extends EventEmitter {
    private static instance: TrafficService;
    private flows = new Map<string, TrafficFlow>();
    private raw = new Map<string, MitmFlow>();
    private socket: WebSocket | null = null;
    private generation = 0;
    private pending = new Map<string, TrafficFlow>();
    /** Updates that arrive while the list loads; they are newer than the list, so they go after it. */
    private held: MitmUpdate[] | null = null;
    private timer: NodeJS.Timeout | null = null;
    private mitm = MitmproxyManager.getInstance();

    static getInstance(): TrafficService {
        if (!TrafficService.instance) TrafficService.instance = new TrafficService();
        return TrafficService.instance;
    }

    private constructor() {
        super();
        this.mitm.on('started', () => this.connect());
        this.mitm.on('stopped', () => this.disconnect());
        if (this.mitm.getWebApi()) this.connect();
    }

    isRunning(): boolean {
        return this.mitm.getWebApi() !== null;
    }

    list(): TrafficFlow[] {
        return [...this.flows.values()];
    }

    async details(id: string): Promise<TrafficDetails | null> {
        const flow = this.flows.get(id);
        const raw = this.raw.get(id);
        if (!flow || !raw?.request) return null;
        const message = async (part: 'request' | 'response', headers: Header[], size: number | null): Promise<TrafficMessage> => {
            const contentType = header(headers, 'content-type') || '';
            if (!size) return { headers, body: { text: '', sizeBytes: 0, contentType, truncated: false } };
            try {
                const bytes = await this.fetch(`/flows/${encodeURIComponent(id)}/${part}/content.data`);
                return { headers, body: bodyFor(bytes, contentType, size) };
            } catch (err) {
                return { headers, body: { text: null, sizeBytes: size, contentType, truncated: false, note: this.isRunning() ? `Cannot read the body: ${errorMessage(err)}` : 'The inspector has stopped; bodies are gone.' } };
            }
        };
        return {
            flow,
            httpVersion: raw.request.http_version,
            request: await message('request', raw.request.headers, raw.request.contentLength),
            response: raw.response
                ? { ...(await message('response', raw.response.headers, raw.response.contentLength)), reason: raw.response.reason }
                : undefined
        };
    }

    /** Removes every request from the inspector, and so from the page. */
    async clear(): Promise<void> {
        if (this.isRunning()) await this.post('/clear');
        this.reset();
    }

    /** Sends a copy of a request again, so the original stays as it was. */
    async replay(id: string): Promise<void> {
        if (!this.raw.has(id)) throw new Error('The inspector no longer has this request');
        const copy = (await this.post(`/flows/${encodeURIComponent(id)}/duplicate`)).toString('utf8').trim();
        await this.post(`/flows/${encodeURIComponent(copy)}/replay`);
    }

    /** A request with its text bodies, in the form recordings use. */
    async exchange(id: string): Promise<InterceptEvent | null> {
        const d = await this.details(id);
        if (!d) return null;
        const record = (headers: [string, string][]) => Object.fromEntries(headers.filter(([name]) => !name.startsWith(':')).map(([name, value]) => [name.toLowerCase(), value]));
        return {
            ruleId: 'traffic',
            action: 'record',
            timestamp: d.flow.startedAt,
            method: d.flow.method,
            url: d.flow.url,
            requestHeaders: record(d.request.headers),
            requestBody: d.request.body.text ?? '',
            status: d.flow.status,
            responseHeaders: d.response ? record(d.response.headers) : undefined,
            responseBody: d.response?.body.text ?? undefined,
            durationMs: d.flow.durationMs,
            error: d.flow.error
        };
    }

    /** A HAR log of the given requests, bodies included while the inspector still has them. */
    async har(ids: string[], version: string): Promise<Record<string, unknown>> {
        const entries: Record<string, unknown>[] = [];
        const body = async (id: string, part: 'request' | 'response', size: number | null | undefined) => {
            if (!size || !this.isRunning()) return null;
            return this.fetch(`/flows/${encodeURIComponent(id)}/${part}/content.data`).catch(() => null);
        };
        for (const id of ids) {
            const flow = this.flows.get(id);
            const raw = this.raw.get(id);
            if (!flow || !raw?.request) continue;
            entries.push(harEntry(flow, raw, await body(id, 'request', raw.request.contentLength), await body(id, 'response', raw.response?.contentLength)));
        }
        return harLog(entries, version);
    }

    // ── mitmweb ─────────────────────────────────────────────────────────────

    private async fetch(pathname: string, init: RequestInit = {}): Promise<Buffer> {
        const api = this.mitm.getWebApi();
        if (!api) throw new Error('The inspector is not running');
        const response = await fetch(`${api.origin}${pathname}`, {
            ...init,
            headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${api.token}` }
        });
        if (!response.ok) throw new Error(`mitmweb answered ${response.status}`);
        return Buffer.from(await response.arrayBuffer());
    }

    /** A change through mitmweb's API, which checks that the cookie and the header carry the same token. */
    private post(pathname: string): Promise<Buffer> {
        const xsrf = crypto.randomBytes(16).toString('hex');
        return this.fetch(pathname, { method: 'POST', headers: { Cookie: `${XSRF_COOKIE}=${xsrf}`, 'X-XSRFToken': xsrf } });
    }

    private connect(): void {
        const api = this.mitm.getWebApi();
        if (!api) return;
        this.disconnect(false);
        this.reset();
        const generation = ++this.generation;
        const socket = new WebSocket(`${api.origin.replace(/^http/, 'ws')}/updates`, { headers: { Authorization: `Bearer ${api.token}` } });
        this.socket = socket;
        socket.on('open', () => this.load(generation));
        socket.on('message', data => {
            if (generation !== this.generation) return;
            let update: MitmUpdate;
            try {
                update = JSON.parse(data.toString()) as MitmUpdate;
            } catch (err) {
                Logger.warn(`[Traffic] Unreadable update: ${errorMessage(err)}`);
                return;
            }
            if (this.held) this.held.push(update);
            else this.onUpdate(update);
        });
        socket.on('error', err => Logger.warn(`[Traffic] ${errorMessage(err)}`));
        socket.on('close', () => {
            if (generation !== this.generation || !this.isRunning()) return;
            setTimeout(() => {
                if (generation === this.generation) this.connect();
            }, RECONNECT_MS);
        });
        this.emitEvent({ type: 'state', running: true });
    }

    /** Reads the whole list again, as at start or after mitmweb's list was cleared. */
    private load(generation: number): void {
        this.held = [];
        this.fetch('/flows')
            .then(body => {
                if (generation !== this.generation) return;
                for (const flow of JSON.parse(body.toString('utf8')) as MitmFlow[]) this.upsert(flow);
            })
            .catch(err => Logger.warn(`[Traffic] Cannot list the inspector's requests: ${errorMessage(err)}`))
            .finally(() => {
                if (generation !== this.generation) return;
                const held = this.held || [];
                this.held = null;
                for (const update of held) this.onUpdate(update);
            });
    }

    private disconnect(announce = true): void {
        this.generation++;
        this.held = null;
        this.socket?.removeAllListeners('close');
        this.socket?.terminate();
        this.socket = null;
        if (announce) this.emitEvent({ type: 'state', running: false });
    }

    private onUpdate(update: MitmUpdate): void {
        switch (update.type) {
            case 'flows/add':
            case 'flows/update':
                if (typeof update.payload === 'object' && update.payload.flow) this.upsert(update.payload.flow);
                break;
            case 'flows/remove':
                if (typeof update.payload === 'string') this.remove([update.payload]);
                break;
            case 'flows/reset':
                this.reset();
                this.load(this.generation);
                break;
        }
    }

    private upsert(flow: MitmFlow): void {
        const summary = summarize(flow);
        if (!summary) return;
        this.flows.set(flow.id, summary);
        this.raw.set(flow.id, flow);
        this.pending.set(flow.id, summary);
        if (this.flows.size > MAX_FLOWS) {
            const excess = [...this.flows.keys()].slice(0, this.flows.size - MAX_FLOWS);
            this.remove(excess);
        }
        this.schedule();
    }

    private remove(ids: string[]): void {
        for (const id of ids) {
            this.flows.delete(id);
            this.raw.delete(id);
            this.pending.delete(id);
        }
        this.emitEvent({ type: 'removed', ids });
    }

    private reset(): void {
        this.flows.clear();
        this.raw.clear();
        this.pending.clear();
        this.emitEvent({ type: 'reset' });
    }

    private schedule(): void {
        if (this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            if (!this.pending.size) return;
            const flows = [...this.pending.values()];
            this.pending.clear();
            this.emitEvent({ type: 'flows', flows });
        }, BATCH_MS);
    }

    private emitEvent(event: TrafficEvent): void {
        this.emit('event', event);
    }
}
