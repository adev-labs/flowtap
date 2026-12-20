import * as crypto from 'crypto';
import SecureStore from '../utils/secure-store';
import { Tab } from '../../shared/types';
import { APP_CONSTANTS } from '../../shared/constants';

const MAX_CLOSED_TABS = 10;

interface NewTabOptions {
    label?: string;
    isCustomLabel?: boolean;
    url?: string;
    profileId?: string;
    partition?: string;
}

class TabManager {
    private store: SecureStore<{ tabs: Tab[] }>;
    private tabs: Tab[];
    private closedTabs: Tab[] = [];

    constructor() {
        this.store = new SecureStore<{ tabs: Tab[] }>('tabs.json');
        this.tabs = this.normalize(this.store.get('tabs') || []);
    }

    private normalize(tabs: Partial<Tab>[]): Tab[] {
        return tabs.map(t => ({
            id: t.id || crypto.randomUUID(),
            label: t.label || APP_CONSTANTS.DEFAULT_TAB_TITLE,
            isCustomLabel: Boolean(t.isCustomLabel),
            url: t.url || APP_CONSTANTS.ABOUT_BLANK,
            profileId: t.profileId || 'default',
            pinned: Boolean(t.pinned),
            partition: t.partition || undefined,
            favicon: t.favicon || undefined,
            inspect: t.inspect || undefined,
            lastAccessedAt: t.lastAccessedAt || Date.now()
        }));
    }

    private persist() {
        this.store.set('tabs', this.tabs);
    }

    getTabs(): Tab[] {
        return this.tabs;
    }

    findTab(id: string): Tab | undefined {
        return this.tabs.find(t => t.id === id);
    }

    createTab({
        label = APP_CONSTANTS.DEFAULT_TAB_TITLE,
        isCustomLabel,
        url = APP_CONSTANTS.ABOUT_BLANK,
        profileId = 'default',
        partition
    }: NewTabOptions = {}): Tab {
        const tab: Tab = {
            id: crypto.randomUUID(),
            label,
            url,
            profileId,
            partition,
            pinned: false,
            isCustomLabel: isCustomLabel ?? (!!label && label !== APP_CONSTANTS.DEFAULT_TAB_TITLE),
            lastAccessedAt: Date.now()
        };
        this.tabs.push(tab);
        this.persist();
        return tab;
    }

    reorderTabs(order: string[]): Tab[] {
        const byId = new Map(this.tabs.map(t => [t.id, t]));
        const next: Tab[] = [];
        for (const id of order) {
            const t = byId.get(id);
            if (t) {
                next.push(t);
                byId.delete(id);
            }
        }
        byId.forEach(t => next.push(t));
        this.tabs = next;
        this.persist();
        return this.tabs;
    }

    removeTab(id: string): void {
        const tab = this.findTab(id);
        if (tab) {
            this.closedTabs.push({ ...tab });
            if (this.closedTabs.length > MAX_CLOSED_TABS) this.closedTabs.shift();
        }
        this.tabs = this.tabs.filter(t => t.id !== id);
        this.persist();
    }

    popClosedTab(): Tab | undefined {
        const tab = this.closedTabs.pop();
        if (tab) {
            tab.id = crypto.randomUUID();
            this.tabs.push(tab);
            this.persist();
        }
        return tab;
    }

    updateTab(id: string, data: Partial<Tab>): Tab | undefined {
        const t = this.findTab(id);
        if (t) {
            Object.assign(t, data);
            this.persist();
        }
        return t;
    }

    renameTab(id: string, label: string): Tab | undefined {
        const isCustom = label.trim() !== '';
        return this.updateTab(id, {
            label: isCustom ? label : APP_CONSTANTS.DEFAULT_TAB_TITLE,
            isCustomLabel: isCustom
        });
    }

    setPinned(id: string, pinned: boolean): Tab | undefined {
        return this.updateTab(id, { pinned });
    }

    duplicate(id: string, overrides: Partial<Tab> = {}): Tab | null {
        const t = this.findTab(id);
        if (!t) return null;

        const newTab = this.normalize([{
            ...t,
            id: undefined,
            pinned: false,
            label: overrides.label || t.label,
            url: overrides.url || t.url
        }])[0];

        this.tabs.splice(this.tabs.indexOf(t) + 1, 0, newTab);
        this.persist();
        return newTab;
    }
}

export default TabManager;
