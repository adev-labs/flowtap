import * as fs from 'fs';
import * as path from 'path';
import type { Collection, Environment, MockRule, Workflow } from '../../shared/scheduler';
import { collectionItemWithDefaults } from '../../shared/scheduler-defaults';
import { Logger, errorMessage } from '../../shared/logger';
import { normalizeWorkflow } from './normalize';

/**
 * Where workflows, collections, environments and mocks are kept. The scheduler's own
 * data (active environment, certificates, run history, tokens) always stays on this computer.
 */
export interface WorkspaceBackend {
    listWorkflows(): Workflow[];
    saveWorkflow(workflow: Workflow): Workflow;
    deleteWorkflow(id: string): void;
    listCollections(): Collection[];
    saveCollection(collection: Collection): Collection;
    deleteCollection(id: string): void;
    listEnvironments(): Environment[];
    saveEnvironment(environment: Environment): Environment;
    deleteEnvironment(id: string): void;
    listMocks(): MockRule[];
    saveMocks(mocks: MockRule[]): void;
    close(): void;
}

/** Values a workspace folder must not hold, kept encrypted on this computer instead. */
export interface LocalValues {
    get(key: string): string | undefined;
    set(key: string, value: string | undefined): void;
}

/** Marks a folder as a Flowtap workspace and records the file format. */
export const WORKSPACE_MARKER = 'flowtap.json';
const FORMAT = 1;

const KINDS = {
    workflows: { dir: 'workflows', ext: '.workflow.json' },
    collections: { dir: 'collections', ext: '.collection.json' },
    environments: { dir: 'environments', ext: '.environment.json' }
} as const;
const MOCKS_FILE = 'mocks.json';

// ── Paths ───────────────────────────────────────────────────────────────────

function isInside(root: string, file: string): boolean {
    const relative = path.relative(root, file);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** A path as written in a workspace file: relative, with forward slashes, so it works on every machine. */
function portable(root: string, file: string): string {
    return path.relative(root, file).split(path.sep).join('/');
}

function slug(name: string): string {
    const text = name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return text.slice(0, 60).replace(/-+$/, '') || 'untitled';
}

function writeAtomic(file: string, content: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, content);
    fs.renameSync(temp, file);
}

function serialize(value: unknown): string {
    return `${JSON.stringify(value, null, 2)}\n`;
}

// ── Upload and .proto paths ─────────────────────────────────────────────────

type PathVisitor = (value: string, key: string) => string;

/**
 * Calls the visitor for every file upload field and every .proto path in an item, keyed
 * by ids rather than positions, so the key survives reordering. Replaces each with the result.
 */
function visitPaths(value: unknown, key: string, visit: PathVisitor): void {
    if (Array.isArray(value)) {
        value.forEach((element, index) => {
            const id = element && typeof element === 'object' && typeof (element as { id?: unknown }).id === 'string' ? (element as { id: string }).id : String(index);
            visitPaths(element, `${key}/${id}`, visit);
        });
        return;
    }
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.multipart)) {
        record.multipart.forEach((field: { kind?: string; key?: string; value?: string }, index: number) => {
            if (field?.kind === 'file' && typeof field.value === 'string') field.value = visit(field.value, `${key}/multipart/${index}:${field.key ?? ''}`);
        });
    }
    if (typeof record.protoPath === 'string') record.protoPath = visit(record.protoPath, `${key}/protoPath`);
    for (const [name, child] of Object.entries(record)) {
        if (name !== 'multipart' && child && typeof child === 'object') visitPaths(child, `${key}/${name}`, visit);
    }
}

// ── Files of one kind ───────────────────────────────────────────────────────

interface Codec<T> {
    /** The item as the app uses it, from a parsed file. */
    read(raw: unknown, stat: fs.Stats): T;
    /** What goes into the file. */
    write(item: T): unknown;
}

class FileSet<T extends { id: string; name: string }> {
    private entries = new Map<string, { file: string; item: T }>();
    readonly dir: string;

    constructor(root: string, private kind: { dir: string; ext: string }, private codec: Codec<T>) {
        this.dir = path.join(root, kind.dir);
    }

    /** Reads every file again; returns problems worth logging. */
    load(): string[] {
        const problems: string[] = [];
        const entries = new Map<string, { file: string; item: T }>();
        let files: string[] = [];
        try {
            files = fs.readdirSync(this.dir).filter(file => file.endsWith(this.kind.ext)).sort();
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`Cannot read ${this.dir}: ${errorMessage(err)}`);
        }
        for (const file of files) {
            const full = path.join(this.dir, file);
            try {
                const item = this.codec.read(JSON.parse(fs.readFileSync(full, 'utf8')), fs.statSync(full));
                if (entries.has(item.id)) problems.push(`${file} has the same id as ${entries.get(item.id)!.file}; it is skipped`);
                else entries.set(item.id, { file, item });
            } catch (err) {
                problems.push(`${file} is skipped: ${errorMessage(err)}`);
            }
        }
        this.entries = entries;
        return problems;
    }

    list(): T[] {
        return [...this.entries.values()].map(entry => entry.item);
    }

    save(item: T): T {
        const current = this.entries.get(item.id);
        const file = this.fileFor(item, current?.file);
        const full = path.join(this.dir, file);
        const content = serialize(this.codec.write(item));
        writeAtomic(full, content);
        // A rename moves the file, which git shows as a rename.
        if (current && current.file !== file) fs.rmSync(path.join(this.dir, current.file), { force: true });
        const saved = this.codec.read(JSON.parse(content), fs.statSync(full));
        this.entries.set(item.id, { file, item: saved });
        return saved;
    }

    remove(id: string): void {
        const current = this.entries.get(id);
        if (!current) return;
        fs.rmSync(path.join(this.dir, current.file), { force: true });
        this.entries.delete(id);
    }

    /** The item's file name: from its name, numbered when another item has it; kept when still right. */
    private fileFor(item: T, currentFile: string | undefined): string {
        const base = slug(item.name);
        const pattern = new RegExp(`^${base}(-\\d+)?${this.kind.ext.replace(/\./g, '\\.')}$`);
        if (currentFile && pattern.test(currentFile)) return currentFile;
        const taken = new Set([...this.entries.values()].filter(entry => entry.item.id !== item.id).map(entry => entry.file));
        for (let n = 1; ; n++) {
            const file = `${base}${n === 1 ? '' : `-${n}`}${this.kind.ext}`;
            if (!taken.has(file) && (file === currentFile || !fs.existsSync(path.join(this.dir, file)))) return file;
        }
    }
}

// ── The folder ──────────────────────────────────────────────────────────────

export interface FolderCheck {
    folder: string;
    /** Has a flowtap.json, so it already is a workspace. */
    isWorkspace: boolean;
}

export function checkFolder(folder: string): FolderCheck {
    const stat = fs.statSync(folder);
    if (!stat.isDirectory()) throw new Error(`${folder} is not a folder`);
    return { folder, isWorkspace: fs.existsSync(path.join(folder, WORKSPACE_MARKER)) };
}

/**
 * Workflows, collections, environments and mocks as JSON files in a folder, to keep in git.
 * Secret variable values, and upload paths outside the folder, stay on this computer.
 * With onChange, changes made on disk (a pull, an edit) are picked up and reported through it;
 * without it the folder is read once, as the command-line runner does.
 */
export class FolderBackend implements WorkspaceBackend {
    private workflows: FileSet<Workflow>;
    private collections: FileSet<Collection>;
    private environments: FileSet<Environment>;
    private mocks: MockRule[] = [];
    private watcher: fs.FSWatcher | null = null;
    private reloadTimer: NodeJS.Timeout | null = null;
    private signature = '';

    constructor(readonly root: string, private local: LocalValues, private onChange?: () => void) {
        fs.mkdirSync(root, { recursive: true });
        const marker = path.join(root, WORKSPACE_MARKER);
        if (!fs.existsSync(marker)) writeAtomic(marker, serialize({ flowtap: FORMAT }));

        this.workflows = new FileSet(root, KINDS.workflows, {
            read: (raw, stat) => {
                const workflow = normalizeWorkflow(raw);
                return this.readPaths({ ...workflow, createdAt: stat.birthtimeMs || stat.mtimeMs, updatedAt: stat.mtimeMs });
            },
            write: workflow => {
                // Timestamps come from the file, so a save does not change lines nobody edited.
                const { createdAt: _created, updatedAt: _updated, ...rest } = this.writePaths(workflow);
                return rest;
            }
        });
        this.collections = new FileSet(root, KINDS.collections, {
            read: raw => this.readPaths(collectionWithDefaults(raw as Collection)),
            write: collection => this.writePaths(collection)
        });
        this.environments = new FileSet(root, KINDS.environments, {
            read: raw => {
                const environment = raw as Environment;
                if (!environment?.id || !Array.isArray(environment.variables)) throw new Error('not an environment');
                return {
                    ...environment,
                    variables: environment.variables.map(variable => variable.secret
                        ? { ...variable, value: this.local.get(this.secretKey(environment.id, variable.key)) ?? variable.value ?? '' }
                        : variable)
                };
            },
            write: environment => ({
                ...environment,
                variables: environment.variables.map(variable => {
                    if (!variable.secret) return variable;
                    this.local.set(this.secretKey(environment.id, variable.key), variable.value);
                    return { ...variable, value: '' };
                })
            })
        });
        this.reload();
        this.signature = this.currentSignature();
        if (onChange) this.watch();
    }

    listWorkflows(): Workflow[] { return this.workflows.list(); }
    saveWorkflow(workflow: Workflow): Workflow { return this.track(() => this.workflows.save(workflow)); }
    deleteWorkflow(id: string): void { this.track(() => this.workflows.remove(id)); }
    listCollections(): Collection[] { return this.collections.list(); }
    saveCollection(collection: Collection): Collection { return this.track(() => this.collections.save(collection)); }
    deleteCollection(id: string): void { this.track(() => this.collections.remove(id)); }
    listEnvironments(): Environment[] { return this.environments.list(); }
    saveEnvironment(environment: Environment): Environment { return this.track(() => this.environments.save(environment)); }
    deleteEnvironment(id: string): void { this.track(() => this.environments.remove(id)); }
    listMocks(): MockRule[] { return this.mocks; }

    saveMocks(mocks: MockRule[]): void {
        this.track(() => {
            writeAtomic(path.join(this.root, MOCKS_FILE), serialize(mocks));
            this.mocks = mocks;
        });
    }

    close(): void {
        this.watcher?.close();
        this.watcher = null;
        if (this.reloadTimer) clearTimeout(this.reloadTimer);
    }

    private secretKey(environmentId: string, variable: string): string {
        return `${this.root}\0secret\0${environmentId}\0${variable}`;
    }

    private uploadKey(itemKey: string): string {
        return `${this.root}\0path\0${itemKey}`;
    }

    /** In memory every path is absolute. A path from a file that leads outside the folder is ignored. */
    private readPaths<T extends { id: string }>(item: T): T {
        visitPaths(item, item.id, (value, key) => {
            if (!value) return this.local.get(this.uploadKey(key)) ?? '';
            const resolved = path.resolve(this.root, value);
            if (isInside(this.root, resolved)) return resolved;
            // Someone else's file cannot make a run read or send files from this computer.
            return this.local.get(this.uploadKey(key)) ?? '';
        });
        return item;
    }

    /** Paths inside the folder are written relative to it; others stay on this computer. */
    private writePaths<T extends { id: string }>(item: T): T {
        const copy = JSON.parse(JSON.stringify(item)) as T;
        visitPaths(copy, copy.id, (value, key) => {
            if (value && path.isAbsolute(value) && isInside(this.root, value)) {
                this.local.set(this.uploadKey(key), undefined);
                return portable(this.root, value);
            }
            this.local.set(this.uploadKey(key), value || undefined);
            return '';
        });
        return copy;
    }

    private reload(): void {
        const problems = [...this.workflows.load(), ...this.collections.load(), ...this.environments.load()];
        try {
            const raw = fs.readFileSync(path.join(this.root, MOCKS_FILE), 'utf8');
            const mocks = JSON.parse(raw);
            this.mocks = Array.isArray(mocks) ? mocks : [];
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`${MOCKS_FILE} is skipped: ${errorMessage(err)}`);
            this.mocks = [];
        }
        for (const problem of problems) Logger.warn(`[Workspace] ${problem}`);
    }

    private currentSignature(): string {
        return JSON.stringify([this.listWorkflows(), this.listCollections(), this.listEnvironments(), this.mocks]);
    }

    /** Own writes update the signature, so the watcher reports only changes made by others. */
    private track<R>(write: () => R): R {
        const result = write();
        this.signature = this.currentSignature();
        return result;
    }

    private watch(): void {
        try {
            this.watcher = fs.watch(this.root, { recursive: true }, (_event, filename) => {
                const name = String(filename || '');
                if (name.endsWith('.tmp') || name.split(/[\\/]/).some(part => part.startsWith('.'))) return;
                if (this.reloadTimer) clearTimeout(this.reloadTimer);
                this.reloadTimer = setTimeout(() => {
                    this.reloadTimer = null;
                    this.reload();
                    const signature = this.currentSignature();
                    if (signature === this.signature) return;
                    this.signature = signature;
                    this.onChange?.();
                }, 250);
            });
            this.watcher.on('error', err => Logger.warn(`[Workspace] Stopped watching ${this.root}: ${errorMessage(err)}`));
        } catch (err) {
            Logger.warn(`[Workspace] Cannot watch ${this.root}: ${errorMessage(err)}`);
        }
    }
}

export function collectionWithDefaults(collection: Collection): Collection {
    if (!collection?.id || !Array.isArray(collection.items)) throw new Error('not a collection');
    return { ...collection, description: collection.description || '', items: collection.items.map(collectionItemWithDefaults) };
}
