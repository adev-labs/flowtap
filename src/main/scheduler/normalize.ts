/* eslint-disable @typescript-eslint/no-explicit-any -- validates untyped JSON from files and imports */
import { createId, withDefaults } from '../../shared/scheduler-defaults';
import { KeyValue, NodeType, Workflow, WORKFLOW_SCHEMA_VERSION, WorkflowLink, WorkflowNode } from '../../shared/scheduler';

// A Record, so adding a node type without listing it here fails to compile.
const KNOWN_TYPES: Record<NodeType, true> = {
    start: true, session: true, request: true, websocket: true, grpc: true, intercept: true, condition: true,
    switch: true, variables: true, script: true, log: true, delay: true, frame: true, note: true
};
const NODE_TYPES = Object.keys(KNOWN_TYPES) as NodeType[];

function text(value: unknown): string {
    if (value === undefined || value === null) return '';
    return typeof value === 'string' ? value : JSON.stringify(value);
}

function pairs(value: unknown): KeyValue[] {
    if (Array.isArray(value)) {
        return value
            .filter(item => item && typeof item === 'object')
            .map(item => ({ key: text(item.key), value: text(item.value), enabled: item.enabled !== false }));
    }
    if (value && typeof value === 'object') {
        return Object.entries(value).map(([key, v]) => ({ key, value: text(v), enabled: true }));
    }
    return [];
}

/**
 * Validates a stored, imported or hand-written workflow and fills missing fields.
 * Unknown node types and links to missing nodes are dropped.
 */
export function normalizeWorkflow(raw: any): Workflow {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.nodes)) throw new Error('Not a workflow');
    const nodes: WorkflowNode[] = raw.nodes
        .filter((node: any) => node && NODE_TYPES.includes(node.type))
        .map((node: WorkflowNode) => ({ ...node, data: withDefaults(node.type, node.data as never) }) as WorkflowNode);
    const ids = new Set(nodes.map(n => n.id));
    const links: WorkflowLink[] = (Array.isArray(raw.links) ? raw.links : [])
        .filter((link: any) => link && typeof link === 'object')
        .map((link: any): WorkflowLink => ({ id: String(link.id || createId()), from: String(link.from), fromPort: String(link.fromPort || 'out'), to: String(link.to) }))
        .filter((link: WorkflowLink) => ids.has(link.from) && ids.has(link.to));

    const now = Date.now();
    return {
        id: String(raw.id || createId()),
        schemaVersion: WORKFLOW_SCHEMA_VERSION,
        name: text(raw.name) || 'Untitled workflow',
        description: text(raw.description),
        nodes,
        links,
        variables: pairs(raw.variables),
        dataSet: raw.dataSet && typeof raw.dataSet.content === 'string'
            ? { name: text(raw.dataSet.name), format: raw.dataSet.format === 'json' ? 'json' : 'csv', content: raw.dataSet.content }
            : null,
        createdAt: Number(raw.createdAt) || now,
        updatedAt: Number(raw.updatedAt) || now
    };
}
