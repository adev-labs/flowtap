import { dialog, ipcMain, IpcMainInvokeEvent } from 'electron';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { IpcChannels } from '../../shared/channels';
import { TabOptions, RenameOptions, NavigationOptions, ProfileSettings } from '../../shared/types';
import SessionManager from '../managers/session-manager';
import ProfileManager from '../managers/profile-manager';
import { isSettingKey } from '../managers/settings-manager';
import SchedulerService from '../scheduler/service';
import { createAppHost } from '../scheduler/app-host';
import { SCHEDULER_INVOKE_CHANNEL, SCHEDULER_METHODS, SchedulerApi } from '../../shared/scheduler';
import MenuWindow from '../windows/menu-window';
import MenuBuilder from './menu-builder';
import CaptureController from './capture-controller';
import TrafficController from './traffic-controller';
import { Logger, errorMessage } from '../../shared/logger';

const MAIN_MENU_WIDTH = 220;
/** The app's own pages: the window chrome and menus, and Flowtap's internal pages. */
const APP_PAGES = pathToFileURL(path.join(__dirname, '../../renderer')).href + '/';

function fromAppPage(event: IpcMainInvokeEvent): boolean {
    const url = event.senderFrame?.url || '';
    return url.startsWith(APP_PAGES) || url.startsWith('flowtap://');
}

export default class IpcController {
    private sessionManager: SessionManager;
    private profileManager: ProfileManager;
    private menuBuilder: MenuBuilder;
    private menuWindow: MenuWindow;
    readonly scheduler: SchedulerService;

    constructor(sessionManager: SessionManager, profileManager: ProfileManager) {
        this.sessionManager = sessionManager;
        this.profileManager = profileManager;
        this.menuBuilder = new MenuBuilder(sessionManager);
        this.menuWindow = new MenuWindow(sessionManager.mainWindow);
        this.scheduler = new SchedulerService(createAppHost(sessionManager));
        this.scheduler.startMonitors();
        // Which tabs and profiles go through the inspector is part of its state on every page.
        sessionManager.on('inspection', () => this.scheduler.announceInspector());
    }

    /** Like ipcMain.handle, but only for the app's own pages, never a website in a tab. */
    private handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: never[]) => unknown): void {
        ipcMain.handle(channel, (event, ...args) => {
            if (!fromAppPage(event)) throw new Error('Not allowed');
            return listener(event, ...(args as never[]));
        });
    }

    registerHandlers() {
        this.registerMenuHandlers();
        this.registerTabHandlers();
        this.registerProfileHandlers();
        this.registerSettingsHandlers();
        this.registerInspectorHandlers();
        this.registerSchedulerHandlers();
        new CaptureController(this.sessionManager, () => this.scheduler.announceInspector()).register();
        new TrafficController(this.sessionManager, this.scheduler).register();
    }

    private registerMenuHandlers() {
        this.handle(IpcChannels.SHOW_MAIN_MENU, (_event, { x, y }) => {
            const activeTabId = this.sessionManager.activeTabId;
            this.menuWindow.show({
                x: x - MAIN_MENU_WIDTH,
                y,
                width: MAIN_MENU_WIDTH,
                height: 120,
                htmlPath: 'menu.html',
                currentZoom: activeTabId ? this.sessionManager.getZoom(activeTabId) : 1.0,
                activeTabId
            });
        });

        this.handle(IpcChannels.SHOW_SITE_MENU, (_event, { x, y, isMuted }) => {
            this.menuWindow.show({
                x,
                y,
                width: 260,
                height: 112,
                htmlPath: 'site-menu.html',
                activeTabId: this.sessionManager.activeTabId,
                query: { isMuted: String(!!isMuted) }
            });
        });

        this.handle(IpcChannels.SHOW_PROFILE_MENU, (_event, data: { tabId?: string } | undefined) => {
            this.menuBuilder.showProfileMenu(typeof data?.tabId === 'string' ? data.tabId : undefined);
        });
        this.handle(IpcChannels.SHOW_TAB_CONTEXT_MENU, (_event, { tabId, pinned }) => {
            this.menuBuilder.showTabContextMenu(tabId, pinned);
        });
    }

    private registerTabHandlers() {
        const sm = this.sessionManager;

        this.handle(IpcChannels.GET_TABS, () => sm.getTabs());
        this.handle(IpcChannels.CREATE_TAB, (_event, options: TabOptions) =>
            sm.createTab(options.label || '', options.url, {
                profileId: options.profileId
            })
        );
        this.handle(IpcChannels.REMOVE_TAB, (_event, tabId: string) => sm.removeTab(tabId));
        this.handle(IpcChannels.RENAME_TAB, (_event, { tabId, label }: RenameOptions) => sm.renameTab(tabId, label));
        this.handle(IpcChannels.SWITCH_TAB, (_event, tabId: string) => sm.switchTab(tabId));
        this.handle(IpcChannels.REORDER_TABS, (_event, ids: string[]) => sm.reorderTabs(ids));
        this.handle(IpcChannels.TAB_TOGGLE_MUTE, (_event, tabId: string) => sm.tabToggleMute(tabId));
        this.handle(IpcChannels.CLEAR_TAB_STORAGE, () => sm.clearAllTabStorages());
        this.handle(IpcChannels.CLEAR_SITE_DATA, async (_event, tabId: string) => {
            const origin = sm.tabOrigin(tabId);
            if (!origin) return false;
            const options = {
                type: 'warning' as const,
                message: `Clear the data of ${new URL(origin).host}?`,
                detail: 'Its cookies and storage are deleted in this tab and in the tabs that share its profile, so you will be signed out of the site.',
                buttons: ['Clear data', 'Cancel'],
                defaultId: 0,
                cancelId: 1
            };
            const parent = sm.mainWindow;
            const { response } = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
            if (response !== 0) return false;
            return sm.clearSiteData(tabId, origin);
        });

        this.handle(IpcChannels.NAVIGATE, (_event, { tabId, url }: NavigationOptions) => sm.navigate(tabId, url));
        this.handle(IpcChannels.NAV_BACK, (_event, tabId: string) => sm.navBack(tabId));
        this.handle(IpcChannels.NAV_FORWARD, (_event, tabId: string) => sm.navForward(tabId));
        this.handle(IpcChannels.NAV_RELOAD, (_event, tabId: string) => sm.navReload(tabId));
        this.handle(IpcChannels.NAV_STOP, (_event, tabId: string) => sm.navStop(tabId));

        this.handle(IpcChannels.ZOOM_IN, (_event, tabId: string) => sm.zoomIn(tabId));
        this.handle(IpcChannels.ZOOM_OUT, (_event, tabId: string) => sm.zoomOut(tabId));
        this.handle(IpcChannels.GET_ZOOM, (_event, tabId: string) => sm.getZoom(tabId));

        this.handle(IpcChannels.HIDE_ACTIVE_VIEW, () => sm.hideActiveView());
        this.handle(IpcChannels.SHOW_ACTIVE_VIEW, () => sm.showActiveView());
    }

    private registerProfileHandlers() {
        const pm = this.profileManager;

        this.handle(IpcChannels.GET_PROFILES, () => pm.getProfiles());
        // Which profiles go through the inspector is part of its state on every page.
        this.handle(IpcChannels.CREATE_PROFILE, (_event, settings: ProfileSettings) => {
            const profile = pm.createProfile(settings);
            this.scheduler.announceInspector();
            return profile;
        });
        this.handle(IpcChannels.UPDATE_PROFILE, async (_event, { id, settings }: { id: string; settings: ProfileSettings }) => {
            const profile = pm.updateProfile(id, settings);
            await this.sessionManager.applyProfile(id);
            this.sessionManager.notifyTabsUpdated();
            this.scheduler.announceInspector();
            return profile;
        });
        this.handle(IpcChannels.REMOVE_PROFILE, (_event, id: string) => {
            if (!pm.hasProfile(id)) return false;
            this.sessionManager.closeProfileTabs(id);
            const removed = pm.removeProfile(id);
            this.scheduler.announceInspector();
            return removed;
        });
    }

    private registerSettingsHandlers() {
        const settings = this.sessionManager.settingsManager;

        this.handle(IpcChannels.GET_SETTINGS, () => settings.getSettings());
        this.handle(IpcChannels.SAVE_SETTING, async (_event, { key, value }) => {
            if (!isSettingKey(key)) throw new Error(`Unknown setting "${key}"`);
            settings.set(key, value);
        });
    }

    private registerInspectorHandlers() {
        this.handle(IpcChannels.GET_INSPECTOR_INFO, () => this.scheduler.getInspectorInfo());
        this.handle(IpcChannels.START_INSPECTOR, () => this.scheduler.startInspector());
        this.handle(IpcChannels.STOP_INSPECTOR, () => this.scheduler.stopInspector());
        this.handle(IpcChannels.SHOW_INSPECTOR_CERTIFICATE, () => this.scheduler.showCertificate());
        this.handle(IpcChannels.OPEN_INSPECTOR, async () => {
            try {
                await this.scheduler.openInspector();
            } catch (err) {
                Logger.error(`[IPC] Failed to open the traffic inspector: ${errorMessage(err)}`);
                const options = { type: 'error' as const, message: 'The traffic inspector could not start', detail: errorMessage(err) };
                const parent = this.sessionManager.mainWindow;
                await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
            }
        });
    }

    private registerSchedulerHandlers() {
        const methods = new Set<string>(SCHEDULER_METHODS);
        ipcMain.handle(SCHEDULER_INVOKE_CHANNEL, (event, method: string, ...args: unknown[]) => {
            if (!event.senderFrame?.url.startsWith('flowtap://scheduler')) throw new Error('Not allowed');
            if (!methods.has(method)) throw new Error(`Unknown scheduler method "${method}"`);
            const fn = this.scheduler[method as keyof SchedulerApi] as (...a: unknown[]) => Promise<unknown>;
            return fn.apply(this.scheduler, args);
        });
    }
}
