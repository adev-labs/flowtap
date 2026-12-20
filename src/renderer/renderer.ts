import { Profile, Tab } from '../shared/types';
import { TabsUI } from './ui/tabs';
import { NavUI } from './ui/nav';
import { ModalsUI } from './ui/modals';
import { Logger } from '../shared/logger';
import { APP_CONSTANTS } from '../shared/constants';
import { IS_MAC, shortcut } from './components/shortcuts';

let tabs: Tab[] = [];
let activeTabId: string | null = null;
window.__activeTabId = null;

let tabsUI: TabsUI;
let navUI: NavUI;
let modalsUI: ModalsUI;

function setPlaceholderVisible(visible: boolean) {
    const placeholder = document.getElementById('browser-placeholder');
    if (placeholder) placeholder.style.display = visible ? 'flex' : 'none';
}

let profiles: Profile[] = [];

async function createNewTab(profileId = 'default') {
    try {
        const newTab = await window.electronAPI.createTab({
            label: APP_CONSTANTS.DEFAULT_TAB_TITLE,
            url: APP_CONSTANTS.ABOUT_BLANK,
            profileId
        });
        tabs.push(newTab);
        tabsUI.setTabs(tabs, newTab.id);
        await switchTab(newTab.id);
    } catch (err) {
        Logger.error('Failed to create tab', err);
    }
}

async function openInternalPage(url: string, label: string) {
    // flowtap:// is a standard scheme, so loaded URLs gain a trailing slash.
    const existing = tabs.find(t => t.url.replace(/\/$/, '') === url);
    if (existing) {
        await switchTab(existing.id);
        return;
    }
    const newTab = await window.electronAPI.createTab({ label, url, profileId: 'default' });
    tabs.push(newTab);
    tabsUI.setTabs(tabs, activeTabId);
    await switchTab(newTab.id);
}

function openTrafficInspector() {
    window.electronAPI.openInspector().catch(err => Logger.error('Failed to open the traffic inspector', err));
}

async function removeTab(tabId: string) {
    try {
        const index = tabs.findIndex(t => t.id === tabId);
        await window.electronAPI.removeTab(tabId);
        tabs = tabs.filter(t => t.id !== tabId);

        if (activeTabId === tabId) {
            const nextTab = tabs[index] || tabs[index - 1];
            activeTabId = nextTab ? nextTab.id : null;
        }

        tabsUI.setTabs(tabs, activeTabId);

        if (activeTabId) {
            await switchTab(activeTabId);
        } else {
            await createNewTab();
        }
    } catch (err) {
        Logger.error('Failed to remove tab', err);
    }
}

async function switchTab(tabId: string) {
    try {
        activeTabId = tabId;
        window.__activeTabId = tabId;

        await window.electronAPI.switchTab(tabId).catch(() => undefined);
        tabsUI.setTabs(tabs, activeTabId);

        const tab = tabs.find(t => t.id === tabId);
        if (!tab) return;

        const isBlank = tab.url === APP_CONSTANTS.ABOUT_BLANK;
        navUI.urlInput.value = isBlank ? '' : tab.url;
        navUI.urlInput.placeholder = isBlank ? 'Enter a URL or search' : tab.url;
        navUI.updateGoBtnState();
        updateProfileChip();

        setPlaceholderVisible(isBlank);
        if (isBlank) {
            window.electronAPI.hideActiveView();
        } else {
            window.electronAPI.showActiveView();
        }
    } catch (err) {
        Logger.error('Failed to switch tab', err);
    }
}

async function refreshProfiles() {
    try {
        profiles = await window.electronAPI.getProfiles();
        tabsUI.setProfiles(profiles);
        updateProfileChip();
    } catch (err) {
        Logger.error('Failed to load profiles', err);
    }
}

/** Shows in the address bar which profile the active tab uses: its cookies, storage and network. */
function updateProfileChip() {
    const chip = document.getElementById('profile-chip');
    if (!chip) return;
    const tab = tabs.find(t => t.id === activeTabId);
    const profile = profiles.find(p => p.id === (tab?.profileId || 'default'));
    // The app's own pages do not use a profile's identity.
    chip.hidden = !tab || !profile || tab.url.startsWith(APP_CONSTANTS.FLOWTAP_PROTOCOL);
    if (chip.hidden || !profile) return;
    chip.style.setProperty('--profile-color', profile.color || 'transparent');
    chip.classList.toggle('no-color', !profile.color);
    chip.querySelector('.profile-chip-name')!.textContent = profile.name;
    // A tab with a session of its own can go through the inspector without its profile.
    const inspected = !!profile.intercept || (!!tab!.inspect && !!tab!.partition?.startsWith('persist:tab-'));
    chip.classList.toggle('inspected', inspected);
    const network = inspected ? 'through the traffic inspector' : profile.proxy ? `through ${profile.proxy.host}:${profile.proxy.port}` : 'directly';
    chip.title = `Profile “${profile.name}”: this tab uses its cookies and storage and connects ${network}. Click to inspect it or to open a tab in another profile.`;
}

function showProfileMenu(tabId?: string) {
    window.electronAPI.showProfileMenu({ tabId }).catch(err => Logger.error('Failed to show the profile menu', err));
}

function bindButton(id: string, handler: () => void) {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handler();
    });
}

function bindStartScreen() {
    const actions: Record<string, () => void> = {
        scheduler: () => openInternalPage('flowtap://scheduler', 'Scheduler'),
        inspector: () => openTrafficInspector(),
        capture: () => openInternalPage('flowtap://capture', 'Capture traffic'),
        traffic: () => openInternalPage('flowtap://traffic', 'Traffic'),
        profiles: () => openInternalPage('flowtap://profiles', 'Profiles'),
        settings: () => openInternalPage('flowtap://settings', 'Settings')
    };
    document.querySelectorAll<HTMLButtonElement>('.start-action').forEach(btn => {
        const action = actions[btn.dataset.action || ''];
        if (action) btn.addEventListener('click', action);
    });
}

function subscribeToMainProcess() {
    window.audioAPI.onAudioStateUpdated((_event, { tabId, playing, muted }) => {
        const tab = tabs.find(t => t.id === tabId);
        if (tab) {
            tab.isPlaying = playing;
            tab.isMuted = muted;
        }
        tabsUI.updateAudioState(tabId, playing, muted);
    });

    window.electronAPI.onUrlUpdated((_event, { tabId, url }) => {
        tabsUI.updateUrl(tabId, url);
        if (tabId === activeTabId && document.activeElement !== navUI.urlInput) {
            navUI.urlInput.value = url;
        }
    });

    window.electronAPI.onTabsUpdated((_event, payload) => {
        refreshProfiles();
        tabs = payload?.tabs || [];
        activeTabId = payload?.activeTabId || activeTabId;
        window.__activeTabId = activeTabId;
        tabsUI.updateTabState(tabs, activeTabId);
        updateProfileChip();

        const tab = tabs.find(t => t.id === activeTabId);
        if (!tab) {
            setPlaceholderVisible(true);
            return;
        }

        // Keep what the user is typing in the address bar.
        if (document.activeElement !== navUI.urlInput) {
            navUI.urlInput.value = tab.url === APP_CONSTANTS.ABOUT_BLANK ? '' : tab.url;
        }
        navUI.updateGoBtnState();
        navUI.setLoadingState(!!tab.isLoading);
        setPlaceholderVisible(tab.url === APP_CONSTANTS.ABOUT_BLANK);
    });

    window.electronAPI.onProfileMenuAction((_event, picked) => {
        if (picked.action === 'newTab') createNewTab(picked.profileId);
        else openInternalPage('flowtap://profiles', 'Profiles');
    });
    window.electronAPI.onTabTitleUpdated((_event, { tabId, title }) => tabsUI.updateTitle(tabId, title));
    window.electronAPI.onTabFaviconUpdated((_event, { tabId, favicon }) => tabsUI.updateFavicon(tabId, favicon));
    window.electronAPI.onTabRenameRequest((_event, { tabId }) => modalsUI.openRenameModal(tabId));
    window.electronAPI.onFocusUrlBar(() => {
        navUI.urlInput.focus();
        navUI.urlInput.select();
    });
}

async function init() {
    try {
        document.body.classList.toggle('platform-mac', IS_MAC);
        tabsUI = new TabsUI('tab-list', {
            onSwitchTab: switchTab,
            onRemoveTab: removeTab,
            onReorderTabs: async (ids) => {
                tabs.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
                await window.electronAPI.reorderTabs(ids);
            },
            onContextMenu: (tab) => {
                window.electronAPI.showTabContextMenu({ tabId: tab.id, pinned: !!tab.pinned });
            }
        });

        navUI = new NavUI({
            urlInputId: 'url-input',
            navBackBtnId: 'nav-back-btn',
            navForwardBtnId: 'nav-forward-btn',
            navReloadBtnId: 'nav-reload-btn',
            navGoBtnId: 'nav-go-btn'
        }, {
            onNavigate: async (url) => {
                if (!activeTabId) return;
                if (url !== APP_CONSTANTS.ABOUT_BLANK) setPlaceholderVisible(false);
                await window.electronAPI.showActiveView();
                await window.electronAPI.navigate({ tabId: activeTabId, url });
            }
        });

        modalsUI = new ModalsUI({
            renameOverlayId: 'rename-overlay',
            renameInputId: 'rename-input',
            renameSaveId: 'rename-save',
            renameCancelId: 'rename-cancel'
        }, {
            onHideActiveView: () => window.electronAPI.hideActiveView(),
            onShowActiveView: () => { if (activeTabId) window.electronAPI.showActiveView(); },
            getTab: (id) => tabs.find(t => t.id === id),
            onRenameSave: async (tabId, label) => {
                await window.electronAPI.renameTab({ tabId, label });
                tabsUI.renameLocalTab(tabId, label);
            }
        });

        bindButton('add-tab-btn', () => createNewTab());
        bindButton('new-tab-menu-btn', () => showProfileMenu());
        document.getElementById('add-tab-btn')?.addEventListener('contextmenu', event => {
            event.preventDefault();
            showProfileMenu();
        });
        bindButton('profile-chip', () => showProfileMenu(activeTabId || undefined));
        bindButton('mitmproxy-btn', () => openInternalPage('flowtap://capture', 'Capture traffic'));
        const showInspectorState = (state: { running: boolean; proxyAddress: string | null }) => {
            const inspectorBtn = document.getElementById('mitmproxy-btn');
            if (!inspectorBtn) return;
            inspectorBtn.classList.toggle('is-running', state.running);
            const inspector = state.running ? `The inspector is running, proxy at ${state.proxyAddress}.` : 'The inspector is stopped.';
            inspectorBtn.title = `Capture traffic: tabs, profiles and apps (${shortcut('Mod+Shift+K')}). ${inspector}`;
        };
        window.electronAPI.onInspectorState((_event, state) => showInspectorState(state));
        window.electronAPI.getInspectorInfo().then(showInspectorState).catch(err => Logger.error('Failed to read the inspector state', err));
        bindButton('scheduler-btn', () => openInternalPage('flowtap://scheduler', 'Scheduler'));

        const siteSettingsBtn = document.getElementById('site-settings-btn');
        bindButton('site-settings-btn', () => {
            if (!siteSettingsBtn) return;
            const rect = siteSettingsBtn.getBoundingClientRect();
            const activeTab = tabs.find(t => t.id === activeTabId);
            window.electronAPI.showSiteMenu({
                x: Math.round(rect.left),
                y: Math.round(rect.bottom + 10),
                isMuted: !!activeTab?.isMuted
            });
        });

        const settingsBtn = document.getElementById('settings-btn');
        bindButton('settings-btn', () => {
            if (!settingsBtn) return;
            const rect = settingsBtn.getBoundingClientRect();
            window.electronAPI.showMainMenu({ x: Math.round(rect.right), y: Math.round(rect.bottom + 10) });
        });

        bindStartScreen();
        subscribeToMainProcess();

        await refreshProfiles();
        tabs = await window.electronAPI.getTabs();
        tabsUI.setTabs(tabs, activeTabId);
        if (tabs.length > 0) {
            // The tab used last, which the main process has already reopened.
            const lastUsed = tabs.reduce((last, tab) => (tab.lastAccessedAt || 0) > (last.lastAccessedAt || 0) ? tab : last);
            await switchTab(lastUsed.id);
        }
    } catch (err) {
        Logger.error('Renderer init failed', err);
    }
}

init();
