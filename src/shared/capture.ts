// The Capture page: what goes through the traffic inspector, and the apps it can capture.

export const CAPTURE_INVOKE_CHANNEL = 'capture:invoke';
export const CAPTURE_PAGE = 'flowtap://capture';

/** An app found on this computer. */
export interface AppEntry {
    /** The app bundle, e.g. /Applications/Slack.app. */
    path: string;
    name: string;
    running: boolean;
}

/** An app or process the inspector captures through mitmproxy's local mode. */
export interface CapturedApp {
    id: string;
    name: string;
    /** The app bundle, for apps picked from the list. */
    path?: string;
    /** What processes are matched against: part of the executable's path or name. */
    patterns: string[];
}

/**
 * macOS captures through a network extension that the user must allow once:
 * ready, waiting for that, not installed yet (mitmproxy installs it on the first capture),
 * or not possible here.
 */
export type RedirectorState = 'ready' | 'needs-approval' | 'not-installed' | 'unsupported' | 'unknown';

export interface CaptureTab {
    id: string;
    name: string;
    url: string;
    profileName: string;
    profileColor?: string;
    /** Has a session of its own, so it can be inspected without the rest of its profile. */
    own: boolean;
    inspected: boolean;
}

export interface CaptureProfile {
    id: string;
    name: string;
    color?: string;
    inspected: boolean;
    /** Has an upstream proxy, which inspecting replaces. */
    proxy: boolean;
}

export interface CaptureState {
    platform: string;
    inspector: { running: boolean; proxyAddress: string | null };
    redirector: RedirectorState;
    /** Why capturing apps is not possible, or what macOS reports. */
    redirectorDetail: string | null;
    certificate: { path: string; exists: boolean; trusted: boolean | null };
    captures: CapturedApp[];
    /** Every app on this computer is captured. */
    all: boolean;
    /** What mitmproxy's local mode reports: running, or the error that stopped it. */
    capturing: { running: boolean; starting: boolean; error: string | null };
    tabs: CaptureTab[];
    profiles: CaptureProfile[];
}

/** Capture an app from now on, or start it captured (quit it first with quitApp to restart it). */
export type LaunchMode = 'now' | 'launch';

export interface CaptureApi {
    state(): Promise<CaptureState>;
    apps(): Promise<AppEntry[]>;
    icon(appPath: string): Promise<string | null>;
    capture(target: { path?: string; name?: string }, mode: LaunchMode): Promise<CaptureState>;
    stopCapture(id: string): Promise<CaptureState>;
    /** Sets the capture up again, as after allowing the network extension. */
    retryCapture(): Promise<CaptureState>;
    /** Asks a running app to quit; quit is false while it still runs, as when it asks to confirm. Forcing kills it. */
    quitApp(appPath: string, force: boolean): Promise<{ quit: boolean }>;
    appRunning(appPath: string): Promise<boolean>;
    captureAll(on: boolean): Promise<CaptureState>;
    trustCertificate(): Promise<CaptureState>;
    untrustCertificate(): Promise<CaptureState>;
    openExtensionSettings(): Promise<void>;
    setTabInspected(tabId: string, on: boolean): Promise<CaptureState>;
    setProfileInspected(profileId: string, on: boolean): Promise<CaptureState>;
    openInspector(): Promise<void>;
    /** Opens the Traffic page, showing one source's requests when given (see sourceKeys in traffic.ts). */
    showTraffic(sourceKey?: string): Promise<void>;
    startInspector(): Promise<CaptureState>;
    stopInspector(): Promise<CaptureState>;
}

export const CAPTURE_METHODS: readonly (keyof CaptureApi)[] = [
    'state', 'apps', 'icon', 'capture', 'stopCapture', 'retryCapture', 'quitApp', 'appRunning', 'captureAll', 'trustCertificate', 'untrustCertificate',
    'openExtensionSettings', 'setTabInspected', 'setProfileInspected', 'openInspector', 'showTraffic', 'startInspector', 'stopInspector'
];
