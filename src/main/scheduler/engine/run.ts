import { parseDataSet } from '../../../shared/data-set';
import type { Environment, RunOptions, RunRecord, Workflow, WorkflowNode } from '../../../shared/scheduler';
import { BranchStopped, IterationState, RunContext } from './context';
import type { RunHost } from './host';
import { DISABLED_PORTS, NODE_RUNNERS, NodeRunner, Ports } from './nodes';

/** Guards against loops without an exit: node executions allowed in one iteration. */
export const MAX_NODE_RUNS = 10_000;

/** Runs one workflow: once, or once per data-set row. */
export default class WorkflowRun {
    private readonly ctx: RunContext;
    private onlyStartNode = false;

    constructor(private readonly workflow: Workflow, environment: Environment | null, private readonly host: RunHost, onChange: (record: RunRecord) => void) {
        this.ctx = new RunContext(workflow, environment, host, onChange);
    }

    get record(): RunRecord {
        return this.ctx.record;
    }

    get isRunning(): boolean {
        return this.ctx.isRunning;
    }

    /** The run has intercept nodes, so it needs the inspector. */
    get usesInterception(): boolean {
        return this.workflow.nodes.some(node => node.type === 'intercept' && !node.disabled);
    }

    stop(): void {
        if (!this.isRunning) return;
        this.ctx.abort();
        this.ctx.log('warn', 'Stopped by user');
        this.ctx.finish('stopped');
    }

    async execute(options: RunOptions): Promise<RunRecord> {
        const ctx = this.ctx;
        try {
            const start = options.startNodeId
                ? this.workflow.nodes.find(n => n.id === options.startNodeId)
                : this.workflow.nodes.find(n => n.type === 'start');
            if (!start) throw new Error(options.startNodeId ? 'The selected node no longer exists' : 'The workflow has no Start node');

            this.onlyStartNode = !!options.onlyStartNode;
            const rows = this.workflow.dataSet ? parseDataSet(this.workflow.dataSet) : [null];
            if (rows.length === 0) throw new Error('The data set has no rows');
            ctx.log('info', `Run started${ctx.record.environmentName ? ` with environment "${ctx.record.environmentName}"` : ''}${rows.length > 1 || this.workflow.dataSet ? `, ${rows.length} iterations` : ''}`);

            for (let index = 0; index < rows.length && this.isRunning; index++) {
                ctx.record.iterations = index + 1;
                if (rows.length > 1) ctx.log('info', `Iteration ${index + 1} of ${rows.length}`);
                const state: IterationState = {
                    index,
                    row: rows[index],
                    vars: {},
                    steps: {},
                    prev: undefined,
                    session: { source: 'profile', profileId: 'default', tabId: '' },
                    nodeRuns: 0
                };
                await this.walk(start, state);
                await this.removeRules();
                ctx.record.variables = ctx.maskValue({ ...state.vars }) as Record<string, unknown>;
            }

            if (this.isRunning) {
                const failed = ctx.record.steps.some(s => s.status === 'failed' || s.status === 'error');
                ctx.log(failed ? 'error' : 'success', failed ? 'Run finished with failures' : 'Run passed');
                ctx.finish(failed ? 'failed' : 'passed');
            }
        } catch (err) {
            if (this.isRunning) {
                ctx.log('error', err instanceof Error ? err.message : String(err));
                ctx.finish('error');
            }
        } finally {
            await this.removeRules();
        }
        return ctx.record;
    }

    private async removeRules(): Promise<void> {
        await this.host.inspector?.rules.removeWorkflowRules(this.ctx.rulePrefix);
    }

    /** Runs level by level; nodes reached at the same level run in parallel. */
    private async walk(start: WorkflowNode, state: IterationState): Promise<void> {
        const ctx = this.ctx;
        let level: string[] = [start.id];
        while (level.length > 0 && this.isRunning) {
            const results = await Promise.all(level.map(async nodeId => {
                const node = this.workflow.nodes.find(n => n.id === nodeId);
                if (!node) return [];
                ctx.record.activeNodeIds.push(node.id);
                ctx.changed();
                try {
                    return this.targets(node, await this.runNode(node, state));
                } catch (err) {
                    if (!(err instanceof BranchStopped) && this.isRunning) {
                        ctx.log('error', `${node.name}: ${err instanceof Error ? err.message : String(err)}`, node.id);
                    }
                    return [];
                } finally {
                    ctx.record.activeNodeIds = ctx.record.activeNodeIds.filter(id => id !== node.id);
                    ctx.changed();
                }
            }));
            level = this.onlyStartNode ? [] : Array.from(new Set(results.flat()));
            state.nodeRuns += level.length;
            if (state.nodeRuns > MAX_NODE_RUNS) {
                throw new Error(`Stopped after ${MAX_NODE_RUNS} node runs: the workflow loops without an exit. Add a condition that ends the loop.`);
            }
            // Workflows may loop back without any delay; let other work run between levels.
            await new Promise(resolve => setImmediate(resolve));
        }
    }

    private targets(node: WorkflowNode, ports: Ports): string[] {
        return this.workflow.links
            .filter(link => link.from === node.id && (ports === null || ports.includes(link.fromPort)))
            .map(link => link.to);
    }

    private runNode(node: WorkflowNode, state: IterationState): Promise<Ports> {
        if (node.disabled) return Promise.resolve(DISABLED_PORTS[node.type] ?? null);
        const runner = NODE_RUNNERS[node.type] as NodeRunner<typeof node.type>;
        return runner(this.ctx, node, state);
    }
}
