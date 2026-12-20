import { MockRule } from '../../../shared/scheduler';
import { newMock } from '../../../shared/scheduler-defaults';
import { h, mount } from '../../components/dom';
import { behaviorEditor } from '../editors';
import { trafficSource } from '../traffic-source';
import { icon } from '../../components/icons';
import { ACTION_LABELS } from '../nodes';
import { api, store } from '../state';
import { button, confirmDialog, emptyState, iconButton, input, reportError, toast, toggle } from '../../components/ui';

function setAll(enabled: boolean): void {
    store.changeMocks(mocks => mocks.forEach(mock => { mock.enabled = enabled; }));
    toast(enabled ? 'All mocks are on' : 'All mocks are off');
}

function addMock(): void {
    const mock = newMock({ name: `Mock ${store.mocks.length + 1}` });
    store.changeMocks(mocks => mocks.push(mock));
    store.edit({ kind: 'mock', mockId: mock.id });
}

export function mocksPanel(): HTMLElement {
    const list = h('div', { class: 'list' });
    const render = () => {
        if (!store.mocks.length) {
            mount(list, emptyState('zap', 'No mocks', 'Mocks answer, rewrite, slow down or block matching requests while they are on — no workflow needed.',
                button('New mock', { icon: 'plus', variant: 'primary', onClick: addMock })));
            return;
        }
        mount(list, ...store.mocks.map(mock => {
            const hits = store.mockStats.hits[mock.id] || 0;
            return h('div', {
                class: ['list-item', store.editor?.kind === 'mock' && store.editor.mockId === mock.id && 'active', !mock.enabled && 'muted'],
                role: 'button', tabindex: '0',
                onClick: () => store.edit({ kind: 'mock', mockId: mock.id })
            },
            h('span', { onClick: (e: Event) => e.stopPropagation() }, toggle(mock.enabled, enabled => store.changeMocks(mocks => {
                const found = mocks.find(m => m.id === mock.id);
                if (found) found.enabled = enabled;
            }))),
            h('div', { class: 'list-item-main' },
                h('span', { class: 'list-item-title' }, mock.name),
                h('span', { class: 'list-item-meta mono' }, `${ACTION_LABELS[mock.action]} · ${mock.match.url || 'any URL'}`)),
            hits ? h('span', { class: 'hit-count', title: `${hits} matching request${hits === 1 ? '' : 's'} since the inspector started` }, String(hits)) : null);
        }));
    };
    const actions = h('div', { class: 'side-actions' });
    const status = h('div', { class: 'side-status' });
    const renderHeader = () => {
        const on = store.mocks.filter(m => m.enabled).length;
        const running = !!store.inspector?.running;
        mount(actions,
            store.mocks.length
                ? iconButton(on ? 'pause' : 'play', on ? 'Turn all mocks off' : 'Turn all mocks on', () => setAll(!on))
                : null,
            iconButton('plus', 'New mock', addMock));
        if (!on) {
            mount(status);
            status.hidden = true;
            return;
        }
        status.hidden = false;
        mount(status,
            h('span', { class: ['status-dot', running ? 'on' : 'status-stopped'] }),
            h('span', { title: running ? 'Mocks answer requests that pass through the traffic inspector' : 'Mocks answer nothing until the traffic inspector runs' },
                running ? `${on} on · inspector running` : `${on} on · inspector stopped`),
            running ? null : h('button', { type: 'button', class: 'link-btn', onClick: () => api.startInspector().then(info => {
                store.inspector = info;
                store.mockStats = { ...store.mockStats, inspectorRunning: info.running };
                store.emit('inspector');
            }).catch(reportError) }, 'Start'));
    };
    store.on('mocks', () => { render(); renderHeader(); });
    store.on('editor', render);
    store.on('inspector', renderHeader);
    render();
    renderHeader();
    return h('div', { class: 'side-panel-content' },
        h('div', { class: 'side-header' }, h('h2', null, 'Mocks'), actions),
        status,
        list);
}

export function mockDetail(mockId: string): HTMLElement {
    const mock = store.mocks.find(m => m.id === mockId);
    if (!mock) return emptyState('zap', 'Mock not found', 'It may have been deleted.');
    const change = (mutate: (mock: MockRule) => void) => store.changeMocks(mocks => {
        const found = mocks.find(m => m.id === mockId);
        if (found) mutate(found);
    });
    return h('div', { class: 'inspector' },
        h('header', { class: 'inspector-header' },
            h('span', { class: 'node-icon large', style: { '--node-color': '#fb7185' } }, icon('zap', 16)),
            h('div', { class: 'inspector-heading' },
                h('span', { class: 'eyebrow' }, 'Mock'),
                input({ value: mock.name, class: 'title-input', onInput: name => change(m => { m.name = name || 'Mock'; }) })),
            toggle(mock.enabled, enabled => change(m => { m.enabled = enabled; }), ['On', 'Off'])),
        trafficSource('mock'),
        h('p', { class: 'hint' }, 'Works while it is on, without running a workflow. Use {{variables}} from the active environment.'),
        behaviorEditor(mock, behavior => change(m => Object.assign(m, behavior)), { allowObserve: false }),
        h('div', { class: 'inspector-footer' }, button('Delete mock', {
            icon: 'trash', variant: 'danger', small: true, onClick: async () => {
                if (!await confirmDialog(`Delete the mock “${mock.name}”?`, { title: 'Delete mock', confirm: 'Delete', danger: true })) return;
                store.changeMocks(mocks => { mocks.splice(mocks.findIndex(m => m.id === mockId), 1); });
                store.edit(null);
            }
        })));
}
