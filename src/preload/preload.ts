import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import { IpcChannels } from '../shared/channels';
import { Tab, TabOptions, RenameOptions, NavigationOptions, ProfileMenuAction } from '../shared/types';

if (!process.contextIsolated) {
    throw new Error('contextIsolation must be enabled');
}

type Listener<T> = (event: IpcRendererEvent, data: T) => void;

contextBridge.exposeInMainWorld('electronAPI', {
    getTabs: () => ipcRenderer.invoke(IpcChannels.GET_TABS),
    createTab: (data: TabOptions) => ipcRenderer.invoke(IpcChannels.CREATE_TAB, data),
    removeTab: (tabId: string) => ipcRenderer.invoke(IpcChannels.REMOVE_TAB, tabId),
    renameTab: (data: RenameOptions) => ipcRenderer.invoke(IpcChannels.RENAME_TAB, data),
    switchTab: (tabId: string) => ipcRenderer.invoke(IpcChannels.SWITCH_TAB, tabId),
    reorderTabs: (ids: string[]) => ipcRenderer.invoke(IpcChannels.REORDER_TABS, ids),
    clearSiteData: (tabId: string) => ipcRenderer.invoke(IpcChannels.CLEAR_SITE_DATA, tabId),
    navigate: (data: NavigationOptions) => {
        if (!data || typeof data.url !== 'string' || (!/^(https?|flowtap):\/\//.test(data.url) && !data.url.startsWith('about:'))) {
            return Promise.reject(new Error('Invalid URL format for navigation'));
        }
        return ipcRenderer.invoke(IpcChannels.NAVIGATE, data);
    },
    hideActiveView: () => ipcRenderer.invoke(IpcChannels.HIDE_ACTIVE_VIEW),
    showActiveView: () => ipcRenderer.invoke(IpcChannels.SHOW_ACTIVE_VIEW),
    showTabContextMenu: (data: { tabId: string; pinned: boolean }) => ipcRenderer.invoke(IpcChannels.SHOW_TAB_CONTEXT_MENU, data),
    showProfileMenu: (data: { tabId?: string }) => ipcRenderer.invoke(IpcChannels.SHOW_PROFILE_MENU, data),
    onProfileMenuAction: (callback: Listener<ProfileMenuAction>) => ipcRenderer.on(IpcChannels.PROFILE_MENU_ACTION, callback),
    showMainMenu: (data: { x: number; y: number }) => ipcRenderer.invoke(IpcChannels.SHOW_MAIN_MENU, data),
    showSiteMenu: (data: { x: number; y: number; isMuted: boolean }) => ipcRenderer.invoke(IpcChannels.SHOW_SITE_MENU, data),
    getProfiles: () => ipcRenderer.invoke(IpcChannels.GET_PROFILES),
    openInspector: () => ipcRenderer.invoke(IpcChannels.OPEN_INSPECTOR),
    getInspectorInfo: () => ipcRenderer.invoke(IpcChannels.GET_INSPECTOR_INFO),
    onInspectorState: (callback: Listener<{ running: boolean; proxyAddress: string | null }>) => ipcRenderer.on(IpcChannels.INSPECTOR_STATE, callback),
    onUrlUpdated: (callback: Listener<{ tabId: string; url: string }>) => ipcRenderer.on(IpcChannels.URL_UPDATED, callback),
    onTabsUpdated: (callback: Listener<{ tabs: Tab[]; activeTabId: string }>) => ipcRenderer.on(IpcChannels.TABS_UPDATED, callback),
    onTabTitleUpdated: (callback: Listener<{ tabId: string; title: string }>) => ipcRenderer.on(IpcChannels.TAB_TITLE_UPDATED, callback),
    onTabFaviconUpdated: (callback: Listener<{ tabId: string; favicon: string }>) => ipcRenderer.on(IpcChannels.TAB_FAVICON_UPDATED, callback),
    onTabRenameRequest: (callback: Listener<{ tabId: string }>) => ipcRenderer.on(IpcChannels.TAB_RENAME_REQUEST, callback),
    onFocusUrlBar: (callback: () => void) => ipcRenderer.on('focus-url-bar', callback)
});

contextBridge.exposeInMainWorld('navAPI', {
    back: (tabId: string) => ipcRenderer.invoke(IpcChannels.NAV_BACK, tabId),
    forward: (tabId: string) => ipcRenderer.invoke(IpcChannels.NAV_FORWARD, tabId),
    reload: (tabId: string) => ipcRenderer.invoke(IpcChannels.NAV_RELOAD, tabId),
    stop: (tabId: string) => ipcRenderer.invoke(IpcChannels.NAV_STOP, tabId)
});

contextBridge.exposeInMainWorld('audioAPI', {
    toggle: (tabId: string) => ipcRenderer.invoke(IpcChannels.TAB_TOGGLE_MUTE, tabId),
    onAudioStateUpdated: (callback: Listener<{ tabId: string; playing: boolean; muted: boolean }>) =>
        ipcRenderer.on(IpcChannels.TAB_AUDIO_STATE_UPDATED, callback)
});

contextBridge.exposeInMainWorld('zoomAPI', {
    in: (tabId: string) => ipcRenderer.invoke(IpcChannels.ZOOM_IN, tabId),
    out: (tabId: string) => ipcRenderer.invoke(IpcChannels.ZOOM_OUT, tabId),
    get: (tabId: string) => ipcRenderer.invoke(IpcChannels.GET_ZOOM, tabId)
});

contextBridge.exposeInMainWorld('settingsAPI', {
    get: () => ipcRenderer.invoke(IpcChannels.GET_SETTINGS),
    save: (key: string, value: unknown) => ipcRenderer.invoke(IpcChannels.SAVE_SETTING, { key, value })
});
