import * as crypto from 'crypto';
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant, QuickJSContext, QuickJSWASMModule, shouldInterruptAfterDeadline } from 'quickjs-emscripten-core';
import { Logger, errorMessage } from '../../shared/logger';
import { runScript, ScriptInput, ScriptOutput } from './script-runtime';

const SCRIPT_TIMEOUT_MS = 2_000;
const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const STACK_LIMIT_BYTES = 1024 * 1024;
const MAX_RANDOM_BYTES = 65_536;
const HASHES = new Set(['md5', 'sha1', 'sha256', 'sha384', 'sha512']);

let quickjs: Promise<QuickJSWASMModule> | null = null;

function digestEncoding(encoding: string): 'hex' | 'base64' {
    if (encoding === 'hex' || encoding === 'base64') return encoding;
    throw new Error(`Unknown encoding "${encoding}"; use "hex" or "base64"`);
}

function hashAlgorithm(algorithm: string): string {
    const name = algorithm.toLowerCase().replace(/-/g, '');
    if (!HASHES.has(name)) throw new Error(`Unknown hash "${algorithm}"; use md5, sha1, sha256, sha384 or sha512`);
    return name;
}

/** The few host functions scripts get: randomness, base64 and hashing. Nothing reaches files, processes or the network. */
function installHost(vm: QuickJSContext): void {
    const host = vm.newObject();
    const define = (name: string, fn: (...args: string[]) => string) => {
        const handle = vm.newFunction(name, (...handles) => vm.newString(fn(...handles.map(h => String(vm.dump(h))))));
        vm.setProp(host, name, handle);
        handle.dispose();
    };
    define('randomBytes', count => crypto.randomBytes(Math.max(0, Math.min(MAX_RANDOM_BYTES, Number(count) || 0))).toString('hex'));
    define('btoa', text => {
        if ([...text].some(char => char.charCodeAt(0) > 0xff)) throw new Error('btoa: the string contains characters outside Latin-1');
        return Buffer.from(text, 'latin1').toString('base64');
    });
    define('atob', text => Buffer.from(text, 'base64').toString('latin1'));
    define('hash', (algorithm, data, encoding) => crypto.createHash(hashAlgorithm(algorithm)).update(data, 'utf8').digest(digestEncoding(encoding)));
    define('hmac', (algorithm, key, data, encoding) => crypto.createHmac(hashAlgorithm(algorithm), key).update(data, 'utf8').digest(digestEncoding(encoding)));
    vm.setProp(vm.global, '__host', host);
    host.dispose();

    const prelude = vm.evalCode(`
        const host = globalThis.__host;
        globalThis.crypto = Object.freeze({
            getRandomValues(array) {
                const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
                const hex = host.randomBytes(String(bytes.length));
                for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
                return array;
            }
        });
        globalThis.btoa = text => host.btoa(String(text));
        globalThis.atob = text => host.atob(String(text));
    `, 'prelude.js');
    if (prelude.error) {
        const error = vm.dump(prelude.error);
        prelude.error.dispose();
        throw new Error(`Script sandbox setup failed: ${JSON.stringify(error)}`);
    }
    prelude.value.dispose();
}

function messageOf(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message);
    return String(error);
}

/**
 * Runs user scripts from workflow nodes and collection requests.
 *
 * Workflows can come from other people, so scripts are untrusted. Each one runs in
 * its own QuickJS interpreter compiled to WebAssembly: it has no access to Node.js,
 * files or the network, only to its input and a few host functions, and it is
 * stopped at a time and memory limit. The same sandbox serves the app and the
 * command line, so a script behaves the same in both.
 */
export default class ScriptSandbox {
    /** Runs a script; an empty script returns at once. */
    async run(input: ScriptInput): Promise<ScriptOutput> {
        if (!input.script.trim()) {
            return { tests: [], logs: [], vars: input.vars, request: input.request || null };
        }
        try {
            return await this.execute(input);
        } catch (err) {
            Logger.warn(`[Scheduler] Script failed: ${errorMessage(err)}`);
            return { tests: [], logs: [], vars: input.vars, request: input.request || null, error: errorMessage(err) };
        }
    }

    private async execute(input: ScriptInput): Promise<ScriptOutput> {
        const module = await (quickjs ??= newQuickJSWASMModuleFromVariant(variant));
        const runtime = module.newRuntime();
        runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
        runtime.setMaxStackSize(STACK_LIMIT_BYTES);
        const deadline = Date.now() + SCRIPT_TIMEOUT_MS;
        runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
        const vm = runtime.newContext();
        const timedOut = () => Date.now() >= deadline;
        try {
            installHost(vm);
            const result = vm.evalCode(`(${runScript.toString()})(${JSON.stringify(input)})`, 'script.js');
            if (result.error) {
                const error = vm.dump(result.error);
                result.error.dispose();
                throw new Error(timedOut() ? `Script timed out after ${SCRIPT_TIMEOUT_MS} ms` : messageOf(error));
            }
            const output = vm.dump(result.value) as ScriptOutput;
            result.value.dispose();
            // A loop in the user's code is interrupted inside runScript, which reports it as the script's error.
            if (output.error && timedOut()) output.error = `Script timed out after ${SCRIPT_TIMEOUT_MS} ms`;
            return output;
        } finally {
            vm.dispose();
            runtime.dispose();
        }
    }
}
