import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FolderBackend, LocalValues, WORKSPACE_MARKER } from '../../src/main/scheduler/workspace';
import { createId, defaultNodeData, newWorkflow } from '../../src/shared/scheduler-defaults';
import { Environment, Workflow } from '../../src/shared/scheduler';

function memoryValues(): LocalValues & { all: Map<string, string> } {
    const all = new Map<string, string>();
    return {
        all,
        get: key => all.get(key),
        set: (key, value) => { if (value) all.set(key, value); else all.delete(key); }
    };
}

function workflowWithUpload(name: string, filePath: string): Workflow {
    const workflow = newWorkflow(name);
    const data = defaultNodeData('request');
    data.request.body.mode = 'multipart';
    data.request.body.multipart = [{ key: 'file', value: filePath, enabled: true, kind: 'file' }];
    workflow.nodes.push({ id: createId(), type: 'request', name: 'Upload', x: 100, y: 100, data });
    return workflow;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('FolderBackend', () => {
    let root: string;
    let backends: FolderBackend[] = [];
    const open = (values = memoryValues(), onChange?: () => void) => {
        const backend = new FolderBackend(root, values, onChange);
        backends.push(backend);
        return backend;
    };
    const read = (relative: string) => JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flowtap-workspace-')));
    });
    afterEach(() => {
        backends.forEach(b => b.close());
        backends = [];
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('writes one readable file per workflow, named after it, without timestamps', () => {
        const backend = open();
        const saved = backend.saveWorkflow(newWorkflow('Checkout flow'));
        expect(fs.existsSync(path.join(root, WORKSPACE_MARKER))).toBe(true);
        const file = read('workflows/checkout-flow.workflow.json');
        expect(file).toMatchObject({ id: saved.id, name: 'Checkout flow' });
        expect(file.createdAt).toBeUndefined();
        expect(file.updatedAt).toBeUndefined();
        expect(fs.readFileSync(path.join(root, 'workflows/checkout-flow.workflow.json'), 'utf8')).toMatch(/^{\n {2}"id"/);
        expect(saved.updatedAt).toBeGreaterThan(0);
    });

    test('renames the file with the workflow and numbers files whose names collide', () => {
        const backend = open();
        const first = backend.saveWorkflow(newWorkflow('Login'));
        backend.saveWorkflow(newWorkflow('Login'));
        expect(fs.readdirSync(path.join(root, 'workflows')).sort()).toEqual(['login-2.workflow.json', 'login.workflow.json']);
        backend.saveWorkflow({ ...first, name: 'Sign in' });
        expect(fs.readdirSync(path.join(root, 'workflows')).sort()).toEqual(['login-2.workflow.json', 'sign-in.workflow.json']);
        backend.deleteWorkflow(first.id);
        expect(fs.readdirSync(path.join(root, 'workflows'))).toEqual(['login-2.workflow.json']);
    });

    test('keeps secret values out of the files', () => {
        const values = memoryValues();
        const backend = open(values);
        const environment: Environment = { id: 'env', name: 'Staging', variables: [
            { key: 'baseUrl', value: 'https://staging.test', enabled: true, secret: false },
            { key: 'token', value: 's3cret', enabled: true, secret: true }
        ] };
        backend.saveEnvironment(environment);
        const file = read('environments/staging.environment.json');
        expect(file.variables).toEqual([
            { key: 'baseUrl', value: 'https://staging.test', enabled: true, secret: false },
            { key: 'token', value: '', enabled: true, secret: true }
        ]);
        expect(JSON.stringify(file)).not.toContain('s3cret');
        // Another backend on the same folder and computer gets the secret back.
        expect(open(values).listEnvironments()[0].variables[1].value).toBe('s3cret');
        // A clone on another computer does not.
        expect(open(memoryValues()).listEnvironments()[0].variables[1].value).toBe('');
    });

    test('writes upload paths inside the folder relative, and keeps others on this computer', () => {
        const values = memoryValues();
        const backend = open(values);
        const inside = path.join(root, 'fixtures', 'avatar.png');
        backend.saveWorkflow(workflowWithUpload('Inside', inside));
        backend.saveWorkflow(workflowWithUpload('Outside', '/Users/me/Documents/passport.pdf'));

        const field = (file: string) => read(file).nodes.find((n: { type: string }) => n.type === 'request').data.request.body.multipart[0].value;
        expect(field('workflows/inside.workflow.json')).toBe('fixtures/avatar.png');
        expect(field('workflows/outside.workflow.json')).toBe('');

        const upload = (workflow: Workflow) => {
            const node = workflow.nodes.find(n => n.type === 'request');
            return node?.type === 'request' ? node.data.request.body.multipart[0].value : undefined;
        };
        const reopened = open(values).listWorkflows();
        expect(upload(reopened.find(w => w.name === 'Inside')!)).toBe(inside);
        expect(upload(reopened.find(w => w.name === 'Outside')!)).toBe('/Users/me/Documents/passport.pdf');
    });

    test('ignores paths in files that lead outside the folder', () => {
        const evil = workflowWithUpload('Evil', '');
        fs.mkdirSync(path.join(root, 'workflows'), { recursive: true });
        for (const [name, value] of [['abs', '/Users/me/.ssh/id_rsa'], ['up', '../../.ssh/id_rsa']]) {
            const copy = JSON.parse(JSON.stringify(evil));
            copy.id = name;
            copy.nodes[1].data.request.body.multipart[0].value = value;
            fs.writeFileSync(path.join(root, 'workflows', `${name}.workflow.json`), JSON.stringify(copy));
        }
        for (const workflow of open().listWorkflows()) {
            const node = workflow.nodes.find(n => n.type === 'request');
            expect(node?.type === 'request' && node.data.request.body.multipart[0].value).toBe('');
        }
    });

    test('skips unreadable files and duplicate ids', () => {
        fs.mkdirSync(path.join(root, 'workflows'), { recursive: true });
        const workflow = newWorkflow('A');
        fs.writeFileSync(path.join(root, 'workflows', 'a.workflow.json'), JSON.stringify(workflow));
        fs.writeFileSync(path.join(root, 'workflows', 'b.workflow.json'), JSON.stringify({ ...workflow, name: 'B' }));
        fs.writeFileSync(path.join(root, 'workflows', 'broken.workflow.json'), '{ nope');
        expect(open().listWorkflows().map(w => w.name)).toEqual(['A']);
    });

    test('reports changes made on disk, not its own writes', async () => {
        const onChange = jest.fn();
        const backend = open(memoryValues(), onChange);
        backend.saveWorkflow(newWorkflow('Mine'));
        backend.saveMocks([]);
        await sleep(600);
        expect(onChange).not.toHaveBeenCalled();

        const pulled = newWorkflow('Pulled');
        fs.writeFileSync(path.join(root, 'workflows', 'pulled.workflow.json'), JSON.stringify(pulled));
        for (let i = 0; i < 30 && !onChange.mock.calls.length; i++) await sleep(100);
        expect(onChange).toHaveBeenCalled();
        expect(backend.listWorkflows().map(w => w.name).sort()).toEqual(['Mine', 'Pulled']);
    });
});
