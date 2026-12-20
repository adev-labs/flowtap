import { InterceptAction, NodeType, WorkflowNode } from '../../shared/scheduler';
import { IconName } from '../components/icons';
import { store } from './state';

export interface NodeKind {
    label: string;
    description: string;
    icon: IconName;
    color: string;
    /** Frames and notes annotate the canvas and are never executed. */
    annotation?: boolean;
}

export const NODE_KINDS: Record<NodeType, NodeKind> = {
    start: { label: 'Start', description: 'Where a run begins; can run a setup script', icon: 'flag', color: '#818cf8' },
    session: { label: 'Session', description: 'Send later requests with a profile’s or tab’s cookies', icon: 'user', color: '#34d399' },
    request: { label: 'Request', description: 'Send an HTTP request and check the response', icon: 'send', color: '#a78bfa' },
    intercept: { label: 'Intercept', description: 'Wait for, mock or rewrite traffic going through the inspector', icon: 'shield', color: '#fb7185' },
    websocket: { label: 'WebSocket', description: 'Connect, send messages and check what comes back', icon: 'socket', color: '#22d3ee' },
    grpc: { label: 'gRPC', description: 'Call a gRPC method and check the response', icon: 'server', color: '#4ade80' },
    condition: { label: 'Condition', description: 'Branch on an expression: true or false', icon: 'branch', color: '#fbbf24' },
    switch: { label: 'Switch', description: 'Branch on the value of an expression', icon: 'switch', color: '#f472b6' },
    variables: { label: 'Set variables', description: 'Assign values for later steps', icon: 'braces', color: '#38bdf8' },
    script: { label: 'Script', description: 'Run JavaScript against the run context', icon: 'code', color: '#2dd4bf' },
    log: { label: 'Log', description: 'Write a message to the run log', icon: 'log', color: '#94a3b8' },
    delay: { label: 'Delay', description: 'Pause before continuing', icon: 'clock', color: '#60a5fa' },
    frame: { label: 'Frame', description: 'Group nodes visually', icon: 'frame', color: '#64748b', annotation: true },
    note: { label: 'Note', description: 'A text note on the canvas', icon: 'note', color: '#facc15', annotation: true }
};

export const PALETTE: NodeType[] = ['session', 'request', 'websocket', 'grpc', 'intercept', 'condition', 'switch', 'variables', 'script', 'log', 'delay', 'frame', 'note'];

export const ACTION_LABELS: Record<InterceptAction, string> = {
    observe: 'Wait for request',
    mock: 'Mock response',
    modify_request: 'Modify request',
    modify_response: 'Modify response',
    block: 'Block',
    delay: 'Add latency'
};

export interface Port {
    id: string;
    label?: string;
    tone?: 'success' | 'danger' | 'default';
}

export function outputPorts(node: WorkflowNode): Port[] {
    switch (node.type) {
        case 'condition':
            return [{ id: 'true', label: 'true', tone: 'success' }, { id: 'false', label: 'false', tone: 'danger' }];
        case 'switch':
            return [...node.data.cases.map(value => ({ id: value, label: value })), { id: 'default', label: 'default' }];
        case 'frame':
        case 'note':
            return [];
        default:
            return [{ id: 'out' }];
    }
}

export function hasInput(node: WorkflowNode): boolean {
    return node.type !== 'start' && !NODE_KINDS[node.type].annotation;
}

function truncate(text: string, length = 48): string {
    const single = text.replace(/\s+/g, ' ').trim();
    return single.length > length ? `${single.slice(0, length)}…` : single;
}

/** One or two short lines describing a node's settings, shown on its card. */
export function nodeSummary(node: WorkflowNode): { text: string; mono?: boolean; muted?: boolean; badge?: string }[] {
    switch (node.type) {
        case 'start':
            return node.data.script.trim() ? [{ text: 'Runs a setup script', muted: true }] : [];
        case 'session': {
            if (node.data.source === 'tab') {
                const tab = store.tabs.find(t => t.id === node.data.tabId);
                return [{ text: tab ? `Tab: ${truncate(tab.title, 32)}` : 'Choose a tab', muted: !tab }];
            }
            const profile = store.profiles.find(p => p.id === node.data.profileId);
            return [{ text: `Profile: ${profile?.name || node.data.profileId}` }];
        }
        case 'request': {
            const { method, url } = node.data.request;
            const checks = node.data.assertions.filter(a => a.enabled).length;
            return [
                { text: url ? truncate(url) : 'No URL yet', mono: true, muted: !url, badge: method },
                ...(checks ? [{ text: `${checks} check${checks === 1 ? '' : 's'}`, muted: true }] : [])
            ];
        }
        case 'intercept':
            return [
                { text: ACTION_LABELS[node.data.action], muted: true },
                { text: node.data.match.url ? truncate(node.data.match.url) : 'Any URL', mono: true, muted: !node.data.match.url }
            ];
        case 'websocket': {
            const { url, messages, waitFor, count } = node.data;
            const sent = messages.filter(m => m.trim()).length;
            const wait = waitFor === 'count' ? `wait for ${count} message${count === 1 ? '' : 's'}` : waitFor === 'match' ? 'wait for a match' : 'wait for close';
            return [
                { text: url ? truncate(url) : 'No URL yet', mono: true, muted: !url, badge: 'WS' },
                { text: `${sent ? `send ${sent} · ` : ''}${wait}`, muted: true }
            ];
        }
        case 'grpc': {
            const { address, service, method } = node.data;
            const short = service.split('.').pop();
            return [
                { text: method ? `${short}/${method}` : 'No method yet', mono: true, muted: !method, badge: 'gRPC' },
                { text: address || 'No address yet', mono: true, muted: true }
            ];
        }
        case 'condition':
        case 'switch':
            return [{ text: node.data.expression ? truncate(node.data.expression) : 'No expression yet', mono: true, muted: !node.data.expression }];
        case 'variables': {
            const keys = node.data.assignments.filter(a => a.enabled && a.key).map(a => a.key);
            return [{ text: keys.length ? truncate(keys.join(', ')) : 'Nothing assigned yet', mono: !!keys.length, muted: !keys.length }];
        }
        case 'script':
            return [{ text: node.data.script.trim() ? truncate(node.data.script.split('\n')[0]) : 'Empty script', mono: true, muted: true }];
        case 'log':
            return [{ text: node.data.message ? truncate(node.data.message) : 'Empty message', muted: !node.data.message }];
        case 'delay':
            return [{ text: node.data.ms >= 1000 ? `${node.data.ms / 1000} s` : `${node.data.ms} ms` }];
        default:
            return [];
    }
}
