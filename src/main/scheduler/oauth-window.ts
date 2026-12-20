import { BrowserWindow } from 'electron';
import { isRedirect } from './oauth';

/** Long enough to type a password and pass a second factor. */
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
/** Kept between sign-ins, so a provider's own session spares the user from typing the password again. */
const SIGN_IN_PARTITION = 'persist:flowtap-oauth';

/**
 * Shows the provider's sign-in page and resolves to the URL it redirects to once the
 * user has signed in. The redirect never loads: Flowtap reads the code from its URL,
 * so nothing has to listen on the redirect URI.
 */
export function signInWindow(parent: BrowserWindow | null, url: string, redirectUri: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const window = new BrowserWindow({
            width: 520,
            height: 720,
            parent: parent && !parent.isDestroyed() ? parent : undefined,
            title: 'Sign in',
            autoHideMenuBar: true,
            webPreferences: { partition: SIGN_IN_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false }
        });
        const contents = window.webContents;
        let done = false;
        const finish = (error: Error | null, redirect?: string) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (!window.isDestroyed()) window.close();
            if (error) reject(error);
            else resolve(redirect!);
        };
        const timer = setTimeout(() => finish(new Error('OAuth 2.0: nobody signed in within 10 minutes')), SIGN_IN_TIMEOUT_MS);
        const check = (event: { preventDefault(): void } | null, target: string) => {
            if (!isRedirect(target, redirectUri)) return;
            event?.preventDefault();
            finish(null, target);
        };

        contents.on('will-redirect', (event, target) => check(event, target));
        contents.on('will-navigate', (event, target) => check(event, target));
        // A redirect that slipped through fails to load (nothing listens there) but still carries the code.
        contents.on('did-fail-load', (_event, _code, _description, target, isMainFrame) => { if (isMainFrame) check(null, target); });
        contents.on('did-navigate', (_event, target) => check(null, target));
        // Providers that open their page in a popup get it in this window instead.
        contents.setWindowOpenHandler(({ url: popup }) => {
            if (isRedirect(popup, redirectUri)) finish(null, popup);
            else contents.loadURL(popup).catch(() => undefined);
            return { action: 'deny' };
        });
        window.on('closed', () => finish(new Error('OAuth 2.0: the sign-in window was closed before signing in')));
        window.loadURL(url).catch(() => { /* load errors show in the window; a redirect is handled above */ });
    });
}
