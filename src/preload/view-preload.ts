import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import { IpcChannels } from '../shared/channels';
import { SCHEDULER_EVENT_CHANNEL, SCHEDULER_INVOKE_CHANNEL, SCHEDULER_METHODS, SchedulerEvent } from '../shared/scheduler';
import { CAPTURE_INVOKE_CHANNEL, CAPTURE_METHODS } from '../shared/capture';
import { TRAFFIC_EVENT_CHANNEL, TRAFFIC_INVOKE_CHANNEL, TRAFFIC_METHODS, TrafficEvent } from '../shared/traffic';

// Privileged APIs are exposed only to the app's own pages, loaded top-level.
// Regular websites opened in tabs share this preload and must not reach the main process.
if (window.location.protocol === 'flowtap:' && window.top === window) {
    contextBridge.exposeInMainWorld('profilesAPI', {
        list: () => ipcRenderer.invoke(IpcChannels.GET_PROFILES),
        create: (settings: unknown) => ipcRenderer.invoke(IpcChannels.CREATE_PROFILE, settings),
        update: (id: string, settings: unknown) => ipcRenderer.invoke(IpcChannels.UPDATE_PROFILE, { id, settings }),
        remove: (id: string) => ipcRenderer.invoke(IpcChannels.REMOVE_PROFILE, id),
        openTab: (profileId: string, url = 'about:blank') => ipcRenderer.invoke(IpcChannels.CREATE_TAB, { url, profileId })
    });

    contextBridge.exposeInMainWorld('inspectorAPI', {
        open: () => ipcRenderer.invoke(IpcChannels.OPEN_INSPECTOR),
        info: () => ipcRenderer.invoke(IpcChannels.GET_INSPECTOR_INFO),
        start: () => ipcRenderer.invoke(IpcChannels.START_INSPECTOR),
        stop: () => ipcRenderer.invoke(IpcChannels.STOP_INSPECTOR),
        onState: (callback: (info: unknown) => void) => ipcRenderer.on(IpcChannels.INSPECTOR_STATE, (_event, info) => callback(info)),
        showCertificate: () => ipcRenderer.invoke(IpcChannels.SHOW_INSPECTOR_CERTIFICATE)
    });

    contextBridge.exposeInMainWorld('storageAPI', {
        clearAll: () => ipcRenderer.invoke(IpcChannels.CLEAR_TAB_STORAGE)
    });

    contextBridge.exposeInMainWorld('settingsAPI', {
        get: () => ipcRenderer.invoke(IpcChannels.GET_SETTINGS),
        save: (key: string, value: unknown) => ipcRenderer.invoke(IpcChannels.SAVE_SETTING, { key, value })
    });

    const schedulerAPI: Record<string, unknown> = {};
    for (const method of SCHEDULER_METHODS) {
        schedulerAPI[method] = (...args: unknown[]) => ipcRenderer.invoke(SCHEDULER_INVOKE_CHANNEL, method, ...args);
    }
    schedulerAPI.onEvent = (callback: (event: SchedulerEvent) => void) => {
        const listener = (_event: IpcRendererEvent, data: SchedulerEvent) => callback(data);
        ipcRenderer.on(SCHEDULER_EVENT_CHANNEL, listener);
        return () => ipcRenderer.removeListener(SCHEDULER_EVENT_CHANNEL, listener);
    };
    contextBridge.exposeInMainWorld('schedulerAPI', schedulerAPI);

    const captureAPI: Record<string, unknown> = {};
    for (const method of CAPTURE_METHODS) {
        captureAPI[method] = (...args: unknown[]) => ipcRenderer.invoke(CAPTURE_INVOKE_CHANNEL, method, ...args);
    }
    contextBridge.exposeInMainWorld('captureAPI', captureAPI);

    const trafficAPI: Record<string, unknown> = {};
    for (const method of TRAFFIC_METHODS) {
        trafficAPI[method] = (...args: unknown[]) => ipcRenderer.invoke(TRAFFIC_INVOKE_CHANNEL, method, ...args);
    }
    trafficAPI.onEvent = (callback: (event: TrafficEvent) => void) => {
        const listener = (_event: IpcRendererEvent, data: TrafficEvent) => callback(data);
        ipcRenderer.on(TRAFFIC_EVENT_CHANNEL, listener);
        return () => ipcRenderer.removeListener(TRAFFIC_EVENT_CHANNEL, listener);
    };
    contextBridge.exposeInMainWorld('trafficAPI', trafficAPI);
}
