import type { NodeType } from '../../../../shared/scheduler';
import { runAnnotation, runCondition, runDelay, runLog, runScriptNode, runSession, runStart, runSwitch, runVariables } from './flow';
import { runGrpcNode } from './grpc';
import { runIntercept } from './intercept';
import { runRequest } from './request';
import type { NodeRunner } from './types';
import { runWebSocketNode } from './websocket';

export type { NodeRunner, Ports } from './types';

/** What runs for each node type; a new node type does not compile until it has a runner here. */
export const NODE_RUNNERS: { [T in NodeType]: NodeRunner<T> } = {
    start: runStart,
    session: runSession,
    request: runRequest,
    intercept: runIntercept,
    websocket: runWebSocketNode,
    grpc: runGrpcNode,
    condition: runCondition,
    switch: runSwitch,
    variables: runVariables,
    script: runScriptNode,
    log: runLog,
    delay: runDelay,
    frame: runAnnotation,
    note: runAnnotation
};

/** The ports a disabled node passes the run on through. */
export const DISABLED_PORTS: Partial<Record<NodeType, string[]>> = { condition: ['false'], switch: ['default'] };
