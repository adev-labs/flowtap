import { shortcut } from '../../src/renderer/components/shortcuts';

describe('shortcut', () => {
    it('writes ⌘ and macOS modifier order on macOS', () => {
        expect(shortcut('Mod+Shift+K', true)).toBe('⇧⌘K');
        expect(shortcut('Mod+Enter', true)).toBe('⌘↵');
        expect(shortcut('Mod+D', true)).toBe('⌘D');
    });

    it('writes Ctrl elsewhere', () => {
        expect(shortcut('Mod+Shift+K', false)).toBe('Ctrl+Shift+K');
        expect(shortcut('Mod+Enter', false)).toBe('Ctrl+Enter');
        expect(shortcut('Ctrl+Space', false)).toBe('Ctrl+Space');
    });
});
