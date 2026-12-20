import { Tab } from '../../shared/types';

export class ModalsUI {
    renameOverlay: HTMLElement;
    renameInput: HTMLInputElement;
    renameSave: HTMLButtonElement;
    renameCancel: HTMLButtonElement;

    renameTargetId: string | null = null;

    onHideActiveView: () => void;
    onShowActiveView: () => void;
    onRenameSave: (tabId: string, label: string) => Promise<void>;
    getTab: (tabId: string) => Tab | undefined;

    constructor(
        elements: {
            renameOverlayId: string,
            renameInputId: string,
            renameSaveId: string,
            renameCancelId: string
        },
        callbacks: {
            onHideActiveView: () => void,
            onShowActiveView: () => void,
            onRenameSave: (tabId: string, label: string) => Promise<void>,
            getTab: (tabId: string) => Tab | undefined
        }
    ) {
        this.renameOverlay = document.getElementById(elements.renameOverlayId) as HTMLElement;
        this.renameInput = document.getElementById(elements.renameInputId) as HTMLInputElement;
        this.renameSave = document.getElementById(elements.renameSaveId) as HTMLButtonElement;
        this.renameCancel = document.getElementById(elements.renameCancelId) as HTMLButtonElement;

        this.onHideActiveView = callbacks.onHideActiveView;
        this.onShowActiveView = callbacks.onShowActiveView;
        this.onRenameSave = callbacks.onRenameSave;
        this.getTab = callbacks.getTab;

        this.initListeners();
    }

    private initListeners() {
        this.renameSave.addEventListener('click', async () => {
            if (!this.renameTargetId) return;
            const label = this.renameInput.value.trim();
            if (!label) return;

            await this.onRenameSave(this.renameTargetId, label);
            this.closeRenameModal();
        });

        this.renameCancel.addEventListener('click', () => {
            this.closeRenameModal();
        });

        this.renameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                this.renameSave.click();
            }
            if (e.key === 'Escape') {
                this.closeRenameModal();
            }
        });
    }

    openRenameModal(tabId: string) {
        this.renameTargetId = tabId;
        const tab = this.getTab(tabId);
        this.renameInput.value = (tab?.isCustomLabel && tab?.label) ? tab.label : (tab?.title || tab?.label || '');
        this.renameOverlay.style.display = 'flex';
        // The web page is hidden behind the overlay first; the input takes focus once it is shown.
        this.onHideActiveView();
        requestAnimationFrame(() => {
            this.renameInput.focus();
            this.renameInput.select();
        });
    }

    closeRenameModal() {
        this.renameOverlay.style.display = 'none';
        this.renameTargetId = null;
        this.onShowActiveView();
    }
}
