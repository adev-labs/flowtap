import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findEnvironment, findWorkflow, parseOptions, readCertificates, UsageError, withVariables } from '../../src/main/scheduler/cli-core';
import type { Environment } from '../../src/shared/scheduler';
import { newWorkflow } from '../../src/shared/scheduler-defaults';

const staging: Environment = {
    id: 'env1',
    name: 'Staging',
    variables: [
        { key: 'base', value: 'https://staging.test', enabled: true, secret: false },
        { key: 'token', value: '', enabled: true, secret: true }
    ]
};

describe('command-line options', () => {
    test('reads --name=value, --name value and repeated --var', () => {
        const options = parseOptions(['--run=Smoke', '--env', 'Staging', '--var', 'a=1', '--var=b=x=y'], true);
        expect(options).toMatchObject({ run: 'Smoke', env: 'Staging', vars: [['a', '1'], ['b', 'x=y']] });
    });

    test('strict parsing refuses what it does not know; the app ignores it', () => {
        expect(() => parseOptions(['--run=x', '--user-data-dir=/tmp'], true)).toThrow(UsageError);
        expect(() => parseOptions(['.', '--run=x'], true)).toThrow('Unexpected argument');
        expect(parseOptions(['.', '--run=x', '--user-data-dir=/tmp'], false).run).toBe('x');
        expect(() => parseOptions(['--var', 'novalue'], true)).toThrow('name=value');
        expect(() => parseOptions(['--env'], true)).toThrow('needs a value');
    });
});

describe('variables from the command line', () => {
    test('override the environment, keep its secret marks and add new ones', () => {
        const options = parseOptions(['--var', 'base=http://localhost', '--var', 'extra=1'], true);
        const result = withVariables(staging, options, { FLOWTAP_VAR_token: 't0k', PATH: '/bin' })!;
        expect(result.variables).toEqual([
            { key: 'base', value: 'http://localhost', enabled: true, secret: false },
            { key: 'token', value: 't0k', enabled: true, secret: true },
            { key: 'extra', value: '1', enabled: true, secret: false }
        ]);
    });

    test('make an environment when there is none, and leave it alone without variables', () => {
        expect(withVariables(null, parseOptions(['--var', 'a=1'], true), {})).toMatchObject({ name: 'command line', variables: [{ key: 'a', value: '1' }] });
        expect(withVariables(staging, parseOptions([], true), {})).toBe(staging);
    });
});

describe('finding what to run', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtap-cli-'));
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    test('a workflow by name, id or exported file, with a data set', () => {
        const workflow = newWorkflow('Smoke');
        expect(findWorkflow(parseOptions(['--run=Smoke'], true), [workflow]).id).toBe(workflow.id);
        expect(findWorkflow(parseOptions([`--run=${workflow.id}`], true), [workflow]).name).toBe('Smoke');
        expect(() => findWorkflow(parseOptions(['--run=Other'], true), [workflow])).toThrow('not found');

        const file = path.join(dir, 'smoke.workflow.json');
        fs.writeFileSync(file, JSON.stringify({ kind: 'flowtap-workflow', workflow }));
        const data = path.join(dir, 'rows.csv');
        fs.writeFileSync(data, 'a\n1\n2\n');
        const loaded = findWorkflow(parseOptions([`--run=${file}`, `--data=${data}`], true), []);
        expect(loaded.name).toBe('Smoke');
        expect(loaded.dataSet).toMatchObject({ name: 'rows.csv', format: 'csv' });
    });

    test('an environment by name or file, or the fallback', () => {
        expect(findEnvironment(parseOptions(['--env=Staging'], true), [staging], null)).toBe(staging);
        expect(findEnvironment(parseOptions([], true), [staging], staging)).toBe(staging);
        expect(() => findEnvironment(parseOptions(['--env=Prod'], true), [staging], null)).toThrow('not found');
        const file = path.join(dir, 'local.environment.json');
        fs.writeFileSync(file, JSON.stringify({ variables: [{ key: 'a', value: '1', enabled: true, secret: false }] }));
        expect(findEnvironment(parseOptions([`--env=${file}`], true), [], null)).toMatchObject({ name: 'local.environment.json', variables: [{ key: 'a' }] });
    });

    test('client certificates with paths relative to their file', () => {
        const file = path.join(dir, 'certs.json');
        fs.writeFileSync(file, JSON.stringify([{ host: 'api.test', certPath: 'c.pem', keyPath: '/abs/k.pem' }]));
        expect(readCertificates(file)).toEqual([{ id: 'cli-0', enabled: true, host: 'api.test', certPath: path.join(dir, 'c.pem'), keyPath: '/abs/k.pem', pfxPath: '', passphrase: '', caPath: '' }]);
        fs.writeFileSync(file, JSON.stringify([{ certPath: 'c.pem' }]));
        expect(() => readCertificates(file)).toThrow('has no host');
    });
});
