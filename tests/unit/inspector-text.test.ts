import { stopConsequences } from '../../src/renderer/components/inspector-text';
import type { InspectorInfo } from '../../src/shared/scheduler';

const info = (patch: Partial<InspectorInfo> = {}): InspectorInfo => ({
    running: true,
    proxyAddress: '127.0.0.1:8080',
    networkAddresses: [],
    preferredPort: 8080,
    routedProfiles: [],
    routedTabs: [],
    capturedApps: [],
    certificatePath: '/tmp/ca.pem',
    certificateReady: true,
    enabledMocks: 0,
    interceptingRuns: 0,
    ...patch
});

describe('stopConsequences', () => {
    it('is empty when nothing depends on the inspector, so Stop needs no confirmation', () => {
        expect(stopConsequences(info())).toEqual([]);
    });

    it('names routed profiles, mocks that are on and running workflows', () => {
        const items = stopConsequences(info({ routedProfiles: ['QA', 'Staging'], enabledMocks: 1, interceptingRuns: 2 }));
        expect(items).toHaveLength(3);
        expect(items[0]).toContain('profiles QA, Staging');
        expect(items[1]).toBe('1 mock that is on stop answering.');
        expect(items[2]).toContain('2 running workflows');
    });

    it('names tabs that go through it on their own', () => {
        const items = stopConsequences(info({ routedTabs: ['Shop', 'Admin'] }));
        expect(items).toEqual(['The tabs “Shop”, “Admin” send their traffic through it, so their pages stop loading.']);
    });

    it('uses the singular for one profile and plural for several mocks', () => {
        const items = stopConsequences(info({ routedProfiles: ['QA'], enabledMocks: 3 }));
        expect(items[0]).toContain('profile QA send');
        expect(items[1]).toBe('3 mocks that are on stop answering.');
    });

    it('warns that captured apps lose their connection', () => {
        const items = stopConsequences(info({ capturedApps: ['Slack', 'curl'] }));
        expect(items).toHaveLength(1);
        expect(items[0]).toContain('Slack, curl');
    });
});
