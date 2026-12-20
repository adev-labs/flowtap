import { BrowserWindow } from 'electron';
import * as path from 'path';

/** A small frameless window that shows one of the app's menus and closes when it loses focus. */
export default class MenuWindow {
    window: BrowserWindow | null = null;
    parentWindow: BrowserWindow;

    constructor(parentWindow: BrowserWindow) {
        this.parentWindow = parentWindow;
    }

    /** x and y are relative to the parent window's content. */
    show(options: {
        x: number;
        y: number;
        width?: number;
        height?: number;
        htmlPath?: string;
        currentZoom?: number;
        activeTabId: string | null;
        query?: Record<string, string>;
    }) {
        const { x, y, width = 220, height = 180, htmlPath = 'menu.html', currentZoom = 1, activeTabId, query = {} } = options;
        this.hide();

        const parentBounds = this.parentWindow.getContentBounds();
        const win = new BrowserWindow({
            width,
            height,
            x: Math.round(parentBounds.x + x),
            y: Math.round(parentBounds.y + y),
            frame: false,
            resizable: false,
            show: false,
            alwaysOnTop: true,
            transparent: true,
            skipTaskbar: true,
            webPreferences: {
                preload: path.join(__dirname, '../../preload/preload.js'),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true
            }
        });
        this.window = win;

        win.loadFile(path.join(__dirname, `../../renderer/${htmlPath}`), {
            query: { zoom: currentZoom.toString(), tabId: activeTabId || '', ...query }
        });
        win.once('ready-to-show', () => {
            if (win.isDestroyed()) return;
            win.show();
            win.focus();
        });
        win.on('blur', () => {
            if (!win.isDestroyed()) win.close();
        });
        // A menu that closes after another opened must not forget the new one.
        win.on('closed', () => {
            if (this.window === win) this.window = null;
        });
    }

    hide() {
        if (this.window && !this.window.isDestroyed()) this.window.close();
        this.window = null;
    }
}
