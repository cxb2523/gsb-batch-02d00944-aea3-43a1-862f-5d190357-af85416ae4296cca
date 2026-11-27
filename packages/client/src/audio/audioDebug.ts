import {hasSettingsFlag, SettingFlag, toggleSettingsFlag} from "../game/settings.js";

// Dev-only console helpers for manual acceptance testing of the audio
// switches. Tree-shaken / dead-code eliminated from production builds via the
// NODE_ENV compile-time define.
if (process.env.NODE_ENV === "development" && typeof window !== "undefined") {
    const audioDebug = {
        toggleSound: () => {
            toggleSettingsFlag(SettingFlag.Sound);
            return hasSettingsFlag(SettingFlag.Sound);
        },
        toggleMusic: () => {
            toggleSettingsFlag(SettingFlag.Music);
            return hasSettingsFlag(SettingFlag.Music);
        },
        toggleSpeech: () => {
            toggleSettingsFlag(SettingFlag.Speech);
            return hasSettingsFlag(SettingFlag.Speech);
        },
        state: () => ({
            sound: hasSettingsFlag(SettingFlag.Sound),
            music: hasSettingsFlag(SettingFlag.Music),
            speech: hasSettingsFlag(SettingFlag.Speech),
        }),
    };
    (window as unknown as {audioDebug: typeof audioDebug}).audioDebug = audioDebug;
    console.info("audio debug helpers ready: window.audioDebug.toggleSound()/toggleMusic()/toggleSpeech()/state()");
}
