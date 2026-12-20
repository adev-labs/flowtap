import type { Monitor, MonitorSchedule, MonitorStatus, RunRecord, RunStatus } from '../../shared/scheduler';

/*
 * Monitors run workflows on a schedule while the app is open. Times missed while it was
 * closed or the computer slept are skipped, not caught up: the next run is the next time
 * the schedule names. Nothing here knows about Electron, so it is tested with a fake clock.
 */

const MINUTE = 60_000;
/** The scheduler looks again at least this often, so sleep and clock changes cannot stall it. */
const MAX_WAIT = MINUTE;
/** A turn this recent still runs when the timer fires late; older missed turns are skipped. */
const GRACE = 2 * MINUTE;
export const MIN_INTERVAL_MINUTES = 1;

/** "09:30" as minutes after midnight, or null when it is not a time of day. */
export function parseTime(time: string): number | null {
    const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

/** The first time after `after` that the schedule names, counting intervals from `anchor`. */
export function nextRunAt(schedule: MonitorSchedule, anchor: number, after: number): number | null {
    if (schedule.kind === 'interval') {
        const step = Math.max(MIN_INTERVAL_MINUTES, Math.round(schedule.minutes)) * MINUTE;
        if (!Number.isFinite(step)) return null;
        const periods = Math.max(1, Math.floor((after - anchor) / step) + 1);
        return anchor + periods * step;
    }
    const minutes = parseTime(schedule.time);
    if (minutes === null) return null;
    const days = schedule.days.length ? schedule.days : [0, 1, 2, 3, 4, 5, 6];
    const start = new Date(after);
    for (let offset = 0; offset <= 7; offset++) {
        // Built from date parts, so a day is a calendar day across daylight saving changes.
        const candidate = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, Math.floor(minutes / 60), minutes % 60).getTime();
        if (candidate > after && days.includes(new Date(candidate).getDay())) return candidate;
    }
    return null;
}

/** Whether a finished run should show a notification, given the one before it. */
export function shouldNotify(monitor: Monitor, status: RunStatus, previous: RunStatus | undefined): boolean {
    const failed = status !== 'passed';
    switch (monitor.notify) {
        case 'failures': return failed;
        case 'changes': return previous === undefined ? failed : (previous === 'passed') !== !failed;
        default: return false;
    }
}

export interface MonitorDeps {
    now(): number;
    setTimer(callback: () => void, ms: number): unknown;
    clearTimer(timer: unknown): void;
    load(): Monitor[];
    save(monitors: Monitor[]): void;
    workflowExists(workflowId: string): boolean;
    workflowName(workflowId: string): string;
    /** Whether a run of the workflow is in progress; a monitor skips its turn then. */
    isRunning(workflowId: string): boolean;
    /** Starts a run and resolves when it has finished. */
    run(monitor: Monitor): Promise<RunRecord>;
    notify(title: string, body: string, run: RunRecord): void;
    changed(monitors: MonitorStatus[]): void;
}

export class MonitorScheduler {
    private timer: unknown = null;
    private started = false;
    /** When each monitor last took its turn, run or skipped; a turn counts from here. */
    private turns = new Map<string, number>();

    constructor(private readonly deps: MonitorDeps) {}

    start(): void {
        this.started = true;
        this.schedule();
    }

    stop(): void {
        this.started = false;
        if (this.timer !== null) this.deps.clearTimer(this.timer);
        this.timer = null;
    }

    list(): MonitorStatus[] {
        const now = this.deps.now();
        return this.deps.load().map(monitor => ({ ...monitor, nextRunAt: this.nextFor(monitor, now) }));
    }

    save(monitor: Monitor): MonitorStatus[] {
        if (!monitor?.workflowId) throw new Error('Invalid monitor');
        const others = this.deps.load().filter(m => m.workflowId !== monitor.workflowId);
        const current = this.deps.load().find(m => m.workflowId === monitor.workflowId);
        const scheduleChanged = !current || JSON.stringify(current.schedule) !== JSON.stringify(monitor.schedule) || (!current.enabled && monitor.enabled);
        // The run history of a monitor belongs to it, whatever the page sends.
        const saved: Monitor = { ...monitor, since: scheduleChanged ? this.deps.now() : current!.since, last: current?.last };
        this.deps.save([...others, saved]);
        return this.changed();
    }

    /** Announces the monitors again and reschedules, as after the workflows changed. */
    refresh(): void {
        this.changed();
    }

    remove(workflowId: string): MonitorStatus[] {
        this.deps.save(this.deps.load().filter(m => m.workflowId !== workflowId));
        return this.changed();
    }

    private nextFor(monitor: Monitor, now: number): number | null {
        if (!monitor.enabled || !this.deps.workflowExists(monitor.workflowId)) return null;
        const anchor = Math.max(monitor.since, monitor.last?.at ?? 0, this.turns.get(monitor.workflowId) ?? 0);
        return nextRunAt(monitor.schedule, anchor, now);
    }

    private changed(): MonitorStatus[] {
        const list = this.list();
        this.deps.changed(list);
        this.schedule();
        return list;
    }

    private schedule(): void {
        if (this.timer !== null) this.deps.clearTimer(this.timer);
        this.timer = null;
        if (!this.started) return;
        const next = this.list().map(m => m.nextRunAt).filter((at): at is number => at !== null);
        if (!next.length) return;
        const wait = Math.min(MAX_WAIT, Math.max(0, Math.min(...next) - this.deps.now()));
        this.timer = this.deps.setTimer(() => {
            this.timer = null;
            this.tick();
        }, wait);
    }

    /** Runs every monitor that is due, then waits for the next one. */
    private tick(): void {
        const now = this.deps.now();
        for (const monitor of this.deps.load()) {
            const due = this.nextFor(monitor, now - GRACE);
            if (due === null || due > now) continue;
            // The turn is taken even when the workflow is busy, so the next one is a whole period away.
            this.turns.set(monitor.workflowId, now);
            if (this.deps.isRunning(monitor.workflowId)) continue;
            this.deps.run(monitor)
                .then(run => this.finished(monitor, run, now))
                .catch(() => this.record(monitor.workflowId, { runId: '', at: now, status: 'error' }));
        }
        this.deps.changed(this.list());
        this.schedule();
    }

    private finished(monitor: Monitor, run: RunRecord, at: number): void {
        const previous = monitor.last?.status;
        this.record(monitor.workflowId, { runId: run.id, at, status: run.status });
        if (!shouldNotify(monitor, run.status, previous)) return;
        const name = this.deps.workflowName(monitor.workflowId);
        if (run.status === 'passed') this.deps.notify(`${name} passes again`, 'The monitored workflow passed.', run);
        else {
            const failedStep = run.steps.find(step => step.status === 'failed' || step.status === 'error');
            this.deps.notify(`${name} ${run.status}`, failedStep ? `${failedStep.nodeName}: ${failedStep.error || failedStep.message || 'a check failed'}` : `The monitored run ${run.status}.`, run);
        }
    }

    private record(workflowId: string, last: NonNullable<Monitor['last']>): void {
        const monitors = this.deps.load();
        const monitor = monitors.find(m => m.workflowId === workflowId);
        if (!monitor) return;
        // A run that ends after the monitor was turned off still counts as its last run.
        monitor.last = last;
        this.deps.save(monitors);
        this.deps.changed(this.list());
    }
}
