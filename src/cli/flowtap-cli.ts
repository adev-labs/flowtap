import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../shared/logger';
import type { ClientCertificate, SessionNodeData } from '../shared/scheduler';
import { findEnvironment, findWorkflow, finishRun, parseOptions, print, readCertificates, usage, UsageError, withVariables } from '../main/scheduler/cli-core';
import WorkflowRun, { Connection, RunHost } from '../main/scheduler/engine';
import { CookieJar, memoryCookieJar, nodeTransport, useClientCertificates } from '../main/scheduler/node-http';
import { OAuthTokens } from '../main/scheduler/oauth';
import ScriptSandbox from '../main/scheduler/script-sandbox';
import { checkFolder, FolderBackend, LocalValues } from '../main/scheduler/workspace';

/*
 * flowtap-cli: runs a workflow with Node alone, for CI. No Electron, no display, nothing
 * stored: workflows and environments come from a workspace folder or exported files,
 * cookies live in memory for the run, and secrets come from --var or FLOWTAP_VAR_*.
 */

const NOTES = `
Runs without the Flowtap app: requests go through Node. Each profile a Session node picks
gets its own cookie jar, kept for the run only. Not available here: browser tabs, profile
proxies, the traffic inspector (intercept nodes fail) and OAuth 2.0 sign-in pages (use
the client credentials or password grant, or pass a token with --var).
`;

/** Secret values never leave the machine they were typed on: here they come from --var. */
function memoryValues(): LocalValues {
    const values = new Map<string, string>();
    return { get: key => values.get(key), set: (key, value) => { if (value) values.set(key, value); else values.delete(key); } };
}

function connector(): (source: SessionNodeData) => Promise<Connection> {
    const jars = new Map<string, CookieJar>();
    return async source => {
        if (source.source === 'tab') throw new Error('Session nodes that use a browser tab need the Flowtap app');
        const profile = source.profileId || 'default';
        let cookies = jars.get(profile);
        if (!cookies) jars.set(profile, (cookies = memoryCookieJar()));
        return { transport: nodeTransport(cookies), cookies, label: profile === 'default' ? 'the default cookie jar' : `the cookie jar of profile ${profile}` };
    };
}

async function main(argv: string[]): Promise<number> {
    if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
        print(usage('flowtap-cli', NOTES));
        return argv.length ? 0 : 2;
    }
    const options = parseOptions(argv, true);
    if (!options.run) throw new UsageError('--run is required');

    let workspace: FolderBackend | null = null;
    if (options.workspace) {
        const folder = path.resolve(options.workspace);
        if (!fs.existsSync(folder) || !checkFolder(folder).isWorkspace) throw new UsageError(`${folder} is not a Flowtap workspace folder (it has no flowtap.json)`);
        workspace = new FolderBackend(folder, memoryValues());
    }

    const workflow = findWorkflow(options, workspace?.listWorkflows() || []);
    const environment = withVariables(findEnvironment(options, workspace?.listEnvironments() || [], null), options, process.env);
    const certificates: ClientCertificate[] = options.certificates ? readCertificates(options.certificates) : [];
    useClientCertificates(() => certificates);

    const scripts = new ScriptSandbox();
    const host: RunHost = { connect: connector(), scripts, tokens: new OAuthTokens() };
    print(`Running "${workflow.name}"${environment ? ` with environment "${environment.name}"` : ''}`);
    print();
    const run = new WorkflowRun(workflow, environment, host, () => undefined);
    const stop = () => run.stop();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    return finishRun(await run.execute({}), options);
}

// Only problems worth a line reach the terminal; the run's own log is in its report.
Logger.level = 'warn';

main(process.argv.slice(2))
    .then(code => { process.exitCode = code; })
    .catch(err => {
        print(err instanceof UsageError ? err.message : `Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = err instanceof UsageError ? 2 : 1;
    });
