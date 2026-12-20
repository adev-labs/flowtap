import { autocompletion, Completion, CompletionContext, CompletionResult, snippet, snippetCompletion } from '@codemirror/autocomplete';
import { indentWithTab } from '@codemirror/commands';
import { javascript } from '@codemirror/lang-javascript';
import { json, jsonParseLinter } from '@codemirror/lang-json';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { linter, lintGutter } from '@codemirror/lint';
import { EditorState, Extension } from '@codemirror/state';
import { EditorView, keymap, placeholder as placeholderExtension } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { basicSetup } from 'codemirror';
import { graphql, graphqlLanguage } from 'cm6-graphql';
import { EXPRESSION_HELPERS } from '../../shared/expression';
import { ApiMember, CTX_MEMBERS, MATCHERS, SNIPPETS, Snippet, STEP_FIELDS } from './script-help';
import type { ScopeNames } from './state';

export type EditorLanguage = 'json' | 'javascript' | 'graphql' | 'text';

export interface CodeEditorOptions {
    value: string;
    language: EditorLanguage;
    onChange: (value: string) => void;
    placeholder?: string;
    minLines?: number;
    /** Names offered in {{templates}} and after ctx.vars, ctx.env, ctx.row and ctx.steps. */
    names?: () => ScopeNames;
    /** Which snippets a script editor offers. */
    scriptKind?: Snippet['when'];
}

const theme = EditorView.theme({
    '&': { backgroundColor: 'var(--editor-bg)', color: 'var(--text-main)', fontSize: '12.5px', borderRadius: '8px', border: '1px solid var(--border)' },
    '&.cm-focused': { outline: 'none', borderColor: 'var(--accent)' },
    '.cm-content': { fontFamily: 'var(--font-mono)', caretColor: 'var(--text-main)', padding: '8px 0' },
    '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--text-dim)', border: 'none' },
    '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--surface-hover)' },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'color-mix(in srgb, var(--accent) 30%, transparent) !important' },
    '.cm-cursor': { borderLeftColor: 'var(--text-main)' },
    '.cm-tooltip': { backgroundColor: 'var(--surface-raised)', border: '1px solid var(--border-bright)', borderRadius: '8px', color: 'var(--text-main)', boxShadow: 'var(--shadow-lg)' },
    '.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--font-mono)', maxHeight: '260px' },
    '.cm-tooltip-autocomplete > ul > li': { padding: '3px 8px', lineHeight: '1.5' },
    '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--surface-active)', color: 'var(--text-main)' },
    '.cm-completionDetail': { color: 'var(--text-dim)', fontStyle: 'normal', marginLeft: '8px' },
    '.cm-completionInfo': { padding: '6px 9px', maxWidth: '320px', fontFamily: 'var(--font-main)', fontSize: '12px', color: 'var(--text-soft)' },
    '.cm-completionMatchedText': { textDecoration: 'none', color: 'var(--accent-text)', fontWeight: '600' },
    '.cm-snippetField': { backgroundColor: 'color-mix(in srgb, var(--accent) 18%, transparent)', borderRadius: '3px' },
    '.cm-placeholder': { color: 'var(--text-dim)' },
    '.cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--accent) 22%, transparent)', outline: 'none' },
    '.cm-scroller': { overflow: 'auto', maxHeight: '520px' }
});

const highlight = HighlightStyle.define([
    { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword], color: 'var(--syntax-keyword)' },
    { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--syntax-string)' },
    { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--syntax-number)' },
    { tag: [tags.propertyName, tags.definition(tags.propertyName)], color: 'var(--syntax-property)' },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--syntax-function)' },
    { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--syntax-comment)', fontStyle: 'italic' },
    { tag: [tags.punctuation, tags.bracket, tags.operator, tags.separator], color: 'var(--syntax-punctuation)' },
    { tag: tags.invalid, color: 'var(--danger-text)' }
]);

const EMPTY_SCOPE: ScopeNames = { vars: [], env: [], row: [], steps: [] };

// ── {{template}} completion ─────────────────────────────────────────────────

function templateCompletions(names: () => ScopeNames) {
    return (context: CompletionContext): CompletionResult | null => {
        const before = context.matchBefore(/\{\{\s*[\w.$]*$/);
        if (!before) return null;
        const start = before.from + before.text.search(/[\w.$]*$/);
        const scope = names();
        const options: Completion[] = [
            ...scope.vars.map(name => ({ label: name, type: 'variable', detail: 'variable' })),
            ...scope.env.map(name => ({ label: name, type: 'variable', detail: 'environment' })),
            ...scope.row.map(name => ({ label: `row.${name}`, type: 'variable', detail: 'data set' })),
            ...scope.steps.flatMap(key => STEP_FIELDS.map(field => ({ label: `steps.${key}.${field.name}`, type: 'property', detail: 'step', info: field.info }))),
            ...STEP_FIELDS.map(field => ({ label: `prev.${field.name}`, type: 'property', detail: 'previous step', info: field.info })),
            { label: 'iteration', type: 'variable', detail: 'row number' },
            ...Object.entries(EXPRESSION_HELPERS).map(([name, helper]) => ({ label: `${name}()`, type: 'function', info: helper.description }))
        ];
        return { from: start, options, validFor: /^[\w.$]*$/ };
    };
}

// ── Script completion ───────────────────────────────────────────────────────

function memberCompletion(member: ApiMember): Completion {
    const base = { label: member.name, type: member.kind === 'method' ? 'method' : 'property', detail: member.signature, info: member.info };
    return member.apply ? snippetCompletion(member.apply, base) : base;
}

function dynamicMembers(kind: NonNullable<ApiMember['dynamic']>, scope: ScopeNames): ApiMember[] {
    const info = { vars: 'Run variable', env: 'Environment value', row: 'Data-set column', steps: 'Step result' }[kind];
    return scope[kind].map(name => ({ name, kind: 'property', info, members: kind === 'steps' ? STEP_FIELDS : undefined }));
}

/** Follows a path like ["response", "body"] through the ctx description. */
function resolveMembers(path: string[], scope: ScopeNames): ApiMember[] | null {
    let members: ApiMember[] | undefined = CTX_MEMBERS;
    for (const part of path) {
        const member: ApiMember | undefined = members?.find(m => m.name === part);
        if (!member) return null;
        members = member.dynamic ? dynamicMembers(member.dynamic, scope) : member.members;
    }
    return members || null;
}

function scriptCompletions(names: () => ScopeNames, kind: Snippet['when']) {
    const snippets = SNIPPETS
        .filter(snippet => snippet.when === 'any' || kind === 'any' || snippet.when === kind)
        .map(snippet => snippetCompletion(snippet.code, { label: snippet.label, type: 'text', detail: snippet.group, boost: -10 }));

    return (context: CompletionContext): CompletionResult | null => {
        const line = context.state.doc.lineAt(context.pos);
        const before = line.text.slice(0, context.pos - line.from);

        const matcher = /ctx\.expect\(.*\)\.(?:not\.)?(\w*)$/.exec(before);
        if (matcher) {
            return {
                from: context.pos - matcher[1].length,
                options: [
                    ...MATCHERS.map(m => snippetCompletion(m.apply, { label: m.name, type: 'method', detail: m.signature, info: m.info })),
                    ...(/\.not\.\w*$/.test(before) ? [] : [{ label: 'not', type: 'property', info: 'Negates the next matcher' }])
                ],
                validFor: /^\w*$/
            };
        }

        const member = /\bctx((?:\.\w+)*)\.(\w*)$/.exec(before);
        if (member) {
            const members = resolveMembers(member[1].split('.').filter(Boolean), names());
            if (!members) return null;
            return { from: context.pos - member[2].length, options: members.map(memberCompletion), validFor: /^\w*$/ };
        }

        const word = context.matchBefore(/[\w$]+/);
        if (!word && !context.explicit) return null;
        if (word && /\.\s*$/.test(before.slice(0, before.length - word.text.length))) return null;
        return {
            from: word ? word.from : context.pos,
            options: [{ label: 'ctx', type: 'variable', info: 'The script API: vars, env, steps, request, response, test, expect…' }, ...snippets],
            validFor: /^[\w$]*$/
        };
    };
}

// ── Editor ──────────────────────────────────────────────────────────────────

/** A CodeMirror editor; returns its element, its view and a way to replace the text. */
export function codeEditor(options: CodeEditorOptions): { el: HTMLElement; setValue(value: string): void; insert(snippet: string): void; view: EditorView } {
    const el = document.createElement('div');
    el.className = 'code-editor';
    el.style.setProperty('--min-lines', String(options.minLines ?? 6));
    const names = options.names || (() => EMPTY_SCOPE);

    const sources = [templateCompletions(names)];
    if (options.language === 'javascript') sources.push(scriptCompletions(names, options.scriptKind || 'any'));

    const extensions: Extension[] = [
        basicSetup,
        keymap.of([indentWithTab]),
        theme,
        syntaxHighlighting(highlight),
        EditorView.lineWrapping,
        // GraphQL brings its completions as language data, which an override would hide.
        options.language === 'graphql'
            ? [autocompletion({ activateOnTyping: true, icons: false }), graphqlLanguage.data.of({ autocomplete: sources[0] })]
            : autocompletion({ override: sources, activateOnTyping: true, icons: false }),
        EditorView.updateListener.of(update => {
            if (update.docChanged) options.onChange(update.state.doc.toString());
        })
    ];
    if (options.placeholder) extensions.push(placeholderExtension(options.placeholder));
    if (options.language === 'json') {
        extensions.push(json(), lintGutter(), linter(view => {
            // Templates make JSON temporarily invalid; only lint text without them.
            const text = view.state.doc.toString();
            return !text.trim() || /\{\{/.test(text) ? [] : jsonParseLinter()(view);
        }));
    } else if (options.language === 'javascript') {
        extensions.push(javascript());
    } else if (options.language === 'graphql') {
        // Highlighting now; completion and checks once a schema is set with updateSchema.
        extensions.push(graphql(undefined, { showErrorOnInvalidSchema: false }), lintGutter());
    }

    const view = new EditorView({ state: EditorState.create({ doc: options.value, extensions }), parent: el });
    return {
        el,
        view,
        setValue(value: string) {
            if (value !== view.state.doc.toString()) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
        },
        /** Inserts a snippet on a new line at the end and selects its first field. */
        insert(template: string) {
            const doc = view.state.doc;
            if (doc.length && !doc.toString().endsWith('\n')) view.dispatch({ changes: { from: doc.length, insert: '\n' } });
            const end = view.state.doc.length;
            snippet(template)(view, { label: '' }, end, end);
            view.focus();
        }
    };
}

/** Pretty-prints JSON text, keeping {{templates}} both inside strings and in value positions. */
export function formatJson(text: string): string | null {
    const templates: string[] = [];
    let safe = '';
    let inString = false;
    for (let i = 0; i < text.length; i++) {
        if (text.startsWith('{{', i)) {
            const end = text.indexOf('}}', i + 2);
            if (end !== -1) {
                templates.push(text.slice(i, end + 2));
                const token = `__tpl_${templates.length - 1}__`;
                safe += inString ? token : `"${token}q"`;
                i = end + 1;
                continue;
            }
        }
        const ch = text[i];
        if (ch === '"' && text[i - 1] !== '\\') inString = !inString;
        safe += ch;
    }
    try {
        return JSON.stringify(JSON.parse(safe), null, 2)
            .replace(/"__tpl_(\d+)__q"/g, (_m, n) => templates[Number(n)])
            .replace(/__tpl_(\d+)__/g, (_m, n) => templates[Number(n)]);
    } catch {
        return null;
    }
}
