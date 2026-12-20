import { EventEmitter } from 'events';
import { BrowserWindow, session } from 'electron';
import ProfileManager, { DEFAULT_PROFILE_ID, hasOwnSession, profilePartition, tabNetworkProfile } from './profile-manager';
import MitmproxyManager from './mitmproxy-manager';
import TabManager from './tab-manager';
import ViewManager from './view-manager';
import PolicyManager from './policy-manager';
import SettingsManager from './settings-manager';
import NetworkController from '../controllers/network-controller';
import { Tab } from '../../shared/types';
import { IpcChannels } from '../../shared/channels';
import { APP_CONSTANTS } from '../../shared/constants';
import { APP_CONFIG } from '../../shared/config';
import { Logger, errorMessage } from '../../shared/logger';

const FULL_CLEAR_OPTIONS: Electron.ClearStorageDataOptions = {
    storages: ['cookies', 'localstorage', 'serviceworkers', 'cachestorage', 'indexdb', 'shadercache']
};

const TAB_DISCARD_CHECK_INTERVAL_MS = 60_000;

export default class SessionManager extends EventEmitter {
    mainWindow: BrowserWindow;
    activeTabId: string | null = null;
    profileManager: ProfileManager;
    tabManager: TabManager;
    viewManager: ViewManager;
    policyManager: PolicyManager;
    settingsManager: SettingsManager;

    private tabDiscardTimer: NodeJS.Timeout | null = null;
    private registeredAudioWebContents = new Set<number>();

    constructor(
        mainWindow: BrowserWindow,
        profileManager: ProfileManager,
        policyManager: PolicyManager,
        settingsManager: SettingsManager,
        tabManager: TabManager
    ) {
        super();
        this.mainWindow = mainWindow;
        this.profileManager = profileManager;
        this.policyManager = policyManager;
        this.settingsManager = settingsManager;
        this.tabManager = tabManager;

        this.viewManager = new ViewManager(
            mainWindow,
            profileManager,
            policyManager,
            new NetworkController(),
            this.settingsManager
        );

        // The inspector's proxy port can change when it restarts.
        MitmproxyManager.getInstance().on('started', () => {
            for (const profile of this.profileManager.getProfiles()) {
                if (profile.intercept) void this.applyProfile(profile.id);
            }
        });

        this.viewManager.onTabStateUpdate = (tabId, data) => this.updateTabState(tabId, data);
        this.viewManager.networkController.findTab = webContentsId => {
            for (const [tabId, view] of this.viewManager.views) {
                if (view.webContents.id !== webContentsId) continue;
                const tab = this.tabManager.findTab(tabId);
                return tab ? { tabId, name: this.tabName(tab) } : null;
            }
            return null;
        };
        this.viewManager.onNewTabRequest = (url, sourceTab, active) => {
            this.createTab('', url, {
                profileId: sourceTab.profileId,
                partition: sourceTab.partition,
                active
            });
        };
    }

    async init(): Promise<void> {
        await this.restoreTabs();
        this.startTabDiscardingTimer();
        this.viewManager.removeUnusedTabPartitions(this.partitionsInUse());
    }

    private async restoreTabs() {
        for (const tab of this.tabManager.getTabs()) {
            if (tab.profileId && !this.profileManager.hasProfile(tab.profileId)) {
                this.tabManager.removeTab(tab.id);
            }
        }

        const tabs = this.tabManager.getTabs();
        if (tabs.length === 0) return;

        // Reopen the tab used last; the others load when they are first shown.
        const lastUsed = tabs.reduce((last, tab) => (tab.lastAccessedAt || 0) > (last.lastAccessedAt || 0) ? tab : last);
        const activeTab = (this.activeTabId ? tabs.find(t => t.id === this.activeTabId) : null) || lastUsed;

        const activeView = await this.viewManager.ensureView(activeTab, { skipLoad: false });
        if (activeView) {
            this.registerAudioListeners(activeTab.id, activeView.webContents);
        }

        await this.switchTab(activeTab.id);
    }

    private registerAudioListeners(tabId: string, webContents: Electron.WebContents) {
        if (webContents.isDestroyed()) return;
        if (this.registeredAudioWebContents.has(webContents.id)) return;

        this.registeredAudioWebContents.add(webContents.id);
        webContents.once('destroyed', () => {
            this.registeredAudioWebContents.delete(webContents.id);
        });

        webContents.on('audio-state-changed', () => {
            const playing = webContents.isCurrentlyAudible();
            const muted = webContents.isAudioMuted();
            this.tabManager.updateTab(tabId, { isPlaying: playing, isMuted: muted });
            this.mainWindow?.webContents.send(IpcChannels.TAB_AUDIO_STATE_UPDATED, { tabId, playing, muted });
        });
    }

    notifyTabsUpdated() {
        if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
        this.mainWindow.webContents.send(IpcChannels.TABS_UPDATED, {
            tabs: this.getTabs(),
            activeTabId: this.activeTabId
        });
    }

    getTabs(): Tab[] {
        return this.tabManager.getTabs();
    }

    async createTab(
        label: string = APP_CONSTANTS.DEFAULT_TAB_TITLE,
        url: string = APP_CONSTANTS.ABOUT_BLANK,
        options?: { profileId?: string; partition?: string; active?: boolean; isCustomLabel?: boolean }
    ) {
        const profileId = options?.profileId && this.profileManager.hasProfile(options.profileId)
            ? options.profileId
            : DEFAULT_PROFILE_ID;

        const tab = this.tabManager.createTab({
            label,
            isCustomLabel: options?.isCustomLabel,
            url,
            profileId,
            partition: options?.partition
        });

        if (!tab.partition) {
            tab.partition = this.partitionForNewTab(tab);
            this.tabManager.updateTab(tab.id, { partition: tab.partition });
        }

        const view = await this.viewManager.ensureView(tab, { skipLoad: false });
        if (view) {
            this.registerAudioListeners(tab.id, view.webContents);
        }

        if (options?.active !== false) {
            await this.switchTab(tab.id);
        }

        this.notifyTabsUpdated();
        return tab;
    }

    private partitionsInUse(): Set<string> {
        return new Set(this.getTabs().map(t => t.partition).filter((p): p is string => !!p));
    }

    private destroyTab(tabId: string) {
        const partition = this.tabManager.findTab(tabId)?.partition;
        this.viewManager.removeView(tabId);
        this.tabManager.removeTab(tabId);

        // An isolated tab's data goes with its last tab; the folder is removed on next start.
        if (partition?.startsWith('persist:tab-') && !this.partitionsInUse().has(partition)) {
            session.fromPartition(partition).clearStorageData().catch(err =>
                Logger.error(`[SessionManager] Failed to clear ${partition}: ${errorMessage(err)}`)
            );
        }
    }

    removeTab(tabId: string) {
        const tabs = this.getTabs();
        const index = tabs.findIndex(t => t.id === tabId);
        if (index === -1) return;

        this.destroyTab(tabId);

        if (this.activeTabId === tabId) {
            const nextTab = tabs[index + 1] || tabs[index - 1];
            if (nextTab) {
                this.switchTab(nextTab.id);
                return;
            }
            this.activeTabId = null;
        }
        this.notifyTabsUpdated();
    }

    removeOtherTabs(tabId: string) {
        this.getTabs()
            .filter(t => t.id !== tabId)
            .forEach(t => this.destroyTab(t.id));
        this.switchTab(tabId);
        this.notifyTabsUpdated();
    }

    removeTabsToRight(tabId: string) {
        const tabs = this.getTabs();
        const index = tabs.findIndex(t => t.id === tabId);
        if (index === -1) return;

        tabs.slice(index + 1).forEach(t => this.destroyTab(t.id));

        if (this.activeTabId && !this.tabManager.findTab(this.activeTabId)) {
            this.switchTab(tabId);
        }
        this.notifyTabsUpdated();
    }

    removeTabsToLeft(tabId: string) {
        const tabs = this.getTabs();
        const index = tabs.findIndex(t => t.id === tabId);
        if (index <= 0) return;

        tabs.slice(0, index).forEach(t => this.destroyTab(t.id));

        if (this.activeTabId && !this.tabManager.findTab(this.activeTabId)) {
            this.switchTab(tabId);
        }
        this.notifyTabsUpdated();
    }

    async reopenLastTab() {
        const restored = this.tabManager.popClosedTab();
        if (!restored) return null;

        const view = await this.viewManager.ensureView(restored, { skipLoad: false });
        if (view) {
            this.registerAudioListeners(restored.id, view.webContents);
        }
        await this.switchTab(restored.id);
        this.notifyTabsUpdated();
        return restored;
    }

    renameTab(tabId: string, label: string) {
        this.tabManager.renameTab(tabId, label);
        this.notifyTabsUpdated();
    }

    updateTabState(tabId: string, data: Partial<Tab>) {
        this.tabManager.updateTab(tabId, data);
        this.notifyTabsUpdated();
    }

    async switchTab(tabId: string) {
        const tab = this.tabManager.findTab(tabId);
        if (!tab) return;

        let view = this.viewManager.views.get(tabId);

        // A discarded tab has no view; recreate it on activation.
        if (!view && tab.url !== APP_CONSTANTS.ABOUT_BLANK) {
            view = await this.viewManager.ensureView(tab, { skipLoad: false });
            if (view) this.registerAudioListeners(tab.id, view.webContents);
        }

        if (tab.url === APP_CONSTANTS.ABOUT_BLANK) {
            this.hideActiveView();
        } else {
            this.viewManager.show(tabId);
        }

        this.activeTabId = tabId;
        this.updateTabState(tabId, { lastAccessedAt: Date.now() });
    }

    /**
     * Tabs of a named profile share its partition. Default-profile tabs get a
     * partition of their own when "isolated tabs" is on.
     */
    partitionForNewTab(tab: Tab): string {
        const profileId = tab.profileId || DEFAULT_PROFILE_ID;
        if (profileId === DEFAULT_PROFILE_ID && this.settingsManager.get('multiSession')) {
            return `persist:tab-${tab.id}`;
        }
        return profilePartition(profileId);
    }

    /** A profile's session, configured with the profile's network settings. */
    async getProfileSession(profileId: string): Promise<Electron.Session> {
        const profile = this.profileManager.getProfileById(profileId);
        const ses = session.fromPartition(profilePartition(profile.id));
        await this.viewManager.networkController.configureSession(ses, profile);
        return ses;
    }

    /** The session a tab browses with, or null when the tab no longer exists. */
    async getTabSession(tabId: string): Promise<Electron.Session | null> {
        const tab = this.tabManager.findTab(tabId);
        if (!tab) return null;
        const view = this.viewManager.views.get(tabId);
        if (view && !view.webContents.isDestroyed()) return view.webContents.session;

        // A discarded tab has no view; configure its partition directly.
        const ses = session.fromPartition(tab.partition || this.partitionForNewTab(tab));
        await this.viewManager.networkController.configureSession(ses, this.tabProfile(tab));
        return ses;
    }

    /** The network settings of a tab: its profile's, or the inspector when the tab alone is inspected. */
    tabProfile(tab: Tab) {
        return tabNetworkProfile(this.profileManager.getProfileById(tab.profileId || DEFAULT_PROFILE_ID), tab);
    }

    /** What a tab is called in the inspector and in menus. */
    tabName(tab: Tab): string {
        return tab.label || tab.title || tab.url;
    }

    /** Tabs that go through the inspector on their own, by name. */
    inspectedTabNames(): string[] {
        return this.getTabs().filter(t => t.inspect && hasOwnSession(t)).map(t => this.tabName(t));
    }

    /**
     * Sends a tab through the inspector or takes it off. A tab with a session of its own changes
     * alone; tabs of a profile share one session, so the profile changes. Returns the profile id
     * that changed, or null for the tab.
     */
    async setTabInspected(tabId: string, inspect: boolean): Promise<string | null> {
        const tab = this.tabManager.findTab(tabId);
        if (!tab) return null;
        if (hasOwnSession(tab)) {
            this.tabManager.updateTab(tabId, { inspect });
            const view = this.viewManager.views.get(tabId);
            if (view) {
                // Reload only once the new route is in place, or the page loads the old way.
                await this.viewManager.reconfigureView(view, this.tabProfile(tab));
                if (tab.url !== APP_CONSTANTS.ABOUT_BLANK && !view.webContents.isDestroyed()) view.webContents.reload();
            }
            this.notifyTabsUpdated();
            this.emit('inspection');
            return null;
        }
        const profileId = tab.profileId || DEFAULT_PROFILE_ID;
        await this.setProfileInspected(profileId, inspect);
        return profileId;
    }

    /** Sends all tabs of a profile through the inspector or takes them off, reloading them. */
    async setProfileInspected(profileId: string, inspect: boolean): Promise<void> {
        // A profile uses either an upstream proxy or the inspector; the menu says the proxy goes.
        const profile = this.profileManager.getProfileById(profileId);
        this.profileManager.updateProfile(profileId, { ...profile, intercept: inspect, proxy: inspect ? null : profile.proxy });
        await this.applyProfile(profileId);
        for (const other of this.tabsOfProfile(profileId)) {
            const view = this.viewManager.views.get(other.id);
            if (view && other.url !== APP_CONSTANTS.ABOUT_BLANK && !view.webContents.isDestroyed()) view.webContents.reload();
        }
        this.notifyTabsUpdated();
        this.emit('inspection');
    }

    /** Shows one of Flowtap's own pages, in its tab if one is open. */
    async openInternalPage(url: string, label: string): Promise<void> {
        const open = this.getTabs().find(t => t.url.replace(/\/$/, '') === url);
        if (open) {
            await this.switchTab(open.id);
            this.notifyTabsUpdated();
        } else {
            await this.createTab(label, url, { isCustomLabel: true, active: true });
        }
    }

    /** Opens an internal page in its tab if one is open, at the given address. */
    async openPageAt(prefix: string, url: string, label: string): Promise<void> {
        const open = this.getTabs().find(t => t.url.startsWith(prefix));
        if (open) {
            if (open.url !== url) this.navigate(open.id, url);
            await this.switchTab(open.id);
            this.notifyTabsUpdated();
        } else {
            await this.createTab(label, url, { isCustomLabel: true, active: true });
        }
    }

    /** Opens mitmweb, showing only the flows that match a filter if one is given, in its tab if one is open. */
    async openInspector(filter?: string): Promise<void> {
        const address = await MitmproxyManager.getInstance().getWebUrl();
        const origin = new URL(address).origin;
        // A new query string makes a full load, so mitmweb reads the filter from the address.
        const url = filter ? `${address}&at=${Date.now()}#/flows?s=${encodeURIComponent(filter)}` : address;
        const open = this.getTabs().find(t => t.url.startsWith(origin));
        if (open) {
            if (filter) this.navigate(open.id, url);
            await this.switchTab(open.id);
            this.notifyTabsUpdated();
        } else {
            await this.createTab('Traffic inspector', url, { isCustomLabel: true, active: true });
        }
    }

    private tabsOfProfile(profileId: string): Tab[] {
        return this.getTabs().filter(t => (t.profileId || DEFAULT_PROFILE_ID) === profileId);
    }

    /** Re-applies a profile's settings to its open tabs. */
    async applyProfile(profileId: string): Promise<void> {
        const pending: Promise<void>[] = [];
        for (const tab of this.tabsOfProfile(profileId)) {
            const view = this.viewManager.views.get(tab.id);
            if (view) pending.push(this.viewManager.reconfigureView(view, this.tabProfile(tab)));
        }
        await Promise.all(pending);
    }

    closeProfileTabs(profileId: string) {
        for (const tab of this.tabsOfProfile(profileId)) {
            this.removeTab(tab.id);
        }
    }

    navigate(tabId: string, url: string) {
        if (this.tabManager.findTab(tabId)) {
            this.tabManager.updateTab(tabId, { url });
        }
        const view = this.viewManager.views.get(tabId);
        if (view) {
            view.webContents.loadURL(url).catch(() => { /* load errors are shown in the tab */ });
            if (tabId === this.activeTabId && url !== APP_CONSTANTS.ABOUT_BLANK) {
                this.viewManager.show(tabId);
            }
        }
        this.notifyTabsUpdated();
    }

    navBack(tabId: string) {
        const view = this.viewManager.views.get(tabId);
        if (view && view.webContents.canGoBack()) view.webContents.goBack();
    }

    navForward(tabId: string) {
        const view = this.viewManager.views.get(tabId);
        if (view && view.webContents.canGoForward()) view.webContents.goForward();
    }

    navReload(tabId: string) {
        this.viewManager.views.get(tabId)?.webContents.reload();
    }

    navStop(tabId: string) {
        this.viewManager.views.get(tabId)?.webContents.stop();
    }

    tabToggleMute(tabId: string) {
        const view = this.viewManager.views.get(tabId);
        if (!view) return;
        const muted = !view.webContents.isAudioMuted();
        view.webContents.setAudioMuted(muted);
        const playing = view.webContents.isCurrentlyAudible();
        this.tabManager.updateTab(tabId, { isPlaying: playing, isMuted: muted });
        this.mainWindow?.webContents.send(IpcChannels.TAB_AUDIO_STATE_UPDATED, { tabId, playing, muted });
    }

    pinTab(tabId: string, pinned: boolean) {
        this.tabManager.setPinned(tabId, pinned);
        this.notifyTabsUpdated();
    }

    async duplicateTab(tabId: string) {
        const sourceTab = this.tabManager.findTab(tabId);
        const view = this.viewManager.views.get(tabId);

        const newTab = this.tabManager.duplicate(tabId, {
            url: view?.webContents.getURL(),
            label: view?.webContents.getTitle(),
            partition: sourceTab?.partition,
            profileId: sourceTab?.profileId
        });
        if (!newTab) return null;

        const newView = await this.viewManager.ensureView(newTab, { skipLoad: false });
        if (newView) {
            this.registerAudioListeners(newTab.id, newView.webContents);
        }
        await this.switchTab(newTab.id);
        this.notifyTabsUpdated();
        return newTab;
    }

    /** The origin of the web page a tab shows, or null for Flowtap's own pages and blank tabs. */
    tabOrigin(tabId: string): string | null {
        const view = this.viewManager.views.get(tabId);
        const url = view && !view.webContents.isDestroyed() ? view.webContents.getURL() : '';
        return /^https?:\/\//.test(url) ? new URL(url).origin : null;
    }

    /** Deletes one site's cookies and storage from the session the tab uses. */
    async clearSiteData(tabId: string, origin: string): Promise<boolean> {
        const view = this.viewManager.views.get(tabId);
        if (!view || view.webContents.isDestroyed()) return false;
        try {
            await view.webContents.session.clearStorageData({ ...FULL_CLEAR_OPTIONS, origin });
            return true;
        } catch (e) {
            Logger.error(`[SessionManager] Failed to clear the data of ${origin}: ${errorMessage(e)}`);
            return false;
        }
    }

    async clearAllTabStorages() {
        for (const view of this.viewManager.views.values()) {
            if (view.webContents.isDestroyed()) continue;
            try {
                await view.webContents.session.clearStorageData(FULL_CLEAR_OPTIONS);
            } catch (e) {
                Logger.error(`[SessionManager] Failed to clear storage for view ${view.webContents.id}: ${errorMessage(e)}`);
            }
        }
        try {
            await session.defaultSession.clearStorageData(FULL_CLEAR_OPTIONS);
        } catch (e) {
            Logger.error(`[SessionManager] Failed to clear default session storage: ${errorMessage(e)}`);
        }
    }

    zoomIn(tabId: string) {
        const view = this.viewManager.views.get(tabId);
        if (view) view.webContents.setZoomFactor(view.webContents.getZoomFactor() + 0.1);
    }

    zoomOut(tabId: string) {
        const view = this.viewManager.views.get(tabId);
        if (view) view.webContents.setZoomFactor(Math.max(0.2, view.webContents.getZoomFactor() - 0.1));
    }

    getZoom(tabId: string) {
        return this.viewManager.views.get(tabId)?.webContents.getZoomFactor() ?? 1;
    }

    reorderTabs(ids: string[]) {
        const tabs = this.tabManager.reorderTabs(ids);
        this.notifyTabsUpdated();
        return tabs;
    }

    hideActiveView() {
        if (!this.activeTabId) return;
        const view = this.viewManager.views.get(this.activeTabId);
        if (view) this.viewManager.detach(view);
    }

    showActiveView() {
        if (this.activeTabId) {
            this.viewManager.show(this.activeTabId);
        }
    }

    private startTabDiscardingTimer() {
        if (this.tabDiscardTimer) clearInterval(this.tabDiscardTimer);

        this.tabDiscardTimer = setInterval(() => {
            if (this.settingsManager.get('tabDiscarding') === false) return;

            const now = Date.now();
            for (const tab of this.getTabs()) {
                if (tab.id === this.activeTabId || tab.pinned || !tab.lastAccessedAt) continue;
                // Flowtap's own pages are light and keep state such as the scheduler's undo history.
                if (tab.url?.startsWith(APP_CONSTANTS.FLOWTAP_PROTOCOL)) continue;
                if (now - tab.lastAccessedAt <= APP_CONFIG.TABS.DISCARD_THRESHOLD_MS) continue;
                if (!this.viewManager.views.has(tab.id)) continue;

                Logger.info(`[SessionManager] Discarding inactive tab: ${tab.label} (${tab.id})`);
                try {
                    this.viewManager.discardTab(tab.id);
                } catch (e) {
                    Logger.error(`[SessionManager] Error discarding tab ${tab.id}: ${errorMessage(e)}`);
                }
            }
        }, TAB_DISCARD_CHECK_INTERVAL_MS);
    }

    shutdown(): void {
        if (this.tabDiscardTimer) {
            clearInterval(this.tabDiscardTimer);
            this.tabDiscardTimer = null;
        }
        this.removeAllListeners();
    }
}
