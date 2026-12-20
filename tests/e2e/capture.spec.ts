import * as fs from 'fs';
import { ElectronApplication, Page } from '@playwright/test';
import type { CaptureApi } from '../../src/shared/capture';
import { expect, MITMWEB, test } from './fixtures';

type ShellWindow = Window & { electronAPI: { createTab(options: { url: string }): Promise<unknown> } };
type CaptureWindow = Window & { captureAPI: CaptureApi };

/** Opens a page in a new tab and returns it once it is there. */
async function openTab(app: ElectronApplication, url: string): Promise<Page> {
    const shell = await app.firstWindow();
    await shell.waitForLoadState('domcontentloaded');
    const opened = app.context().waitForEvent('page', page => page.url().startsWith(url));
    await shell.evaluate(u => (window as unknown as ShellWindow).electronAPI.createTab({ url: u }), url);
    return opened;
}

test('inspects one tab from the Capture page, and the Traffic page shows only its traffic', async ({ app, bench }) => {
    test.skip(!fs.existsSync(MITMWEB), 'needs the traffic inspector: run npm run setup:proxy');

    const site = await openTab(app, bench.url('/sign-in-page'));
    await site.waitForLoadState('load');
    // A second tab, whose traffic must stay out of the first one's.
    const other = await openTab(app, bench.url('/items'));
    await other.waitForLoadState('load');

    const capture = await openTab(app, 'flowtap://capture');
    const row = capture.locator('.capture-row', { hasText: 'Signed in' });
    await row.locator('.toggle').click();
    await expect(row.getByRole('button', { name: 'Show traffic' })).toBeVisible({ timeout: 60_000 });

    // Turning it on reloads the page through the inspector; the session keeps its cookie.
    await expect.poll(async () => {
        try {
            return (await site.evaluate(async url => (await fetch(url)).json(), bench.url('/whoami'))).cookie;
        } catch {
            return 'reloading';
        }
    }).toBe('sid=tab-session');
    const state = await capture.evaluate(() => (window as unknown as CaptureWindow).captureAPI.state());
    expect(state.tabs.find(tab => tab.name === 'Signed in')?.inspected).toBe(true);
    expect(state.tabs.find(tab => tab.url.endsWith('/items'))?.inspected).toBe(false);

    // Show traffic opens Flowtap's Traffic page with only this tab's requests.
    const trafficOpened = app.context().waitForEvent('page', page => page.url().startsWith('flowtap://traffic'));
    await row.getByRole('button', { name: 'Show traffic' }).click();
    const traffic = await trafficOpened;
    const rows = traffic.locator('.traffic-rows');
    await expect(rows).toContainText('/sign-in-page', { timeout: 30_000 });
    await expect(rows).toContainText('/whoami');
    await expect(rows).not.toContainText('/items');
    await expect(traffic.locator('.traffic-source')).toContainText('Signed in');

    // The details of a request: its headers and body.
    await rows.locator('.traffic-row', { hasText: '/whoami' }).first().click();
    const details = traffic.locator('.traffic-details');
    await expect(details).toContainText('200');
    await expect(details.locator('.code-block')).toContainText('sid=tab-session');
    await details.getByRole('tab', { name: /Request/ }).click();
    await expect(details.locator('.header-table')).toContainText('Cookie');

    // The text filter narrows the list by URL, whatever the source.
    await traffic.locator('.traffic-source').click();
    await traffic.locator('.dropdown-item', { hasText: 'All sources' }).click();
    await traffic.locator('.traffic-search').fill('whoami');
    await expect(rows.locator('.traffic-row')).not.toHaveCount(0);
    await expect(rows).not.toContainText('/sign-in-page');

    // mitmweb stays one click away, filtered the same way.
    await traffic.locator('.traffic-source').click();
    await traffic.locator('.dropdown-item', { hasText: 'Signed in' }).click();
    const opened = app.context().waitForEvent('page', page => page.url().includes('#/flows'));
    await traffic.getByRole('button', { name: 'Open in mitmweb' }).click();
    const inspector = await opened;
    const flows = inspector.locator('.flow-table');
    await expect(flows).toContainText('/sign-in-page', { timeout: 30_000 });
    await expect(flows).not.toContainText('/items');
});
