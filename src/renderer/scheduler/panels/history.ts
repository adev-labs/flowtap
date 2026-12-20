import { ReportFormat, RunRecord } from '../../../shared/scheduler';
import { h, mount, relativeTime } from '../../components/dom';
import { api, store } from '../state';
import { confirmDialog, contextMenu, emptyState, iconButton, reportError, toast } from '../../components/ui';

export function runCounts(run: RunRecord): { passed: number; failed: number } {
    const assertions = run.steps.flatMap(s => s.assertions);
    return { passed: assertions.filter(a => a.passed).length, failed: assertions.filter(a => !a.passed).length };
}

export function runDuration(run: RunRecord): string {
    const ms = (run.finishedAt || Date.now()) - run.startedAt;
    return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function exportMenu(run: RunRecord, anchor: HTMLElement | { x: number; y: number }): void {
    const exportAs = (format: ReportFormat) => api.exportRun(run.id, format).then(saved => saved && toast('Report saved', 'success')).catch(reportError);
    contextMenu(anchor, [
        { label: 'HTML report…', icon: 'external', onClick: () => exportAs('html') },
        { label: 'JUnit XML (CI)…', icon: 'code', onClick: () => exportAs('junit') },
        { label: 'JSON…', icon: 'braces', onClick: () => exportAs('json') }
    ]);
}

export function historyPanel(): HTMLElement {
    const list = h('div', { class: 'list' });
    const clear = iconButton('trash', 'Clear history of this workflow', async () => {
        if (!store.workflow || !await confirmDialog('Delete the run history of this workflow?', { title: 'Clear history', confirm: 'Clear', danger: true })) return;
        await api.deleteRuns(store.workflow.id).catch(reportError);
        store.runs = store.runs.filter(r => r.workflowId !== store.workflow?.id || r.status === 'running');
        store.emit('runs');
    }, 'danger');
    const render = () => {
        const runs = store.runs.filter(r => r.workflowId === store.workflow?.id);
        clear.hidden = !runs.length;
        if (!runs.length) {
            mount(list, emptyState('history', 'No runs yet', 'Runs of the open workflow appear here with their checks, requests and responses.'));
            return;
        }
        mount(list, ...runs.map(run => {
            const counts = runCounts(run);
            return h('div', {
                class: ['list-item', store.shownRunId === run.id && 'active'],
                role: 'button', tabindex: '0',
                onClick: () => { store.shownRunId = run.id; store.emit('runs'); store.emit('showRun'); },
                onContextmenu: (e: MouseEvent) => { e.preventDefault(); exportMenu(run, { x: e.clientX, y: e.clientY }); }
            },
            h('span', { class: ['status-dot', `status-${run.status}`] }),
            h('div', { class: 'list-item-main' },
                h('span', { class: 'list-item-title' }, `${relativeTime(run.startedAt)} · ${run.status}`),
                h('span', { class: 'list-item-meta' }, [
                    runDuration(run),
                    run.environmentName,
                    run.iterations > 1 ? `${run.iterations} iterations` : null,
                    counts.passed + counts.failed ? `${counts.passed}/${counts.passed + counts.failed} checks` : null
                ].filter(Boolean).join(' · '))),
            iconButton('download', 'Export report', e => { e.stopPropagation(); exportMenu(run, e.currentTarget as HTMLElement); }));
        }));
    };
    store.on('runs', render);
    store.on('workflow', render);
    render();
    return h('div', { class: 'side-panel-content' },
        h('div', { class: 'side-header' }, h('h2', null, 'History'), h('div', { class: 'side-actions' }, clear)),
        list);
}
