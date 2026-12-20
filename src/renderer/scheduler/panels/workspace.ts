import { h, mount } from '../../components/dom';
import { icon } from '../../components/icons';
import { confirmDialog, contextMenu, reportError, toast } from '../../components/ui';
import { api, store } from '../state';

function folderName(folder: string): string {
    return folder.split(/[\\/]/).filter(Boolean).pop() || folder;
}

/** Asks for a folder and switches to it, copying the current items into a new one. */
export async function chooseWorkspaceFolder(): Promise<void> {
    try {
        const choice = await api.chooseWorkspaceFolder();
        if (!choice) return;
        store.flushSave();
        const counts = [
            [store.workflows.length, 'workflow'],
            [store.collections.length, 'collection'],
            [store.environments.length, 'environment'],
            [store.mocks.length, 'mock']
        ].filter(([n]) => n).map(([n, label]) => `${n} ${label}${n === 1 ? '' : 's'}`);
        const copy = !choice.isWorkspace && counts.length > 0;
        const message = h('div', { class: 'stack' },
            h('p', null, choice.isWorkspace
                ? `“${folderName(choice.folder)}” already is a Flowtap workspace. Its workflows, collections, environments and mocks open in place of the current ones.`
                : copy
                    ? `Your ${counts.join(', ')} are copied into “${folderName(choice.folder)}” as JSON files, one per item, ready to commit.`
                    : `Workflows, collections, environments and mocks you create are saved in “${folderName(choice.folder)}” as JSON files, ready to commit.`),
            h('p', { class: 'hint' }, 'Secret environment values and upload files outside the folder stay encrypted on this computer and are never written to it. What you had before stays on this computer too, and comes back if you stop using the folder.'));
        if (!await confirmDialog(message, { title: 'Use a workspace folder', confirm: copy ? 'Copy and use' : 'Use folder' })) return;
        await api.openWorkspaceFolder(choice.folder, copy);
        toast(`Saving to ${folderName(choice.folder)}`, 'success');
    } catch (err) {
        reportError(err);
    }
}

async function useLocal(): Promise<void> {
    const folder = store.workspace.folder;
    if (!folder) return;
    const ok = await confirmDialog(`Stop using “${folderName(folder)}”? Its files stay where they are. You get back what was saved on this computer before you chose the folder.`, { title: 'Use this computer’s storage', confirm: 'Stop using folder' });
    if (!ok) return;
    store.flushSave();
    await api.useLocalWorkspace().catch(reportError);
}

/** A strip saying where workflows are saved, with the actions to change it. */
export function workspaceStatus(): HTMLElement {
    const root = h('div', { class: 'side-status workspace-status' });
    const render = () => {
        const { folder, missingFolder } = store.workspace;
        if (missingFolder) {
            mount(root,
                icon('alert', 13),
                h('span', { class: 'warn-text', title: missingFolder }, `Folder “${folderName(missingFolder)}” not found; using this computer`),
                h('button', { class: 'link-btn', onClick: chooseWorkspaceFolder }, 'Choose…'));
        } else if (folder) {
            mount(root,
                icon('folder', 13),
                h('span', { class: 'workspace-folder', title: folder }, folderName(folder)),
                h('button', {
                    class: 'link-btn',
                    onClick: (e: MouseEvent) => contextMenu({ x: e.clientX, y: e.clientY }, [
                        { label: 'Open folder', icon: 'external', onClick: () => api.revealWorkspace().catch(reportError) },
                        { label: 'Use another folder…', icon: 'folder', onClick: chooseWorkspaceFolder },
                        'separator',
                        { label: 'Stop using the folder', icon: 'x', onClick: () => useLocal() }
                    ])
                }, 'Change'));
            root.title = `Saved as files in ${folder}`;
        } else {
            mount(root,
                icon('lock', 13),
                h('span', null, 'Saved on this computer'),
                h('button', { class: 'link-btn', title: 'Save workflows, collections, environments and mocks as files you can keep in git', onClick: chooseWorkspaceFolder }, 'Use a folder…'));
            root.title = 'Encrypted on this computer';
        }
    };
    store.on('workspace', render);
    render();
    return root;
}
