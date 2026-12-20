import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { createId, defaultNodeData, newAssertion, newExtraction, newWorkflow } from '../../src/shared/scheduler-defaults';
import { expect, ROOT, test } from './fixtures';

const CLI = path.join(ROOT, 'out', 'cli', 'flowtap-cli.js');

test('flowtap-cli runs a workspace workflow with nothing but Node', async ({ bench }, testInfo) => {
    const workspace = testInfo.outputPath('workspace');
    const workflow = newWorkflow('Sign in and read');
    const [start] = workflow.nodes;
    const token = defaultNodeData('request');
    token.request = { ...token.request, method: 'POST', url: bench.url('/token'), body: { ...token.request.body, mode: 'form', form: [{ key: 'username', value: 'ann', enabled: true }, { key: 'password', value: '{{ password }}', enabled: true }] } };
    token.extract = [newExtraction({ variable: 'token', source: 'jsonPath', property: 'access_token' })];
    const me = defaultNodeData('request');
    me.request = { ...me.request, url: bench.url('/me'), auth: { type: 'bearer', token: '{{ token }}' } };
    me.assertions = [newAssertion(), newAssertion({ source: 'jsonPath', property: 'plan', operator: 'equals', expected: 'pro' })];
    workflow.nodes.push({ id: 'token', type: 'request', name: 'Token', x: 300, y: 200, data: token }, { id: 'me', type: 'request', name: 'Me', x: 600, y: 200, data: me });
    workflow.links.push({ id: createId(), from: start.id, fromPort: 'out', to: 'token' }, { id: createId(), from: 'token', fromPort: 'out', to: 'me' });
    fs.mkdirSync(path.join(workspace, 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'workflows', 'sign-in.workflow.json'), JSON.stringify(workflow, null, 2));
    fs.writeFileSync(path.join(workspace, 'flowtap.json'), JSON.stringify({ flowtap: 1 }));

    // Asynchronously: the bench answers from this process.
    const run = (env: Record<string, string>) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [CLI, `--workspace=${workspace}`, '--run=Sign in and read', `--junit=${path.join(workspace, 'report.xml')}`], { env: { ...process.env, ...env } });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', status => resolve({ status, stdout, stderr }));
    });

    const passed = await run({ FLOWTAP_VAR_password: 'pw' });
    expect(passed.status, passed.stdout + passed.stderr).toBe(0);
    expect(passed.stdout).toContain('passed');
    const report = fs.readFileSync(path.join(workspace, 'report.xml'), 'utf8');
    expect(report).toContain('testsuite');
    expect(report).toContain('failures="0"');

    const failed = await run({ FLOWTAP_VAR_password: 'wrong' });
    expect(failed.status).toBe(1);
});
