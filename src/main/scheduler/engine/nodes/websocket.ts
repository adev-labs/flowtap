import { CheckTarget, parseJsonBody } from '../../../../shared/checks';
import type { HttpExchange } from '../../../../shared/scheduler';
import { tlsFor } from '../../node-http';
import { runWebSocket } from '../../ws-client';
import { enabledPairs, scriptResponse } from '../context';
import type { NodeRunner } from './types';

/**
 * Opens a WebSocket with the cookies of the current connection, sends the messages and
 * collects what arrives until the wait condition. The body checks see
 * { messages, last, count, closeCode, closeReason, frames }.
 */
export const runWebSocketNode: NodeRunner<'websocket'> = async (ctx, node, state) => {
    const step = ctx.beginStep(node, state);
    const data = node.data;
    const resolve = (text: string) => ctx.resolveText(text, state, node.id);
    const timeoutSec = Math.max(1, Number(data.timeoutSec) || 10);
    const spec = {
        url: resolve(data.url).trim(),
        headers: enabledPairs(data.headers, resolve),
        protocols: data.protocols.split(',').map(p => p.trim()).filter(Boolean),
        messages: data.messages.filter(m => m.trim()).map(resolve),
        waitFor: data.waitFor,
        count: Math.max(0, Math.floor(Number(data.count) || 0)),
        matchText: resolve(data.matchText),
        timeoutMs: timeoutSec * 1000
    };
    const exchange: HttpExchange = { request: { method: 'GET', url: spec.url, headers: spec.headers, body: spec.messages.join('\n') } };
    ctx.showExchange(step, exchange);
    ctx.log('info', `→ WebSocket ${ctx.mask(spec.url)}`, node.id);
    let result;
    try {
        const { cookies } = await ctx.host.connect(state.session);
        result = await runWebSocket(spec, { cookies, tls: tlsFor(spec.url), signal: ctx.signal });
    } catch (err) {
        return ctx.failStep(step, err);
    }

    const received = result.frames.filter(f => f.direction === 'received').map(f => parseJsonBody(f.data) ?? f.data);
    const body = { messages: received, last: received[received.length - 1] ?? null, count: received.length, closeCode: result.closeCode, closeReason: result.closeReason, frames: result.frames };
    const text = JSON.stringify(body, null, 2);
    exchange.response = { status: result.status, headers: result.headers, body: text, durationMs: result.durationMs, sizeBytes: Buffer.byteLength(text) };
    ctx.showExchange(step, exchange);
    ctx.log('info', `← ${received.length} message${received.length === 1 ? '' : 's'} in ${result.durationMs} ms${result.closeCode !== null ? `, closed with ${result.closeCode}` : ''}`, node.id);

    let waitMessage: string | undefined;
    if (!result.satisfied) {
        waitMessage = data.waitFor === 'count' ? `Received ${received.length} of ${spec.count} messages within ${timeoutSec} s`
            : data.waitFor === 'match' ? `No message containing "${spec.matchText}" within ${timeoutSec} s`
                : `The server did not close the connection within ${timeoutSec} s`;
        if (data.onTimeout === 'fail') return ctx.failStep(step, new Error(waitMessage));
    }
    const target: CheckTarget = { status: result.status, durationMs: result.durationMs, headers: result.headers, bodyText: text, json: body };
    ctx.publish(node, state, target, exchange);
    return ctx.checkAndFinish(node, step, state, target,
        { assertions: data.assertions, extract: data.extract, script: data.script, scriptName: 'Script' },
        { request: { ...exchange.request, body: parseJsonBody(exchange.request.body) ?? exchange.request.body }, response: scriptResponse(target) },
        waitMessage);
};
