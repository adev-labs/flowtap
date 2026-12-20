import { BrowserWindow, WebContentsView, app } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import PolicyManager from './policy-manager';
import NetworkController from '../controllers/network-controller';
import ProfileManager, { DEFAULT_PROFILE_ID, profilePartition, tabNetworkProfile } from './profile-manager';
import { Tab, Profile } from '../../shared/types';
import { IpcChannels } from '../../shared/channels';
import { registerFlowtapProtocol } from '../utils/protocol-handler';
import SettingsManager from './settings-manager';
import { APP_CONFIG } from '../../shared/config';
import { Logger, errorMessage } from '../../shared/logger';

const TOP_CHROME_HEIGHT = APP_CONFIG.UI.TOP_CHROME_HEIGHT;
const MIN_DESKTOP_WIDTH = APP_CONFIG.UI.MIN_DESKTOP_WIDTH;
const MIN_ZOOM = APP_CONFIG.UI.MIN_ZOOM;

class ViewManager {
    mainWindow: BrowserWindow;
    profileManager: ProfileManager;
    policyManager: PolicyManager;
    networkController: NetworkController;
    settingsManager: SettingsManager;
    views: Map<string, WebContentsView>;
    activeTabId: string | null;
    private registeredFlowtapSessions: Set<string>;
    private htmlFullscreenTabId: string | null = null;
    onTabStateUpdate?: (tabId: string, data: Partial<Tab>) => void;
    onNewTabRequest?: (url: string, sourceTab: Tab, active?: boolean) => void;

    constructor(mainWindow: BrowserWindow, profileManager: ProfileManager, policyManager: PolicyManager, networkController: NetworkController, settingsManager: SettingsManager) {
        this.mainWindow = mainWindow;
        this.profileManager = profileManager;
        this.policyManager = policyManager;
        this.networkController = networkController;
        this.settingsManager = settingsManager;
        this.views = new Map();
        this.activeTabId = null;
        this.registeredFlowtapSessions = new Set();

        const updateActiveViewBounds = () => {
            const activeView = this.activeTabId ? this.views.get(this.activeTabId) : undefined;
            if (activeView && !activeView.webContents.isDestroyed()) this.setBounds(activeView);
        };
        this.mainWindow.on('enter-full-screen', updateActiveViewBounds);
        this.mainWindow.on('leave-full-screen', updateActiveViewBounds);
        this.mainWindow.on('resize', updateActiveViewBounds);
    }

    /** Settles once the view's session uses the profile's network settings, even when that failed. */
    reconfigureView(view: WebContentsView, profile: Profile): Promise<void> {
        return this.networkController.configureForView(view, profile).catch(err =>
            Logger.error(`[ViewManager] Failed to apply profile ${profile.id}: ${errorMessage(err)}`)
        );
    }

    async ensureView(tab: Tab, options?: { skipLoad?: boolean }): Promise<WebContentsView> {
        const skipLoad = options?.skipLoad === true;
        let view = this.views.get(tab.id);
        if (!view) {
            const tabProfile = this.profileManager.getProfileById(tab.profileId || DEFAULT_PROFILE_ID);
            const partition = tab.partition || profilePartition(tabProfile.id);
            tab.partition = partition;
            const profile = tabNetworkProfile(tabProfile, tab);

            const preloadPath = path.join(__dirname, '../../preload/view-preload.js');
            Logger.info(`[ViewManager] Creating view for tab ${tab.id}`);

            view = new WebContentsView({
                webPreferences: {
                    partition,
                    nodeIntegration: false,
                    contextIsolation: true,
                    sandbox: true,
                    webSecurity: true,
                    autoplayPolicy: 'document-user-activation-required',
                    backgroundThrottling: true,
                    preload: preloadPath
                }
            });
            this.views.set(tab.id, view);
            this.ensureFlowtapProtocol(view);
            this.policyManager.attachToView(view);

            // Open window.open() and target="_blank" links in a new tab.
            view.webContents.setWindowOpenHandler(({ url: openUrl, disposition }) => {
                if (openUrl && /^https?:\/\//.test(openUrl) && this.onNewTabRequest) {
                    const makeActive = disposition !== 'background-tab';
                    this.onNewTabRequest(openUrl, tab, makeActive);
                }
                return { action: 'deny' };
            });

            const networkReady = this.networkController.configureForView(view, profile);

            view.webContents.on('page-title-updated', (_event, title) => {
                this.sendToMainWindow(IpcChannels.TAB_TITLE_UPDATED, { tabId: tab.id, title });
                if (this.onTabStateUpdate) this.onTabStateUpdate(tab.id, { title });
            });
            view.webContents.on('page-favicon-updated', (_event, favicons) => {
                const favicon = Array.isArray(favicons) && favicons.length > 0 ? favicons[0] : '';
                this.sendToMainWindow(IpcChannels.TAB_FAVICON_UPDATED, { tabId: tab.id, favicon });
                if (this.onTabStateUpdate) this.onTabStateUpdate(tab.id, { favicon });
            });
            view.webContents.on('did-start-loading', () => {
                if (this.onTabStateUpdate) this.onTabStateUpdate(tab.id, { isLoading: true });
            });
            view.webContents.on('did-stop-loading', () => {
                if (this.onTabStateUpdate) this.onTabStateUpdate(tab.id, { isLoading: false });
            });
            view.webContents.on('did-navigate', (_event, url) => {
                if (this.onTabStateUpdate) this.onTabStateUpdate(tab.id, { url });
                this.sendToMainWindow(IpcChannels.URL_UPDATED, { tabId: tab.id, url });
            });
            view.webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
                if (isMainFrame) {
                    if (this.onTabStateUpdate) this.onTabStateUpdate(tab.id, { url });
                    this.sendToMainWindow(IpcChannels.URL_UPDATED, { tabId: tab.id, url });
                }
            });
            view.webContents.on('enter-html-full-screen', () => {
                this.htmlFullscreenTabId = tab.id;
                if (view && !view.webContents.isDestroyed()) this.setBounds(view);
            });
            view.webContents.on('leave-html-full-screen', () => {
                if (this.htmlFullscreenTabId === tab.id) {
                    this.htmlFullscreenTabId = null;
                }
                if (view && !view.webContents.isDestroyed()) this.setBounds(view);
            });

            // Forward warnings and errors from pages to the main-process log.
            view.webContents.on('console-message', ({ level, message }) => {
                const tag = `[Tab:${tab.id.substring(0, 8)}]`;
                if (level === 'warning') Logger.warn(`${tag} ${message}`);
                else if (level === 'error') Logger.error(`${tag} ${message}`);
            });

            view.webContents.on('render-process-gone', (_event, details) => {
                Logger.warn(`[ViewManager] Tab ${tab.id} renderer exited: ${details.reason}`);
                if (details.reason !== 'killed') {
                    view?.webContents.reload();
                }
            });

            // The first request must already go through the profile's proxy.
            if (!skipLoad && tab.url && tab.url !== 'about:blank') {
                try {
                    await networkReady;
                } catch (err) {
                    Logger.warn(`[ViewManager] Network setup failed, loading anyway: ${errorMessage(err)}`);
                }
                view.webContents.loadURL(tab.url).catch(() => { /* load errors are shown in the tab */ });
            }
        }
        return view;
    }

    private sendToMainWindow(channel: string, payload: unknown) {
        if (!this.mainWindow.isDestroyed() && !this.mainWindow.webContents.isDestroyed()) {
            this.mainWindow.webContents.send(channel, payload);
        }
    }

    ensureFlowtapProtocol(view: WebContentsView) {
        const ses = view.webContents.session;
        const key = ses.getStoragePath() || `memory-${view.webContents.id}`;
        if (this.registeredFlowtapSessions.has(key)) return;
        this.registeredFlowtapSessions.add(key);
        registerFlowtapProtocol(ses);
    }

    applyAutoZoom(view: WebContentsView, width: number) {
        if (view.webContents.isDestroyed()) return;
        const currentZoomLevel = view.webContents.getZoomLevel();
        if (currentZoomLevel !== 0) return;
        const zoom = Math.max(MIN_ZOOM, Math.min(1, width / MIN_DESKTOP_WIDTH));
        view.webContents.setZoomFactor(zoom);
    }

    private cleanupView(view: WebContentsView) {
        try {
            const wc = view.webContents;
            if (!wc.isDestroyed()) {
                wc.removeAllListeners('page-title-updated');
                wc.removeAllListeners('page-favicon-updated');
                wc.removeAllListeners('did-navigate');
                wc.removeAllListeners('did-start-loading');
                wc.removeAllListeners('did-stop-loading');
                wc.removeAllListeners('did-navigate-in-page');
                wc.removeAllListeners('console-message');
                wc.removeAllListeners('enter-html-full-screen');
                wc.removeAllListeners('leave-html-full-screen');
                wc.removeAllListeners('render-process-gone');
                wc.removeAllListeners('audio-state-changed');
                this.networkController.removeView(wc.id);
            }
        } catch (err) {
            Logger.error(`[ViewManager] Error during cleanupView: ${errorMessage(err)}`);
        }
    }

    /** Hides a view without destroying it, e.g. while the main window shows a dialog. */
    detach(view: WebContentsView) {
        this.mainWindow.contentView.removeChildView(view);
    }

    private destroyView(tabId: string) {
        const view = this.views.get(tabId);
        if (!view) return;
        this.cleanupView(view);
        this.detach(view);
        if (!view.webContents.isDestroyed()) view.webContents.close();
        this.views.delete(tabId);
    }

    discardTab(tabId: string) {
        if (this.activeTabId !== tabId) this.destroyView(tabId);
    }

    show(tabId: string) {
        const next = this.views.get(tabId);
        if (!next) return;
        if (this.activeTabId && this.activeTabId !== tabId) {
            const prev = this.views.get(this.activeTabId);
            if (prev) this.detach(prev);
        }
        this.mainWindow.contentView.addChildView(next);
        this.activeTabId = tabId;
        this.setBounds(next);
    }

    removeView(tabId: string) {
        this.destroyView(tabId);
        if (this.activeTabId === tabId) this.activeTabId = null;
    }

    /** Deletes per-tab partitions on disk that no remaining tab uses. */
    removeUnusedTabPartitions(partitionsInUse: Set<string>): void {
        const partitionsPath = path.join(app.getPath('userData'), 'Partitions');
        let entries: string[];
        try {
            entries = fs.readdirSync(partitionsPath);
        } catch {
            return;
        }
        for (const entry of entries) {
            if (!entry.startsWith('tab-') || partitionsInUse.has(`persist:${entry}`)) continue;
            try {
                fs.rmSync(path.join(partitionsPath, entry), { recursive: true, force: true });
            } catch (err) {
                Logger.error(`[ViewManager] Failed to remove partition ${entry}: ${errorMessage(err)}`);
            }
        }
    }

    setBounds(view: WebContentsView) {
        if (!view || view.webContents.isDestroyed() || !this.mainWindow || this.mainWindow.isDestroyed()) return;
        const contentBounds = this.mainWindow.getContentBounds();
        const width = contentBounds.width;
        const height = contentBounds.height;

        const hideChrome = (this.activeTabId !== null && this.activeTabId === this.htmlFullscreenTabId);

        let targetBounds: { x: number; y: number; width: number; height: number };

        if (hideChrome) {
            targetBounds = { x: 0, y: 0, width, height };
        } else {
            const yOffset = TOP_CHROME_HEIGHT;
            targetBounds = { x: 0, y: yOffset, width: Math.max(100, width), height: Math.max(100, height - yOffset) };
        }

        view.setBounds(targetBounds);
        if (!hideChrome) {
            this.applyAutoZoom(view, targetBounds.width);
        }
    }
}

export default ViewManager;
