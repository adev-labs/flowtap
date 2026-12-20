import * as fs from 'fs';
import { ElectronApplication, Page } from '@playwright/test';
import type { Collection, CollectionRequest } from '../../src/shared/scheduler';
import { expect, MITMWEB, SchedulerWindow, test } from './fixtures';

type ShellWindow = Window & { electronAPI: { createTab(options: { url: string }): Promise<unknown> } };

async function openTab(app: ElectronApplication, url: string): Promise<Page> {
    const shell = await app.firstWindow();
    await shell.waitForLoadState('domcontentloaded');
    const opened = app.context().waitForEvent('page', page => page.url().startsWith(url));
    await shell.evaluate(u => (window as unknown as ShellWindow).electronAPI.createTab({ url: u }), url);
    return opened;
}

test('filters, sorts, sends again and keeps a captured request in a collection', async ({ app, bench }) => {
    test.skip(!fs.existsSync(MITMWEB), 'needs the traffic inspector: run npm run setup:proxy');

    const site = await openTab(app, bench.url('/sign-in-page'));
    await site.waitForLoadState('load');
    const capture = await openTab(app, 'flowtap://capture');
    const row = capture.locator('.capture-row', { hasText: 'Signed in' });
    await row.locator('.toggle').click();
    await expect(row.getByRole('button', { name: 'Show traffic' })).toBeVisible({ timeout: 60_000 });

    // Requests of the page, once it uses the inspector: a JSON POST, a 404 and a list.
    await expect.poll(async () => {
        try {
            return await site.evaluate(async base => {
                await fetch(`${base}/echo?step=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order: 42 }) });
                await fetch(`${base}/missing`);
                return (await fetch(`${base}/items`)).status;
            }, bench.url(''));
        } catch {
            return 0;
        }
    }).toBe(200);

    const opened = app.context().waitForEvent('page', page => page.url().startsWith('flowtap://traffic'));
    await row.getByRole('button', { name: 'Show traffic' }).click();
    const traffic = await opened;
    const rows = traffic.locator('.traffic-rows .traffic-row');
    await expect(traffic.locator('.traffic-rows')).toContainText('/items', { timeout: 30_000 });

    // Status filter: client errors only.
    await traffic.locator('.segmented').getByRole('radio', { name: '4xx' }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('/missing');
    await traffic.locator('.segmented').getByRole('radio', { name: 'All' }).click();

    // Sorting by status puts the 404 first; a third click goes back to the order they happened in.
    const statusHeader = traffic.locator('.traffic-head .c-status');
    await statusHeader.click();
    await expect(rows.first()).toContainText('404');
    await statusHeader.click();
    await statusHeader.click();
    await expect(rows.first()).toContainText('/sign-in-page');

    // Send again: a copy goes out and is listed as a new request.
    await rows.filter({ hasText: '/echo' }).click();
    const details = traffic.locator('.traffic-details');
    await expect(details.locator('.code-block')).toContainText('order');
    await details.getByRole('button', { name: 'Send again' }).click();
    await expect(rows.filter({ hasText: '/echo' })).toHaveCount(2, { timeout: 15_000 });
    await expect(rows.filter({ hasText: '/echo' }).last().locator('[title="Sent again"]')).toBeVisible();

    // Save to collection: a new collection with the request, ready to edit and run.
    await details.getByRole('button', { name: 'Save to collection' }).click();
    const modal = traffic.locator('.modal');
    await modal.locator('input').first().fill('Create order');
    await modal.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(modal).toHaveCount(0);

    const scheduler = await openTab(app, 'flowtap://scheduler');
    await scheduler.waitForLoadState('domcontentloaded');
    const collections = await scheduler.evaluate(() => (window as unknown as SchedulerWindow).schedulerAPI.listCollections()) as Collection[];
    const saved = collections.find(c => c.name === 'Captured requests');
    const item = saved?.items[0] as CollectionRequest | undefined;
    expect(item?.name).toBe('Create order');
    expect(item?.request).toMatchObject({ method: 'POST', url: bench.url('/echo'), query: [{ key: 'step', value: '1', enabled: true }] });
    expect(item?.request.body.mode).toBe('json');
    expect(item?.assertions[0]).toMatchObject({ source: 'status', operator: 'equals', expected: '200' });
});
