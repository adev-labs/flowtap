export const IpcChannels = {
    // Tabs
    GET_TABS: 'get-tabs',
    CREATE_TAB: 'create-tab',
    REMOVE_TAB: 'remove-tab',
    RENAME_TAB: 'rename-tab',
    SWITCH_TAB: 'switch-tab',
    REORDER_TABS: 'reorder-tabs',
    CLEAR_TAB_STORAGE: 'clear-tab-storage',
    TAB_TOGGLE_MUTE: 'tab-toggle-mute',
    TABS_UPDATED: 'tabs-updated',
    TAB_TITLE_UPDATED: 'tab-title-updated',
    TAB_FAVICON_UPDATED: 'tab-favicon-updated',
    TAB_RENAME_REQUEST: 'tab-rename-request',
    TAB_AUDIO_STATE_UPDATED: 'tab-audio-state-updated',

    // Navigation
    NAVIGATE: 'navigate',
    URL_UPDATED: 'url-updated',
    NAV_BACK: 'nav-back',
    NAV_FORWARD: 'nav-forward',
    NAV_RELOAD: 'nav-reload',
    NAV_STOP: 'nav-stop',

    // Zoom
    ZOOM_IN: 'zoom-in',
    ZOOM_OUT: 'zoom-out',
    GET_ZOOM: 'get-zoom',

    // Views
    HIDE_ACTIVE_VIEW: 'hide-active-view',
    SHOW_ACTIVE_VIEW: 'show-active-view',

    // Menus
    SHOW_TAB_CONTEXT_MENU: 'show-tab-context-menu',
    SHOW_PROFILE_MENU: 'show-profile-menu',
    PROFILE_MENU_ACTION: 'profile-menu-action',
    SHOW_MAIN_MENU: 'show-main-menu',
    SHOW_SITE_MENU: 'show-site-menu',

    // Profiles
    GET_PROFILES: 'get-profiles',
    CREATE_PROFILE: 'create-profile',
    UPDATE_PROFILE: 'update-profile',
    REMOVE_PROFILE: 'remove-profile',

    // Settings
    GET_SETTINGS: 'get-settings',
    SAVE_SETTING: 'save-setting',

    // Traffic inspector
    OPEN_INSPECTOR: 'open-inspector',
    GET_INSPECTOR_INFO: 'get-inspector-info',
    START_INSPECTOR: 'start-inspector',
    STOP_INSPECTOR: 'stop-inspector',
    INSPECTOR_STATE: 'inspector-state',
    SHOW_INSPECTOR_CERTIFICATE: 'show-inspector-certificate',
    CLEAR_SITE_DATA: 'clear-site-data'
} as const;
