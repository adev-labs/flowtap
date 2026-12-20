import { EventEmitter } from 'events';
import * as fs from 'fs';
import { Logger, errorMessage } from '../../shared/logger';
import MitmproxyManager from '../managers/mitmproxy-manager';
import type { AddonRule, InterceptEvent } from './addon-rules';

const POLL_INTERVAL_MS = 200;
/** A fully read event log larger than this is moved aside, so it never grows without bound. */
const ROTATE_EVENTS_BYTES = 8 * 1024 * 1024;

/**
 * Owns the rules file shared with the proxy addon and follows its event log.
 *
 * Workflow rules come before library mocks, so a running workflow can override
 * a mock for the same URL. The file is rewritten atomically on every change.
 * Emits 'event' with every InterceptEvent and 'hits' when mock counters change.
 */
export default class InspectorRules extends EventEmitter {
    private workflowRules = new Map<string, AddonRule>();
    private mockRules: AddonRule[] = [];
    private writeQueue: Promise<void> = Promise.resolve();
    private eventsOffset = 0;
    private pollTimer: NodeJS.Timeout | null = null;
    private polling = false;
    /** A rotated log, read once more for lines written while it was being moved. */
    private rotated: { path: string; offset: number } | null = null;
    readonly hits: Record<string, number> = {};

    constructor() {
        super();
        const mitm = MitmproxyManager.getInstance();
        this.resetEvents();
        this.flush();
        mitm.on('started', () => {
            this.resetEvents();
            this.flush();
            this.startPolling();
        });
        if (mitm.isRunning()) this.startPolling();
    }

    setWorkflowRule(rule: AddonRule): Promise<void> {
        this.workflowRules.set(rule.id, rule);
        return this.flush();
    }

    removeWorkflowRules(prefix: string): Promise<void> {
        let changed = false;
        for (const id of Array.from(this.workflowRules.keys())) {
            if (id.startsWith(prefix)) {
                this.workflowRules.delete(id);
                changed = true;
            }
        }
        return changed ? this.flush() : Promise.resolve();
    }

    setMockRules(rules: AddonRule[]): Promise<void> {
        this.mockRules = rules;
        return this.flush();
    }

    private get mitm(): MitmproxyManager {
        return MitmproxyManager.getInstance();
    }

    private resetEvents(): void {
        this.eventsOffset = 0;
        if (this.rotated) fs.rmSync(this.rotated.path, { force: true });
        this.rotated = null;
        for (const key of Object.keys(this.hits)) delete this.hits[key];
        try {
            fs.mkdirSync(this.mitm.getDataDir(), { recursive: true });
            fs.writeFileSync(this.mitm.getEventsPath(), '');
        } catch (err) {
            Logger.error(`[Inspector] Cannot reset the event log: ${errorMessage(err)}`);
        }
    }

    private flush(): Promise<void> {
        const rules = [...this.workflowRules.values(), ...this.mockRules];
        this.writeQueue = this.writeQueue.then(async () => {
            const target = this.mitm.getRulesPath();
            const temp = `${target}.tmp`;
            try {
                await fs.promises.mkdir(this.mitm.getDataDir(), { recursive: true });
                await fs.promises.writeFile(temp, JSON.stringify({ rules }, null, 2), 'utf-8');
                await fs.promises.rename(temp, target);
            } catch (err) {
                Logger.error(`[Inspector] Cannot write interception rules: ${errorMessage(err)}`);
            }
        });
        return this.writeQueue;
    }

    private startPolling(): void {
        if (this.pollTimer) return;
        this.pollTimer = setInterval(() => {
            if (!this.mitm.isRunning()) {
                clearInterval(this.pollTimer!);
                this.pollTimer = null;
                return;
            }
            this.readEvents().catch(err => Logger.warn(`[Inspector] Cannot read events: ${errorMessage(err)}`));
        }, POLL_INTERVAL_MS);
    }

    private async readEvents(): Promise<void> {
        if (this.polling) return;
        this.polling = true;
        try {
            if (this.rotated) {
                // The addon opens the log for every event, so by now it writes to the new file.
                await this.readFrom(this.rotated.path, this.rotated.offset);
                await fs.promises.rm(this.rotated.path, { force: true });
                this.rotated = null;
            }
            const path = this.mitm.getEventsPath();
            const size = await fs.promises.stat(path).then(s => s.size, () => 0);
            if (size < this.eventsOffset) this.eventsOffset = 0;
            this.eventsOffset = await this.readFrom(path, this.eventsOffset);
            if (this.eventsOffset >= ROTATE_EVENTS_BYTES) {
                const old = `${path}.1`;
                await fs.promises.rename(path, old);
                this.rotated = { path: old, offset: this.eventsOffset };
                this.eventsOffset = 0;
            }
        } finally {
            this.polling = false;
        }
    }

    /** Emits the complete lines after offset and returns the offset after the last one. */
    private async readFrom(path: string, offset: number): Promise<number> {
        const size = await fs.promises.stat(path).then(s => s.size, () => 0);
        if (size <= offset) return offset;
        const handle = await fs.promises.open(path, 'r');
        const buffer = Buffer.alloc(size - offset);
        try {
            await handle.read(buffer, 0, buffer.length, offset);
        } finally {
            await handle.close();
        }

        // Consume complete lines only; a line still being written is read next time.
        const lastNewline = buffer.lastIndexOf(0x0a);
        if (lastNewline === -1) return offset;
        let hitsChanged = false;
        for (const line of buffer.subarray(0, lastNewline).toString('utf-8').split('\n')) {
            let event: InterceptEvent;
            try {
                event = JSON.parse(line);
            } catch {
                continue;
            }
            if (event.ruleId?.startsWith('mock:')) {
                const mockId = event.ruleId.slice('mock:'.length);
                this.hits[mockId] = (this.hits[mockId] || 0) + 1;
                hitsChanged = true;
            }
            this.emit('event', event);
        }
        if (hitsChanged) this.emit('hits');
        return offset + lastNewline + 1;
    }
}
