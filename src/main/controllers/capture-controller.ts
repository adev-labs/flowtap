import { ipcMain } from 'electron';
import * as fs from 'fs';
import { CAPTURE_INVOKE_CHANNEL, CAPTURE_METHODS, CAPTURE_PAGE, CaptureApi, CaptureState, LaunchMode } from '../../shared/capture';
import { TRAFFIC_PAGE, trafficPageUrl } from '../../shared/traffic';
import CaptureService from '../capture/capture-service';
import MitmproxyManager from '../managers/mitmproxy-manager';
import { DEFAULT_PROFILE_ID, hasOwnSession } from '../managers/profile-manager';
import SessionManager from '../managers/session-manager';

/**
 * The Capture page: what goes through the traffic inspector. Browser tabs and profiles,
 * apps captured through mitmproxy's local mode, and what that needs on this computer.
 */
export default class CaptureController implements CaptureApi {
    private service = CaptureService.getInstance();

    constructor(private sessions: SessionManager, private onChange: () => void) {}

    register(): void {
        const methods = new Set<string>(CAPTURE_METHODS);
        ipcMain.handle(CAPTURE_INVOKE_CHANNEL, (event, method: string, ...args: unknown[]) => {
            if (!event.senderFrame?.url.startsWith(CAPTURE_PAGE)) throw new Error('Not allowed');
            if (!methods.has(method)) throw new Error(`Unknown capture method "${method}"`);
            const fn = this[method as keyof CaptureApi] as (...a: unknown[]) => Promise<unknown>;
            return fn.apply(this, args);
        });
    }

    async state(): Promise<CaptureState> {
        const mitm = MitmproxyManager.getInstance();
        const port = mitm.getProxyPort();
        const redirector = await this.service.redirector();
        const report = this.service.report();
        const profiles = this.sessions.profileManager;
        return {
            platform: process.platform,
            inspector: { running: port !== null, proxyAddress: port === null ? null : `127.0.0.1:${port}` },
            redirector: redirector.state,
            redirectorDetail: redirector.detail,
            certificate: { path: mitm.getCaCertPath(), exists: fs.existsSync(mitm.getCaCertPath()), trusted: await this.service.certificateTrusted() },
            captures: this.service.list(),
            all: this.service.isCapturingAll(),
            capturing: { running: report.running, starting: report.starting, error: report.error },
            // Web pages only: not the app's own pages, and not the inspector's.
            tabs: this.sessions.getTabs()
                .filter(tab => /^https?:\/\//.test(tab.url) && !(mitm.getWebOrigin() && tab.url.startsWith(mitm.getWebOrigin()!)))
                .map(tab => {
                    const profile = profiles.getProfileById(tab.profileId || DEFAULT_PROFILE_ID);
                    return {
                        id: tab.id,
                        name: this.sessions.tabName(tab),
                        url: tab.url,
                        profileName: profile.name,
                        profileColor: profile.color,
                        own: hasOwnSession(tab),
                        inspected: this.sessions.tabProfile(tab).intercept === true
                    };
                }),
            profiles: profiles.getProfiles().map(p => ({ id: p.id, name: p.name, color: p.color, inspected: !!p.intercept, proxy: !!p.proxy }))
        };
    }

    async apps() {
        return this.service.apps();
    }

    async icon(appPath: string) {
        return typeof appPath === 'string' ? this.service.icon(appPath) : null;
    }

    async capture(target: { path?: string; name?: string }, mode: LaunchMode) {
        if (target.path) await this.knownApp(target.path);
        await this.service.capture({ path: target.path, name: target.name }, mode === 'launch' ? 'launch' : 'now');
        return this.changed();
    }

    async retryCapture() {
        this.service.retry();
        return this.state();
    }

    async quitApp(appPath: string, force: boolean) {
        await this.knownApp(appPath);
        return { quit: await this.service.quit(appPath, force === true) };
    }

    async appRunning(appPath: string) {
        await this.knownApp(appPath);
        return this.service.isRunning(appPath);
    }

    /** Only apps Flowtap listed itself are started or quit, never a path a page made up. */
    private async knownApp(appPath: string): Promise<void> {
        if (typeof appPath !== 'string' || !(await this.service.apps()).some(a => a.path === appPath)) throw new Error('Unknown app');
    }

    async stopCapture(id: string) {
        this.service.stop(id);
        return this.changed();
    }

    async captureAll(on: boolean) {
        await this.service.captureAll(!!on);
        return this.changed();
    }

    async trustCertificate() {
        await this.service.trustCertificate();
        return this.state();
    }

    async untrustCertificate() {
        await this.service.untrustCertificate();
        return this.state();
    }

    async openExtensionSettings() {
        await this.service.openExtensionSettings();
    }

    async setTabInspected(tabId: string, on: boolean) {
        await this.sessions.setTabInspected(tabId, !!on);
        return this.state();
    }

    async setProfileInspected(profileId: string, on: boolean) {
        if (!this.sessions.profileManager.hasProfile(profileId)) throw new Error('Unknown profile');
        await this.sessions.setProfileInspected(profileId, !!on);
        return this.state();
    }

    async openInspector() {
        await this.sessions.openInspector();
    }

    async showTraffic(sourceKey?: string) {
        const key = typeof sourceKey === 'string' && sourceKey ? sourceKey : undefined;
        await this.sessions.openPageAt(TRAFFIC_PAGE, trafficPageUrl(key), 'Traffic');
    }

    async startInspector() {
        await MitmproxyManager.getInstance().start();
        return this.state();
    }

    async stopInspector() {
        MitmproxyManager.getInstance().stop();
        return this.state();
    }

    private async changed(): Promise<CaptureState> {
        this.onChange();
        return this.state();
    }
}
