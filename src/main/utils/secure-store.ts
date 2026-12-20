import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { app, safeStorage } from 'electron';
import { Logger, errorMessage } from '../../shared/logger';

const KEY_FILE = '.secure_store_key';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SAVE_DELAY_MS = 500;
/** Marks a key file whose key is encrypted with the OS keychain. */
const PROTECTED_KEY_PREFIX = Buffer.from('safe:');

function userDataDir(): string {
    return app.getPath('userData');
}

function dataDir(): string {
    return path.join(userDataDir(), 'data');
}

async function keychainAvailable(): Promise<boolean> {
    if (!await safeStorage.isAsyncEncryptionAvailable()) return false;
    // On Linux without a keyring, safeStorage falls back to a hard-coded password.
    return process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text';
}

async function writeKeyFile(file: string, key: Buffer, protect: boolean): Promise<void> {
    const content = protect
        ? Buffer.concat([PROTECTED_KEY_PREFIX, await safeStorage.encryptStringAsync(key.toString('base64'))])
        : key;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode: 0o600 });
}

/** Where the operating system keeps secrets for apps, as its users know it. */
export function keyStoreName(platform: NodeJS.Platform = process.platform): string {
    if (platform === 'darwin') return 'the macOS keychain';
    if (platform === 'win32') return 'Windows data protection for your account';
    return 'the system keyring (GNOME Keyring or KWallet)';
}

/** The data key exists but cannot be unlocked, for example because keychain access was denied. */
class DataKeyError extends Error {}

/**
 * The data key, encrypted with the OS keychain where one is available.
 * Without a keychain it is kept in a file only the current user can read.
 */
let dataKey: Buffer | null = null;

async function loadDataKey(): Promise<Buffer> {
    const file = path.join(userDataDir(), KEY_FILE);
    const protect = await keychainAvailable();
    if (!fs.existsSync(file)) {
        const key = crypto.randomBytes(KEY_BYTES);
        await writeKeyFile(file, key, protect);
        if (!protect) Logger.warn('[SecureStore] No OS keychain available; the data key is protected by file permissions only');
        return key;
    }
    const content = fs.readFileSync(file);
    let key: Buffer;
    if (content.subarray(0, PROTECTED_KEY_PREFIX.length).equals(PROTECTED_KEY_PREFIX)) {
        try {
            const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(content.subarray(PROTECTED_KEY_PREFIX.length));
            key = Buffer.from(result, 'base64');
            // The keychain rotated its key; store ours under the new one.
            if (shouldReEncrypt && key.length === KEY_BYTES) await writeKeyFile(file, key, true);
        } catch (err) {
            throw new DataKeyError(`The key that encrypts your data could not be read from ${keyStoreName()} (${errorMessage(err)}).`, { cause: err });
        }
    } else {
        key = content;
        // A key saved before a keychain was available moves into it.
        if (protect && key.length === KEY_BYTES) await writeKeyFile(file, key, true);
    }
    if (key.length !== KEY_BYTES) throw new DataKeyError(`The data key file ${file} is damaged.`);
    return key;
}

function getDataKey(): Buffer {
    if (!dataKey) throw new Error('SecureStore is used before SecureStore.unlock() finished');
    return dataKey;
}

function encrypt(text: string): Buffer {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', getDataKey(), iv);
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

function decrypt(content: Buffer): string {
    const iv = content.subarray(0, IV_BYTES);
    const tag = content.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const decipher = crypto.createDecipheriv('aes-256-gcm', getDataKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(content.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
}

/**
 * Reads an encrypted store file. A file that cannot be read is moved aside rather
 * than overwritten, so the data can still be recovered by hand.
 */
function readStoreFile<D>(file: string): Partial<D> {
    if (!fs.existsSync(file)) return {};
    getDataKey();
    try {
        return JSON.parse(decrypt(fs.readFileSync(file))) as Partial<D>;
    } catch (err) {
        const backup = `${file}.unreadable-${Date.now()}`;
        fs.renameSync(file, backup);
        Logger.error(`[SecureStore] Could not read ${path.basename(file)} (${errorMessage(err)}); moved it to ${backup}`);
        return {};
    }
}

function writeStoreFile(file: string, content: Buffer): void {
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, content, { mode: 0o600 });
    fs.renameSync(temp, file);
}

async function writeStoreFileAsync(file: string, content: Buffer): Promise<void> {
    const temp = `${file}.tmp`;
    await fs.promises.writeFile(temp, content, { mode: 0o600 });
    await fs.promises.rename(temp, file);
}

/** A JSON document kept encrypted (AES-256-GCM) in the app's data folder. */
export default class SecureStore<T extends Record<string, unknown>> {
    private static instances = new Set<SecureStore<Record<string, unknown>>>();

    readonly path: string;
    private data: Partial<T>;
    private saveTimer: NodeJS.Timeout | null = null;

    constructor(filename: string) {
        fs.mkdirSync(dataDir(), { recursive: true });
        this.path = path.join(dataDir(), filename);
        this.data = readStoreFile<T>(this.path);
        SecureStore.instances.add(this as unknown as SecureStore<Record<string, unknown>>);
    }

    /** Loads the data key; rejects with DataKeyError when it exists but cannot be unlocked. Call once, before any store is opened. */
    static async unlock(): Promise<void> {
        dataKey ??= await loadDataKey();
    }

    /** Writes every store with pending changes; called when the app quits. */
    static flushAll(): void {
        for (const store of SecureStore.instances) store.flush();
    }

    get<K extends keyof T>(key: K): T[K] | undefined {
        return this.data[key] as T[K] | undefined;
    }

    set<K extends keyof T>(key: K, value: T[K]): void {
        this.data[key] = value;
        this.scheduleSave();
    }

    delete<K extends keyof T>(key: K): void {
        delete this.data[key];
        this.scheduleSave();
    }

    flush(): void {
        if (!this.saveTimer) return;
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
        try {
            writeStoreFile(this.path, encrypt(JSON.stringify(this.data)));
        } catch (err) {
            Logger.error(`[SecureStore] Could not write ${path.basename(this.path)}: ${errorMessage(err)}`);
        }
    }

    private scheduleSave(): void {
        if (this.saveTimer) clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            writeStoreFileAsync(this.path, encrypt(JSON.stringify(this.data)))
                .catch(err => Logger.error(`[SecureStore] Could not write ${path.basename(this.path)}: ${errorMessage(err)}`));
        }, SAVE_DELAY_MS);
    }
}
