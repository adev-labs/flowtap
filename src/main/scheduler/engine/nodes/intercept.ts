import { CheckTarget, parseJsonBody } from '../../../../shared/checks';
import type { HttpExchange } from '../../../../shared/scheduler';
import { InterceptEvent, toAddonRule } from '../../addon-rules';
import { BranchStopped, scriptResponse } from '../context';
import type { NodeRunner } from './types';

const NO_INSPECTOR = 'The traffic inspector is not running: it was stopped during the run or could not start. Start it from the node\'s Traffic source card or Settings › Traffic inspector.';
const HEADLESS = 'Intercept nodes need the traffic inspector of the Flowtap app; the command-line runner has none';

/**
 * Hands a rule to the traffic inspector. Rules that only change traffic stay active until
 * the run ends; observing ones, and those set to wait, wait for a matching request and check it.
 */
export const runIntercept: NodeRunner<'intercept'> = async (ctx, node, state) => {
    const step = ctx.beginStep(node, state);
    const data = node.data;
    const inspector = ctx.host.inspector;
    if (!inspector) return ctx.failStep(step, new Error(HEADLESS));
    if (!inspector.isRunning()) return ctx.failStep(step, new Error(NO_INSPECTOR));
    const { rules } = inspector;

    const ruleId = `${ctx.rulePrefix}${node.id}`;
    const rule = toAddonRule(ruleId, data, text => ctx.resolveText(text, state, node.id));
    if (data.action !== 'observe' && !data.waitForMatch) {
        await rules.setWorkflowRule(rule);
        ctx.finishStep(step, 'done', { message: `${data.action} rule active for ${rule.match.url} until the run ends` });
        return null;
    }

    const timeoutSec = Math.max(1, Number(data.timeoutSec) || 30);
    step.message = `Waiting up to ${timeoutSec} s for ${rule.match.url}`;
    ctx.changed();
    const event = await new Promise<InterceptEvent | null>(resolve => {
        const done = (result: InterceptEvent | null) => {
            clearTimeout(timer);
            rules.off('event', onEvent);
            ctx.signal.removeEventListener('abort', onAbort);
            resolve(result);
        };
        const onEvent = (e: InterceptEvent) => { if (e.ruleId === ruleId) done(e); };
        const onAbort = () => done(null);
        const timer = setTimeout(() => done(null), timeoutSec * 1000);
        rules.on('event', onEvent);
        ctx.signal.addEventListener('abort', onAbort);
        rules.setWorkflowRule(rule).catch(() => done(null));
    });
    if (data.action === 'observe') await rules.removeWorkflowRules(ruleId);
    if (!ctx.isRunning) throw new BranchStopped();

    if (!event) {
        const message = `No request matched ${rule.match.url} within ${timeoutSec} s`;
        if (data.onTimeout === 'fail') return ctx.failStep(step, new Error(message));
        ctx.finishStep(step, 'skipped', { message });
        return null;
    }

    const exchange: HttpExchange = {
        request: { method: event.method, url: event.url, headers: event.requestHeaders || {}, body: event.requestBody || '' }
    };
    if (event.status !== undefined) {
        exchange.response = {
            status: event.status,
            headers: event.responseHeaders || {},
            body: event.responseBody || '',
            durationMs: event.durationMs,
            sizeBytes: Buffer.byteLength(event.responseBody || '')
        };
    }
    ctx.log('info', `${node.name}: caught ${event.method} ${ctx.mask(event.url)}${event.status !== undefined ? ` → ${event.status}` : ''}`, node.id);

    const target: CheckTarget = {
        status: exchange.response?.status ?? 0,
        durationMs: exchange.response?.durationMs,
        headers: exchange.response?.headers || {},
        bodyText: exchange.response?.body || '',
        json: parseJsonBody(exchange.response?.body || '')
    };
    ctx.publish(node, state, target, exchange);
    step.message = undefined;
    ctx.showExchange(step, exchange);
    return ctx.checkAndFinish(node, step, state, target,
        { assertions: data.assertions, extract: data.extract, script: data.script, scriptName: 'Script' },
        {
            request: { ...exchange.request, body: parseJsonBody(exchange.request.body) ?? exchange.request.body },
            response: exchange.response && scriptResponse(target)
        });
};
