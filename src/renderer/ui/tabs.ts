import { Profile, Tab } from '../../shared/types';

export class TabsUI {
    tabList: HTMLElement;
    tabs: Tab[] = [];
    activeTabId: string | null = null;
    draggedTabId: string | null = null;
    profiles = new Map<string, Profile>();

    onSwitchTab: (tabId: string) => void;
    onRemoveTab: (tabId: string) => void;
    onReorderTabs: (tabIds: string[]) => void;
    onContextMenu: (tab: Tab, e: MouseEvent) => void;

    constructor(
        tabListId: string,
        callbacks: {
            onSwitchTab: (id: string) => void,
            onRemoveTab: (id: string) => void,
            onReorderTabs: (ids: string[]) => void,
            onContextMenu: (tab: Tab, e: MouseEvent) => void
        }
    ) {
        this.tabList = document.getElementById(tabListId) as HTMLElement;
        this.onSwitchTab = callbacks.onSwitchTab;
        this.onRemoveTab = callbacks.onRemoveTab;
        this.onReorderTabs = callbacks.onReorderTabs;
        this.onContextMenu = callbacks.onContextMenu;

        // Translate vertical wheel/trackpad scrolling into horizontal tab-strip scrolling.
        this.tabList.addEventListener('wheel', (e: WheelEvent) => {
            if (e.deltaY !== 0) {
                e.preventDefault();
                this.tabList.scrollLeft += e.deltaY;
            }
        }, { passive: false });
    }

    setProfiles(profiles: Profile[]) {
        this.profiles = new Map(profiles.map(p => [p.id, p]));
        this.render();
    }

    setTabs(tabs: Tab[], activeTabId: string | null) {
        this.tabs = tabs;
        this.activeTabId = activeTabId;
        this.render();
    }

    updateTabState(tabs: Tab[], activeTabId: string | null) {
        const existing = new Map(this.tabs.map(t => [t.id, t]));
        this.tabs = tabs.map((t: Tab) => {
            const prev = existing.get(t.id);
            return {
                ...t,
                // Keep runtime values set locally so a TABS_UPDATED broadcast
                // does not reset a rename or a freshly received favicon.
                label: prev?.label || t.label,
                isCustomLabel: prev?.isCustomLabel !== undefined ? prev.isCustomLabel : t.isCustomLabel,
                title: prev?.title || t.title,
                favicon: prev?.favicon || t.favicon
            };
        });
        this.activeTabId = activeTabId || this.activeTabId;
        this.render();
    }

    updateUrl(tabId: string, url: string) {
        const t = this.tabs.find(tb => tb.id === tabId);
        if (t) {
            t.url = url;
            this.render();
        }
    }

    updateTitle(tabId: string, title: string) {
        const t = this.tabs.find(tb => tb.id === tabId);
        if (t) {
            t.title = title;
            this.render();
        }
    }

    updateFavicon(tabId: string, favicon: string) {
        const t = this.tabs.find(tb => tb.id === tabId);
        if (t) {
            t.favicon = favicon;
            this.render();
        }
    }

    updateAudioState(tabId: string, playing: boolean | null, muted: boolean | null) {
        const t = this.tabs.find(tb => tb.id === tabId);
        if (t) {
            if (playing !== null) t.isPlaying = playing;
            if (muted !== null) t.isMuted = muted;
            this.render();
        }
    }

    renameLocalTab(tabId: string, label: string) {
        const t = this.tabs.find(tb => tb.id === tabId);
        if (t) {
            const isCustom = label.trim() !== '';
            t.label = isCustom ? label : undefined;
            t.isCustomLabel = isCustom;
        }
        this.render();
    }

    render() {
        this.tabList.innerHTML = '';

        // Pinned tabs go first
        const sortedTabs = [...this.tabs].sort((a, b) => {
            if (a.pinned && !b.pinned) return -1;
            if (!a.pinned && b.pinned) return 1;
            return 0;
        });

        sortedTabs.forEach(tab => {
            const isActive = tab.id === this.activeTabId;
            const isPinned = Boolean(tab.pinned);

            const tabElement = document.createElement('div');
            tabElement.className = `tab ${isActive ? 'active' : ''} ${isPinned ? 'pinned' : ''}`;
            tabElement.draggable = !isPinned;
            tabElement.dataset.tabId = tab.id;
            if (isPinned) tabElement.title = (tab.isCustomLabel && tab.label) ? tab.label : (tab.title || tab.label || 'Pinned tab');

            tabElement.onmousedown = (e) => {
                if (e.button === 0) {
                    this.onSwitchTab(tab.id);
                } else if (e.button === 1 && !isPinned) {
                    e.preventDefault();
                    this.onRemoveTab(tab.id);
                }
            };
            tabElement.oncontextmenu = (e) => {
                e.preventDefault();
                this.onContextMenu(tab, e);
            };

            tabElement.ondragstart = (e) => {
                if (isPinned) return;
                this.draggedTabId = tab.id;
                tabElement.style.opacity = '0.5';
                if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
            };
            tabElement.ondragover = (e) => {
                if (isPinned) return;
                e.preventDefault();
                tabElement.classList.add('drag-over');
            };
            tabElement.ondragleave = () => tabElement.classList.remove('drag-over');
            tabElement.ondrop = (e) => {
                e.preventDefault();
                tabElement.classList.remove('drag-over');
                if (!this.draggedTabId || this.draggedTabId === tab.id || isPinned) return;

                const fromIndex = this.tabs.findIndex(t => t.id === this.draggedTabId);
                const toIndex = this.tabs.findIndex(t => t.id === tab.id);
                if (fromIndex !== -1 && toIndex !== -1) {
                    const moved = this.tabs.splice(fromIndex, 1)[0];
                    this.tabs.splice(toIndex, 0, moved);
                    this.render();
                    this.onReorderTabs(this.tabs.map(t => t.id));
                }
            };
            tabElement.ondragend = () => {
                this.draggedTabId = null;
                tabElement.style.opacity = '1';
                tabElement.classList.remove('drag-over');
            };

            const favicon = document.createElement('div');
            favicon.className = 'tab-favicon';

            const profile = tab.profileId ? this.profiles.get(tab.profileId) : undefined;
            if (profile?.color) {
                tabElement.classList.add('has-profile');
                tabElement.style.setProperty('--profile-color', profile.color);
            }
            if (profile) {
                const name = (tab.isCustomLabel && tab.label) ? tab.label : (tab.title || tab.label || 'New Tab');
                tabElement.title = `${name}\nProfile: ${profile.name}`;
            }

            const iconUrl = tab.favicon || '';
            const isLocalHttpIcon = iconUrl.startsWith('http://127.0.0.1') || iconUrl.startsWith('http://localhost');

            if (iconUrl && !isLocalHttpIcon) {
                const img = document.createElement('img');
                img.src = iconUrl;
                img.loading = 'lazy';
                img.style.width = '14px';
                img.style.height = '14px';
                img.onerror = () => { favicon.textContent = '🌐'; };
                favicon.appendChild(img);
            } else {
                favicon.textContent = (tab.url?.includes('127.0.0.1') || tab.url?.includes('mitmproxy')) ? '🛠️' : '🌐';
            }

            const audioStatus = document.createElement('span');
            audioStatus.className = 'tab-audio';
            if (tab.isMuted) audioStatus.textContent = '🔇';
            else if (tab.isPlaying) audioStatus.textContent = '🔊';

            if (isPinned) {
                tabElement.append(favicon, audioStatus);
            } else {
                const title = document.createElement('span');
                title.className = 'tab-title';
                title.textContent = (tab.isCustomLabel && tab.label) ? tab.label : (tab.title || tab.label || 'New Tab');

                const closeBtn = document.createElement('button');
                closeBtn.className = 'tab-close';
                closeBtn.innerHTML = '&times;';
                closeBtn.title = 'Close';
                closeBtn.onmousedown = (e) => {
                    e.stopPropagation();
                    if (e.button === 0 || e.button === 1) {
                        this.onRemoveTab(tab.id);
                    }
                };

                tabElement.append(favicon, title, audioStatus, closeBtn);
            }

            this.tabList.appendChild(tabElement);
        });

        const activeEl = this.tabList.querySelector('.tab.active') as HTMLElement | null;
        if (activeEl) {
            activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
    }
}
