import { Logger } from '../shared/logger';
import { APP_CONSTANTS } from '../shared/constants';
import { Tab } from '../shared/types';

const urlParams = new URLSearchParams(window.location.search);
const activeTabId = urlParams.get('tabId');
const isMuted = urlParams.get('isMuted') === 'true';

const siteMute = document.getElementById('site-mute') as HTMLDivElement;
const muteLabel = document.getElementById('mute-label') as HTMLSpanElement;
const siteClearData = document.getElementById('site-clear-data') as HTMLDivElement;
const siteHostname = document.getElementById('site-hostname') as HTMLSpanElement;

async function init() {
    if (!activeTabId) return;

    if (muteLabel) {
        muteLabel.textContent = isMuted ? 'Unmute site' : 'Mute site';
    }

    try {
        const tabs = await window.electronAPI.getTabs();
        const currentTab = tabs.find((t: Tab) => t.id === activeTabId);

        if (currentTab) {
            try {
                if (currentTab.url === APP_CONSTANTS.ABOUT_BLANK || currentTab.url.startsWith(APP_CONSTANTS.FLOWTAP_PROTOCOL)) {
                    siteHostname.textContent = APP_CONSTANTS.SYSTEM_PAGE_TITLE;
                    if (siteClearData) siteClearData.style.display = 'none';
                } else {
                    const url = new URL(currentTab.url);
                    siteHostname.textContent = url.hostname;
                }
            } catch {
                siteHostname.textContent = currentTab.label || APP_CONSTANTS.DEFAULT_TAB_TITLE;
            }
        }

        if (siteMute) {
            siteMute.onclick = async () => {
                await window.audioAPI.toggle(activeTabId);
                window.close();
            };
        }

        if (siteClearData) {
            siteClearData.onclick = async () => {
                // The confirmation is shown by the main window, so the menu can close right away.
                window.electronAPI.clearSiteData(activeTabId)
                    .catch(err => Logger.error('Clearing site data failed', err));
                window.close();
            };
        }
    } catch (err) {
        Logger.error('Site menu init failed', err);
    }
}

init();
