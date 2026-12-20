import { KeyValue } from '../../shared/scheduler';
import { h, mount } from './dom';
import { icon, IconName } from './icons';
import { attachSuggestions, SuggestionProvider } from './dropdown';

// ── Buttons and inputs ───────────────────────────────────────────────────────

export interface ButtonOptions {
    icon?: IconName;
    variant?: 'primary' | 'ghost' | 'danger' | 'default';
    small?: boolean;
    title?: string;
    disabled?: boolean;
    onClick?: (event: MouseEvent) => void;
}

export function button(label: string, options: ButtonOptions = {}): HTMLButtonElement {
    return h('button', {
        type: 'button',
        class: ['btn', `btn-${options.variant || 'default'}`, options.small && 'btn-small'],
        title: options.title,
        disabled: options.disabled,
        onClick: options.onClick
    }, options.icon ? icon(options.icon, options.small ? 14 : 15) : null, label ? h('span', null, label) : null);
}

export function iconButton(name: IconName, title: string, onClick: (event: MouseEvent) => void, variant: 'ghost' | 'danger' = 'ghost'): HTMLButtonElement {
    return h('button', { type: 'button', class: ['icon-btn', variant === 'danger' && 'icon-btn-danger'], title, 'aria-label': title, onClick }, icon(name, 15));
}

export interface InputOptions {
    value: string;
    placeholder?: string;
    mono?: boolean;
    type?: string;
    onInput?: (value: string) => void;
    onCommit?: (value: string) => void;
    class?: string;
    /** Offers completions while typing, e.g. {{variables}}. */
    suggest?: SuggestionProvider;
}

export function input(options: InputOptions): HTMLInputElement {
    const el = h('input', {
        type: options.type || 'text',
        class: ['input', options.mono && 'mono', options.class],
        placeholder: options.placeholder || '',
        spellcheck: false
    });
    el.value = options.value;
    if (options.onInput) el.addEventListener('input', () => options.onInput!(el.value));
    if (options.onCommit) el.addEventListener('change', () => options.onCommit!(el.value));
    if (options.suggest) attachSuggestions(el, options.suggest);
    return el;
}

/**
 * A file path with a Choose… button. A long path shows its end, the file name,
 * unless the field is being edited; the whole path is in the tooltip.
 */
export function filePicker(options: { value: string; placeholder: string; choose: () => Promise<string | null>; onChange: (path: string) => void; onChosen?: () => void }): HTMLElement {
    const el = input({ value: options.value, mono: true, placeholder: options.placeholder, onInput: path => { el.title = path; options.onChange(path); } });
    el.title = options.value;
    const showEnd = () => { if (document.activeElement !== el) el.scrollLeft = el.scrollWidth; };
    el.addEventListener('blur', showEnd);
    requestAnimationFrame(showEnd);
    return h('div', { class: 'file-pick' }, el, button('Choose…', {
        small: true,
        onClick: async () => {
            const chosen = await options.choose().catch(() => null);
            if (!chosen) return;
            el.value = chosen;
            el.title = chosen;
            showEnd();
            options.onChange(chosen);
            options.onChosen?.();
        }
    }));
}

export function numberInput(value: number, onInput: (value: number) => void, options: { min?: number; max?: number; step?: number } = {}): HTMLInputElement {
    const el = h('input', { type: 'number', class: 'input', min: options.min, max: options.max, step: options.step });
    el.value = String(value);
    el.addEventListener('input', () => {
        const parsed = Number(el.value);
        if (el.value !== '' && Number.isFinite(parsed)) onInput(parsed);
    });
    return el;
}

export function textarea(options: InputOptions & { rows?: number }): HTMLTextAreaElement {
    const el = h('textarea', { class: ['input', 'textarea', options.mono && 'mono'], rows: options.rows || 3, placeholder: options.placeholder || '', spellcheck: false });
    el.value = options.value;
    if (options.onInput) el.addEventListener('input', () => options.onInput!(el.value));
    if (options.suggest) attachSuggestions(el, options.suggest);
    return el;
}

export function checkbox(checked: boolean, onChange: (checked: boolean) => void, title?: string): HTMLInputElement {
    const el = h('input', { type: 'checkbox', class: 'checkbox', title });
    el.checked = checked;
    el.addEventListener('change', () => onChange(el.checked));
    return el;
}

/** A switch; a label pair such as ['On', 'Off'] names the current state instead of the setting. */
export function toggle(checked: boolean, onChange: (checked: boolean) => void, label?: string | [string, string]): HTMLLabelElement {
    const box = h('input', { type: 'checkbox' });
    box.checked = checked;
    const text = label ? h('span', { class: 'toggle-label' }) : null;
    const show = () => { if (text) text.textContent = typeof label === 'string' ? label : label![box.checked ? 0 : 1]; };
    box.addEventListener('change', () => { show(); onChange(box.checked); });
    show();
    return h('label', { class: 'toggle' }, box, h('span', { class: 'toggle-track' }), text);
}

export function segmented<T extends string>(options: { value: T; label: string; title?: string }[], value: T, onChange: (value: T) => void): HTMLDivElement {
    const root = h('div', { class: 'segmented', role: 'radiogroup' });
    const render = (current: T) => mount(root, ...options.map(option => h('button', {
        type: 'button',
        role: 'radio',
        'aria-checked': String(option.value === current),
        class: ['segment', option.value === current && 'active'],
        title: option.title,
        onClick: () => {
            if (option.value === current) return;
            render(option.value);
            onChange(option.value);
        }
    }, option.label)));
    render(value);
    return root;
}

export function field(label: string, control: Node, hint?: string | Node): HTMLDivElement {
    return h('div', { class: 'field' }, h('label', { class: 'field-label' }, label), control, hint ? h('div', { class: 'field-hint' }, hint) : null);
}

export function emptyState(iconName: IconName, title: string, text: string, action?: Node): HTMLDivElement {
    return h('div', { class: 'empty-state' }, icon(iconName, 28), h('strong', null, title), h('p', null, text), action || null);
}

// ── Key/value table ──────────────────────────────────────────────────────────

export interface KeyValueOptions {
    keyPlaceholder?: string;
    valuePlaceholder?: string;
    /** Adds a per-row "secret" switch that masks the value; used by environments. */
    secrets?: boolean;
    keySuggest?: SuggestionProvider;
    valueSuggest?: SuggestionProvider;
}

type Row = KeyValue & { secret?: boolean };

/** Editable rows with an always-present empty row at the end for adding. */
export function keyValueEditor<T extends Row>(items: T[], onChange: (items: T[]) => void, options: KeyValueOptions = {}): HTMLDivElement {
    const root = h('div', { class: 'kv-table' });
    let rows: Row[] = items.map(item => ({ ...item }));

    const emit = () => onChange(rows.filter(row => row.key.trim() || row.value.trim()).map(row => ({ ...row }) as T));

    const render = () => {
        const all: Row[] = [...rows, { key: '', value: '', enabled: true }];
        mount(root, ...all.map((row, index) => {
            const isNew = index === rows.length;
            const secret = row.secret === true;
            const keyEl = input({ value: row.key, placeholder: options.keyPlaceholder || 'Key', mono: true, suggest: options.keySuggest });
            const valueEl = input({ value: row.value, placeholder: options.valuePlaceholder || 'Value', mono: true, type: secret ? 'password' : 'text', suggest: options.valueSuggest });
            const update = () => {
                if (isNew) {
                    if (!keyEl.value && !valueEl.value) return;
                    rows.push({ key: keyEl.value, value: valueEl.value, enabled: true, ...(options.secrets ? { secret: false } : {}) });
                    emit();
                    render();
                    const focusTarget = root.querySelectorAll<HTMLInputElement>('.kv-row')[index]?.querySelectorAll('input.input')[document.activeElement === valueEl ? 1 : 0] as HTMLInputElement | undefined;
                    focusTarget?.focus();
                    focusTarget?.setSelectionRange(focusTarget.value.length, focusTarget.value.length);
                    return;
                }
                rows[index] = { ...rows[index], key: keyEl.value, value: valueEl.value };
                emit();
            };
            keyEl.addEventListener('input', update);
            valueEl.addEventListener('input', update);
            return h('div', { class: ['kv-row', isNew && 'kv-row-new', !row.enabled && 'kv-row-disabled'] },
                isNew ? h('span', { class: 'kv-check-placeholder' }) : checkbox(row.enabled, checked => {
                    rows[index] = { ...rows[index], enabled: checked };
                    emit();
                    render();
                }, 'Enabled'),
                keyEl,
                valueEl,
                options.secrets
                    ? (isNew ? h('span', { class: 'kv-action-placeholder' }) : iconButton(secret ? 'lock' : 'eye', secret ? 'Secret: masked in logs and reports' : 'Mark as secret', () => {
                        rows[index] = { ...rows[index], secret: !secret };
                        emit();
                        render();
                    }))
                    : null,
                isNew ? h('span', { class: 'kv-action-placeholder' }) : iconButton('x', 'Remove', () => {
                    rows = rows.filter((_, i) => i !== index);
                    emit();
                    render();
                })
            );
        }));
    };
    render();
    return root;
}

/** A list of strings, one input per item, with an empty row for adding. */
export function listEditor(items: string[], onChange: (items: string[]) => void, placeholder: string): HTMLDivElement {
    const root = h('div', { class: 'list-editor' });
    let values = [...items];
    const render = () => mount(root, ...[...values, ''].map((value, index) => {
        const isNew = index === values.length;
        const el = input({ value, placeholder, mono: true });
        el.addEventListener('input', () => {
            if (isNew) {
                if (!el.value) return;
                values.push(el.value);
                onChange([...values]);
                render();
                const inputs = root.querySelectorAll<HTMLInputElement>('input');
                inputs[index]?.focus();
                return;
            }
            values[index] = el.value;
            onChange(values.filter(v => v.trim()));
        });
        return h('div', { class: 'list-row' }, el, isNew ? h('span', { class: 'kv-action-placeholder' }) : iconButton('x', 'Remove', () => {
            values = values.filter((_, i) => i !== index);
            onChange([...values]);
            render();
        }));
    }));
    render();
    return root;
}

// ── Tabs ─────────────────────────────────────────────────────────────────────

export interface TabSpec {
    id: string;
    label: string;
    badge?: string | number;
    render: () => Node;
}

export function tabs(specs: TabSpec[], active: string, onChange?: (id: string) => void): HTMLDivElement {
    const bar = h('div', { class: 'tabs-bar', role: 'tablist' });
    const body = h('div', { class: 'tabs-body' });
    const root = h('div', { class: 'tabs' }, bar, body);
    const show = (id: string) => {
        const current = specs.find(s => s.id === id) || specs[0];
        mount(bar, ...specs.map(spec => h('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': String(spec.id === current.id),
            class: ['tab-btn', spec.id === current.id && 'active'],
            onClick: () => {
                show(spec.id);
                onChange?.(spec.id);
            }
        }, spec.label, spec.badge !== undefined && spec.badge !== '' && spec.badge !== 0 ? h('span', { class: 'tab-badge' }, String(spec.badge)) : null)));
        mount(body, current.render());
    };
    show(active);
    return root;
}

// ── Overlays ─────────────────────────────────────────────────────────────────

interface ModalOptions {
    title: string;
    body: Node;
    actions?: { label: string; variant?: ButtonOptions['variant']; onClick: () => boolean | void | Promise<boolean | void> }[];
    wide?: boolean;
    onClose?: () => void;
}

export function openModal(options: ModalOptions): () => void {
    const previousFocus = document.activeElement as HTMLElement | null;
    const close = () => {
        overlay.remove();
        document.removeEventListener('keydown', onKey, true);
        options.onClose?.();
        previousFocus?.focus?.();
    };
    const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
            event.stopPropagation();
            close();
        }
    };
    const actions = (options.actions || []).map(action => button(action.label, {
        variant: action.variant,
        onClick: async () => {
            const result = await action.onClick();
            if (result !== false) close();
        }
    }));
    const dialog = h('div', { class: ['modal', options.wide && 'modal-wide'], role: 'dialog', 'aria-modal': 'true', 'aria-label': options.title },
        h('header', { class: 'modal-header' }, h('h2', null, options.title), iconButton('x', 'Close', close)),
        h('div', { class: 'modal-body' }, options.body),
        actions.length ? h('footer', { class: 'modal-footer' }, ...actions) : null
    );
    const overlay = h('div', { class: 'modal-overlay', onMousedown: (event: Event) => { if (event.target === overlay) close(); } }, dialog);
    document.body.appendChild(overlay);
    document.addEventListener('keydown', onKey, true);
    requestAnimationFrame(() => (dialog.querySelector('input, textarea, select, button.btn-primary') as HTMLElement | null)?.focus());
    return close;
}

export function promptDialog(title: string, value = '', options: { label?: string; confirm?: string; multiline?: boolean; placeholder?: string } = {}): Promise<string | null> {
    return new Promise(resolve => {
        let result: string | null = null;
        const control = options.multiline
            ? textarea({ value, rows: 8, mono: true, placeholder: options.placeholder })
            : input({ value, placeholder: options.placeholder });
        const close = openModal({
            title,
            wide: options.multiline,
            body: options.label ? field(options.label, control) : control,
            actions: [
                { label: 'Cancel', onClick: () => undefined },
                { label: options.confirm || 'Save', variant: 'primary', onClick: () => { result = control.value; } }
            ],
            onClose: () => resolve(result)
        });
        if (!options.multiline) {
            control.addEventListener('keydown', event => {
                if ((event as KeyboardEvent).key === 'Enter') {
                    result = control.value;
                    close();
                }
            });
        }
        requestAnimationFrame(() => {
            control.focus();
            if (control instanceof HTMLInputElement) control.select();
        });
    });
}

export function confirmDialog(message: string | Node, options: { title?: string; confirm?: string; danger?: boolean } = {}): Promise<boolean> {
    return new Promise(resolve => {
        let confirmed = false;
        openModal({
            title: options.title || 'Are you sure?',
            body: typeof message === 'string' ? h('p', { class: 'modal-text' }, message) : h('div', { class: 'modal-text' }, message),
            actions: [
                { label: 'Cancel', onClick: () => undefined },
                { label: options.confirm || 'Confirm', variant: options.danger ? 'danger' : 'primary', onClick: () => { confirmed = true; } }
            ],
            onClose: () => resolve(confirmed)
        });
    });
}

export function toast(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
    let host = document.querySelector('.toast-host');
    if (!host) {
        host = h('div', { class: 'toast-host', 'aria-live': 'polite' });
        document.body.appendChild(host);
    }
    const el = h('div', { class: ['toast', `toast-${kind}`] }, icon(kind === 'error' ? 'alert' : kind === 'success' ? 'check' : 'zap', 15), h('span', null, message));
    host.appendChild(el);
    setTimeout(() => {
        el.classList.add('leaving');
        setTimeout(() => el.remove(), 200);
    }, kind === 'error' ? 6000 : 3000);
}

export function reportError(err: unknown): void {
    const message = err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err);
    toast(message, 'error');
}

export type MenuItem = { label: string; icon?: IconName; danger?: boolean; disabled?: boolean; shortcut?: string; onClick: () => void } | { heading: string } | 'separator';

export function contextMenu(anchor: { x: number; y: number } | HTMLElement, items: MenuItem[]): void {
    document.querySelector('.context-menu')?.remove();
    const menu = h('div', { class: 'context-menu', role: 'menu' }, ...items.map(item => item === 'separator'
        ? h('div', { class: 'menu-separator' })
        : 'heading' in item ? h('div', { class: 'menu-heading' }, item.heading)
        : h('button', {
            type: 'button',
            role: 'menuitem',
            class: ['menu-item', item.danger && 'danger'],
            disabled: item.disabled,
            onClick: () => {
                close();
                item.onClick();
            }
        }, item.icon ? icon(item.icon, 14) : h('span', { class: 'menu-icon-placeholder' }), h('span', null, item.label), item.shortcut ? h('kbd', null, item.shortcut) : null)
    ));
    document.body.appendChild(menu);

    const point = anchor instanceof HTMLElement
        ? (() => { const r = anchor.getBoundingClientRect(); return { x: r.left, y: r.bottom + 4 }; })()
        : anchor;
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(point.x, window.innerWidth - rect.width - 8)}px`;
    menu.style.top = `${Math.min(point.y, window.innerHeight - rect.height - 8)}px`;

    const onDown = (event: Event) => { if (!menu.contains(event.target as Node)) close(); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    function close() {
        menu.remove();
        document.removeEventListener('mousedown', onDown, true);
        document.removeEventListener('keydown', onKey, true);
        window.removeEventListener('blur', close);
    }
    setTimeout(() => {
        document.addEventListener('mousedown', onDown, true);
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('blur', close);
    });
}

export interface ResizableOptions {
    axis: 'x' | 'y';
    invert?: boolean;
    min: number;
    max: number;
    storageKey: string;
    /** Dragging well past the minimum collapses the panel; dragging back out restores it. */
    collapse?: { isCollapsed: () => boolean; setCollapsed: (collapsed: boolean) => void };
}

/** How far past the minimum size a drag has to go to collapse a collapsible panel. */
const COLLAPSE_THRESHOLD = 60;

/** Makes a panel resizable by dragging a handle; the size is remembered per key. */
export function resizable(panel: HTMLElement, handle: HTMLElement, options: ResizableOptions): void {
    const saved = Number(localStorage.getItem(options.storageKey));
    const apply = (size: number) => {
        const clamped = Math.max(options.min, Math.min(options.max, size));
        panel.style[options.axis === 'x' ? 'width' : 'height'] = `${clamped}px`;
        return clamped;
    };
    if (saved) apply(saved);
    handle.addEventListener('mousedown', event => {
        event.preventDefault();
        const start = options.axis === 'x' ? event.clientX : event.clientY;
        const collapsed = options.collapse?.isCollapsed() ?? false;
        const initial = collapsed ? 0 : options.axis === 'x' ? panel.offsetWidth : panel.offsetHeight;
        document.body.classList.add(options.axis === 'x' ? 'resizing-x' : 'resizing-y');
        const onMove = (e: MouseEvent) => {
            const delta = (options.axis === 'x' ? e.clientX : e.clientY) - start;
            const wanted = initial + (options.invert ? -delta : delta);
            if (options.collapse) {
                const shouldCollapse = wanted < options.min - COLLAPSE_THRESHOLD;
                if (shouldCollapse !== options.collapse.isCollapsed()) options.collapse.setCollapsed(shouldCollapse);
                if (shouldCollapse) return;
            }
            localStorage.setItem(options.storageKey, String(apply(wanted)));
            window.dispatchEvent(new Event('resize'));
        };
        const onUp = () => {
            document.body.classList.remove('resizing-x', 'resizing-y');
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
    });
    handle.addEventListener('dblclick', () => {
        if (options.collapse) options.collapse.setCollapsed(!options.collapse.isCollapsed());
    });
}
