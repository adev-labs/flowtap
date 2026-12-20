import type { SessionNodeData } from '../../../shared/scheduler';
import type { AddonRule, InterceptEvent } from '../addon-rules';
import type { CookieJar, HttpTransport } from '../node-http';
import type { OAuthTokens } from '../oauth';
import type { ScriptInput, ScriptOutput } from '../script-runtime';

/*
 * What a run needs from where it runs. The desktop app sends requests through browser
 * profiles and the traffic inspector; the command-line runner through Node, with cookies
 * kept in memory and no inspector. Nothing here depends on Electron.
 */

/** Where the requests of a Session node go: a transport and the cookies it shares with WebSockets. */
export interface Connection {
    transport: HttpTransport;
    cookies: CookieJar;
    /** How the log names it, e.g. profile "Default". */
    label: string;
}

export interface ScriptRunner {
    run(input: ScriptInput): Promise<ScriptOutput>;
}

/** The rules the traffic inspector applies to the traffic it proxies. */
export interface InterceptRules {
    setWorkflowRule(rule: AddonRule): Promise<void>;
    removeWorkflowRules(prefix: string): Promise<void>;
    on(event: 'event', listener: (event: InterceptEvent) => void): unknown;
    off(event: 'event', listener: (event: InterceptEvent) => void): unknown;
}

export interface Inspector {
    isRunning(): boolean;
    rules: InterceptRules;
}

export interface RunHost {
    connect(source: SessionNodeData): Promise<Connection>;
    scripts: ScriptRunner;
    tokens: OAuthTokens;
    /** Missing where there is no traffic inspector: intercept nodes then fail with an explanation. */
    inspector?: Inspector;
    /** Opens an OAuth 2.0 sign-in page; missing where nobody can sign in. */
    authorize?(url: string, redirectUri: string): Promise<string>;
}
