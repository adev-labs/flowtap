import type { RecordingOptions } from '../../shared/scheduler';
import { h } from '../components/dom';
import { button, field, iconButton, input, openModal, reportError, toast, toggle } from '../components/ui';
import { api, store } from './state';
import { templates } from './suggest';
import { trafficSource } from './traffic-source';

/*
 * Recording: the API calls that go through the traffic inspector become a workflow of
 * request nodes, with checks, and with variables where a response feeds a later request.
 */

const OPTIONS_KEY = 'scheduler.recording';

function lastOptions(): RecordingOptions {
    try {
        return { url: '', apiOnly: true, ...JSON.parse(localStorage.getItem(OPTIONS_KEY) || '{}') };
    } catch {
        return { url: '', apiOnly: true };
    }
}

function setRecording(recording: typeof store.recording): void {
    store.recording = recording;
    store.emit('recording');
}

/** Asks what to record, then starts recording. */
export function openRecordDialog(): void {
    if (store.recording) return;
    const options = lastOptions();
    openModal({
        title: 'Record traffic into a workflow',
        body: h('div', { class: 'stack' },
            h('p', { class: 'hint' }, 'Use the app or site you are testing while Flowtap records the requests it makes. Stopping makes a workflow with one request node per call, in order: each checks the status and the shape of the JSON it got, and values that a response returned and a later request sent, such as tokens and ids, become variables.'),
            trafficSource('record'),
            field('Only URLs matching', input({ value: options.url, mono: true, placeholder: 'api.example.com or *example.com/v1/*', suggest: templates, onInput: url => { options.url = url; } }),
                'Text that the URL contains, or a pattern with * and ?. Empty records everything.'),
            toggle(options.apiOnly, apiOnly => { options.apiOnly = apiOnly; }, 'API calls only: leave out pages, scripts, styles, images, fonts and CORS preflights')),
        actions: [
            { label: 'Cancel', onClick: () => undefined },
            {
                label: 'Start recording', variant: 'primary' as const, onClick: async () => {
                    try {
                        localStorage.setItem(OPTIONS_KEY, JSON.stringify(options));
                        setRecording(await api.startRecording(options));
                    } catch (err) {
                        reportError(err);
                        return false;
                    }
                }
            }
        ]
    });
}

export async function stopRecording(save: boolean): Promise<void> {
    try {
        const result = await api.stopRecording(save);
        setRecording(null);
        if (!save) return;
        if (!result) {
            toast('Nothing was recorded, so no workflow was made', 'info');
            return;
        }
        store.workflows.push(result.workflow);
        store.emit('workflows');
        store.openWorkflow(result.workflow);
        const calls = result.workflow.nodes.length - 1;
        toast(`Recorded ${calls} request${calls === 1 ? '' : 's'} into “${result.workflow.name}”`, 'success');
        for (const note of result.notes) toast(note, 'info');
    } catch (err) {
        reportError(err);
    }
}

/** The toolbar's sign that a recording runs, with its count and the buttons that end it. */
export function recordingIndicator(): HTMLElement | null {
    const recording = store.recording;
    if (!recording) return null;
    const filter = recording.options.url ? ` matching ${recording.options.url}` : '';
    const skipped = recording.skipped ? `, ${recording.skipped} left out` : '';
    return h('div', { class: 'recording-pill', title: `Recording API calls${filter}${skipped}${recording.full ? '. The limit is reached: later calls are not kept.' : ''}` },
        h('span', { class: 'recording-dot' }),
        h('span', null, `Recording · ${recording.count}${recording.full ? ' (full)' : ''}`),
        button('Stop', { icon: 'stop', small: true, variant: 'primary', title: 'Stop and make a workflow', onClick: () => stopRecording(true) }),
        iconButton('x', 'Discard the recording', () => stopRecording(false)));
}

/** Picks up a recording that runs already, such as after the page reloads. */
export async function loadRecording(): Promise<void> {
    setRecording(await api.getRecording());
}
