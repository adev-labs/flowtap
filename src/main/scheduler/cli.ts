import { app, session } from 'electron';
import NetworkController from '../controllers/network-controller';
import MitmproxyManager from '../managers/mitmproxy-manager';
import SettingsManager from '../managers/settings-manager';
import ProfileManager, { profilePartition } from '../managers/profile-manager';
import SecureStore from '../utils/secure-store';
import { findEnvironment, findWorkflow, finishRun, parseOptions, print, readCertificates, usage, UsageError, withVariables } from './cli-core';
import { sessionCookieJar, sessionTransport } from './electron-http';
import { useClientCertificates } from './node-http';
import SchedulerService, { describeInspector, SchedulerHost } from './service';

/*
 * flowtap --run: runs a workflow inside the app without opening a window. Unlike flowtap-cli
 * it has the app's profiles (cookies, proxies), the traffic inspector, saved workflows and
 * environments, and the OAuth sign-ins made in the app.
 */

const NOTES = `
Uses the app's data: saved workflows and environments, browser profiles with their cookies
and proxies, the traffic inspector and OAuth 2.0 sign-ins made in the app. Session nodes
that use a browser tab cannot run here.
`;

export function isCliRun(): boolean {
    return app.commandLine.hasSwitch('run');
}

/** Runs one workflow without opening a window and exits with its result. */
export async function runCli(): Promise<number> {
    let options;
    try {
        options = parseOptions(process.argv.slice(1), false);
    } catch (err) {
        print(err instanceof Error ? err.message : String(err));
        return 2;
    }
    if (!options.run) {
        print(usage('flowtap', NOTES));
        return 2;
    }

    const profiles = new ProfileManager();
    const network = new NetworkController();
    const mitm = MitmproxyManager.getInstance();
    const settings = new SettingsManager();
    mitm.configure({ port: settings.get('inspectorPort'), lanAccess: settings.get('inspectorLanAccess') });
    const unavailable = async () => {
        throw new Error('Not available from the command line');
    };
    const host: SchedulerHost = {
        async connect(source) {
            if (source.source === 'tab') throw new Error('Session nodes that use a browser tab cannot run from the command line');
            const profile = profiles.getProfileById(source.profileId);
            const ses = session.fromPartition(profilePartition(profile.id));
            await network.configureSession(ses, profile);
            return { transport: sessionTransport(ses, profile.proxy), cookies: sessionCookieJar(ses), label: `profile "${profile.name}"` };
        },
        listProfiles: () => profiles.getProfiles(),
        listTabs: () => [],
        isInspectorRunning: () => mitm.isRunning(),
        async ensureInspector() {
            await mitm.start();
            return true;
        },
        openInspector: unavailable,
        showCertificate: unavailable,
        openPage: unavailable,
        inspectorInfo: () => describeInspector(mitm, profiles.getProfiles()),
        stopInspector: () => mitm.stop(),
        onInspectorChange: () => undefined,
        broadcast: () => undefined,
        dialogParent: () => null,
        workspaceFolder: options.workspace
    };
    let service: SchedulerService;
    try {
        service = new SchedulerService(host);
    } catch (err) {
        print(err instanceof Error ? err.message : String(err));
        return 2;
    }

    try {
        const workflow = findWorkflow(options, service.stores.listWorkflows());
        const stores = service.stores;
        const environment = withVariables(findEnvironment(options, stores.listEnvironments(), stores.getEnvironment(stores.getActiveEnvironmentId())), options, process.env);
        if (options.certificates) {
            const certificates = readCertificates(options.certificates);
            useClientCertificates(() => certificates);
        }
        print(`Running "${workflow.name}"${environment ? ` with environment "${environment.name}"` : ''}`);
        print();
        return finishRun(await service.runToCompletion(workflow, environment), options);
    } catch (err) {
        print(err instanceof UsageError ? err.message : `Error: ${err instanceof Error ? err.message : String(err)}`);
        return err instanceof UsageError ? 2 : 1;
    } finally {
        service.stopAll();
        mitm.stop();
        SecureStore.flushAll();
    }
}
