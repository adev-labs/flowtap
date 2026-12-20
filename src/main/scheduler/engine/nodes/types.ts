import type { WorkflowNodeOf, NodeType } from '../../../../shared/scheduler';
import type { IterationState, RunContext } from '../context';

/** The output ports to follow after a node: null for all of them, [] for none. */
export type Ports = string[] | null;

export type NodeRunner<T extends NodeType> = (ctx: RunContext, node: WorkflowNodeOf<T>, state: IterationState) => Promise<Ports>;
