import { parseDataSet } from '../../../shared/data-set';
import { createId, newWorkflow } from '../../../shared/scheduler-defaults';
import { Workflow } from '../../../shared/scheduler';
import { h, mount, relativeTime } from '../../components/dom';
import { infoBox, sectionHeader } from '../editors';
import { icon } from '../../components/icons';
import { api, store } from '../state';
import { openRecordDialog } from '../recorder';
import { monitorSection } from './monitor';
import { workspaceStatus } from './workspace';
import { button, confirmDialog, contextMenu, emptyState, field, iconButton, input, keyValueEditor, promptDialog, reportError, textarea, toast } from '../../components/ui';

export async function createWorkflow(): Promise<void> {
    const name = await promptDialog('New workflow', '', { label: 'Name', confirm: 'Create', placeholder: 'Checkout flow' });
    if (name === null) return;
    try {
        const workflow = await api.saveWorkflow(newWorkflow(name.trim() || 'Untitled workflow'));
        store.workflows.push(workflow);
        store.emit('workflows');
        store.openWorkflow(workflow);
    } catch (err) {
        reportError(err);
    }
}

async function renameWorkflow(workflow: Workflow): Promise<void> {
    const name = await promptDialog('Rename workflow', workflow.name, { label: 'Name' });
    if (!name?.trim()) return;
    if (store.workflow?.id === workflow.id) {
        store.workflow.name = name.trim();
        store.saveWorkflow();
    } else {
        await api.saveWorkflow({ ...workflow, name: name.trim() });
    }
    workflow.name = name.trim();
    store.emit('workflows');
}

async function duplicateWorkflow(workflow: Workflow): Promise<void> {
    store.flushSave();
    const source = store.workflow?.id === workflow.id ? store.workflow : workflow;
    const copy: Workflow = { ...JSON.parse(JSON.stringify(source)), id: createId(), name: `${workflow.name} copy`, createdAt: Date.now() };
    const saved = await api.saveWorkflow(copy);
    store.workflows.push(saved);
    store.emit('workflows');
    store.openWorkflow(saved);
}

async function deleteWorkflow(workflow: Workflow): Promise<void> {
    if (!await confirmDialog(`Delete “${workflow.name}” and its run history?`, { title: 'Delete workflow', confirm: 'Delete', danger: true })) return;
    await api.deleteWorkflow(workflow.id);
    store.workflows = store.workflows.filter(w => w.id !== workflow.id);
    store.runs = store.runs.filter(r => r.workflowId !== workflow.id);
    store.emit('workflows');
    if (store.workflow?.id === workflow.id) store.openWorkflow(store.workflows[0] || null);
}

export async function importWorkflow(): Promise<void> {
    try {
        const workflow = await api.importWorkflow();
        if (!workflow) return;
        store.workflows.push(workflow);
        store.emit('workflows');
        store.openWorkflow(workflow);
        const uploads = workflow.nodes.filter(node => node.type === 'request' && node.data.request.body.multipart.some(field => field.kind === 'file' && !field.value)).length;
        toast(uploads
            ? `Imported “${workflow.name}”. Choose the upload files again in ${uploads} request${uploads === 1 ? '' : 's'}: file paths are not imported.`
            : `Imported “${workflow.name}”`, uploads ? 'info' : 'success');
    } catch (err) {
        reportError(err);
    }
}

export function workflowsPanel(): HTMLElement {
    let filter = '';
    const list = h('div', { class: 'list' });
    const render = () => {
        const items = store.workflows
            .filter(w => w.name.toLowerCase().includes(filter.toLowerCase()))
            .sort((a, b) => a.name.localeCompare(b.name));
        if (!store.workflows.length) {
            mount(list, emptyState('workflow', 'No workflows yet', 'A workflow chains requests, interceptions and checks.', button('New workflow', { icon: 'plus', variant: 'primary', onClick: createWorkflow })));
            return;
        }
        mount(list, ...items.map(workflow => {
            const lastRun = store.runs.find(r => r.workflowId === workflow.id);
            const steps = workflow.nodes.filter(n => n.type !== 'frame' && n.type !== 'note').length;
            return h('div', {
                class: ['list-item', store.workflow?.id === workflow.id && 'active'],
                role: 'button',
                tabindex: '0',
                onClick: () => store.workflow?.id !== workflow.id && store.openWorkflow(workflow),
                onKeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') store.openWorkflow(workflow); },
                onContextmenu: (e: MouseEvent) => { e.preventDefault(); menu(workflow, e); }
            },
            h('span', { class: ['status-dot', lastRun && `status-${lastRun.status}`], title: lastRun ? `Last run ${lastRun.status}` : 'Never run' }),
            h('div', { class: 'list-item-main' },
                h('span', { class: 'list-item-title' }, workflow.name,
                    store.monitors.some(m => m.workflowId === workflow.id && m.enabled) ? h('span', { class: 'monitor-mark', title: 'Runs on a schedule' }, icon('clock', 12)) : null),
                h('span', { class: 'list-item-meta' }, `${steps} step${steps === 1 ? '' : 's'} · edited ${relativeTime(workflow.updatedAt)}`)),
            iconButton('more', 'More', e => { e.stopPropagation(); menu(workflow, e); }));
        }));
    };
    const menu = (workflow: Workflow, event: MouseEvent) => contextMenu({ x: event.clientX, y: event.clientY }, [
        { label: 'Rename', icon: 'edit', onClick: () => renameWorkflow(workflow) },
        { label: 'Duplicate', icon: 'copy', onClick: () => duplicateWorkflow(workflow).catch(reportError) },
        { label: 'Export…', icon: 'download', onClick: () => { store.flushSave(); api.exportWorkflow(workflow.id).catch(reportError); } },
        'separator',
        { label: 'Delete', icon: 'trash', danger: true, onClick: () => deleteWorkflow(workflow).catch(reportError) }
    ]);

    store.on('workflows', render);
    store.on('workflow', render);
    store.on('monitors', render);
    store.on('runs', render);
    render();

    return h('div', { class: 'side-panel-content' },
        h('div', { class: 'side-header' },
            h('h2', null, 'Workflows'),
            h('div', { class: 'side-actions' },
                iconButton('record', 'Record traffic into a workflow', openRecordDialog),
                iconButton('upload', 'Import workflow', importWorkflow),
                iconButton('plus', 'New workflow', createWorkflow))),
        workspaceStatus(),
        h('div', { class: 'search-box' }, icon('search', 14), input({ value: '', placeholder: 'Filter workflows', onInput: value => { filter = value; render(); } })),
        list);
}

// ── Workflow settings ────────────────────────────────────────────────────────

function dataSetSection(): HTMLElement {
    const host = h('div', { class: 'stack' });
    const render = () => {
        const dataSet = store.workflow?.dataSet || null;
        let summary: Node;
        if (dataSet) {
            try {
                const rows = parseDataSet(dataSet);
                const columns = rows[0] ? Object.keys(rows[0]) : [];
                summary = h('div', { class: 'data-set-card' },
                    icon('database', 18),
                    h('div', null,
                        h('strong', null, dataSet.name || 'Data set'),
                        h('div', { class: 'hint' }, `${rows.length} row${rows.length === 1 ? '' : 's'} · ${columns.map(c => `row.${c}`).join(', ') || 'no columns'}`)),
                    iconButton('trash', 'Remove data set', () => { store.change(w => { w.dataSet = null; }); render(); }, 'danger'));
            } catch (err) {
                summary = infoBox(err instanceof Error ? err.message : String(err), 'warn');
            }
        } else {
            summary = h('p', { class: 'hint' }, 'Attach a CSV or JSON file to run this workflow once per row. Each row is available as {{row.column}}.');
        }
        const picker = h('input', { type: 'file', accept: '.csv,.json,text/csv,application/json', hidden: true });
        picker.addEventListener('change', async () => {
            const file = picker.files?.[0];
            if (!file) return;
            const content = await file.text();
            const next = { name: file.name, format: /\.json$/i.test(file.name) ? 'json' as const : 'csv' as const, content };
            try {
                parseDataSet(next);
            } catch (err) {
                reportError(err);
                return;
            }
            store.change(w => { w.dataSet = next; });
            render();
        });
        mount(host, summary, picker, button(dataSet ? 'Replace file…' : 'Attach CSV or JSON…', { icon: 'upload', small: true, onClick: () => picker.click() }));
    };
    render();
    return host;
}

export function workflowSettings(): HTMLElement {
    const workflow = store.workflow;
    if (!workflow) return emptyState('workflow', 'No workflow open', 'Create or open a workflow first.');
    return h('div', { class: 'inspector' },
        h('header', { class: 'inspector-header' },
            h('span', { class: 'node-icon large' }, icon('workflow', 16)),
            h('div', { class: 'inspector-heading' },
                h('span', { class: 'eyebrow' }, 'Workflow'),
                input({ value: workflow.name, class: 'title-input', onInput: name => { workflow.name = name || 'Untitled workflow'; store.saveWorkflow(); store.emit('workflows'); } }))),
        field('Description', textarea({ value: workflow.description, rows: 3, placeholder: 'What this workflow checks', onInput: description => { workflow.description = description; store.saveWorkflow(); } })),
        sectionHeader('Variables'),
        h('p', { class: 'hint' }, 'Defaults for {{variables}}. The active environment and values set during the run take precedence.'),
        // Saved without redrawing the panel, which would take the focus from the field being typed in.
        keyValueEditor(workflow.variables, variables => { workflow.variables = variables; store.saveWorkflow(); }, { keyPlaceholder: 'name', valuePlaceholder: 'value' }),
        sectionHeader('Data set'),
        dataSetSection(),
        sectionHeader('Monitor'),
        monitorSection(workflow.id),
        sectionHeader('Command line'),
        ...commandLineHint(workflow.name)
    );
}

/** How to run the workflow in CI: flowtap-cli needs only Node.js, but reads workflows from a workspace folder. */
function commandLineHint(name: string): HTMLElement[] {
    const run = `--run="${name.replace(/"/g, '\\"')}" --junit=report.xml`;
    if (store.workspace.folder) {
        return [
            h('p', { class: 'hint' }, 'Run this workflow in CI from the workspace folder, with nothing but Node.js. Secret values come from FLOWTAP_VAR_<name> variables:'),
            h('pre', { class: 'code-block small' }, `node flowtap-cli.js --workspace=. ${run}`)
        ];
    }
    return [
        h('p', { class: 'hint' }, 'Run this workflow from the command line with the data of this app:'),
        h('pre', { class: 'code-block small' }, `flowtap ${run}`),
        h('p', { class: 'hint' }, 'To run it in CI with nothing but Node.js, keep it in a workspace folder (Use a folder… above) and use flowtap-cli.')
    ];
}
