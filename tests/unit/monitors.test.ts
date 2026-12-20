import { MonitorDeps, MonitorScheduler, nextRunAt, parseTime, shouldNotify } from '../../src/main/scheduler/monitors';
import { Monitor, MonitorStatus, RunRecord, RunStatus } from '../../src/shared/scheduler';

const MINUTE = 60_000;
const at = (y: number, m: number, d: number, h: number, min: number) => new Date(y, m - 1, d, h, min).getTime();

function monitor(partial: Partial<Monitor> = {}): Monitor {
    return { workflowId: 'w1', enabled: true, schedule: { kind: 'interval', minutes: 15 }, environmentId: null, notify: 'failures', since: 0, ...partial };
}

describe('monitor schedules', () => {
    test('reads times of day', () => {
        expect(parseTime('09:30')).toBe(570);
        expect(parseTime('7:05')).toBe(425);
        expect(parseTime('24:00')).toBeNull();
        expect(parseTime('9.30')).toBeNull();
    });

    test('intervals count from the anchor and skip the turns that were missed', () => {
        const schedule = { kind: 'interval' as const, minutes: 15 };
        expect(nextRunAt(schedule, 0, 0)).toBe(15 * MINUTE);
        expect(nextRunAt(schedule, 0, 15 * MINUTE)).toBe(30 * MINUTE);
        // Closed for an hour and a bit: the next turn is the next one on the grid, not four at once.
        expect(nextRunAt(schedule, 0, 70 * MINUTE)).toBe(75 * MINUTE);
    });

    test('daily schedules pick the next allowed day', () => {
        const weekdays = { kind: 'daily' as const, time: '09:00', days: [1, 2, 3, 4, 5] };
        // Friday 2026-12-18 10:00 -> Monday 2026-12-21 09:00
        expect(nextRunAt(weekdays, 0, at(2026, 12, 18, 10, 0))).toBe(at(2026, 12, 21, 9, 0));
        // Monday 08:00 -> the same day
        expect(nextRunAt(weekdays, 0, at(2026, 12, 21, 8, 0))).toBe(at(2026, 12, 21, 9, 0));
        expect(nextRunAt({ kind: 'daily', time: '23:30', days: [] }, 0, at(2026, 12, 21, 23, 30))).toBe(at(2026, 12, 22, 23, 30));
        expect(nextRunAt({ kind: 'daily', time: 'soon', days: [] }, 0, 0)).toBeNull();
    });

    test('notifies on failures, or only when the result changes', () => {
        expect(shouldNotify(monitor({ notify: 'failures' }), 'failed', 'failed')).toBe(true);
        expect(shouldNotify(monitor({ notify: 'failures' }), 'passed', 'failed')).toBe(false);
        expect(shouldNotify(monitor({ notify: 'changes' }), 'failed', 'failed')).toBe(false);
        expect(shouldNotify(monitor({ notify: 'changes' }), 'failed', 'passed')).toBe(true);
        expect(shouldNotify(monitor({ notify: 'changes' }), 'passed', 'error')).toBe(true);
        expect(shouldNotify(monitor({ notify: 'changes' }), 'passed', undefined)).toBe(false);
        expect(shouldNotify(monitor({ notify: 'changes' }), 'error', undefined)).toBe(true);
        expect(shouldNotify(monitor({ notify: 'never' }), 'failed', 'passed')).toBe(false);
    });
});

describe('monitor scheduler', () => {
    function setup(initial: Monitor[], outcomes: RunStatus[] = ['passed']) {
        let now = 0;
        let stored = initial.map(m => ({ ...m }));
        let timer: { callback: () => void; due: number } | null = null;
        const runs: string[] = [];
        const notes: string[] = [];
        const events: MonitorStatus[][] = [];
        let busy = false;
        const deps: MonitorDeps = {
            now: () => now,
            setTimer: (callback, ms) => (timer = { callback, due: now + ms }),
            clearTimer: () => { timer = null; },
            load: () => JSON.parse(JSON.stringify(stored)),
            save: monitors => { stored = JSON.parse(JSON.stringify(monitors)); },
            workflowExists: id => id !== 'gone',
            workflowName: () => 'Checkout',
            isRunning: () => busy,
            run: async m => {
                runs.push(`${m.workflowId}@${now / MINUTE}`);
                const status = outcomes.shift() ?? 'passed';
                return { id: `r${runs.length}`, workflowId: m.workflowId, startedAt: now, status, steps: status === 'passed' ? [] : [{ nodeName: 'Pay', status: 'failed', message: 'Status equals 200 failed' }] } as unknown as RunRecord;
            },
            notify: (title, body) => notes.push(`${title}: ${body}`),
            changed: list => events.push(list)
        };
        const scheduler = new MonitorScheduler(deps);
        const advance = async (minutes: number) => {
            const end = now + minutes * MINUTE;
            while (timer && timer.due <= end) {
                now = timer.due;
                const { callback } = timer;
                timer = null;
                callback();
                await new Promise(resolve => setImmediate(resolve));
            }
            now = end;
        };
        return { scheduler, advance, runs, notes, events, stored: () => stored, setBusy: (value: boolean) => { busy = value; } };
    }

    test('runs each monitor when due and records the result', async () => {
        const t = setup([monitor(), monitor({ workflowId: 'w2', schedule: { kind: 'interval', minutes: 40 } })]);
        t.scheduler.start();
        await t.advance(60);
        expect(t.runs).toEqual(['w1@15', 'w1@30', 'w2@40', 'w1@45', 'w1@60']);
        expect(t.stored().find(m => m.workflowId === 'w2')!.last).toMatchObject({ status: 'passed', at: 40 * MINUTE });
        expect(t.scheduler.list().find(m => m.workflowId === 'w1')!.nextRunAt).toBe(75 * MINUTE);
    });

    test('skips a turn while the workflow is still running, then keeps the rhythm', async () => {
        const t = setup([monitor()]);
        t.scheduler.start();
        t.setBusy(true);
        await t.advance(20);
        t.setBusy(false);
        await t.advance(15);
        expect(t.runs).toEqual(['w1@30']);
    });

    test('leaves out monitors that are off or whose workflow is gone, and stops with the app', async () => {
        const t = setup([monitor({ enabled: false }), monitor({ workflowId: 'gone' })]);
        t.scheduler.start();
        expect(t.scheduler.list().map(m => m.nextRunAt)).toEqual([null, null]);
        await t.advance(60);
        expect(t.runs).toEqual([]);

        const u = setup([monitor()]);
        u.scheduler.start();
        u.scheduler.stop();
        await u.advance(60);
        expect(u.runs).toEqual([]);
    });

    test('notifies when a run fails and, for changes, when it passes again', async () => {
        const t = setup([monitor({ notify: 'changes' })], ['passed', 'failed', 'failed', 'passed']);
        t.scheduler.start();
        await t.advance(60);
        expect(t.notes).toEqual(['Checkout failed: Pay: Status equals 200 failed', 'Checkout passes again: The monitored workflow passed.']);
    });

    test('a changed schedule starts counting again, and the last result is kept', async () => {
        const t = setup([monitor()]);
        t.scheduler.start();
        await t.advance(16);
        expect(t.runs).toEqual(['w1@15']);
        t.scheduler.save({ ...monitor(), schedule: { kind: 'interval', minutes: 60 }, last: undefined });
        expect(t.stored()[0].since).toBe(16 * MINUTE);
        expect(t.stored()[0].last).toMatchObject({ status: 'passed' });
        await t.advance(60);
        expect(t.runs).toEqual(['w1@15', 'w1@76']);
        expect(t.events.length).toBeGreaterThan(0);
        expect(t.scheduler.remove('w1')).toEqual([]);
    });
});
