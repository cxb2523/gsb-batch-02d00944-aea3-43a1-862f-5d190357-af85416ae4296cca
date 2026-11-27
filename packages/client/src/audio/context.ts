import {hasSettingsFlag, onSettingsChange, Setting, SettingFlag} from "../game/settings.js";

export const audioContext = new AudioContext();

export const audioMaster = audioContext.createGain();
audioMaster.connect(audioContext.destination);

// Active one-shot sound effects. Every entry owns the full node graph
// (source -> panner -> gain) so it can be stopped and disconnected at once,
// either when it finishes naturally or when the Sound switch is turned off.
interface ActiveSound {
    source: AudioBufferSourceNode;
    panner: StereoPannerNode;
    gain: GainNode;
}

const activeSounds = new Set<ActiveSound>();

const disposeSound = (sound: ActiveSound): void => {
    if (!activeSounds.delete(sound)) {
        return;
    }
    try {
        sound.source.onended = null;
        sound.source.stop();
    } catch {
        // stop() throws if the source has already ended; nothing to do
    }
    sound.source.disconnect();
    sound.panner.disconnect();
    sound.gain.disconnect();
};

const stopAllSounds = (): void => {
    for (const sound of activeSounds) {
        disposeSound(sound);
    }
};

export const play = (
    audioBuffer: AudioBuffer,
    vol: number | StereoPannerNode,
    pan: number | AudioBufferSourceNode,
    gain?: GainNode,
): void => {
    if (!hasSettingsFlag(SettingFlag.Sound)) return;

    const testMasterVol = 0.5;
    gain = audioContext.createGain();
    gain.gain.value = (vol as number) * testMasterVol;
    gain.connect(audioMaster);

    vol = audioContext.createStereoPanner();
    vol.pan.value = pan as number;
    vol.connect(gain);

    pan = audioContext.createBufferSource();
    pan.buffer = audioBuffer;
    pan.connect(vol);
    const sound: ActiveSound = {
        source: pan as AudioBufferSourceNode,
        panner: vol as StereoPannerNode,
        gain: gain as GainNode,
    };
    // Release the graph as soon as the buffer has played out, so node counts
    // stay flat during long sessions.
    sound.source.onended = () => {
        activeSounds.delete(sound);
        sound.source.disconnect();
        sound.panner.disconnect();
        sound.gain.disconnect();
    };
    activeSounds.add(sound);
    sound.source.start();
};

export const speak = (text: string) => {
    if (!hasSettingsFlag(SettingFlag.Speech) || audioMaster.gain.value <= 0) return;
    if (!("SpeechSynthesisUtterance" in window)) return;

    const speech = new SpeechSynthesisUtterance(text);
    speech.volume = 0.5;
    speechSynthesis.speak(speech);
};

const cancelSpeech = (): void => {
    if ("speechSynthesis" in window) {
        speechSynthesis.cancel();
    }
};

// Push-driven audio switching: a settings change immediately stops the
// corresponding running sound instead of waiting for the next play call.
onSettingsChange(key => {
    if (key !== Setting.Flags) {
        return;
    }
    if (!hasSettingsFlag(SettingFlag.Sound)) {
        stopAllSounds();
    }
    if (!hasSettingsFlag(SettingFlag.Speech)) {
        cancelSpeech();
    }
});
