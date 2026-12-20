import { app, BrowserWindow, dialog, Menu, nativeTheme, protocol } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import SessionManager from './managers/session-manager';
import ProfileManager from './managers/profile-manager';
import PolicyManager from './managers/policy-manager';
import IpcController from './controllers/ipc-controller';
import { registerFlowtapProtocol } from './utils/protocol-handler';
import { Logger, errorMessage } from '../shared/logger';
import { TRAFFIC_PAGE, trafficPageUrl } from '../shared/traffic';
import { APP_CONSTANTS } from '../shared/constants';
import TabManager from './managers/tab-manager';
import SettingsManager from './managers/settings-manager';
import SecureStore from './utils/secure-store';
import MitmproxyManager from './managers/mitmproxy-manager';
import { isCliRun, runCli } from './scheduler/cli';

// Report the bundled Chromium without app/Electron tokens: some sites refuse unknown browsers.
const escapedAppName = app.getName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
app.userAgentFallback = app.userAgentFallback
    .replace(/ Electron\/\S+/, '')
    .replace(new RegExp(` ${escapedAppName}\\/\\S+`), '');

protocol.registerSchemesAsPrivileged([
    { scheme: 'flowtap', privileges: { standard: true, secure: true, supportFetchAPI: true } }
]);

let mainWindow: BrowserWindow | null = null;
let sessionManager: SessionManager;
let profileManager: ProfileManager;
let policyManager: PolicyManager;
let ipcController: IpcController;

/** Window chrome colors of the current theme; pages draw themselves from theme.css. */
function windowColors(): { background: string; symbols: string } {
    return nativeTheme.shouldUseDarkColors ? { background: '#0f172a', symbols: '#e2e8f0' } : { background: '#f4f6fb', symbols: '#334155' };
}

function titleBarOverlay(): { color: string; symbolColor: string } {
    const colors = windowColors();
    return { color: colors.background, symbolColor: colors.symbols };
}

nativeTheme.on('updated', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setBackgroundColor(windowColors().background);
    if (process.platform === 'win32') mainWindow.setTitleBarOverlay(titleBarOverlay());
});

async function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        backgroundColor: windowColors().background,
        titleBarStyle: 'hidden',
        ...(process.platform === 'win32' ? { titleBarOverlay: { ...titleBarOverlay(), height: 38 } } : {}),
        trafficLightPosition: { x: 15, y: 15 },
        webPreferences: {
            preload: path.join(__dirname, '../preload/preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true
        }
    });

    mainWindow.webContents.setWindowOpenHandler(() => {
        return { action: 'deny' };
    });

    // The window chrome never leaves its own page, even when a link or file is dropped on it.
    mainWindow.webContents.on('will-navigate', event => event.preventDefault());

    profileManager = new ProfileManager();
    policyManager = new PolicyManager();
    const settingsManager = new SettingsManager();
    settingsManager.watch('inspectorPort', port => MitmproxyManager.getInstance().configure({ port }));
    settingsManager.watch('inspectorLanAccess', lanAccess => MitmproxyManager.getInstance().configure({ lanAccess }));
    const tabManager = new TabManager();
    sessionManager = new SessionManager(mainWindow, profileManager, policyManager, settingsManager, tabManager);

    ipcController = new IpcController(sessionManager, profileManager);
    ipcController.registerHandlers();

    await sessionManager.init();

    if (settingsManager.get('startInspectorOnLaunch')) {
        MitmproxyManager.getInstance().start().catch((e) => {
            Logger.error(`[Main] Failed to start mitmproxy: ${errorMessage(e)}`);
        });
    }

    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));

    policyManager.attachToMainWindow(mainWindow);

    mainWindow.on('closed', () => {
        mainWindow = null;
        app.quit();
    });
}

function toggleDevTools(wc: Electron.WebContents | undefined) {
    if (!wc || wc.isDestroyed()) return;
    if (wc.isDevToolsOpened()) wc.closeDevTools();
    else wc.openDevTools({ mode: 'detach' });
}

/** Menu accelerators work whether the app chrome or a web page has focus. */
function setupApplicationMenu() {
    const activeTab = () => sessionManager?.activeTabId || null;
    const activeView = () => {
        const tabId = activeTab();
        return tabId ? sessionManager.viewManager.views.get(tabId) : undefined;
    };

    const template: Electron.MenuItemConstructorOptions[] = [
        ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
        { role: 'editMenu' },
        {
            label: 'Tab',
            submenu: [
                {
                    label: 'New Tab',
                    accelerator: 'CmdOrCtrl+T',
                    click: () => sessionManager?.createTab(APP_CONSTANTS.DEFAULT_TAB_TITLE, APP_CONSTANTS.ABOUT_BLANK)
                },
                { label: 'Reopen Closed Tab', accelerator: 'CmdOrCtrl+Shift+T', click: () => sessionManager?.reopenLastTab() },
                {
                    label: 'Close Tab',
                    accelerator: 'CmdOrCtrl+W',
                    click: () => {
                        const tabId = activeTab();
                        if (tabId) sessionManager.removeTab(tabId);
                    }
                },
                { type: 'separator' },
                {
                    label: 'Focus Address Bar',
                    accelerator: 'CmdOrCtrl+L',
                    click: () => {
                        if (!mainWindow) return;
                        mainWindow.webContents.focus();
                        mainWindow.webContents.send('focus-url-bar');
                    }
                },
                {
                    label: 'Reload',
                    accelerator: 'CmdOrCtrl+R',
                    click: () => {
                        const tabId = activeTab();
                        if (tabId) sessionManager.navReload(tabId);
                    }
                }
            ]
        },
        {
            label: 'Traffic',
            submenu: [
                { label: 'Capture Traffic…', accelerator: 'CmdOrCtrl+Shift+K', click: () => sessionManager?.openInternalPage('flowtap://capture', 'Capture traffic') },
                { label: 'Show Traffic', accelerator: 'CmdOrCtrl+Shift+Y', click: () => sessionManager?.openPageAt(TRAFFIC_PAGE, trafficPageUrl(), 'Traffic') },
                { label: 'Open Traffic Inspector', click: () => sessionManager?.openInspector().catch(err => Logger.error(`Cannot open the inspector: ${errorMessage(err)}`)) }
            ]
        },
        {
            label: 'Developer',
            submenu: [
                { label: 'Page DevTools', accelerator: 'CmdOrCtrl+Shift+I', click: () => toggleDevTools(activeView()?.webContents) },
                { label: 'App DevTools', accelerator: 'CmdOrCtrl+Alt+I', click: () => toggleDevTools(mainWindow?.webContents) }
            ]
        }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** Appends log lines to <logs>/main.log, starting over once it grows past 5 MB. */
function setupFileLogging() {
    const logFile = path.join(app.getPath('logs'), 'main.log');
    try {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG_BYTES) {
            fs.renameSync(logFile, `${logFile}.old`);
        }
        const stream = fs.createWriteStream(logFile, { flags: 'a' });
        stream.on('error', () => undefined);
        Logger.addSink((_level, line) => stream.write(`${line}\n`));
    } catch (err) {
        Logger.error(`[Main] File logging disabled: ${errorMessage(err)}`);
    }
}

app.whenReady().then(async () => {
    try {
        await SecureStore.unlock();
    } catch (err) {
        const fix = process.platform === 'darwin' ? 'Allow Flowtap to use the keychain' : process.platform === 'win32' ? 'Sign in to Windows with the account that created the data' : 'Unlock the system keyring';
        const message = `${errorMessage(err)}\n\nYour data has not been changed. ${fix} and start the app again.`;
        if (isCliRun()) process.stderr.write(`${message}\n`);
        else dialog.showErrorBox('Your data cannot be opened', message);
        app.exit(1);
        return;
    }

    if (isCliRun()) {
        app.dock?.hide();
        const code = await runCli();
        // Let the network service finish closing its connections before exiting.
        await new Promise(resolve => setTimeout(resolve, 100));
        app.exit(code);
        return;
    }

    setupFileLogging();
    Logger.info(`[Main] Starting ${app.getName()} ${app.getVersion()}`);
    setupApplicationMenu();
    registerFlowtapProtocol();
    await createWindow();
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !isCliRun()) app.quit();
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => app.quit());
}

app.on('before-quit', () => {
    ipcController?.scheduler.stopAll();
    sessionManager?.shutdown();
    SecureStore.flushAll();
});
