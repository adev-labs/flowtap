import { answerPrompt, expect, SchedulerWindow, test } from './fixtures';

test('turns a monitor on in the workflow settings and keeps it', async ({ scheduler: page }) => {
    await page.getByRole('button', { name: 'New workflow' }).first().click();
    await answerPrompt(page, 'Hourly check', 'Create');
    await page.locator('.workflow-title').click();

    const settings = page.locator('.editor-panel');
    await settings.getByText('Run on a schedule').click();
    await expect(settings.locator('.monitor-status')).toContainText('Next run');
    await expect(page.locator('.list-item', { hasText: 'Hourly check' }).locator('.monitor-mark')).toBeVisible();

    // Every day at a time, on weekdays only.
    await settings.getByRole('button', { name: 'Every hour' }).click();
    await page.getByRole('option', { name: 'Every day at…' }).click();
    for (const day of ['Sat', 'Sun']) await settings.getByRole('button', { name: day, exact: true }).click();

    await expect.poll(async () => (await page.evaluate(() => (window as unknown as SchedulerWindow).schedulerAPI.listMonitors()))[0]?.schedule)
        .toEqual({ kind: 'daily', time: '09:00', days: [1, 2, 3, 4, 5] });

    // The monitor outlives the page.
    await page.reload();
    await page.locator('.workflow-title').click();
    await expect(page.locator('.editor-panel .monitor-status')).toContainText(/Next run (Mon|Tue|Wed|Thu|Fri|\d)/);
});
