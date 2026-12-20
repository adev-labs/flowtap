import type { CheckTarget } from '../../../../shared/checks';
import type { HttpExchange } from '../../../../shared/scheduler';
import { callGrpc, loadDefinition, normalizeGrpcSource } from '../../grpc-client';
import { tlsFor } from '../../node-http';
import { BranchStopped, enabledPairs, scriptResponse } from '../context';
import type { NodeRunner } from './types';

/**
 * Calls a gRPC method, unary or streaming, with the definition from a .proto file or server reflection.
 * The status is the gRPC code (0 is OK); the body is the response message as JSON.
 */
export const runGrpcNode: NodeRunner<'grpc'> = async (ctx, node, state) => {
    const step = ctx.beginStep(node, state);
    const data = node.data;
    const resolve = (text: string) => ctx.resolveText(text, state, node.id);
    const source = normalizeGrpcSource({ address: resolve(data.address), tls: data.tls, protoSource: data.protoSource, protoPath: resolve(data.protoPath), importPaths: data.importPaths });
    const metadata = enabledPairs(data.metadata, resolve);
    const url = `${source.tls ? 'grpcs' : 'grpc'}://${source.address}/${data.service}/${data.method}`;
    const messageText = resolve(data.message).trim() || '{}';
    const exchange: HttpExchange = { request: { method: 'gRPC', url, headers: metadata, body: messageText } };
    ctx.showExchange(step, exchange);
    ctx.log('info', `→ gRPC ${ctx.mask(url)}`, node.id);
    let message: unknown;
    try {
        message = JSON.parse(messageText);
    } catch {
        return ctx.failStep(step, new Error('The message is not valid JSON'));
    }
    let result;
    try {
        const tls = source.tls ? tlsFor(`https://${source.address}`) : null;
        const definition = await loadDefinition(source, tls);
        result = await callGrpc(definition, source, { service: data.service, method: data.method, message, metadata, timeoutMs: Math.max(1, Number(data.timeoutSec) || 30) * 1000 }, tls, ctx.signal);
    } catch (err) {
        return ctx.failStep(step, err);
    }
    if (!ctx.isRunning) throw new BranchStopped();

    const headers = { ...result.headers, ...result.trailers, 'grpc-status': String(result.code), 'grpc-status-name': result.codeName, 'grpc-message': result.details };
    // A failed call has no response message: an empty body, with the reason in grpc-message.
    const text = result.response === undefined || result.response === null ? '' : JSON.stringify(result.response, null, 2);
    exchange.response = { status: result.code, headers, body: text, durationMs: result.durationMs, sizeBytes: Buffer.byteLength(text) };
    ctx.showExchange(step, exchange);
    ctx.log(result.code === 0 ? 'info' : 'warn', `← ${result.codeName}${result.details && result.code !== 0 ? `: ${result.details}` : ''} in ${result.durationMs} ms`, node.id);
    const target: CheckTarget = { status: result.code, durationMs: result.durationMs, headers, bodyText: text, json: result.response };
    ctx.publish(node, state, target, exchange);
    return ctx.checkAndFinish(node, step, state, target,
        { assertions: data.assertions, extract: data.extract, script: data.script, scriptName: 'Script' },
        { request: { ...exchange.request, body: message }, response: scriptResponse(target) });
};
