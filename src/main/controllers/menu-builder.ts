import { Menu, MenuItemConstructorOptions, nativeImage, NativeImage } from 'electron';
import SessionManager from '../managers/session-manager';
import { IpcChannels } from '../../shared/channels';
import { ProfileMenuAction } from '../../shared/types';
import { TRAFFIC_PAGE, sourceKeys, trafficPageUrl } from '../../shared/traffic';
import { DEFAULT_PROFILE_ID, hasOwnSession } from '../managers/profile-manager';

/** A round swatch of a profile's colour for a native menu item; a hollow ring for no colour. */
function colorDot(color: string | undefined): NativeImage {
    const size = 24; // 12 pt at scale factor 2
    const pixels = Buffer.alloc(size * size * 4);
    const [r, g, b] = color && /^#[0-9a-f]{6}$/i.test(color)
        ? [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16))
        : [140, 140, 150];
    const center = (size - 1) / 2;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const distance = Math.hypot(x - center, y - center);
            const inside = color ? distance <= 8 : distance <= 8 && distance >= 6;
            if (!inside) continue;
            const at = (y * size + x) * 4;
            // BGRA, the order createFromBitmap expects.
            pixels[at] = b; pixels[at + 1] = g; pixels[at + 2] = r; pixels[at + 3] = 255;
        }
    }
    return nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 2 });
}

export default class MenuBuilder {
    private sessionManager: SessionManager;

    constructor(sessionManager: SessionManager) {
        this.sessionManager = sessionManager;
    }

    showTabContextMenu(tabId: string, pinned: boolean) {
        const sm = this.sessionManager;
        const menu = Menu.buildFromTemplate([
            { label: pinned ? 'Unpin Tab' : 'Pin Tab', click: () => sm.pinTab(tabId, !pinned) },
            { label: 'Reload', click: () => sm.navReload(tabId) },
            { label: 'Duplicate Tab', click: () => sm.duplicateTab(tabId) },
            {
                label: 'Rename Tab',
                click: () => sm.mainWindow?.webContents.send(IpcChannels.TAB_RENAME_REQUEST, { tabId })
            },
            { type: 'separator' },
            { label: 'Close Other Tabs', click: () => sm.removeOtherTabs(tabId) },
            { label: 'Close Tabs to the Right', click: () => sm.removeTabsToRight(tabId) },
            { label: 'Close Tabs to the Left', click: () => sm.removeTabsToLeft(tabId) },
            { label: 'Close Tab', click: () => sm.removeTab(tabId) }
        ]);
        menu.popup();
    }

    /**
     * The menu of the profile chip and of the arrow next to "+": which profile a tab uses, whether
     * the inspector sees it, a new tab in any profile, and the way to the Profiles page.
     */
    showProfileMenu(tabId?: string) {
        const sm = this.sessionManager;
        const send = (action: ProfileMenuAction) => sm.mainWindow?.webContents.send(IpcChannels.PROFILE_MENU_ACTION, action);
        const profiles = sm.profileManager.getProfiles();
        const tab = tabId ? sm.tabManager.findTab(tabId) : undefined;
        const items: MenuItemConstructorOptions[] = [];
        if (tab) {
            const profile = sm.profileManager.getProfileById(tab.profileId || DEFAULT_PROFILE_ID);
            const own = hasOwnSession(tab);
            const inspected = sm.tabProfile(tab).intercept === true;
            items.push({ label: `This tab uses the profile “${profile.name}”`, enabled: false });
            items.push({
                // Tabs of a profile share one session, so the inspector takes all of them or none.
                label: own ? 'Inspect this tab’s traffic' : `Inspect the traffic of all “${profile.name}” tabs`,
                sublabel: !own && profile.proxy && !inspected ? 'Replaces the profile’s upstream proxy' : undefined,
                type: 'checkbox',
                checked: inspected,
                click: () => void sm.setTabInspected(tab.id, !inspected)
            });
            if (inspected) {
                const key = own ? sourceKeys.tab(tab.id) : sourceKeys.profile(profile.name);
                items.push({
                    label: own ? 'Show this tab’s traffic' : `Show the traffic of “${profile.name}”`,
                    click: () => sm.openPageAt(TRAFFIC_PAGE, trafficPageUrl(key), 'Traffic')
                });
            }
            items.push({ type: 'separator' });
        }
        items.push({ label: 'New tab in profile', enabled: false });
        for (const profile of profiles) {
            items.push({ label: profile.name, icon: colorDot(profile.color), click: () => send({ action: 'newTab', profileId: profile.id }) });
        }
        items.push({ type: 'separator' }, { label: 'Manage profiles…', click: () => send({ action: 'manage' }) });
        Menu.buildFromTemplate(items).popup();
    }
}
