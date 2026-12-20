import { Page } from '@playwright/test';
import { answerPrompt, expect, test } from './fixtures';

/** The tab bar's API, for opening a page tab next to the Scheduler. */
type ShellWindow = Window & { electronAPI: { createTab(options: { url: string }): Promise<unknown>; getTabs(): Promise<{ id: string; url: string }[]>; switchTab(id: string): Promise<void> } };

async function addToCollection(page: Page, label: string): Promise<void> {
    await page.locator('.tree-collection').click({ button: 'right' });
    await page.locator('.context-menu').getByRole('menuitem', { name: label }).click();
}

test('sends a request, a WebSocket and keeps them in a collection', async ({ scheduler: page, bench }) => {
    await page.locator('.rail-btn[title="Collections"]').click();
    await page.getByRole('button', { name: 'New collection' }).first().click();
    await answerPrompt(page, 'Shop API', 'Create');
    await expect(page.locator('.tree-collection')).toContainText('Shop API');

    await addToCollection(page, 'Add request');
    const editor = page.locator('.editor-panel');
    await editor.locator('.url-input').fill(bench.url('/echo?from=collection'));
    await editor.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(editor.locator('.exchange-view, .exchange').first()).toContainText('200');
    await expect(editor).toContainText('"from": "collection"');

    await addToCollection(page, 'Add WebSocket');
    await editor.getByPlaceholder('wss://echo.example.com/socket').fill(bench.wsUrl);
    await editor.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(editor).toContainText('101');
    await expect(editor).toContainText('"type": "hello"');

    // Both are listed with their kind, and the filter finds them by address.
    await expect(page.locator('.tree-request')).toHaveText([/GET\s*New request/, /WS\s*New WebSocket/]);
    await page.getByPlaceholder('Filter by name or address').fill(bench.wsUrl.split('//')[1]);
    await expect(page.locator('.tree-request')).toHaveCount(1);
});

test('sends as one tab, with the cookies only that tab has', async ({ app, scheduler: page, bench }) => {
    // Tabs of the default profile keep their own cookies, so only this tab is signed in.
    const shell = await app.firstWindow();
    await shell.evaluate(url => (window as unknown as ShellWindow).electronAPI.createTab({ url }), bench.url('/sign-in-page'));
    await expect.poll(() => app.evaluate(({ webContents }) => webContents.getAllWebContents().some(w => w.getTitle() === 'Signed in'))).toBe(true);
    await shell.evaluate(async () => {
        const api = (window as unknown as ShellWindow).electronAPI;
        const scheduler = (await api.getTabs()).find(t => t.url.startsWith('flowtap://scheduler'));
        if (scheduler) await api.switchTab(scheduler.id);
    });

    await page.locator('.rail-btn[title="Collections"]').click();
    await page.getByRole('button', { name: 'New collection' }).first().click();
    await answerPrompt(page, 'Account', 'Create');
    await addToCollection(page, 'Add request');
    const editor = page.locator('.editor-panel');
    await editor.locator('.url-input').fill(bench.url('/whoami'));

    await editor.locator('button.send-as').click();
    await page.getByRole('option', { name: /Tab: Signed in/ }).click();
    await editor.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(editor).toContainText('sid=tab-session');

    await editor.locator('button.send-as').click();
    await page.getByRole('option', { name: /^Default/ }).click();
    await editor.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(editor).toContainText('"cookie": ""');
});
