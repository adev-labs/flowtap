import { CheckTarget, extractValue, parseJsonBody, runAssertions } from '../../../shared/checks';
import { evaluate, hasTemplate, interpolate, Scope, stringify } from '../../../shared/expression';
import { stepKey } from '../../../shared/scheduler-defaults';
import type {
    Assertion,
    AssertionResult,
    Environment,
    Extraction,
    HttpExchange,
    KeyValue,
    LogLevel,
    RunRecord,
    SessionNodeData,
    StepRecord,
    Workflow,
    WorkflowNode
} from '../../../shared/scheduler';
import { maskSecrets } from '../request-builder';
import type { ScriptOutput, ScriptRequest, ScriptResponse } from '../script-runtime';
import type { RunHost } from './host';

const MAX_LOG_ENTRIES = 2_000;
const MAX_RECORDED_BODY = 256 * 1024;
/** Past this many steps, bodies of older steps that passed are dropped to bound memory and updates. */
export const MAX_STEPS_WITH_BODIES = 1_000;
const BODY_DROPPED = '(not kept: the run has more steps than Flowtap keeps bodies for; failed steps keep theirs)';

/** Thrown inside a node to stop its branch; the step is already recorded. */
export class BranchStopped extends Error {}

/** What one iteration of a run has built up: one per data-set row. */
export interface IterationState {
    index: number;
    row: Record<string, unknown> | null;
    vars: Record<string, unknown>;
    steps: Record<string, unknown>;
    prev: unknown;
    session: SessionNodeData;
    nodeRuns: number;
}

/** The checks, script and extractions a node runs on a response. */
export interface ResponseChecks {
    assertions: Assertion[];
    extract: Extraction[];
    script: string;
    /** How a script error is named among the checks. */
    scriptName: string;
    /** Results the node found itself, listed before the checks. */
    results?: AssertionResult[];
}

export function enabledPairs(items: KeyValue[], resolve: (text: string) => string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const item of items) if (item.enabled && item.key.trim()) result[resolve(item.key.trim())] = resolve(item.value);
    return result;
}

function truncate(text: string): string {
    return text.length > MAX_RECORDED_BODY ? `${text.slice(0, MAX_RECORDED_BODY)}\n… truncated` : text;
}

/** A response as scripts see it: ctx.response. */
export function scriptResponse(target: CheckTarget): ScriptResponse {
    return { status: target.status, headers: target.headers, body: target.json ?? target.bodyText, text: target.bodyText, durationMs: target.durationMs };
}

/**
 * The state of one run and what every node does with it: the record, its log and steps,
 * templates, scripts, checks and secret masking. Node runners get it as their first argument.
 */
export class RunContext {
    readonly record: RunRecord;
    readonly env: Record<string, string> = {};
    readonly secrets: string[] = [];
    private readonly defaults: Record<string, string> = {};
    private readonly controller = new AbortController();

    constructor(
        readonly workflow: Workflow,
        environment: Environment | null,
        readonly host: RunHost,
        private readonly onChange: (record: RunRecord) => void
    ) {
        for (const variable of environment?.variables || []) {
            if (!variable.enabled || !variable.key.trim()) continue;
            this.env[variable.key.trim()] = variable.value;
            if (variable.secret && variable.value) this.secrets.push(variable.value);
        }
        for (const variable of workflow.variables) {
            if (variable.enabled && variable.key.trim()) this.defaults[variable.key.trim()] = variable.value;
        }
        this.record = {
            id: globalThis.crypto.randomUUID(),
            workflowId: workflow.id,
            workflowName: workflow.name,
            environmentName: environment?.name ?? null,
            status: 'running',
            startedAt: Date.now(),
            iterations: 0,
            activeNodeIds: [],
            steps: [],
            logs: [],
            variables: {}
        };
    }

    get isRunning(): boolean {
        return this.record.status === 'running';
    }

    get signal(): AbortSignal {
        return this.controller.signal;
    }

    /** Inspector rules of this run start with it, so they can be removed together. */
    get rulePrefix(): string {
        return `run:${this.record.id}:`;
    }

    abort(): void {
        this.controller.abort();
    }

    /** Treats a value as a secret from now on: logs, records and reports mask it. */
    addSecret(value: string | undefined): void {
        if (value && !this.secrets.includes(value)) this.secrets.push(value);
    }

    // ── Scope and templates ─────────────────────────────────────────────────

    scope(state: IterationState): Scope {
        return {
            ...this.defaults,
            ...this.env,
            ...state.vars,
            vars: state.vars,
            env: this.env,
            steps: state.steps,
            prev: state.prev,
            row: state.row,
            iteration: state.index
        };
    }

    resolveText(text: string, state: IterationState, nodeId?: string): string {
        const result = interpolate(text, this.scope(state));
        for (const name of result.unresolved) this.log('warn', `Unresolved variable "${name}"`, nodeId);
        for (const error of result.errors) this.log('warn', error, nodeId);
        return result.text;
    }

    /** "{{ expr }}" alone keeps the value's type; anything else is text with templates. */
    resolveValue(text: string, state: IterationState, nodeId?: string): unknown {
        const single = /^\s*\{\{([\s\S]*?)\}\}\s*$/.exec(text);
        if (single && !single[1].includes('{{')) {
            const result = evaluate(single[1], this.scope(state));
            for (const name of result.unresolved) this.log('warn', `Unresolved variable "${name}"`, nodeId);
            return result.value;
        }
        return this.resolveText(text, state, nodeId);
    }

    /** Evaluates an expression; one that cannot be evaluated fails the node and stops its branch. */
    evaluateOrStop(node: WorkflowNode, expression: string, state: IterationState): unknown {
        try {
            const source = expression.trim().replace(/^\{\{([\s\S]*)\}\}$/, '$1');
            const result = evaluate(source, this.scope(state));
            for (const name of result.unresolved) this.log('warn', `Unresolved variable "${name}"`, node.id);
            return result.value;
        } catch (err) {
            const step = this.beginStep(node, state);
            this.finishStep(step, 'error', { error: `Cannot evaluate "${expression}": ${err instanceof Error ? err.message : String(err)}` });
            throw new BranchStopped();
        }
    }

    // ── Responses ───────────────────────────────────────────────────────────

    /** Makes a response available as steps.<name> and prev. */
    publish(node: WorkflowNode, state: IterationState, target: CheckTarget, exchange: HttpExchange): void {
        const result = {
            status: target.status,
            headers: target.headers,
            body: target.json ?? target.bodyText,
            durationMs: target.durationMs,
            request: {
                method: exchange.request.method,
                url: exchange.request.url,
                headers: exchange.request.headers,
                body: parseJsonBody(exchange.request.body) ?? exchange.request.body
            }
        };
        state.steps[stepKey(node.name)] = result;
        state.prev = result;
    }

    /**
     * Runs a node's checks, its script and its extractions on a response, in that order,
     * and finishes the step: failed when any check or the script failed.
     */
    async checkAndFinish(
        node: WorkflowNode,
        step: StepRecord,
        state: IterationState,
        target: CheckTarget,
        checks: ResponseChecks,
        io: { request: ScriptRequest; response?: ScriptResponse },
        message?: string
    ): Promise<null> {
        const assertions = this.checkResponse(checks.assertions, target, state, node.id);
        const script = await this.runScript(checks.script, state, io);
        this.extract(checks.extract, target, state, node.id);
        const all = [...(checks.results || []), ...assertions, ...script.tests];
        if (script.error) all.push({ name: checks.scriptName, passed: false, message: script.error });
        this.finishStep(step, all.some(a => !a.passed) ? 'failed' : 'passed', { assertions: all, message });
        return null;
    }

    /** Runs checks with templates in their expected values resolved against the current scope. */
    private checkResponse(assertions: Assertion[], target: CheckTarget, state: IterationState, nodeId: string): AssertionResult[] {
        const resolved = assertions.map(a => (hasTemplate(a.expected) ? { ...a, expected: this.resolveText(a.expected, state, nodeId) } : a));
        return runAssertions(resolved, target).map(result => ({
            ...result,
            name: maskSecrets(result.name, this.secrets),
            message: result.message && maskSecrets(result.message, this.secrets)
        }));
    }

    private extract(extractions: Extraction[], target: CheckTarget, state: IterationState, nodeId: string): void {
        for (const extraction of extractions) {
            if (!extraction.enabled || !extraction.variable.trim()) continue;
            const value = extractValue(extraction, target);
            state.vars[extraction.variable.trim()] = value;
            const shown = maskSecrets(stringify(value), this.secrets);
            this.log(value === undefined ? 'warn' : 'info', `${extraction.variable.trim()} = ${shown.length > 200 ? `${shown.slice(0, 200)}…` : shown || '(empty)'}`, nodeId);
        }
    }

    // ── Scripts ─────────────────────────────────────────────────────────────

    async runScript(script: string, state: IterationState, io: { request?: ScriptRequest; response?: ScriptResponse } = {}): Promise<ScriptOutput> {
        const output = await this.host.scripts.run({
            script,
            vars: state.vars,
            env: this.env,
            row: state.row,
            steps: state.steps,
            request: io.request,
            response: io.response
        });
        state.vars = output.vars;
        for (const line of output.logs) this.log('info', maskSecrets(line, this.secrets));
        return output;
    }

    scriptStatus(output: ScriptOutput): StepRecord['status'] {
        if (output.error) return 'error';
        return output.tests.some(t => !t.passed) ? 'failed' : output.tests.length ? 'passed' : 'done';
    }

    // ── Records ─────────────────────────────────────────────────────────────

    beginStep(node: WorkflowNode, state: IterationState): StepRecord {
        const step: StepRecord = {
            id: globalThis.crypto.randomUUID(),
            nodeId: node.id,
            nodeName: node.name,
            nodeType: node.type,
            iteration: state.index,
            status: 'running',
            startedAt: Date.now(),
            assertions: []
        };
        this.record.steps.push(step);
        this.compactSteps();
        this.changed();
        return step;
    }

    finishStep(step: StepRecord, status: StepRecord['status'], details: { assertions?: AssertionResult[]; error?: string; message?: string } = {}): void {
        step.status = status;
        step.durationMs = Date.now() - step.startedAt;
        if (details.assertions) step.assertions = details.assertions;
        if (details.error) step.error = maskSecrets(details.error, this.secrets);
        if (details.message) step.message = details.message;
        for (const assertion of step.assertions) {
            this.log(assertion.passed ? 'success' : 'error', `${assertion.passed ? '✓' : '✗'} ${assertion.name}${assertion.message ? ` — ${assertion.message}` : ''}`, step.nodeId);
        }
        if (step.error) this.log('error', `${step.nodeName}: ${step.error}`, step.nodeId);
        this.changed();
    }

    /** Records the error on the step and stops the branch; a stopped run just stops it. */
    failStep(step: StepRecord, err: unknown): never {
        if (!this.isRunning) throw new BranchStopped();
        this.finishStep(step, 'error', { error: err instanceof Error ? err.message : String(err) });
        throw new BranchStopped();
    }

    /** Drops request and response bodies of old passed steps once a run grows long. */
    private compactSteps(): void {
        const steps = this.record.steps;
        const old = steps.length - MAX_STEPS_WITH_BODIES - 1;
        if (old < 0) return;
        const step = steps[old];
        if (!step.exchange || (step.status !== 'passed' && step.status !== 'done' && step.status !== 'skipped')) return;
        step.exchange = {
            request: { ...step.exchange.request, body: step.exchange.request.body && BODY_DROPPED },
            response: step.exchange.response && { ...step.exchange.response, body: step.exchange.response.body && BODY_DROPPED }
        };
    }

    /** Records the exchange on the step with secrets masked and long bodies cut. */
    showExchange(step: StepRecord, exchange: HttpExchange): void {
        const mask = (text: string) => truncate(maskSecrets(text, this.secrets));
        const maskHeaders = (headers: Record<string, string>) =>
            Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, maskSecrets(v, this.secrets)]));
        step.exchange = {
            request: { ...exchange.request, url: mask(exchange.request.url), headers: maskHeaders(exchange.request.headers), body: mask(exchange.request.body) },
            response: exchange.response && { ...exchange.response, headers: maskHeaders(exchange.response.headers), body: mask(exchange.response.body) }
        };
        this.changed();
    }

    mask(text: string): string {
        return maskSecrets(text, this.secrets);
    }

    /** Masks secrets in the strings of a value; a number or flag that shows one becomes text. */
    maskValue(value: unknown): unknown {
        if (!this.secrets.length || value === null || value === undefined) return value;
        if (Array.isArray(value)) return value.map(item => this.maskValue(item));
        if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.maskValue(item)]));
        const text = String(value);
        const masked = maskSecrets(text, this.secrets);
        return typeof value === 'string' || masked !== text ? masked : value;
    }

    log(level: LogLevel, message: string, nodeId?: string): void {
        this.record.logs.push({ time: Date.now(), level, message: maskSecrets(message, this.secrets), nodeId });
        if (this.record.logs.length > MAX_LOG_ENTRIES) this.record.logs.splice(0, this.record.logs.length - MAX_LOG_ENTRIES);
        this.changed();
    }

    finish(status: RunRecord['status']): void {
        this.record.status = status;
        this.record.finishedAt = Date.now();
        this.record.activeNodeIds = [];
        for (const step of this.record.steps) {
            if (step.status === 'running') {
                step.status = 'skipped';
                step.durationMs = Date.now() - step.startedAt;
            }
        }
        this.changed();
    }

    changed(): void {
        this.onChange(this.record);
    }

    /** Waits, ending early when the run stops. */
    sleep(ms: number): Promise<void> {
        return new Promise(resolve => {
            const signal = this.controller.signal;
            const timer = setTimeout(done, ms);
            function done() {
                clearTimeout(timer);
                signal.removeEventListener('abort', done);
                resolve();
            }
            signal.addEventListener('abort', done);
        });
    }
}
