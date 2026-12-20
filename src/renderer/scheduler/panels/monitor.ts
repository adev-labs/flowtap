import type { Monitor, MonitorSchedule, MonitorStatus } from '../../../shared/scheduler';
import { h, mount } from '../../components/dom';
import { select } from '../../components/dropdown';
import { field, input, reportError, toggle } from '../../components/ui';
import { api, store } from '../state';

/*
 * A workflow's monitor: runs on a schedule while the app is open, with a notification
 * when a run fails. Monitors are kept on this computer, not in the workspace folder.
 */

const INTERVALS = [5, 15, 30, 60, 180, 360, 720];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Monday first, as most calendars show a week. */
const WEEK = [1, 2, 3, 4, 5, 6, 0];

function intervalLabel(minutes: number): string {
    if (minutes < 60) return `Every ${minutes} minutes`;
    const hours = minutes / 60;
    return hours === 1 ? 'Every hour' : `Every ${hours} hours`;
}

function clock(timestamp: number): string {
    const date = new Date(timestamp);
    const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const today = new Date();
    if (date.toDateString() === today.toDateString()) return time;
    // Day and month names in the language of the interface; the time in the computer's format.
    return `${date.toLocaleDateString('en', { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
}

async function save(monitor: Monitor): Promise<void> {
    try {
        store.monitors = await api.saveMonitor(monitor);
        store.emit('monitors');
    } catch (err) {
        reportError(err);
    }
}

function status(monitor: MonitorStatus | undefined): string {
    if (!monitor?.enabled) return 'Off.';
    const parts = [monitor.nextRunAt ? `Next run ${clock(monitor.nextRunAt)}.` : 'No run is due: check the schedule.'];
    if (monitor.last) parts.push(`Last run ${monitor.last.status} at ${clock(monitor.last.at)}.`);
    return parts.join(' ');
}

export function monitorSection(workflowId: string): HTMLElement {
    const host = h('div', { class: 'stack' });
    const render = () => {
        const current = store.monitors.find(m => m.workflowId === workflowId);
        const monitor: Monitor = current
            ? (({ nextRunAt: _next, ...rest }) => rest)(current)
            : { workflowId, enabled: false, schedule: { kind: 'interval', minutes: 60 }, environmentId: store.activeEnvironmentId, notify: 'failures', since: Date.now() };
        const update = (change: (m: Monitor) => void) => {
            const next: Monitor = JSON.parse(JSON.stringify(monitor));
            change(next);
            save(next);
        };
        const schedule = monitor.schedule;
        const scheduleValue = schedule.kind === 'daily' ? 'daily' : String(schedule.minutes);
        const intervals = INTERVALS.includes(schedule.kind === 'interval' ? schedule.minutes : 0) || schedule.kind === 'daily'
            ? INTERVALS
            : [...INTERVALS, schedule.minutes].sort((a, b) => a - b);
        const environments = [{ value: '', label: 'No environment' }, ...store.environments.map(e => ({ value: e.id, label: e.name }))];

        mount(host,
            toggle(monitor.enabled, enabled => update(m => { m.enabled = enabled; }), 'Run on a schedule'),
            monitor.enabled ? h('div', { class: 'stack' },
                h('div', { class: 'row align-end wrap' },
                    field('When', select([
                        ...intervals.map(minutes => ({ value: String(minutes), label: intervalLabel(minutes) })),
                        { value: 'daily', label: 'Every day at…' }
                    ], scheduleValue, value => update(m => {
                        m.schedule = value === 'daily'
                            ? { kind: 'daily', time: schedule.kind === 'daily' ? schedule.time : '09:00', days: schedule.kind === 'daily' ? schedule.days : [] }
                            : { kind: 'interval', minutes: Number(value) };
                    }))),
                    schedule.kind === 'daily'
                        ? field('Time', input({ type: 'time', value: schedule.time, onCommit: time => { if (time) update(m => { (m.schedule as Extract<MonitorSchedule, { kind: 'daily' }>).time = time; }); } }))
                        : null),
                schedule.kind === 'daily' ? field('Days', h('div', { class: 'row-actions' }, ...WEEK.map(day => {
                    const on = !schedule.days.length || schedule.days.includes(day);
                    return h('button', {
                        type: 'button', class: ['chip', on && 'active'], 'aria-pressed': String(on),
                        onClick: () => update(m => {
                            const daily = m.schedule as Extract<MonitorSchedule, { kind: 'daily' }>;
                            const days = daily.days.length ? daily.days : [...WEEK];
                            const next = on ? days.filter(d => d !== day) : [...days, day];
                            // Every day or no day both mean every day; keep the list empty then.
                            daily.days = next.length === 7 || !next.length ? [] : next.sort();
                        })
                    }, DAY_NAMES[day]);
                })), 'Turn a day off to skip it.') : null,
                h('div', { class: 'row wrap' },
                    field('Environment', select(environments, monitor.environmentId || '', id => update(m => { m.environmentId = id || null; }))),
                    field('Notify', select([
                        { value: 'failures', label: 'When a run fails' },
                        { value: 'changes', label: 'When the result changes' },
                        { value: 'never', label: 'Never' }
                    ], monitor.notify, notify => update(m => { m.notify = notify as Monitor['notify']; })))),
                h('p', { class: 'hint monitor-status' }, status(current))) : null,
            h('p', { class: 'hint' }, 'Monitors run while Flowtap is open (on macOS also with its window closed), with a system notification as chosen. Runs missed while it was closed or asleep are skipped. Monitors are kept on this computer, not in a workspace folder. To run without the app, schedule the command line in cron or CI.'));
    };
    // A replaced settings panel stops listening at the next change.
    const listen = (topic: 'monitors' | 'environments') => {
        const off = store.on(topic, () => {
            if (host.isConnected) render();
            else off();
        });
    };
    listen('monitors');
    listen('environments');
    render();
    return host;
}
