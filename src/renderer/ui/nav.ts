import { APP_CONSTANTS } from '../../shared/constants';
import { icon } from '../components/icons';

export class NavUI {
    urlInput: HTMLInputElement;
    private navBackBtn: HTMLButtonElement;
    private navForwardBtn: HTMLButtonElement;
    private navReloadBtn: HTMLButtonElement;
    private navGoBtn: HTMLButtonElement;
    private isLoading = false;
    private onNavigate: (url: string) => void;

    constructor(
        elements: {
            urlInputId: string;
            navBackBtnId: string;
            navForwardBtnId: string;
            navReloadBtnId: string;
            navGoBtnId: string;
        },
        callbacks: { onNavigate: (url: string) => void }
    ) {
        this.urlInput = document.getElementById(elements.urlInputId) as HTMLInputElement;
        this.navBackBtn = document.getElementById(elements.navBackBtnId) as HTMLButtonElement;
        this.navForwardBtn = document.getElementById(elements.navForwardBtnId) as HTMLButtonElement;
        this.navReloadBtn = document.getElementById(elements.navReloadBtnId) as HTMLButtonElement;
        this.navGoBtn = document.getElementById(elements.navGoBtnId) as HTMLButtonElement;
        this.onNavigate = callbacks.onNavigate;
        this.navBackBtn.replaceChildren(icon('arrowLeft', 18));
        this.navForwardBtn.replaceChildren(icon('arrowRight', 18));
        this.navReloadBtn.replaceChildren(icon('reload', 17));

        this.initListeners();
        this.updateGoBtnState();
    }

    setLoadingState(isLoading: boolean) {
        this.isLoading = isLoading;
        this.navReloadBtn.replaceChildren(isLoading ? icon('x', 17) : icon('reload', 17));
        this.navReloadBtn.title = isLoading ? 'Stop' : 'Reload';
        this.navReloadBtn.classList.toggle('is-loading', isLoading);
    }

    updateGoBtnState() {
        this.navGoBtn.classList.toggle('active', this.urlInput.value.trim() !== '');
    }

    private initListeners() {
        this.urlInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') this.navigate(this.urlInput.value);
        });
        this.urlInput.addEventListener('input', () => this.updateGoBtnState());
        this.navGoBtn.addEventListener('click', () => this.navigate(this.urlInput.value));

        this.navBackBtn.addEventListener('click', () => {
            const id = this.getActiveTabId();
            if (id) window.navAPI.back(id);
        });
        this.navForwardBtn.addEventListener('click', () => {
            const id = this.getActiveTabId();
            if (id) window.navAPI.forward(id);
        });
        this.navReloadBtn.addEventListener('click', () => {
            const id = this.getActiveTabId();
            if (!id) return;
            if (this.isLoading) {
                window.navAPI.stop(id);
            } else {
                window.navAPI.reload(id);
            }
        });
    }

    private async navigate(raw: string) {
        const val = raw.trim();
        if (!val) return;

        const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(val) || val.startsWith('about:');
        // Local servers, as in localhost:3000 or 192.168.1.20:8080, are what is often being tested.
        const local = /^(localhost|127\.\d+\.\d+\.\d+|\[[0-9a-f:]+\]|(\d{1,3}\.){3}\d{1,3})(:\d+)?(\/|$)/i.test(val);
        const looksLikeUrl = hasScheme || local
            || (!val.includes(' ') && (val.includes('.') || /^[\w-]+:\d+(\/|$)/.test(val)))
            || val.startsWith(APP_CONSTANTS.FLOWTAP_PROTOCOL);

        if (!looksLikeUrl) {
            const { searchEngine } = await window.settingsAPI.get();
            this.onNavigate(String(searchEngine) + encodeURIComponent(val));
            return;
        }
        this.onNavigate(hasScheme ? val : `${local ? 'http' : 'https'}://${val}`);
    }

    private getActiveTabId(): string | null {
        return window.__activeTabId || null;
    }
}
