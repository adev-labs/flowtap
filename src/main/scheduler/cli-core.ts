import * as fs from 'fs';
import * as path from 'path';
import type { ClientCertificate, Environment, EnvironmentVariable, RunRecord, Workflow } from '../../shared/scheduler';
import { normalizeWorkflow } from './normalize';
import { summarize, toHtml, toJUnit } from './reports';

/*
 * What both command-line runners share: options, finding the workflow and environment,
 * variables from the command line, the printed result and the report files. The app's
 * runner (flowtap --run) and the Node one (flowtap-cli) differ only in where they run.
 */

export interface CliOptions {
    run: string;
    workspace?: string;
    env?: string;
    data?: string;
    report?: string;
    junit?: string;
    html?: string;
    certificates?: string;
    /** --var name=value, in the order given. */
    vars: [string, string][];
}

const VALUE_OPTIONS = ['run', 'workspace', 'env', 'data', 'report', 'junit', 'html', 'certificates'] as const;

/** Variables set through the environment of the process: FLOWTAP_VAR_token=… sets token. */
const ENV_PREFIX = 'FLOWTAP_VAR_';

export class UsageError extends Error {}

/**
 * Reads --name=value and --name value options. Unknown options are an error when strict;
 * the app's runner is not, because Electron and Chromium take switches of their own.
 */
export function parseOptions(argv: string[], strict: boolean): CliOptions {
    const options: CliOptions = { run: '', vars: [] };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const match = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(arg);
        if (!match) {
            if (strict) throw new UsageError(`Unexpected argument "${arg}"`);
            continue;
        }
        const name = match[1];
        const known = name === 'var' || (VALUE_OPTIONS as readonly string[]).includes(name);
        if (!known) {
            if (strict && name !== 'help') throw new UsageError(`Unknown option --${name}`);
            continue;
        }
        let value = match[2];
        if (value === undefined) {
            if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new UsageError(`--${name} needs a value`);
            value = argv[++i];
        }
        if (name === 'var') {
            const separator = value.indexOf('=');
            if (separator <= 0) throw new UsageError(`--var takes name=value, not "${value}"`);
            options.vars.push([value.slice(0, separator).trim(), value.slice(separator + 1)]);
        } else {
            options[name as (typeof VALUE_OPTIONS)[number]] = value;
        }
    }
    return options;
}

export function usage(command: string, notes: string): string {
    return `Usage: ${command} --run=<workflow> [options]

  --run=<workflow>       Workflow name or id, or a path to an exported .workflow.json
  --workspace=<folder>   Use the workflows and environments of a workspace folder
  --env=<environment>    Environment name or id, or a path to an .environment.json
  --var name=value       Set a variable, over the environment's value; repeat for more.
                         FLOWTAP_VAR_<name> in the process environment does the same,
                         and its value is masked as a secret
  --data=<file>          CSV or JSON data set; runs the workflow once per row
  --certificates=<file>  JSON list of TLS client certificates: host, certPath, keyPath,
                         pfxPath, passphrase, caPath
  --report=<file>        Write the run as JSON
  --junit=<file>         Write a JUnit XML report
  --html=<file>          Write an HTML report
${notes}
Exit code: 0 when the run passed, 1 when it failed, 2 on usage errors.`;
}

function readJson(file: string): unknown {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (err) {
        throw new UsageError(`Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
}

const isFile = (target: string) => fs.existsSync(target) && fs.statSync(target).isFile();

/** The workflow named by --run, with the --data set in place of its own. */
export function findWorkflow(options: CliOptions, workflows: Workflow[]): Workflow {
    const target = options.run;
    let workflow: Workflow | undefined;
    if (isFile(target)) {
        const raw = readJson(target) as { kind?: string; workflow?: unknown };
        workflow = normalizeWorkflow(raw?.kind === 'flowtap-workflow' ? raw.workflow : raw);
    } else {
        workflow = workflows.find(w => w.id === target) || workflows.find(w => w.name === target);
    }
    if (!workflow) throw new UsageError(`Workflow "${target}" not found`);
    if (options.data) {
        if (!isFile(options.data)) throw new UsageError(`Data set ${options.data} not found`);
        const content = fs.readFileSync(options.data, 'utf-8');
        workflow = { ...workflow, dataSet: { name: path.basename(options.data), format: /\.json$/i.test(options.data) ? 'json' : 'csv', content } };
    }
    return workflow;
}

/** The environment named by --env, or the fallback when there is no --env. */
export function findEnvironment(options: CliOptions, environments: Environment[], fallback: Environment | null): Environment | null {
    if (!options.env) return fallback;
    if (isFile(options.env)) {
        const raw = readJson(options.env) as { kind?: string; environment?: Environment } & Partial<Environment>;
        const environment = raw?.kind === 'flowtap-environment' ? raw.environment : (raw as Environment);
        if (!environment || !Array.isArray(environment.variables)) throw new UsageError(`${options.env} is not an environment`);
        return { ...environment, id: environment.id || 'command-line', name: environment.name || path.basename(options.env) };
    }
    const environment = environments.find(e => e.id === options.env) || environments.find(e => e.name === options.env);
    if (!environment) throw new UsageError(`Environment "${options.env}" not found`);
    return environment;
}

/**
 * The environment with the variables of --var and FLOWTAP_VAR_* set over its own.
 * A variable keeps the secret mark it has in the environment; FLOWTAP_VAR_ values are always secret.
 */
export function withVariables(environment: Environment | null, options: CliOptions, processEnv: NodeJS.ProcessEnv): Environment | null {
    const given: { key: string; value: string; secret: boolean }[] = [
        ...Object.entries(processEnv)
            .filter(([name, value]) => name.startsWith(ENV_PREFIX) && name.length > ENV_PREFIX.length && value !== undefined)
            .map(([name, value]) => ({ key: name.slice(ENV_PREFIX.length), value: value!, secret: true })),
        ...options.vars.map(([key, value]) => ({ key, value, secret: false }))
    ];
    if (!given.length) return environment;
    const variables: EnvironmentVariable[] = [...(environment?.variables || [])];
    for (const { key, value, secret } of given) {
        const index = variables.findIndex(v => v.key.trim() === key);
        if (index >= 0) variables[index] = { ...variables[index], value, enabled: true, secret: variables[index].secret || secret };
        else variables.push({ key, value, enabled: true, secret });
    }
    return { ...(environment || { id: 'command-line', name: 'command line' }), variables };
}

export function print(line = ''): void {
    process.stdout.write(`${line}\n`);
}

export function printRun(run: RunRecord): void {
    const icons: Record<string, string> = { passed: '✓', done: '•', failed: '✗', error: '✗', skipped: '–', running: '…' };
    for (const step of run.steps) {
        const iteration = run.iterations > 1 ? ` [${step.iteration + 1}]` : '';
        print(`${icons[step.status] || '•'} ${step.nodeName}${iteration}${step.durationMs !== undefined ? ` (${step.durationMs} ms)` : ''}`);
        for (const assertion of step.assertions) {
            print(`    ${assertion.passed ? '✓' : '✗'} ${assertion.name}${assertion.message ? ` — ${assertion.message}` : ''}`);
        }
        if (step.nodeType === 'log' && step.message) print(`    ${step.message}`);
        if (step.error) print(`    ${step.error}`);
    }
    // Errors outside any step, such as a workflow without a Start node.
    for (const entry of run.logs) if (entry.level === 'error' && !entry.nodeId && run.status === 'error') print(`Error: ${entry.message}`);
    const summary = summarize(run);
    print();
    print(`${run.status.toUpperCase()} · ${summary.requests} requests · ${summary.assertionsPassed} checks passed · ${summary.assertionsFailed} failed · ${((run.finishedAt || Date.now()) - run.startedAt) / 1000} s`);
}

/** Writes the report files asked for and returns the exit code of the run. */
export function finishRun(run: RunRecord, options: CliOptions): number {
    printRun(run);
    if (options.report) fs.writeFileSync(options.report, JSON.stringify(run, null, 2));
    if (options.junit) fs.writeFileSync(options.junit, toJUnit(run));
    if (options.html) fs.writeFileSync(options.html, toHtml(run));
    return run.status === 'passed' ? 0 : 1;
}

/** The --certificates file: a list of client certificates, or an object with one. */
export function readCertificates(file: string): ClientCertificate[] {
    const raw = readJson(file) as unknown;
    const list = Array.isArray(raw) ? raw : (raw as { certificates?: unknown[] })?.certificates;
    if (!Array.isArray(list)) throw new UsageError(`${file} is not a list of client certificates`);
    const base = path.dirname(path.resolve(file));
    // Relative paths are relative to the file, so it can live next to the certificates.
    const at = (value: unknown) => (typeof value === 'string' && value ? path.resolve(base, value) : '');
    return list.map((item, index) => {
        const entry = item as Record<string, unknown>;
        if (typeof entry?.host !== 'string' || !entry.host) throw new UsageError(`Certificate ${index + 1} in ${file} has no host`);
        return {
            id: `cli-${index}`,
            enabled: entry.enabled !== false,
            host: entry.host,
            certPath: at(entry.certPath),
            keyPath: at(entry.keyPath),
            pfxPath: at(entry.pfxPath),
            passphrase: typeof entry.passphrase === 'string' ? entry.passphrase : '',
            caPath: at(entry.caPath)
        };
    });
}
