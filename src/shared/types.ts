export interface Tab {
    id: string;
    url: string;
    title?: string;
    label?: string;
    isCustomLabel?: boolean;
    favicon?: string;
    pinned?: boolean;
    profileId?: string;
    partition?: string;
    isMuted?: boolean;
    isPlaying?: boolean;
    isLoading?: boolean;
    lastAccessedAt?: number;
    /** Goes through the traffic inspector on its own; only a tab with a session of its own can. */
    inspect?: boolean;
}

export interface TabOptions {
    url: string;
    label?: string;
    isCustomLabel?: boolean;
    profileId?: string;
}

export interface NavigationOptions {
    tabId: string;
    url: string;
}

export interface RenameOptions {
    tabId: string;
    label: string;
}

export type ProxyProtocol = 'http' | 'https' | 'socks4' | 'socks5';

export interface ProxyConfig {
    protocol: ProxyProtocol;
    host: string;
    port: number;
    username?: string;
    password?: string;
}

/**
 * A browser profile: an isolated cookie/storage partition plus optional
 * network and locale settings applied to every tab opened in it.
 */
export interface Profile {
    id: string;
    name: string;
    /** Accent color of the profile's tabs, as #rrggbb. */
    color?: string;
    /** User-Agent override; unset means the browser default. */
    userAgent?: string;
    /** Preferred languages, comma-separated, e.g. "de-DE,de,en". */
    languages?: string;
    /** IANA time zone emulated in the profile's tabs, e.g. "Europe/Berlin". */
    timezone?: string;
    proxy: ProxyConfig | null;
    /** Route the profile's traffic through the built-in mitmproxy inspector. */
    intercept?: boolean;
}

export type ProfileSettings = Partial<Omit<Profile, 'id'>>;

/** What was picked in the profile menu of the tab bar and address bar. */
export type ProfileMenuAction = { action: 'newTab'; profileId: string } | { action: 'manage' };
