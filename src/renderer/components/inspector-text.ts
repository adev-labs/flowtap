import type { InspectorInfo } from '../../shared/scheduler';

// Plain text about the inspector's state, kept free of DOM code so it can be tested.

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What stops working when the inspector stops; empty when nothing depends on it. */
export function stopConsequences(info: InspectorInfo): string[] {
    const items: string[] = [];
    if (info.routedProfiles.length) {
        items.push(`Tabs of ${info.routedProfiles.length === 1 ? 'profile' : 'profiles'} ${info.routedProfiles.join(', ')} send their traffic through it, so their pages stop loading. A new tab in such a profile starts it again.`);
    }
    if (info.routedTabs?.length) {
        items.push(`${info.routedTabs.length === 1 ? 'The tab' : 'The tabs'} ${info.routedTabs.map(name => `“${name}”`).join(', ')} ${info.routedTabs.length === 1 ? 'sends its' : 'send their'} traffic through it, so ${info.routedTabs.length === 1 ? 'its pages stop' : 'their pages stop'} loading.`);
    }
    if (info.capturedApps?.length) {
        items.push(`Captured apps (${info.capturedApps.join(', ')}) lose their connection until it runs again, or until you stop capturing them.`);
    }
    if (info.enabledMocks) items.push(`${plural(info.enabledMocks, 'mock')} that ${info.enabledMocks === 1 ? 'is' : 'are'} on stop answering.`);
    if (info.interceptingRuns) items.push(`${plural(info.interceptingRuns, 'running workflow')} with intercept nodes will fail ${info.interceptingRuns === 1 ? 'its' : 'their'} intercept steps.`);
    return items;
}

/** What turns the inspector back on by itself, for the stopped state. */
export const AUTO_START_HINT = 'It starts by itself when a workflow with intercept nodes runs, a mock is turned on, or a tab of a profile routed through it opens.';
