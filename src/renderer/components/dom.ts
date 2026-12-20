// Minimal element builder. Text is always set through text nodes, never parsed as HTML.

type Child = Node | string | number | null | undefined | false;
type Handler = (event: Event) => void;

export interface Props {
    class?: string | (string | false | null | undefined)[];
    style?: Partial<CSSStyleDeclaration> | Record<string, string>;
    dataset?: Record<string, string>;
    title?: string;
    [attribute: string]: unknown;
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    if (props) {
        for (const [key, value] of Object.entries(props)) {
            if (value === undefined || value === null || value === false) continue;
            if (key === 'class') {
                el.className = Array.isArray(value) ? value.filter(Boolean).join(' ') : String(value);
            } else if (key === 'style') {
                for (const [name, rule] of Object.entries(value as Record<string, string>)) {
                    if (name.includes('-')) el.style.setProperty(name, rule);
                    else (el.style as unknown as Record<string, string>)[name] = rule;
                }
            } else if (key === 'dataset') {
                Object.assign(el.dataset, value);
            } else if (key.startsWith('on') && typeof value === 'function') {
                el.addEventListener(key.slice(2).toLowerCase(), value as Handler);
            } else if (key in el && typeof value !== 'string') {
                (el as unknown as Record<string, unknown>)[key] = value;
            } else if (value === true) {
                el.setAttribute(key, '');
            } else {
                el.setAttribute(key, String(value));
            }
        }
    }
    append(el, children);
    return el;
}

function append(parent: Node, children: Child[]): void {
    for (const child of children) {
        if (child === null || child === undefined || child === false) continue;
        parent.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
    }
}

export function mount(el: Element, ...children: Child[]): void {
    el.replaceChildren();
    append(el, children);
}

/** Runs fn at most once per animation frame, with the latest arguments. */
export function rafThrottle<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
    let frame = 0;
    let latest: A;
    return (...args: A) => {
        latest = args;
        if (frame) return;
        frame = requestAnimationFrame(() => {
            frame = 0;
            fn(...latest);
        });
    };
}

export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): ((...args: A) => void) & { flush(): void } {
    let timer: number | undefined;
    let latest: A | null = null;
    const debounced = (...args: A) => {
        latest = args;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
            const args2 = latest;
            latest = null;
            if (args2) fn(...args2);
        }, ms);
    };
    debounced.flush = () => {
        window.clearTimeout(timer);
        if (latest) {
            const args2 = latest;
            latest = null;
            fn(...args2);
        }
    };
    return debounced;
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatTime(timestamp: number): string {
    return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function relativeTime(timestamp: number): string {
    const seconds = Math.round((Date.now() - timestamp) / 1000);
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
    return new Date(timestamp).toLocaleDateString();
}
