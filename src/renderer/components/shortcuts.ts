// Keyboard shortcuts as the user's system writes them.

/** macOS, where shortcuts use ⌘ where other systems use Ctrl. */
export const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent);

const MAC_SYMBOLS: Record<string, string> = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Mod: '⌘', Enter: '↵' };
/** The order macOS lists modifiers in. */
const MAC_ORDER = ['Ctrl', 'Alt', 'Shift', 'Mod'];

/**
 * A shortcut written as "Mod+Shift+K", shown the way this system does: ⇧⌘K on macOS,
 * Ctrl+Shift+K elsewhere. Mod is ⌘ on macOS and Ctrl elsewhere; Ctrl is Ctrl everywhere.
 */
export function shortcut(keys: string, mac = IS_MAC): string {
    const parts = keys.split('+');
    if (!mac) return parts.map(part => part === 'Mod' ? 'Ctrl' : part).join('+');
    const modifiers = parts.filter(part => MAC_ORDER.includes(part)).sort((a, b) => MAC_ORDER.indexOf(a) - MAC_ORDER.indexOf(b));
    const rest = parts.filter(part => !MAC_ORDER.includes(part));
    return [...modifiers, ...rest].map(part => MAC_SYMBOLS[part] || part).join('');
}
