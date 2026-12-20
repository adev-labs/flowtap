import { RunRecord, RunSummary, StepRecord } from '../../shared/scheduler';

export function summarize(run: RunRecord): RunSummary {
    const assertions = run.steps.flatMap(step => step.assertions);
    return {
        requests: run.steps.filter(step => step.exchange).length,
        assertionsPassed: assertions.filter(a => a.passed).length,
        assertionsFailed: assertions.filter(a => !a.passed).length,
        failedSteps: run.steps.filter(step => step.status === 'failed' || step.status === 'error').length
    };
}

function xml(text: string): string {
    return text
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
        // eslint-disable-next-line no-control-regex -- strip characters XML 1.0 cannot carry
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

const html = xml;

function stepLabel(step: StepRecord, iterations: number): string {
    return iterations > 1 ? `${step.nodeName} (iteration ${step.iteration + 1})` : step.nodeName;
}

/** JUnit XML: one test case per step, failures carry the failed assertions. */
export function toJUnit(run: RunRecord): string {
    const steps = run.steps.filter(step => step.status !== 'running');
    const failures = steps.filter(step => step.status === 'failed').length;
    const errors = steps.filter(step => step.status === 'error').length;
    const skipped = steps.filter(step => step.status === 'skipped').length;
    const seconds = (ms?: number) => ((ms || 0) / 1000).toFixed(3);
    const total = (run.finishedAt || Date.now()) - run.startedAt;

    const cases = steps.map(step => {
        const name = xml(stepLabel(step, run.iterations));
        const failed = step.assertions.filter(a => !a.passed);
        let body = '';
        if (step.status === 'failed') {
            const detail = failed.map(a => `${a.name}${a.message ? `: ${a.message}` : ''}`).join('\n');
            body = `<failure message="${xml(failed[0]?.name || 'Assertion failed')}">${xml(detail)}</failure>`;
        } else if (step.status === 'error') {
            body = `<error message="${xml(step.error || 'Error')}">${xml(step.error || '')}</error>`;
        } else if (step.status === 'skipped') {
            body = `<skipped message="${xml(step.message || 'Skipped')}"/>`;
        }
        if (step.exchange) {
            const response = step.exchange.response;
            body += `<system-out>${xml(`${step.exchange.request.method} ${step.exchange.request.url}${response ? ` → ${response.status}` : ''}`)}</system-out>`;
        }
        return `    <testcase classname="${xml(run.workflowName)}" name="${name}" time="${seconds(step.durationMs)}">${body}</testcase>`;
    });

    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<testsuites name="Flowtap" tests="${steps.length}" failures="${failures}" errors="${errors}" time="${seconds(total)}">`,
        `  <testsuite name="${xml(run.workflowName)}" tests="${steps.length}" failures="${failures}" errors="${errors}" skipped="${skipped}" time="${seconds(total)}" timestamp="${new Date(run.startedAt).toISOString()}">`,
        ...cases,
        '  </testsuite>',
        '</testsuites>',
        ''
    ].join('\n');
}

const STATUS_COLORS: Record<string, string> = {
    passed: '#16a34a', done: '#64748b', failed: '#dc2626', error: '#dc2626', skipped: '#a16207', running: '#2563eb', stopped: '#a16207'
};

/** A self-contained HTML page with the run summary and every step. */
export function toHtml(run: RunRecord): string {
    const summary = summarize(run);
    const duration = ((run.finishedAt || Date.now()) - run.startedAt) / 1000;
    const badge = (status: string) => `<span class="badge" style="background:${STATUS_COLORS[status] || '#64748b'}">${html(status)}</span>`;

    const steps = run.steps.map(step => {
        const exchange = step.exchange;
        const assertions = step.assertions.map(a =>
            `<li class="${a.passed ? 'ok' : 'bad'}">${a.passed ? '✓' : '✗'} ${html(a.name)}${a.message ? ` <span class="muted">— ${html(a.message)}</span>` : ''}</li>`).join('');
        const request = exchange
            ? `<details><summary>${html(exchange.request.method)} ${html(exchange.request.url)}${exchange.response ? ` → ${exchange.response.status}` : ''}</summary>
<h4>Request headers</h4><pre>${html(JSON.stringify(exchange.request.headers, null, 2))}</pre>
${exchange.request.body ? `<h4>Request body</h4><pre>${html(exchange.request.body)}</pre>` : ''}
${exchange.response ? `<h4>Response headers</h4><pre>${html(JSON.stringify(exchange.response.headers, null, 2))}</pre><h4>Response body</h4><pre>${html(exchange.response.body)}</pre>` : ''}
</details>`
            : '';
        return `<section class="step">
<div class="step-head">${badge(step.status)} <strong>${html(stepLabel(step, run.iterations))}</strong> <span class="muted">${step.durationMs ?? 0} ms</span></div>
${step.message ? `<p class="muted">${html(step.message)}</p>` : ''}
${step.error ? `<p class="bad">${html(step.error)}</p>` : ''}
${assertions ? `<ul class="assertions">${assertions}</ul>` : ''}
${request}
</section>`;
    }).join('\n');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${html(run.workflowName)} — run report</title>
<style>
body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;background:#f8fafc;color:#0f172a}
main{max-width:960px;margin:0 auto;padding:32px 20px}
h1{margin:0 0 4px;font-size:22px}
.muted{color:#64748b}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:20px 0}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px}
.card b{display:block;font-size:20px}
.step{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;margin-bottom:10px}
.badge{color:#fff;border-radius:999px;padding:1px 8px;font-size:12px;text-transform:uppercase;letter-spacing:.03em}
.assertions{margin:8px 0 0;padding-left:18px}
.ok{color:#15803d}.bad{color:#b91c1c}
pre{background:#0f172a;color:#e2e8f0;padding:10px;border-radius:8px;overflow:auto;max-height:360px;font-size:12px}
details{margin-top:8px}summary{cursor:pointer;font-family:ui-monospace,Menlo,monospace;font-size:12px}
h4{margin:10px 0 4px;font-size:12px;color:#475569}
</style>
</head>
<body>
<main>
<h1>${html(run.workflowName)} ${badge(run.status)}</h1>
<div class="muted">${new Date(run.startedAt).toLocaleString()} · ${duration.toFixed(1)} s${run.environmentName ? ` · environment ${html(run.environmentName)}` : ''}${run.iterations > 1 ? ` · ${run.iterations} iterations` : ''}</div>
<div class="cards">
<div class="card"><b>${summary.requests}</b>requests</div>
<div class="card"><b class="ok">${summary.assertionsPassed}</b>checks passed</div>
<div class="card"><b class="bad">${summary.assertionsFailed}</b>checks failed</div>
<div class="card"><b>${summary.failedSteps}</b>failed steps</div>
</div>
${steps || '<p class="muted">No steps were recorded.</p>'}
</main>
</body>
</html>
`;
}
