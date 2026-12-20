import { RunRecord, StepRecord } from '../../shared/scheduler';
import { formatTime, h, mount } from '../components/dom';
import { infoBox } from './editors';
import { assertionList, exchangeView } from './exchange-view';
import { icon, IconName } from '../components/icons';
import { NODE_KINDS } from './nodes';
import { exportMenu, runCounts, runDuration } from './panels/history';
import { store } from './state';
import { button, emptyState, iconButton } from '../components/ui';

/** Rows shown in the step list; failures are listed even beyond it. */
const MAX_STEP_ROWS = 500;

const STEP_ICONS: Record<StepRecord['status'], IconName> = {
    running: 'clock', passed: 'check', done: 'check', failed: 'x', error: 'alert', skipped: 'chevronRight'
};

export default class RunPanel {
    readonly el: HTMLElement;
    private header = h('div', { class: 'run-header' });
    private body = h('div', { class: 'run-body' });
    private view: 'steps' | 'log' | 'variables' = 'steps';
    private selectedStepId: string | null = null;
    private onlyFailed = false;
    private renderedRunId: string | null = null;
    private shownWorkflowId: string | null = null;
    /** The step detail is rebuilt only when its step changes, so reading a response is not interrupted. */
    private detailCache: { key: string; el: HTMLElement } | null = null;

    constructor(private focusNode: (nodeId: string) => void) {
        this.el = h('section', { class: 'run-panel' }, h('div', { class: 'run-resize' }), this.header, this.body);
        this.setCollapsed(localStorage.getItem('scheduler.runPanel') === 'collapsed');
        store.on('runs', id => {
            const run = this.run();
            if (run && id === run.id && run.status === 'running' && this.renderedRunId !== run.id) this.setCollapsed(false);
            this.render();
        });
        // Edits to the workflow do not change the run; only switching workflows does.
        store.on('workflow', () => {
            if ((store.workflow?.id || null) === this.shownWorkflowId) return;
            this.shownWorkflowId = store.workflow?.id || null;
            this.render();
        });
        this.render();
    }

    get resizeHandle(): HTMLElement {
        return this.el.querySelector('.run-resize') as HTMLElement;
    }

    setCollapsed(collapsed: boolean): void {
        this.el.classList.toggle('collapsed', collapsed);
        localStorage.setItem('scheduler.runPanel', collapsed ? 'collapsed' : 'open');
    }

    toggle(): void {
        this.setCollapsed(!this.el.classList.contains('collapsed'));
    }

    private run(): RunRecord | undefined {
        return store.runs.find(r => r.id === store.shownRunId && r.workflowId === store.workflow?.id);
    }

    render(): void {
        const run = this.run();
        if (run?.id !== this.renderedRunId) this.selectedStepId = null;
        this.renderedRunId = run?.id || null;
        this.renderHeader(run);
        if (this.el.classList.contains('collapsed')) return;
        if (!run) {
            mount(this.body, emptyState('play', 'No run yet', 'Press Run to execute the workflow. Steps, checks and responses show up here.'));
            return;
        }
        if (this.view === 'log') mount(this.body, this.logView(run));
        else if (this.view === 'variables') mount(this.body, this.variablesView(run));
        else {
            const listScroll = this.body.querySelector('.step-list')?.scrollTop ?? 0;
            mount(this.body, this.stepsView(run));
            const list = this.body.querySelector('.step-list');
            if (list) list.scrollTop = listScroll;
        }
    }

    private renderHeader(run: RunRecord | undefined): void {
        const counts = run ? runCounts(run) : { passed: 0, failed: 0 };
        const viewButton = (id: RunPanel['view'], label: string) => h('button', {
            type: 'button', class: ['run-tab', this.view === id && 'active'],
            onClick: () => { this.view = id; this.setCollapsed(false); this.render(); }
        }, label);
        mount(this.header,
            h('button', { type: 'button', class: 'run-title', onClick: () => { this.toggle(); this.render(); } },
                icon(this.el.classList.contains('collapsed') ? 'chevronRight' : 'chevronDown', 14),
                h('span', null, 'Run'),
                run ? h('span', { class: ['status-pill', `run-${run.status}`] }, run.status === 'running' ? 'running…' : run.status) : null),
            run ? h('span', { class: 'run-meta' }, [
                formatTime(run.startedAt),
                runDuration(run),
                run.environmentName ? `env: ${run.environmentName}` : null,
                run.iterations > 1 ? `${run.iterations} iterations` : null
            ].filter(Boolean).join(' · ')) : null,
            run && counts.passed + counts.failed ? h('span', { class: 'run-counts' },
                h('span', { class: 'pass' }, icon('check', 12), String(counts.passed)),
                h('span', { class: 'fail' }, icon('x', 12), String(counts.failed))) : null,
            h('span', { class: 'spacer' }),
            viewButton('steps', 'Steps'),
            viewButton('log', 'Log'),
            viewButton('variables', 'Variables'),
            run && run.status !== 'running' ? iconButton('download', 'Export report', e => exportMenu(run, e.currentTarget as HTMLElement)) : null
        );
    }

    private stepsView(run: RunRecord): HTMLElement {
        const isFailure = (step: StepRecord) => step.status === 'failed' || step.status === 'error';
        const matching = run.steps.filter(step => !this.onlyFailed || isFailure(step));
        const selected = run.steps.find(s => s.id === this.selectedStepId) || matching.find(isFailure) || matching[matching.length - 1];
        const firstShown = matching.length - MAX_STEP_ROWS;
        const steps = firstShown > 0 ? matching.filter((step, index) => index >= firstShown || isFailure(step) || step === selected) : matching;
        const hidden = matching.length - steps.length;
        const list = h('div', { class: 'step-list' },
            h('div', { class: 'step-filter' },
                hidden ? h('span', { class: 'hint' }, `${hidden} earlier passed steps hidden`) : null,
                button(this.onlyFailed ? 'Show all' : 'Only failures', { small: true, variant: 'ghost', onClick: () => { this.onlyFailed = !this.onlyFailed; this.render(); } })),
            ...(steps.length ? steps.map(step => {
                const failed = step.assertions.filter(a => !a.passed).length;
                return h('button', {
                    type: 'button',
                    class: ['step-row', `status-${step.status}`, step === selected && 'active'],
                    onClick: () => { this.selectedStepId = step.id; this.render(); },
                    onDblclick: () => this.focusNode(step.nodeId)
                },
                h('span', { class: 'step-icon' }, icon(STEP_ICONS[step.status], 13)),
                h('span', { class: 'step-kind' }, icon(NODE_KINDS[step.nodeType]?.icon || 'workflow', 13)),
                h('span', { class: 'step-name' }, step.nodeName, run.iterations > 1 ? h('span', { class: 'step-iteration' }, `#${step.iteration + 1}`) : null),
                failed ? h('span', { class: 'step-failed' }, `${failed} failed`) : null,
                step.exchange?.response ? h('span', { class: 'step-status-code' }, String(step.exchange.response.status)) : null,
                h('span', { class: 'step-duration' }, step.durationMs !== undefined ? `${step.durationMs} ms` : '…'));
            }) : [h('p', { class: 'hint pad' }, this.onlyFailed ? 'No failures.' : 'Waiting for the first step…')]));

        const detailKey = selected ? `${selected.id}:${selected.status}:${selected.durationMs}:${selected.exchange?.response ? 1 : 0}:${selected.assertions.length}` : '';
        if (this.detailCache?.key === detailKey) return h('div', { class: 'run-steps' }, list, this.detailCache.el);
        const detail = h('div', { class: 'step-detail' });
        this.detailCache = { key: detailKey, el: detail };
        if (selected) {
            mount(detail,
                h('div', { class: 'step-detail-header' },
                    h('strong', null, selected.nodeName),
                    h('span', { class: `status-text status-${selected.status}` }, selected.status),
                    h('span', { class: 'spacer' }),
                    button('Show node', { small: true, variant: 'ghost', onClick: () => this.focusNode(selected.nodeId) })),
                selected.error ? infoBox(selected.error, 'warn') : null,
                selected.message ? h('p', { class: 'hint' }, selected.message) : null,
                selected.exchange ? exchangeView(selected.exchange, selected.assertions) : assertionList(selected.assertions));
        } else {
            mount(detail, h('p', { class: 'hint pad' }, 'Select a step to see its request, response and checks.'));
        }
        return h('div', { class: 'run-steps' }, list, detail);
    }

    private logView(run: RunRecord): HTMLElement {
        const log = h('div', { class: 'log-view' }, ...run.logs.map(entry => h('div', { class: ['log-line', `log-${entry.level}`] },
            h('span', { class: 'log-time' }, formatTime(entry.time)),
            h('span', { class: 'log-message' }, entry.message),
            entry.nodeId ? h('button', { type: 'button', class: 'log-node', title: 'Show node', onClick: () => this.focusNode(entry.nodeId!) }, icon('external', 12)) : null)));
        requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; });
        return log;
    }

    private variablesView(run: RunRecord): HTMLElement {
        const entries = Object.entries(run.variables || {});
        if (!entries.length) return h('p', { class: 'hint pad' }, run.status === 'running' ? 'Variables appear when the run finishes.' : 'The run set no variables.');
        return h('table', { class: 'header-table vars-table' }, h('tbody', null, ...entries.map(([name, value]) =>
            h('tr', null, h('th', { class: 'mono' }, name), h('td', { class: 'mono' }, typeof value === 'string' ? value : JSON.stringify(value))))));
    }
}
