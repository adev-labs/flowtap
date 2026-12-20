import { test as base, expect, _electron as electron, ElectronApplication, Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as path from 'path';
import { WebSocketServer } from 'ws';

export const ROOT = path.resolve(__dirname, '..', '..');
const TOKEN = 'tok-5f2a9c1e7b';

/** A small API for the app to talk to: a token, a resource behind it, a list and a WebSocket. */
export interface Bench {
    url(pathname: string): string;
    wsUrl: string;
    host: string;
    close(): Promise<void>;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
}

async function startBench(): Promise<Bench> {
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const url = new URL(req.url || '/', 'http://bench');
            const body = Buffer.concat(chunks).toString();
            switch (url.pathname) {
                case '/items':
                    return json(res, 200, [{ id: 1, name: 'Tea', price: 3.5 }, { id: 2, name: 'Cake', price: 4 }]);
                case '/token': {
                    const form = new URLSearchParams(body);
                    return form.get('username') === 'ann' && form.get('password') === 'pw'
                        ? json(res, 200, { access_token: TOKEN, token_type: 'Bearer' })
                        : json(res, 401, { error: 'invalid_grant' });
                }
                case '/me':
                    return req.headers.authorization === `Bearer ${TOKEN}` ? json(res, 200, { user: 'ann', plan: 'pro' }) : json(res, 401, { error: 'no token' });
                case '/sign-in-page':
                    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=tab-session; Path=/' });
                    return res.end('<title>Signed in</title><p>Signed in</p>');
                case '/whoami':
                    return json(res, 200, { cookie: req.headers.cookie || '' });
                case '/echo':
                    return json(res, 200, { method: req.method, query: Object.fromEntries(url.searchParams), body });
                default:
                    return json(res, 404, { error: 'not found' });
            }
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const sockets = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>(resolve => sockets.once('listening', resolve));
    sockets.on('connection', socket => {
        socket.send(JSON.stringify({ type: 'hello' }));
        socket.on('message', data => socket.send(JSON.stringify({ type: 'echo', data: data.toString() })));
    });

    return {
        url: pathname => `http://127.0.0.1:${port}${pathname}`,
        wsUrl: `ws://127.0.0.1:${(sockets.address() as AddressInfo).port}`,
        host: `127.0.0.1:${port}`,
        close: async () => {
            for (const client of sockets.clients) client.terminate();
            await new Promise(resolve => sockets.close(resolve));
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    };
}

/** The mitmweb of proxy/.venv, which the app runs from source; tests of the inspector need it. */
export const MITMWEB = path.join(ROOT, 'proxy', '.venv', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'mitmweb.exe' : 'mitmweb');

async function schedulerPage(app: ElectronApplication): Promise<Page> {
    const shell = await app.firstWindow();
    await shell.waitForLoadState('domcontentloaded');
    const existing = app.context().pages().find(page => page.url().startsWith('flowtap://scheduler'));
    if (existing) return existing;
    const opened = app.context().waitForEvent('page', page => page.url().startsWith('flowtap://scheduler'));
    await shell.evaluate(() => (window as unknown as { electronAPI: { createTab(options: { url: string }): Promise<unknown> } }).electronAPI.createTab({ url: 'flowtap://scheduler' }));
    return opened;
}

export const test = base.extend<{ app: ElectronApplication; scheduler: Page }, { bench: Bench }>({
    bench: [async ({}, use) => {
        const bench = await startBench();
        await use(bench);
        await bench.close();
    }, { scope: 'worker' }],

    app: async ({}, use, testInfo) => {
        const args = [ROOT, `--user-data-dir=${testInfo.outputPath('user-data')}`];
        // Ubuntu's AppArmor keeps the Chromium sandbox from starting on CI runners.
        if (process.platform === 'linux' && process.env.CI) args.push('--no-sandbox');
        const app = await electron.launch({ args, cwd: ROOT });
        // Room for the side panel, the canvas and the node editor side by side.
        await app.firstWindow();
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1600, height: 1000 }));
        await use(app);
        await app.close();
    },

    scheduler: async ({ app }, use) => {
        const page = await schedulerPage(app);
        await page.locator('.rail-btn').first().waitFor();
        await use(page);
    }
});

export { expect };

/** The scheduler API of the page, for setting up state and reading results. */
export type SchedulerWindow = Window & { schedulerAPI: import('../../src/shared/scheduler').SchedulerApi };

/** Answers the page's prompt dialog. */
export async function answerPrompt(page: Page, value: string, confirm: string): Promise<void> {
    const dialog = page.locator('.modal');
    await dialog.locator('input, textarea').first().fill(value);
    await dialog.getByRole('button', { name: confirm, exact: true }).click();
    await expect(dialog).toHaveCount(0);
}

/** Drags a connection from one node's output port to another node's input. */
export async function connect(page: Page, fromNode: string, toNode: string): Promise<void> {
    const from = page.locator('.node', { hasText: fromNode }).locator('.port-out').first();
    const to = page.locator('.node', { hasText: toNode }).locator('.port-in');
    const a = await from.boundingBox();
    const b = await to.boundingBox();
    if (!a || !b) throw new Error('Port not visible');
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
    await page.mouse.up();
}

/** Runs the open workflow from the toolbar and returns how the run ended. */
export async function runWorkflow(page: Page): Promise<string> {
    await page.locator('.toolbar').getByRole('button', { name: 'Run', exact: true }).click();
    return runStatus(page);
}

/** Waits for the latest run of the open workflow to end and returns its status. */
export async function runStatus(page: Page): Promise<string> {
    const pill = page.locator('.run-header .status-pill');
    await expect(pill).not.toHaveText(/running/, { timeout: 30_000 });
    return (await pill.textContent()) || '';
}

export function readJson<T>(file: string): T {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}
