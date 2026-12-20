import { h, mount } from './dom';
import { icon } from './icons';

// Drop-down lists drawn in the page, so they follow the app's theme and stay inside the window.

const GAP = 4;
const MARGIN = 8;
const MAX_HEIGHT = 320;

interface FloatingListOptions<T> {
    render: (item: T) => Node[];
    selected?: (item: T) => boolean;
    onPick: (item: T) => void;
    onClose?: () => void;
    /** Shown above the items, e.g. a search field. */
    header?: HTMLElement;
    empty?: string;
    className?: string;
}

/** A positioned list with a keyboard-movable highlight; its owner forwards keys to it. */
class FloatingList<T> {
    private readonly el: HTMLDivElement;
    private readonly list: HTMLDivElement;
    private items: T[] = [];
    private active = -1;
    private anchor: HTMLElement | null = null;
    private anchorRect = '';
    private frame = 0;
    private readonly onOutside = (event: Event) => {
        const target = event.target as Node;
        if (!this.el.contains(target) && !this.anchor?.contains(target)) this.close();
    };
    private readonly onBlur = () => this.close();
    /** Follows the anchor while it moves (scrolling, resizing panels) and closes once it is gone. */
    private readonly track = () => {
        const anchor = this.anchor;
        if (!this.isOpen || !anchor) return;
        const rect = anchor.getBoundingClientRect();
        if (!anchor.isConnected || rect.bottom < 0 || rect.top > window.innerHeight) {
            this.close();
            return;
        }
        const key = `${rect.left},${rect.top},${rect.width},${rect.height}`;
        if (key !== this.anchorRect) this.position();
        this.frame = requestAnimationFrame(this.track);
    };

    constructor(private readonly options: FloatingListOptions<T>) {
        this.list = h('div', { class: 'dropdown-list', role: 'listbox' });
        this.el = h('div', { class: ['dropdown', options.className] }, options.header || null, this.list);
        this.el.addEventListener('mousedown', event => {
            if (!(event.target as HTMLElement).closest('input')) event.preventDefault();
        });
    }

    get isOpen(): boolean {
        return this.el.isConnected;
    }

    open(anchor: HTMLElement, items: T[], activeIndex = 0): void {
        this.anchor = anchor;
        if (!this.isOpen) {
            document.body.appendChild(this.el);
            document.addEventListener('mousedown', this.onOutside, true);
            window.addEventListener('blur', this.onBlur);
            this.frame = requestAnimationFrame(this.track);
        }
        this.setItems(items, activeIndex);
    }

    setItems(items: T[], activeIndex = 0): void {
        this.items = items;
        this.active = items.length ? Math.max(0, Math.min(activeIndex, items.length - 1)) : -1;
        mount(this.list, ...(items.length
            ? items.map((item, index) => {
                const selected = this.options.selected?.(item) ?? false;
                return h('div', {
                    class: ['dropdown-item', index === this.active && 'active', selected && 'selected'],
                    role: 'option',
                    'aria-selected': String(selected),
                    onMousemove: () => this.highlight(index),
                    onClick: () => this.options.onPick(item)
                }, ...this.options.render(item), selected ? icon('check', 13) : null);
            })
            : [h('div', { class: 'dropdown-empty' }, this.options.empty || 'No matches')]));
        this.position();
        this.scrollToActive();
    }

    move(delta: number): void {
        if (!this.items.length) return;
        this.highlight((this.active + delta + this.items.length) % this.items.length);
        this.scrollToActive();
    }

    moveTo(index: number): void {
        if (index < 0 || index >= this.items.length) return;
        this.highlight(index);
        this.scrollToActive();
    }

    activeItem(): T | undefined {
        return this.items[this.active];
    }

    close(): void {
        if (!this.isOpen) return;
        this.el.remove();
        cancelAnimationFrame(this.frame);
        document.removeEventListener('mousedown', this.onOutside, true);
        window.removeEventListener('blur', this.onBlur);
        this.options.onClose?.();
    }

    private highlight(index: number): void {
        if (index === this.active) return;
        this.list.children[this.active]?.classList.remove('active');
        this.active = index;
        this.list.children[index]?.classList.add('active');
    }

    private scrollToActive(): void {
        (this.list.children[this.active] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
    }

    /** Below the anchor when it fits, otherwise above; never outside the window. */
    private position(): void {
        if (!this.anchor) return;
        const rect = this.anchor.getBoundingClientRect();
        this.anchorRect = `${rect.left},${rect.top},${rect.width},${rect.height}`;
        this.el.style.minWidth = `${rect.width}px`;
        this.el.style.maxHeight = '';
        const below = window.innerHeight - rect.bottom - GAP - MARGIN;
        const above = rect.top - GAP - MARGIN;
        const height = Math.min(this.el.scrollHeight, MAX_HEIGHT);
        const placeAbove = height > below && above > below;
        const room = Math.min(MAX_HEIGHT, placeAbove ? above : below);
        this.el.style.maxHeight = `${room}px`;
        const width = this.el.offsetWidth;
        this.el.style.left = `${Math.max(MARGIN, Math.min(rect.left, window.innerWidth - width - MARGIN))}px`;
        this.el.style.top = placeAbove ? `${rect.top - GAP - Math.min(height, room)}px` : `${rect.bottom + GAP}px`;
    }
}

// ── Select ──────────────────────────────────────────────────────────────────

export interface SelectOption<T extends string> {
    value: T;
    label: string;
    /** A second, dimmer line. */
    description?: string;
}

/** Lists longer than this get a search field. */
const SEARCHABLE_FROM = 12;

/** A themed replacement for <select>: click or arrow keys open it, typing jumps to an option. */
export function select<T extends string>(options: SelectOption<T>[], value: T, onChange: (value: T) => void, className?: string): HTMLButtonElement {
    let current = value;
    let typed = '';
    let typedAt = 0;
    const label = h('span', { class: 'select-label' });
    const button = h('button', {
        type: 'button',
        class: ['input', 'select', className],
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false'
    }, label, icon('chevronDown', 14));

    const search = options.length >= SEARCHABLE_FROM ? h('input', { class: 'dropdown-search', placeholder: 'Search…', spellcheck: false }) : undefined;
    const visible = () => {
        const query = search?.value.trim().toLowerCase() || '';
        return query ? options.filter(o => o.label.toLowerCase().includes(query) || o.value.toLowerCase().includes(query)) : options;
    };

    const list: FloatingList<SelectOption<T>> = new FloatingList({
        render: option => [h('span', { class: 'dropdown-text' }, h('span', null, option.label), option.description ? h('small', null, option.description) : null)],
        selected: option => option.value === current,
        onPick: option => choose(option.value),
        onClose: () => button.setAttribute('aria-expanded', 'false'),
        header: search,
        className: 'dropdown-select'
    });

    const sync = () => {
        const option = options.find(o => o.value === current);
        label.textContent = option?.label ?? '';
        button.value = current;
        button.title = option?.label ?? '';
    };

    const open = () => {
        if (search) search.value = '';
        list.open(button, options, options.findIndex(o => o.value === current));
        button.setAttribute('aria-expanded', 'true');
        search?.focus();
    };

    const choose = (next: T) => {
        list.close();
        button.focus();
        if (next === current) return;
        current = next;
        sync();
        onChange(next);
    };

    const onKey = (event: KeyboardEvent) => {
        if (!list.isOpen) {
            if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
                event.preventDefault();
                open();
            }
            return;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            list.move(event.key === 'ArrowDown' ? 1 : -1);
        } else if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            list.moveTo(event.key === 'Home' ? 0 : visible().length - 1);
        } else if (event.key === 'Enter' || (event.key === ' ' && !search)) {
            event.preventDefault();
            const option = list.activeItem();
            if (option) choose(option.value);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            list.close();
            button.focus();
        } else if (event.key === 'Tab') {
            list.close();
        } else if (!search && event.key.length === 1 && !event.metaKey && !event.ctrlKey) {
            typed = Date.now() - typedAt > 700 ? event.key.toLowerCase() : typed + event.key.toLowerCase();
            typedAt = Date.now();
            list.moveTo(options.findIndex(o => o.label.toLowerCase().startsWith(typed)));
        }
    };

    button.addEventListener('click', () => (list.isOpen ? list.close() : open()));
    button.addEventListener('keydown', onKey);
    search?.addEventListener('keydown', onKey);
    search?.addEventListener('input', () => list.setItems(visible()));
    sync();
    return button;
}

// ── Suggestions for text fields ─────────────────────────────────────────────

export interface Suggestion {
    label: string;
    /** Text that replaces the matched range; defaults to the label. */
    insert?: string;
    detail?: string;
    kind?: 'variable' | 'function' | 'value';
}

export interface SuggestionMatch {
    from: number;
    to: number;
    items: Suggestion[];
}

/** Returns what to offer for the text and caret position, or null for nothing. */
export type SuggestionProvider = (text: string, caret: number, explicit: boolean) => SuggestionMatch | null;

const KIND_MARK: Record<NonNullable<Suggestion['kind']>, string> = { variable: 'x', function: 'ƒ', value: '·' };

/**
 * Shows suggestions under an input or textarea while typing; ↑↓ move, Enter or Tab accept,
 * Ctrl+Space asks for them anywhere. Accepting fires an input event like typing would.
 */
export function attachSuggestions(field: HTMLInputElement | HTMLTextAreaElement, provider: SuggestionProvider, options: { openOnFocus?: boolean } = {}): void {
    let match: SuggestionMatch | null = null;
    const list = new FloatingList<Suggestion>({
        render: item => [
            h('span', { class: `dropdown-kind kind-${item.kind || 'value'}` }, KIND_MARK[item.kind || 'value']),
            h('span', { class: 'dropdown-text' }, h('span', { class: 'mono' }, item.label), item.detail ? h('small', null, item.detail) : null)
        ],
        onPick: item => accept(item),
        className: 'dropdown-suggest'
    });

    const refresh = (explicit = false) => {
        match = provider(field.value, field.selectionStart ?? field.value.length, explicit);
        if (match && match.items.length) list.open(field, match.items, 0);
        else list.close();
    };

    const accept = (item: Suggestion) => {
        if (!match) return;
        const insert = item.insert ?? item.label;
        field.value = field.value.slice(0, match.from) + insert + field.value.slice(match.to);
        const caret = match.from + insert.length;
        field.setSelectionRange(caret, caret);
        list.close();
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
    };

    field.setAttribute('autocomplete', 'off');
    field.addEventListener('input', event => {
        if (event.isTrusted) refresh();
    });
    field.addEventListener('focus', () => { if (options.openOnFocus) refresh(true); });
    field.addEventListener('click', () => { if (list.isOpen || options.openOnFocus) refresh(options.openOnFocus); });
    field.addEventListener('blur', () => list.close());
    (field as HTMLElement).addEventListener('keydown', event => {
        if (event.key === ' ' && event.ctrlKey) {
            event.preventDefault();
            refresh(true);
            return;
        }
        if (!list.isOpen) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            list.move(event.key === 'ArrowDown' ? 1 : -1);
        } else if (event.key === 'Enter' || event.key === 'Tab') {
            const item = list.activeItem();
            if (item) {
                event.preventDefault();
                accept(item);
            }
        } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            list.close();
        }
    });
}

/** Offers matching values for the whole field, e.g. time zones. */
export function valueSuggestions(values: readonly string[], limit = 50): SuggestionProvider {
    return text => {
        const query = text.trim().toLowerCase();
        const starts = values.filter(v => v.toLowerCase().startsWith(query));
        const contains = query ? values.filter(v => !v.toLowerCase().startsWith(query) && v.toLowerCase().includes(query)) : [];
        const items = [...starts, ...contains].slice(0, limit);
        if (items.length === 1 && items[0] === text) return null;
        return { from: 0, to: text.length, items: items.map(label => ({ label })) };
    };
}
