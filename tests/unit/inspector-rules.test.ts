import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtap-rules-'));
const eventsPath = path.join(dir, 'events.jsonl');

jest.mock('../../src/main/managers/mitmproxy-manager', () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            on: () => undefined,
            isRunning: () => false,
            getDataDir: () => dir,
            getEventsPath: () => eventsPath,
            getRulesPath: () => path.join(dir, 'rules.json')
        })
    }
}));

import type { InterceptEvent } from '../../src/main/scheduler/addon-rules';
import InspectorRules from '../../src/main/scheduler/inspector-rules';

const event = (ruleId: string, padding = 0) => JSON.stringify({ ruleId, action: 'mock', timestamp: 0, method: 'GET', url: 'https://a.test/' + 'x'.repeat(padding) }) + '\n';

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('InspectorRules event log', () => {
    it('reads complete lines, counts mock hits and rotates a large log without losing events', async () => {
        const rules = new InspectorRules();
        const read = () => (rules as unknown as { readEvents(): Promise<void> }).readEvents();
        const seen: string[] = [];
        rules.on('event', (e: InterceptEvent) => seen.push(e.ruleId));

        fs.appendFileSync(eventsPath, event('mock:a') + '{"ruleId":"run:partial"');
        await read();
        expect(seen).toEqual(['mock:a']);
        expect(rules.hits).toEqual({ a: 1 });

        // The rest of the partial line, then enough to pass the rotation size.
        fs.appendFileSync(eventsPath, ',"action":"observe"}\n');
        const big = event('mock:b', 1024 * 1024);
        for (let i = 0; i < 9; i++) fs.appendFileSync(eventsPath, big);
        await read();
        expect(seen.slice(1)).toEqual(['run:partial', ...Array(9).fill('mock:b')]);
        expect(fs.existsSync(`${eventsPath}.1`)).toBe(true);

        // A line that reached the old file after it was moved, and one in the new file.
        fs.appendFileSync(`${eventsPath}.1`, event('mock:late'));
        fs.appendFileSync(eventsPath, event('mock:new'));
        await read();
        expect(seen.slice(-2)).toEqual(['mock:late', 'mock:new']);
        expect(fs.existsSync(`${eventsPath}.1`)).toBe(false);
        expect(rules.hits).toEqual({ a: 1, b: 9, late: 1, new: 1 });
    });
});
