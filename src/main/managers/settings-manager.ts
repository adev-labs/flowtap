import { nativeTheme } from 'electron';
import SecureStore from '../utils/secure-store';

const THEMES = ['system', 'light', 'dark'] as const;
export type Theme = typeof THEMES[number];

// A type alias (not an interface) so it satisfies SecureStore's record constraint.
export type AppSettings = {
    multiSession: boolean;
    searchEngine: string;
    tabDiscarding: boolean;
    /** Start the traffic inspector when the app launches instead of on first use. */
    startInspectorOnLaunch: boolean;
    theme: Theme;
    /** Port of the inspector's proxy; other apps point their proxy settings at it. */
    inspectorPort: number;
    /** Lets phones and other computers on the local network use the inspector's proxy. */
    inspectorLanAccess: boolean;
};

const DEFAULTS: AppSettings = {
    multiSession: true,
    searchEngine: 'https://www.google.com/search?q=',
    tabDiscarding: true,
    startInspectorOnLaunch: false,
    theme: 'system',
    inspectorPort: 8080,
    inspectorLanAccess: false
};

export function isSettingKey(key: unknown): key is keyof AppSettings {
    return typeof key === 'string' && Object.prototype.hasOwnProperty.call(DEFAULTS, key);
}

function isValidValue<K extends keyof AppSettings>(key: K, value: unknown): value is AppSettings[K] {
    if (key === 'searchEngine') return typeof value === 'string' && /^https?:\/\//.test(value);
    if (key === 'theme') return (THEMES as readonly unknown[]).includes(value);
    if (key === 'inspectorPort') return Number.isInteger(value) && (value as number) >= 1024 && (value as number) <= 65535;
    return typeof value === typeof DEFAULTS[key];
}

type Listener = (value: AppSettings[keyof AppSettings]) => void;

class SettingsManager {
    private store: SecureStore<AppSettings>;
    private settings: AppSettings;
    private listeners = new Map<keyof AppSettings, Listener[]>();

    constructor() {
        this.store = new SecureStore<AppSettings>('settings.json');
        this.settings = { ...DEFAULTS };
        for (const key of Object.keys(DEFAULTS) as (keyof AppSettings)[]) {
            const stored = this.store.get(key);
            if (isValidValue(key, stored)) (this.settings as unknown as Record<string, unknown>)[key] = stored;
        }
        nativeTheme.themeSource = this.settings.theme;
    }

    getSettings(): AppSettings {
        return { ...this.settings };
    }

    get<K extends keyof AppSettings>(key: K): AppSettings[K] {
        return this.settings[key];
    }

    set<K extends keyof AppSettings>(key: K, value: AppSettings[K]) {
        if (!isValidValue(key, value)) throw new Error(`Invalid value for setting "${key}"`);
        this.settings[key] = value;
        this.store.set(key, value);
        if (key === 'theme') nativeTheme.themeSource = value as Theme;
        for (const listener of this.listeners.get(key) || []) listener(value);
    }

    /** Calls listener with the current value now and with every later change. */
    watch<K extends keyof AppSettings>(key: K, listener: (value: AppSettings[K]) => void): void {
        this.listeners.set(key, [...(this.listeners.get(key) || []), listener as Listener]);
        listener(this.settings[key]);
    }
}

export default SettingsManager;
