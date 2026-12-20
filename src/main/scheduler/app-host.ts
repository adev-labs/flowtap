import * as fs from 'fs';
import { Notification, Session, shell } from 'electron';
import { IpcChannels } from '../../shared/channels';
import type { Profile } from '../../shared/types';
import { SCHEDULER_EVENT_CHANNEL, SchedulerEvent } from '../../shared/scheduler';
import { Logger, errorMessage } from '../../shared/logger';
import MitmproxyManager from '../managers/mitmproxy-manager';
import { DEFAULT_PROFILE_ID } from '../managers/profile-manager';
import type SessionManager from '../managers/session-manager';
import type { Connection } from './engine';
import { sessionCookieJar, sessionTransport } from './electron-http';
import { signInWindow } from './oauth-window';
import { describeInspector, SchedulerHost } from './service';
import CaptureService from '../capture/capture-service';

const SCHEDULER_PAGE = 'flowtap://scheduler';

/** Connects the scheduler to the browser: profile and tab sessions, the inspector and open scheduler pages. */
export function createAppHost(sessions: SessionManager): SchedulerHost {
    const mitm = MitmproxyManager.getInstance();

    const connection = (session: Session, profile: Profile, label: string): Connection =>
        ({ transport: sessionTransport(session, profile.proxy), cookies: sessionCookieJar(session), label });

    const profileConnection = async (profileId: string): Promise<Connection> => {
        const profile = sessions.profileManager.getProfileById(profileId || DEFAULT_PROFILE_ID);
        return connection(await sessions.getProfileSession(profile.id), profile, `profile "${profile.name}"`);
    };

    const inspectorInfo = () => describeInspector(mitm, sessions.profileManager.getProfiles(), sessions.inspectedTabNames(), CaptureService.getInstance().names());

    /** Brings the window forward with a scheduler page that shows the workflow and its latest run. */
    const showRun = async (workflowId: string) => {
        const window = sessions.mainWindow;
        if (window && !window.isDestroyed()) {
            if (window.isMinimized()) window.restore();
            window.show();
            window.focus();
        }
        const tab = sessions.getTabs().find(t => t.url.startsWith(SCHEDULER_PAGE));
        if (tab) {
            await sessions.switchTab(tab.id);
            host.broadcast({ type: 'show', workflowId });
        } else {
            await sessions.createTab('Workflows', `${SCHEDULER_PAGE}/?workflow=${encodeURIComponent(workflowId)}`, { isCustomLabel: true });
        }
    };

    const host: SchedulerHost = {
        async connect(source) {
            if (source.source === 'tab' && source.tabId) {
                const tab = sessions.tabManager.findTab(source.tabId);
                const session = await sessions.getTabSession(source.tabId);
                if (tab && session) {
                    const profile = sessions.profileManager.getProfileById(tab.profileId || DEFAULT_PROFILE_ID);
                    return connection(session, profile, `tab "${tab.label || tab.title || tab.url}"`);
                }
                throw new Error('The selected tab is closed; pick another tab or a profile');
            }
            return profileConnection(source.profileId);
        },
        listProfiles: () => sessions.profileManager.getProfiles(),
        listTabs: () => sessions.getTabs(),
        isInspectorRunning: () => mitm.isRunning(),
        async ensureInspector() {
            try {
                await mitm.start();
                return true;
            } catch (err) {
                Logger.error(`[Scheduler] Cannot start the traffic inspector: ${errorMessage(err)}`);
                return false;
            }
        },
        openInspector: () => sessions.openInspector(),
        inspectorInfo,
        stopInspector: () => mitm.stop(),
        onInspectorChange(listener) {
            mitm.on('started', listener);
            mitm.on('stopped', listener);
        },
        async showCertificate() {
            // mitmproxy creates its root certificate on the first start.
            if (!fs.existsSync(mitm.getCaCertPath())) await mitm.start();
            shell.showItemInFolder(mitm.getSystemCaCertPath());
        },
        async openPage(page) {
            const labels: Record<typeof page, string> = { profiles: 'Profiles', settings: 'Settings', capture: 'Capture traffic' };
            await sessions.openInternalPage(`flowtap://${page}`, labels[page]);
        },
        broadcast(event: SchedulerEvent) {
            for (const view of sessions.viewManager.views.values()) {
                const contents = view.webContents;
                if (contents.isDestroyed()) continue;
                const url = contents.getURL();
                if (url.startsWith(SCHEDULER_PAGE)) contents.send(SCHEDULER_EVENT_CHANNEL, event);
                // The browser toolbar and the Settings page show the inspector's state too.
                else if (event.type === 'inspector' && url.startsWith('flowtap://')) contents.send(IpcChannels.INSPECTOR_STATE, event.info);
            }
            if (event.type === 'inspector' && sessions.mainWindow && !sessions.mainWindow.isDestroyed()) {
                sessions.mainWindow.webContents.send(IpcChannels.INSPECTOR_STATE, event.info);
            }
        },
        authorize: (url, redirectUri) => signInWindow(sessions.mainWindow, url, redirectUri),
        notify(title, body, run) {
            if (!Notification.isSupported()) return;
            const notification = new Notification({ title, body });
            notification.on('click', () => showRun(run.workflowId).catch(err => Logger.warn(`[Scheduler] Cannot show the run: ${errorMessage(err)}`)));
            notification.show();
        },
        dialogParent: () => sessions.mainWindow
    };

    return host;
}
