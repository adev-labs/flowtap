import { defineConfig } from '@playwright/test';

/*
 * End-to-end tests drive the built app (npm run build first) through Electron.
 * Each test starts the app with a fresh user-data folder, so they share nothing.
 */
export default defineConfig({
    testDir: 'tests/e2e',
    timeout: 90_000,
    expect: { timeout: 15_000 },
    workers: 1,
    forbidOnly: !!process.env.CI,
    retries: process.env.CI ? 1 : 0,
    reporter: process.env.CI ? [['list'], ['github']] : 'list',
    outputDir: 'test-results',
    use: { trace: 'retain-on-failure' }
});
