import { answerPrompt, connect, expect, runWorkflow, SchedulerWindow, test } from './fixtures';

test('builds a workflow on the canvas and runs it', async ({ scheduler: page, bench }) => {
    await page.getByRole('button', { name: 'New workflow' }).first().click();
    await answerPrompt(page, 'Shop smoke test', 'Create');
    await expect(page.locator('.workflow-title')).toContainText('Shop smoke test');

    await page.locator('.palette-item[title^="Request —"]').click();
    const inspector = page.locator('.editor-panel .inspector, .inspector').first();
    await inspector.locator('.url-input').fill(bench.url('/items'));
    await connect(page, 'Start', 'Request');

    expect(await runWorkflow(page)).toBe('passed');
    await expect(page.locator('.run-steps')).toContainText('Request');

    // The canvas saved what was built: one link from Start, and the request's URL.
    const saved = await page.evaluate(() => (window as unknown as SchedulerWindow).schedulerAPI.listWorkflows());
    const workflow = saved.find(w => w.name === 'Shop smoke test')!;
    expect(workflow.links).toHaveLength(1);
    const request = workflow.nodes.find(n => n.type === 'request')!;
    expect(request.type === 'request' && request.data.request.url).toBe(bench.url('/items'));
});

test('a failing check fails the run and shows why', async ({ scheduler: page, bench }) => {
    await page.getByRole('button', { name: 'New workflow' }).first().click();
    await answerPrompt(page, 'Needs a token', 'Create');
    await page.locator('.palette-item[title^="Request —"]').click();
    await page.locator('.inspector .url-input').first().fill(bench.url('/me'));
    await connect(page, 'Start', 'Request');

    expect(await runWorkflow(page)).toBe('failed');
    await expect(page.locator('.run-body')).toContainText('401');
});
