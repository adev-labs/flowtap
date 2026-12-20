import { app, BrowserWindow, dialog, ipcMain, webContents } from 'electron';
import * as fs from 'fs';
import { newCollectionRequest, newAssertion } from '../../shared/scheduler-defaults';
import { inspectorFilter, TRAFFIC_EVENT_CHANNEL, TRAFFIC_INVOKE_CHANNEL, TRAFFIC_METHODS, TRAFFIC_PAGE, TrafficApi, TrafficDetails, TrafficEvent, TrafficState } from '../../shared/traffic';
import SessionManager from '../managers/session-manager';
import { requestFromExchange } from '../scheduler/recording';
import type SchedulerService from '../scheduler/service';
import TrafficService from '../traffic/traffic-service';

/** The Traffic page: the requests that went through the inspector, from TrafficService. */
export default class TrafficController implements TrafficApi {
    private service = TrafficService.getInstance();

    constructor(private sessions: SessionManager, private scheduler: SchedulerService) {}

    register(): void {
        const methods = new Set<string>(TRAFFIC_METHODS);
        ipcMain.handle(TRAFFIC_INVOKE_CHANNEL, (event, method: string, ...args: unknown[]) => {
            if (!event.senderFrame?.url.startsWith(TRAFFIC_PAGE)) throw new Error('Not allowed');
            if (!methods.has(method)) throw new Error(`Unknown traffic method "${method}"`);
            const fn = this[method as keyof TrafficApi] as (...a: unknown[]) => Promise<unknown>;
            return fn.apply(this, args);
        });
        this.service.on('event', (event: TrafficEvent) => {
            for (const contents of webContents.getAllWebContents()) {
                if (!contents.isDestroyed() && contents.getURL().startsWith(TRAFFIC_PAGE)) contents.send(TRAFFIC_EVENT_CHANNEL, event);
            }
        });
    }

    async state(): Promise<TrafficState> {
        return { running: this.service.isRunning(), flows: this.service.list() };
    }

    async details(id: string): Promise<TrafficDetails | null> {
        return typeof id === 'string' ? this.service.details(id) : null;
    }

    async clear(): Promise<void> {
        await this.service.clear();
    }

    async openInspector(sourceKey?: string): Promise<void> {
        const filter = typeof sourceKey === 'string' ? inspectorFilter(sourceKey) : '';
        await this.sessions.openInspector(filter || undefined);
    }

    async replay(id: string): Promise<void> {
        if (typeof id !== 'string') throw new Error('Invalid request');
        await this.service.replay(id);
    }

    async collections(): Promise<{ id: string; name: string }[]> {
        return (await this.scheduler.listCollections()).map(c => ({ id: c.id, name: c.name }));
    }

    async saveToCollection(id: string, target: { collectionId?: string; newName?: string }, name: string): Promise<string> {
        const exchange = typeof id === 'string' ? await this.service.exchange(id) : null;
        if (!exchange) throw new Error('The inspector no longer has this request');
        const item = newCollectionRequest({
            name: typeof name === 'string' && name.trim() ? name.trim() : `${exchange.method} ${new URL(exchange.url).pathname}`,
            request: requestFromExchange(exchange),
            // The status it got when captured, as a first check.
            assertions: exchange.status ? [newAssertion({ source: 'status', operator: 'equals', expected: String(exchange.status) })] : [],
            example: exchange.responseBody || ''
        });
        const collection = this.scheduler.addToCollection({
            collectionId: typeof target?.collectionId === 'string' ? target.collectionId : undefined,
            newName: typeof target?.newName === 'string' ? target.newName : undefined
        }, item);
        return collection.name;
    }

    async exportHar(ids: string[]): Promise<boolean> {
        if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new Error('Invalid requests');
        const parent = BrowserWindow.getFocusedWindow();
        const options = { defaultPath: `flowtap-traffic-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.har`, filters: [{ name: 'HAR', extensions: ['har'] }] };
        const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) return false;
        const har = await this.service.har(ids, app.getVersion());
        await fs.promises.writeFile(result.filePath, JSON.stringify(har, null, 2), 'utf-8');
        return true;
    }
}
