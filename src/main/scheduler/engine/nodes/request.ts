import { CheckTarget, parseJsonBody } from '../../../../shared/checks';
import { errorMessage } from '../../../../shared/logger';
import type { HttpExchange } from '../../../../shared/scheduler';
import { EventStreamResult, sendEventStream, streamCheck } from '../../event-stream';
import type { HttpResponse, HttpTransport, SendOptions } from '../../node-http';
import { resolveOAuth } from '../../oauth';
import { prepareRequest, PreparedRequest, requestRecord, signRequest } from '../../request-builder';
import { BranchStopped, scriptResponse } from '../context';
import type { NodeRunner } from './types';

const MAX_RETRIES = 10;

/**
 * Sends an HTTP request through the current Session node's connection: OAuth token,
 * pre-request script, signing, retries on 5xx and network errors, then the checks.
 */
export const runRequest: NodeRunner<'request'> = async (ctx, node, state) => {
    const step = ctx.beginStep(node, state);
    const data = node.data;
    const options: SendOptions = { timeoutMs: Math.max(1, Number(data.timeoutSec) || 30) * 1000, signal: ctx.signal };
    let transport: HttpTransport;
    let prepared: PreparedRequest;
    try {
        ({ transport } = await ctx.host.connect(state.session));
        const send = (request: PreparedRequest) => transport.send(request, options);
        const auth = data.request.auth;
        const accessToken = auth.type === 'oauth2'
            ? await ctx.host.tokens.accessToken(resolveOAuth(auth, text => ctx.resolveText(text, state, node.id)), { send, authorize: ctx.host.authorize })
            : undefined;
        ctx.addSecret(accessToken);
        const result = prepareRequest(data.request, ctx.scope(state), { accessToken });
        result.problems.forEach(problem => ctx.log('warn', problem, node.id));
        prepared = result.request;
    } catch (err) {
        return ctx.failStep(step, err);
    }

    const pre = await ctx.runScript(data.scripts.pre, state, { request: requestRecord(prepared) });
    if (pre.error) return ctx.failStep(step, new Error(`Pre-request script: ${pre.error}`));
    if (pre.request) {
        const body = typeof pre.request.body === 'string' ? pre.request.body : JSON.stringify(pre.request.body ?? '');
        prepared = {
            ...prepared,
            method: pre.request.method,
            url: pre.request.url,
            headers: pre.request.headers,
            body,
            // A script that rewrites a multipart body sends its text instead.
            payload: body === prepared.body ? prepared.payload : undefined,
            parts: body === prepared.body ? prepared.parts : undefined
        };
    }

    // Signed last, so the signature covers what the pre-request script changed.
    prepared = signRequest(prepared);
    ctx.addSecret(prepared.signing?.sessionToken);
    const exchange: HttpExchange = { request: requestRecord(prepared) };
    ctx.showExchange(step, exchange);
    ctx.log('info', `→ ${prepared.method} ${ctx.mask(prepared.url)}`, node.id);

    // An event stream is read as it arrives; what it lacks is reported among the checks.
    const stream = data.request.stream.enabled ? data.request.stream : null;
    let streamed: EventStreamResult | null = null;
    const deliver = async (request: PreparedRequest): Promise<HttpResponse> => {
        if (!stream) return transport.send(request, options);
        streamed = await sendEventStream(transport, request, stream, options);
        return streamed.response;
    };

    const attempts = 1 + Math.min(MAX_RETRIES, Math.max(0, Math.floor(Number(data.retries) || 0)));
    const retryDelayMs = Math.max(0, Number(data.retryDelayMs) || 0);
    let attempt = 1;
    for (; ; attempt++) {
        let failure: string;
        try {
            const response = await deliver(prepared);
            exchange.response = { ...response };
            if (response.status < 500 || attempt >= attempts) break;
            failure = `status ${response.status}`;
        } catch (err) {
            if (attempt >= attempts) return ctx.failStep(step, err);
            if (!ctx.isRunning) throw new BranchStopped();
            failure = errorMessage(err);
        }
        ctx.log('warn', `Attempt ${attempt} of ${attempts} failed (${failure}); retrying in ${retryDelayMs} ms`, node.id);
        await ctx.sleep(retryDelayMs);
        if (!ctx.isRunning) throw new BranchStopped();
    }

    const response = exchange.response!;
    ctx.log(response.status < 400 ? 'info' : 'warn', `← ${response.status} in ${response.durationMs} ms`, node.id);
    const target: CheckTarget = {
        status: response.status,
        durationMs: response.durationMs,
        headers: response.headers,
        bodyText: response.body,
        json: parseJsonBody(response.body)
    };
    ctx.publish(node, state, target, exchange);
    ctx.showExchange(step, exchange);
    const message = attempt > 1 ? `Response after ${attempt} attempts` : undefined;
    return ctx.checkAndFinish(node, step, state, target,
        {
            assertions: data.assertions, extract: data.extract, script: data.scripts.post, scriptName: 'Post-response script',
            results: streamed ? streamCheck(streamed) : []
        },
        { request: requestRecord(prepared), response: scriptResponse(target) },
        message);
};
