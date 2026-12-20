import { app, WebContentsView, Session, WebContents } from 'electron';
import { X509Certificate } from 'crypto';
import * as fs from 'fs';
import { Profile } from '../../shared/types';
import { Logger, errorMessage } from '../../shared/logger';
import MitmproxyManager from '../managers/mitmproxy-manager';

/** Chromium's net::ERR_CERT_AUTHORITY_INVALID. */
const ERR_CERT_AUTHORITY_INVALID = -202;
/** Tells Chromium to keep its own verification result. */
const USE_CHROMIUM_RESULT = -3;

function formatHost(host: string): string {
    return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** Nothing listens on port 1, so requests fail with a proxy error instead of leaving uninspected. */
const INSPECTOR_UNAVAILABLE = 'http://127.0.0.1:1';

/**
 * Tells the inspector where a request comes from. The flowtap_rules addon removes it before the
 * request goes on and keeps it as the flow's comment, so the inspector can show one tab's traffic.
 */
export const SOURCE_HEADER = 'x-flowtap-source';

/** A tab, as the inspector names it. */
export interface RequestSource {
    tabId: string;
    name: string;
}

/** The source header's value; names are URI-encoded, since header values must be ASCII. */
function describeSource(tab: RequestSource | null, profileName: string): string {
    const parts = [`profile=${encodeURIComponent(profileName)}`];
    if (tab) parts.unshift(`tab=${encodeURIComponent(tab.tabId)}`, `name=${encodeURIComponent(tab.name)}`);
    return parts.join('; ');
}

/**
 * Applies a profile's network and locale settings (proxy or traffic
 * inspector, User-Agent, languages, time zone) to sessions and tab views.
 */
class NetworkController {
    /** Finds the tab a request comes from; requests without one, such as a workflow's, have none. */
    findTab: ((webContentsId: number) => RequestSource | null) | null = null;

    /** Profile currently applied to each view, keyed by webContents id. */
    private viewProfiles = new Map<number, Profile>();
    private timezoneOverrides = new Set<number>();
    /** Last applied network settings per session, to skip redundant reconfiguration. */
    private sessionSignatures = new WeakMap<Session, string>();
    private inspectorCa: { path: string; mtimeMs: number; cert: X509Certificate } | null = null;

    async configureForView(view: WebContentsView, profile: Profile): Promise<void> {
        const wc = view.webContents;
        if (!this.viewProfiles.has(wc.id)) {
            this.attachListeners(wc);
        }
        this.viewProfiles.set(wc.id, profile);

        await this.configureSession(wc.session, profile);
        // Keep WebRTC from leaking around a proxy.
        wc.setWebRTCIPHandlingPolicy(profile.proxy || profile.intercept ? 'disable_non_proxied_udp' : 'default');
        await this.applyTimezone(wc, profile.timezone);
    }

    /** Applies proxy, inspector, User-Agent and language settings to a session. */
    async configureSession(ses: Session, profile: Profile): Promise<void> {
        ses.setUserAgent(profile.userAgent || app.userAgentFallback, profile.languages);

        let proxyRules = '';
        if (profile.intercept) {
            try {
                const mitm = await MitmproxyManager.getInstance().start();
                proxyRules = `http://127.0.0.1:${mitm.proxyPort}`;
            } catch (err) {
                // Fail closed: a profile meant to be inspected must not quietly go direct,
                // where mocks and intercept nodes would never see its traffic.
                proxyRules = INSPECTOR_UNAVAILABLE;
                Logger.error(`[Network] Traffic inspector unavailable for profile ${profile.id}: ${errorMessage(err)}`);
            }
        } else if (profile.proxy) {
            const { protocol, host, port } = profile.proxy;
            proxyRules = `${protocol}://${formatHost(host)}:${port}`;
        }

        // The source header names the profile, so a renamed inspected profile is set up again.
        const signature = profile.intercept ? `inspect|${proxyRules}|${profile.name}` : `proxy|${proxyRules}`;
        if (this.sessionSignatures.get(ses) === signature) return;
        this.sessionSignatures.set(ses, signature);

        try {
            // An inspected session sends local addresses through the inspector too: local servers
            // are often what is being tested.
            await ses.setProxy(proxyRules
                ? { mode: 'fixed_servers', proxyRules, proxyBypassRules: profile.intercept ? '<-loopback>' : '' }
                : { mode: 'system' });
            ses.setCertificateVerifyProc(profile.intercept
                ? (request, callback) => callback(this.acceptInspectorCertificate(request))
                : null);
            if (profile.intercept) {
                const profileName = profile.name;
                ses.webRequest.onBeforeSendHeaders((details, callback) => {
                    const tab = details.webContentsId !== undefined ? this.findTab?.(details.webContentsId) : null;
                    callback({ requestHeaders: { ...details.requestHeaders, [SOURCE_HEADER]: describeSource(tab || null, profileName) } });
                });
            } else {
                ses.webRequest.onBeforeSendHeaders(null);
            }
            await ses.closeAllConnections();
        } catch (err) {
            Logger.error(`[Network] Failed to apply network settings for profile ${profile.id}: ${errorMessage(err)}`);
        }
    }

    removeView(webContentsId: number): void {
        this.viewProfiles.delete(webContentsId);
        this.timezoneOverrides.delete(webContentsId);
    }

    private attachListeners(wc: WebContents) {
        wc.on('login', (event, _details, authInfo, callback) => {
            const proxy = this.viewProfiles.get(wc.id)?.proxy;
            if (authInfo.isProxy && proxy?.username) {
                event.preventDefault();
                callback(proxy.username, proxy.password || '');
            }
        });
    }

    /**
     * In inspected sessions, accepts certificates that fail only because they
     * were issued by the inspector's own CA, which the system does not trust.
     */
    private acceptInspectorCertificate(request: Electron.Request): number {
        if (request.errorCode !== ERR_CERT_AUTHORITY_INVALID) return USE_CHROMIUM_RESULT;
        const ca = this.loadInspectorCa();
        if (!ca) return USE_CHROMIUM_RESULT;
        try {
            const leaf = new X509Certificate(request.certificate.data);
            return leaf.checkIssued(ca) && leaf.verify(ca.publicKey) ? 0 : USE_CHROMIUM_RESULT;
        } catch {
            return USE_CHROMIUM_RESULT;
        }
    }

    private loadInspectorCa(): X509Certificate | null {
        const caPath = MitmproxyManager.getInstance().getCaCertPath();
        try {
            const { mtimeMs } = fs.statSync(caPath);
            if (this.inspectorCa?.path !== caPath || this.inspectorCa.mtimeMs !== mtimeMs) {
                this.inspectorCa = { path: caPath, mtimeMs, cert: new X509Certificate(fs.readFileSync(caPath)) };
            }
            return this.inspectorCa.cert;
        } catch {
            return null;
        }
    }

    private async applyTimezone(wc: WebContents, timezone: string | undefined) {
        if (!timezone && !this.timezoneOverrides.has(wc.id)) return;
        try {
            // CDP commands wait for a renderer; a view that has loaded nothing yet has none.
            if (!wc.getURL()) await wc.loadURL('about:blank');
            if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
            // An empty id restores the system time zone.
            await wc.debugger.sendCommand('Emulation.setTimezoneOverride', { timezoneId: timezone || '' });
            if (timezone) this.timezoneOverrides.add(wc.id);
            else this.timezoneOverrides.delete(wc.id);
        } catch (err) {
            Logger.error(`[Network] Failed to set time zone "${timezone}": ${errorMessage(err)}`);
        }
    }
}

export default NetworkController;
