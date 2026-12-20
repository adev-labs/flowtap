import { stringify } from '../../../../shared/expression';
import type { NodeRunner } from './types';

/* Nodes that steer the run or work on its variables, without sending anything. */

export const runStart: NodeRunner<'start'> = async (ctx, node, state) => {
    if (node.data.script.trim()) await runScriptNode(ctx, node, state);
    return null;
};

export const runScriptNode: NodeRunner<'start' | 'script'> = async (ctx, node, state) => {
    const step = ctx.beginStep(node, state);
    const output = await ctx.runScript(node.data.script, state);
    ctx.finishStep(step, ctx.scriptStatus(output), { assertions: output.tests, error: output.error });
    return null;
};

export const runCondition: NodeRunner<'condition'> = async (ctx, node, state) => {
    const result = !!ctx.evaluateOrStop(node, node.data.expression, state);
    ctx.log('info', `${node.name}: ${node.data.expression} → ${result}`, node.id);
    return [result ? 'true' : 'false'];
};

export const runSwitch: NodeRunner<'switch'> = async (ctx, node, state) => {
    const value = stringify(ctx.evaluateOrStop(node, node.data.expression, state));
    const port = node.data.cases.includes(value) ? value : 'default';
    ctx.log('info', `${node.name}: ${node.data.expression} = "${value}" → ${port}`, node.id);
    return [port];
};

export const runVariables: NodeRunner<'variables'> = async (ctx, node, state) => {
    const assigned = node.data.assignments.filter(a => a.enabled && a.key.trim());
    for (const assignment of assigned) state.vars[assignment.key.trim()] = ctx.resolveValue(assignment.value, state, node.id);
    ctx.log('info', `${node.name}: set ${assigned.map(a => a.key.trim()).join(', ') || 'nothing'}`, node.id);
    return null;
};

export const runLog: NodeRunner<'log'> = async (ctx, node, state) => {
    const step = ctx.beginStep(node, state);
    const message = ctx.mask(ctx.resolveText(node.data.message, state, node.id));
    ctx.log('info', `${node.name}: ${message}`, node.id);
    ctx.finishStep(step, 'done', { message });
    return null;
};

export const runDelay: NodeRunner<'delay'> = async (ctx, node) => {
    await ctx.sleep(Math.max(0, Number(node.data.ms) || 0));
    return null;
};

/** Frames and notes annotate the canvas: nothing runs after them. */
export const runAnnotation: NodeRunner<'frame' | 'note'> = async () => [];

export const runSession: NodeRunner<'session'> = async (ctx, node, state) => {
    state.session = { ...node.data };
    const connection = await ctx.host.connect(state.session);
    ctx.log('info', `${node.name}: requests now use ${connection.label}`, node.id);
    return null;
};
