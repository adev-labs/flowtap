import type { InspectorInfo } from '../../shared/scheduler';
import { h } from './dom';
import { stopConsequences } from './inspector-text';
import { button, confirmDialog, reportError, toast } from './ui';


// The traffic inspector's state with Start, Stop and Open, shared by the scheduler and Settings.

export interface InspectorActions {
    start(): Promise<InspectorInfo>;
    stop(): Promise<InspectorInfo>;
    open(): Promise<void>;
}

async function stop(info: InspectorInfo, actions: InspectorActions): Promise<InspectorInfo | null> {
    const consequences = stopConsequences(info);
    if (consequences.length) {
        const message = h('div', { class: 'stack' },
            h('p', null, 'While the inspector is stopped:'),
            h('ul', { class: 'confirm-list' }, ...consequences.map(text => h('li', null, text))));
        const confirmed = await confirmDialog(message, { title: 'Stop the traffic inspector?', confirm: 'Stop', danger: true });
        if (!confirmed) return null;
    }
    try {
        const next = await actions.stop();
        toast('Traffic inspector stopped');
        return next;
    } catch (err) {
        reportError(err);
        return null;
    }
}

async function start(actions: InspectorActions): Promise<InspectorInfo | null> {
    try {
        return await actions.start();
    } catch (err) {
        reportError(err);
        return null;
    }
}

/** Status dot and text with the buttons that change it; onChange receives the new state. */
export function inspectorControls(info: InspectorInfo | null, actions: InspectorActions, onChange: (info: InspectorInfo) => void, options: { open?: boolean } = {}): HTMLElement {
    const running = !!info?.running;
    const act = (pending: Promise<InspectorInfo | null>) => pending.then(next => { if (next) onChange(next); });
    return h('div', { class: ['inspector-controls', running && 'running'] },
        h('span', { class: 'inspector-state' },
            h('span', { class: 'status-dot' }),
            running ? 'Running' : 'Stopped'),
        h('span', { class: 'inspector-buttons' },
            running && options.open !== false ? button('Open', { small: true, variant: 'ghost', title: 'Open the inspector in a tab', onClick: () => actions.open().catch(reportError) }) : null,
            running
                ? button('Stop', { small: true, icon: 'stop', title: 'Stop the traffic inspector', onClick: () => info && act(stop(info, actions)) })
                : button('Start', { small: true, icon: 'play', variant: 'primary', title: 'Start the traffic inspector', onClick: () => act(start(actions)) })));
}
