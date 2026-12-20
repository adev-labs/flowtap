import { BrowserWindow, WebContentsView } from 'electron';

/** Permissions websites get without asking; everything else is denied. */
const GRANTED_PERMISSIONS = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write']);

class PolicyManager {
    attachToMainWindow(win: BrowserWindow) {
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    }

    attachToView(view: WebContentsView) {
        // Websites may navigate to other websites only; internal pages may also open each other.
        view.webContents.on('will-navigate', (event, url) => {
            const fromInternalPage = view.webContents.getURL().startsWith('flowtap://');
            const allowed = /^https?:\/\//i.test(url) || (fromInternalPage && url.startsWith('flowtap://'));
            if (!allowed) event.preventDefault();
        });

        const ses = view.webContents.session;
        ses.setPermissionRequestHandler((_wc, permission, callback) => callback(GRANTED_PERMISSIONS.has(permission)));
        ses.setPermissionCheckHandler((_wc, permission) => GRANTED_PERMISSIONS.has(permission));
    }
}

export default PolicyManager;
