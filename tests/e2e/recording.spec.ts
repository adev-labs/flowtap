import * as fs from 'fs';
import * as http from 'http';
import { expect, MITMWEB, runWorkflow, SchedulerWindow, test } from './fixtures';

/** Sends a request through the inspector's proxy, as a browser or app set to use it would. */
function viaProxy(proxy: string, method: string, url: string, headers: Record<string, string> = {}, body = ''): Promise<{ status: number; text: string }> {
    const [host, port] = proxy.split(':');
    return new Promise((resolve, reject) => {
        const request = http.request({ host, port: Number(port), method, path: url, headers: { ...headers, host: new URL(url).host } }, response => {
            let text = '';
            response.on('data', chunk => { text += chunk; });
            response.on('end', () => resolve({ status: response.statusCode || 0, text }));
        });
        request.on('error', reject);
        request.end(body);
    });
}

test('records API calls through the inspector into a workflow that passes', async ({ scheduler: page, bench }) => {
    test.skip(!fs.existsSync(MITMWEB), 'needs the traffic inspector: run npm run setup:proxy');

    await page.getByRole('button', { name: 'Record traffic into a workflow' }).click();
    await page.locator('.modal').getByPlaceholder('api.example.com or *example.com/v1/*').fill(bench.host);
    await page.locator('.modal').getByRole('button', { name: 'Start recording' }).click();
    await expect(page.locator('.recording-pill')).toBeVisible({ timeout: 60_000 });

    const info = await page.evaluate(() => (window as unknown as SchedulerWindow).schedulerAPI.getInspectorInfo());
    const proxy = info.proxyAddress!;
    const signIn = await viaProxy(proxy, 'POST', bench.url('/token'), { 'content-type': 'application/x-www-form-urlencoded' }, 'username=ann&password=pw');
    const token = JSON.parse(signIn.text).access_token;
    expect(await viaProxy(proxy, 'GET', bench.url('/me'), { authorization: `Bearer ${token}` })).toMatchObject({ status: 200 });
    expect(await viaProxy(proxy, 'GET', bench.url('/items'))).toMatchObject({ status: 200 });
    // Not an API call, so not recorded.
    expect(await viaProxy(proxy, 'GET', bench.url('/static/app.js'))).toMatchObject({ status: 404 });

    await expect(page.locator('.recording-pill')).toContainText('3');
    await page.locator('.recording-pill').getByRole('button', { name: 'Stop' }).click();
    await expect(page.locator('.workflow-title')).toContainText('Recording');
    await expect(page.locator('.node')).toHaveCount(4);

    // The token from /token is a variable that /me sends, and the replay passes.
    const workflows = await page.evaluate(() => (window as unknown as SchedulerWindow).schedulerAPI.listWorkflows());
    const recorded = workflows.find(w => w.name.startsWith('Recording'))!;
    const me = recorded.nodes.find(n => n.name === 'GET /me')!;
    expect(me.type === 'request' && me.data.request.headers.find(h => h.key === 'authorization')?.value).toBe('Bearer {{ accessToken }}');
    expect(await runWorkflow(page)).toBe('passed');
});
