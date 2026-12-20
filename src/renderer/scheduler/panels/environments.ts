import { Environment } from '../../../shared/scheduler';
import { createId } from '../../../shared/scheduler-defaults';
import { h, mount } from '../../components/dom';
import { icon } from '../../components/icons';
import { api, store } from '../state';
import { button, confirmDialog, emptyState, iconButton, input, keyValueEditor, promptDialog, reportError, toggle } from '../../components/ui';

export async function setActiveEnvironment(id: string | null): Promise<void> {
    try {
        await api.setActiveEnvironment(id);
        store.activeEnvironmentId = id;
        store.emit('environments');
    } catch (err) {
        reportError(err);
    }
}

async function createEnvironment(): Promise<void> {
    const name = await promptDialog('New environment', '', { label: 'Name', confirm: 'Create', placeholder: 'Staging' });
    if (!name?.trim()) return;
    try {
        const environment = await api.saveEnvironment({ id: createId(), name: name.trim(), variables: [{ key: 'baseUrl', value: 'https://', enabled: true, secret: false }] });
        store.environments.push(environment);
        if (!store.activeEnvironmentId) await setActiveEnvironment(environment.id);
        store.emit('environments');
        store.edit({ kind: 'environment', environmentId: environment.id });
    } catch (err) {
        reportError(err);
    }
}

export function environmentsPanel(): HTMLElement {
    const list = h('div', { class: 'list' });
    const render = () => {
        if (!store.environments.length) {
            mount(list, emptyState('globe', 'No environments', 'Keep base URLs, tokens and other values per environment, and switch between them in one click.',
                button('New environment', { icon: 'plus', variant: 'primary', onClick: createEnvironment })));
            return;
        }
        mount(list, ...store.environments.map(environment => {
            const active = environment.id === store.activeEnvironmentId;
            const secrets = environment.variables.filter(v => v.secret).length;
            return h('div', {
                class: ['list-item', store.editor?.kind === 'environment' && store.editor.environmentId === environment.id && 'active'],
                role: 'button', tabindex: '0',
                onClick: () => store.edit({ kind: 'environment', environmentId: environment.id })
            },
            h('button', {
                type: 'button', class: ['radio-dot', active && 'checked'], title: active ? 'Active. Click to use no environment' : 'Use this environment', 'aria-pressed': String(active),
                onClick: (e: Event) => { e.stopPropagation(); setActiveEnvironment(active ? null : environment.id); }
            }),
            h('div', { class: 'list-item-main' },
                h('span', { class: 'list-item-title' }, environment.name),
                h('span', { class: 'list-item-meta' }, `${environment.variables.length} variable${environment.variables.length === 1 ? '' : 's'}${secrets ? ` · ${secrets} secret` : ''}`)),
            active ? h('span', { class: 'pill' }, 'Active') : null);
        }));
    };
    store.on('environments', render);
    store.on('editor', render);
    render();
    return h('div', { class: 'side-panel-content' },
        h('div', { class: 'side-header' }, h('h2', null, 'Environments'), h('div', { class: 'side-actions' }, iconButton('plus', 'New environment', createEnvironment))),
        h('p', { class: 'side-hint' }, 'Reference values as {{name}} in requests, mocks and scripts (ctx.env.name).'),
        list);
}

export function environmentDetail(environmentId: string): HTMLElement {
    const environment = store.environments.find(e => e.id === environmentId);
    if (!environment) return emptyState('globe', 'Environment not found', 'It may have been deleted.');
    const change = (mutate: (environment: Environment) => void) => store.changeEnvironment(environmentId, mutate);

    const table = keyValueEditor(environment.variables, variables => change(env => { env.variables = variables; }), {
        keyPlaceholder: 'name',
        valuePlaceholder: 'value',
        secrets: true
    });

    const isActive = () => environment.id === store.activeEnvironmentId;
    const eyebrow = h('span', { class: 'eyebrow' });
    const activeToggle = toggle(isActive(), on => setActiveEnvironment(on ? environmentId : null), 'Active');
    activeToggle.title = 'Requests, mocks and scripts use the values of the active environment';
    const showActive = () => {
        eyebrow.textContent = isActive() ? 'Active environment' : 'Environment';
        activeToggle.querySelector('input')!.checked = isActive();
    };
    const off = store.on('environments', () => { if (!activeToggle.isConnected) off(); else showActive(); });
    showActive();
    return h('div', { class: 'inspector' },
        h('header', { class: 'inspector-header' },
            h('span', { class: 'node-icon large', style: { '--node-color': '#34d399' } }, icon('globe', 16)),
            h('div', { class: 'inspector-heading' },
                eyebrow,
                input({ value: environment.name, class: 'title-input', onInput: name => change(env => { env.name = name || 'Environment'; }) })),
            activeToggle),
        h('p', { class: 'hint' }, 'Secret values are hidden here and masked as •••••• in run logs, history and reports. Everything is stored encrypted on this computer.'),
        table,
        h('div', { class: 'inspector-footer row' },
            h('span', { class: 'spacer' }),
            button('Delete environment', {
                icon: 'trash', variant: 'danger', small: true, onClick: async () => {
                    if (!await confirmDialog(`Delete the environment “${environment.name}”?`, { title: 'Delete environment', confirm: 'Delete', danger: true })) return;
                    await api.deleteEnvironment(environmentId).catch(reportError);
                    store.environments = store.environments.filter(e => e.id !== environmentId);
                    if (store.activeEnvironmentId === environmentId) store.activeEnvironmentId = null;
                    store.edit(null);
                    store.emit('environments');
                }
            })));
}
