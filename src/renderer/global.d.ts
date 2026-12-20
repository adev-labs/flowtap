import { IpcRendererEvent } from 'electron';
import { Tab, TabOptions, RenameOptions, NavigationOptions, Profile, ProfileMenuAction } from '../shared/types';

type Listener<T> = (callback: (event: IpcRendererEvent, data: T) => void) => void;

declare global {
    interface Window {
        electronAPI: {
            getTabs: () => Promise<Tab[]>;
            createTab: (data: TabOptions) => Promise<Tab>;
            removeTab: (tabId: string) => Promise<void>;
            renameTab: (data: RenameOptions) => Promise<void>;
            switchTab: (tabId: string) => Promise<void>;
            reorderTabs: (ids: string[]) => Promise<void>;
            clearSiteData: (tabId: string) => Promise<boolean>;
            navigate: (data: NavigationOptions) => Promise<void>;
            hideActiveView: () => Promise<void>;
            showActiveView: () => Promise<void>;
            showTabContextMenu: (data: { tabId: string; pinned: boolean }) => Promise<void>;
            showProfileMenu: (data: { tabId?: string }) => Promise<void>;
            onProfileMenuAction: Listener<ProfileMenuAction>;
            showMainMenu: (data: { x: number; y: number }) => Promise<void>;
            showSiteMenu: (data: { x: number; y: number; isMuted: boolean }) => Promise<void>;
            getProfiles: () => Promise<Profile[]>;
            openInspector: () => Promise<void>;
            getInspectorInfo: () => Promise<{ running: boolean; proxyAddress: string | null }>;
            onInspectorState: Listener<{ running: boolean; proxyAddress: string | null }>;
            onUrlUpdated: Listener<{ tabId: string; url: string }>;
            onTabsUpdated: Listener<{ tabs: Tab[]; activeTabId: string }>;
            onTabTitleUpdated: Listener<{ tabId: string; title: string }>;
            onTabFaviconUpdated: Listener<{ tabId: string; favicon: string }>;
            onTabRenameRequest: Listener<{ tabId: string }>;
            onFocusUrlBar: (callback: () => void) => void;
        };
        navAPI: {
            back: (tabId: string) => Promise<void>;
            forward: (tabId: string) => Promise<void>;
            reload: (tabId: string) => Promise<void>;
            stop: (tabId: string) => Promise<void>;
        };
        audioAPI: {
            toggle: (tabId: string) => Promise<void>;
            onAudioStateUpdated: Listener<{ tabId: string; playing: boolean; muted: boolean }>;
        };
        zoomAPI: {
            in: (tabId: string) => Promise<void>;
            out: (tabId: string) => Promise<void>;
            get: (tabId: string) => Promise<number>;
        };
        settingsAPI: {
            get: () => Promise<Record<string, unknown>>;
            save: (key: string, value: unknown) => Promise<void>;
        };
        __activeTabId?: string | null;
    }
}
