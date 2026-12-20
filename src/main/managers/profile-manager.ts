import { app } from 'electron';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import SecureStore from '../utils/secure-store';
import { Profile, ProfileSettings, ProxyConfig, ProxyProtocol, Tab } from '../../shared/types';
import { Logger, errorMessage } from '../../shared/logger';

export const DEFAULT_PROFILE_ID = 'default';

/** The Chromium storage partition holding a profile's cookies and cache. */
export function profilePartition(profileId: string): string {
    return profileId === DEFAULT_PROFILE_ID ? 'persist:default' : `persist:profile-${profileId}`;
}

/** True for a tab with cookies and network settings of its own: an isolated tab of the default profile. */
export function hasOwnSession(tab: Tab): boolean {
    return !!tab.partition?.startsWith('persist:tab-');
}

/** The network settings a tab uses: its profile's, or the inspector for a tab inspected on its own. */
export function tabNetworkProfile(profile: Profile, tab: Tab): Profile {
    return tab.inspect && hasOwnSession(tab) ? { ...profile, intercept: true } : profile;
}

const PROXY_PROTOCOLS: ReadonlySet<ProxyProtocol> = new Set(['http', 'https', 'socks4', 'socks5']);
const MAX_NAME_LENGTH = 64;
const MAX_HEADER_LENGTH = 512;

function optionalString(value: unknown, field: string, maxLength = MAX_HEADER_LENGTH): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') throw new Error(`${field} must be a string`);
    const trimmed = value.trim();
    if (trimmed.length > maxLength) throw new Error(`${field} is longer than ${maxLength} characters`);
    if (/[\r\n]/.test(trimmed)) throw new Error(`${field} must be a single line`);
    return trimmed || undefined;
}

function validateTimezone(value: unknown): string | undefined {
    const timezone = optionalString(value, 'Time zone', 64);
    if (!timezone) return undefined;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
        throw new Error(`Unknown time zone "${timezone}"`);
    }
    return timezone;
}

function validateLanguages(value: unknown): string | undefined {
    const raw = optionalString(value, 'Languages');
    if (!raw) return undefined;
    const codes = raw.split(',').map(code => code.trim()).filter(Boolean);
    const invalid = codes.find(code => !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(code));
    if (invalid) throw new Error(`"${invalid}" is not a language code`);
    return codes.join(',') || undefined;
}

function validateColor(value: unknown): string | undefined {
    const color = optionalString(value, 'Color', 7);
    if (!color) return undefined;
    if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error('Color must look like #rrggbb');
    return color.toLowerCase();
}

function validateProxy(value: unknown): ProxyConfig | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'object') throw new Error('Proxy must be an object');
    const raw = value as Record<string, unknown>;

    const protocol = (raw.protocol ?? 'http') as ProxyProtocol;
    if (!PROXY_PROTOCOLS.has(protocol)) throw new Error(`Unsupported proxy protocol "${String(raw.protocol)}"`);

    const host = optionalString(raw.host, 'Proxy host', 253);
    if (!host) throw new Error('Proxy host is required');
    if (!/^[a-z0-9.\-:[\]]+$/i.test(host)) throw new Error('Proxy host contains invalid characters');

    const port = Number(raw.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Proxy port must be between 1 and 65535');

    const username = optionalString(raw.username, 'Proxy username');
    const password = typeof raw.password === 'string' && raw.password ? raw.password : undefined;

    return { protocol, host, port, username, password };
}

/** Builds a valid profile from untrusted input, throwing on invalid fields. */
function buildProfile(id: string, input: ProfileSettings): Profile {
    const name = optionalString(input.name, 'Name', MAX_NAME_LENGTH);
    if (!name) throw new Error('Name is required');

    const proxy = validateProxy(input.proxy);
    const intercept = input.intercept === true;
    if (proxy && intercept) {
        throw new Error('A profile can use either an upstream proxy or the traffic inspector, not both');
    }

    return {
        id,
        name,
        color: validateColor(input.color),
        userAgent: optionalString(input.userAgent, 'User-Agent'),
        languages: validateLanguages(input.languages),
        timezone: validateTimezone(input.timezone),
        proxy,
        intercept: intercept || undefined
    };
}

/** Persists profiles (encrypted, since they may hold proxy credentials). */
class ProfileManager {
    private store = new SecureStore<{ profiles: Profile[] }>('profiles.json');
    private profiles: Profile[];

    constructor() {
        this.profiles = this.loadProfiles();
        if (!this.profiles.some(p => p.id === DEFAULT_PROFILE_ID)) {
            this.profiles.unshift({ id: DEFAULT_PROFILE_ID, name: 'Default', proxy: null });
        }
        this.persist();
    }

    private loadProfiles(): Profile[] {
        const stored = this.store.get('profiles');
        if (!Array.isArray(stored)) return [];

        const profiles: Profile[] = [];
        for (const record of stored) {
            if (!record || typeof record.id !== 'string') continue;
            const name = typeof record.name === 'string' && record.name.trim() ? record.name : 'Profile';
            try {
                profiles.push(buildProfile(record.id, { ...record, name }));
            } catch (err) {
                // Keep the profile (and with it the link to its cookies), dropping the invalid settings.
                Logger.warn(`[ProfileManager] Reset settings of profile ${record.id}: ${errorMessage(err)}`);
                profiles.push(buildProfile(record.id, { name: name.slice(0, MAX_NAME_LENGTH) }));
            }
        }
        return profiles;
    }

    private persist() {
        this.store.set('profiles', this.profiles);
    }

    getProfiles(): Profile[] {
        return this.profiles;
    }

    hasProfile(id: string): boolean {
        return this.profiles.some(p => p.id === id);
    }

    /** Returns the profile, or the default profile when the id is unknown. */
    getProfileById(id: string): Profile {
        return this.profiles.find(p => p.id === id)
            || this.profiles.find(p => p.id === DEFAULT_PROFILE_ID)
            || this.profiles[0];
    }

    createProfile(settings: ProfileSettings = {}): Profile {
        const profile = buildProfile(crypto.randomUUID(), {
            ...settings,
            name: settings.name || `Profile ${this.profiles.length + 1}`
        });
        this.profiles.push(profile);
        this.persist();
        return profile;
    }

    /** Applies a partial update; fields set to null or '' are cleared. */
    updateProfile(id: string, settings: ProfileSettings): Profile {
        const index = this.profiles.findIndex(p => p.id === id);
        if (index === -1) throw new Error(`Profile ${id} not found`);

        const updated = buildProfile(id, { ...this.profiles[index], ...settings });
        this.profiles[index] = updated;
        this.persist();
        return updated;
    }

    removeProfile(id: string): boolean {
        if (id === DEFAULT_PROFILE_ID || !this.hasProfile(id)) return false;
        this.profiles = this.profiles.filter(p => p.id !== id);
        this.persist();
        this.removePartitionFromDisk(id);
        return true;
    }

    /** Deletes the profile's cookies, cache and storage from disk. */
    private removePartitionFromDisk(profileId: string): void {
        const partitionDir = path.join(app.getPath('userData'), 'Partitions', `profile-${profileId}`);
        try {
            fs.rmSync(partitionDir, { recursive: true, force: true });
        } catch (err) {
            Logger.error(`[ProfileManager] Failed to remove partition of ${profileId}: ${errorMessage(err)}`);
        }
    }
}

export default ProfileManager;
