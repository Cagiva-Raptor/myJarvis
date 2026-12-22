/**
 * Pick and test the microphone and speakers the browser may use.
 *
 * The choice is stored in localStorage and used by the recorder and the
 * speaker, so it survives a reload without a server setting.
 */

export interface AudioDevice {
  deviceId: string;
  label: string;
}

export const INPUT_KEY = 'myjarvis-audio-input';
export const INPUT_LABEL_KEY = 'myjarvis-audio-input-label';
export const OUTPUT_KEY = 'myjarvis-audio-output';

function stored(key: string): string {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

export function preferredInputDevice(): string {
  return stored(INPUT_KEY);
}

/** Human-readable name of the chosen microphone (used by native capture). */
export function preferredInputLabel(): string {
  return stored(INPUT_LABEL_KEY);
}

export function preferredOutputDevice(): string {
  return stored(OUTPUT_KEY);
}

/** Ask once for the microphone so device labels are visible. */
async function unlockLabels(): Promise<void> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
  } catch {
    /* The user may refuse; the list is then shown without labels. */
  }
}

export async function listAudioDevices(unlock = false): Promise<{
  inputs: AudioDevice[];
  outputs: AudioDevice[];
}> {
  if (!navigator.mediaDevices?.enumerateDevices) return { inputs: [], outputs: [] };
  // Vraag alleen microfoontoegang als de gebruiker daar zelf om vraagt.
  // Zo verschijnt er geen toestemmingsvenster bij het openen van Instellingen.
  if (unlock) await unlockLabels();
  const devices = await navigator.mediaDevices.enumerateDevices();
  const inputs: AudioDevice[] = [];
  const outputs: AudioDevice[] = [];
  let inputCount = 0;
  let outputCount = 0;
  for (const device of devices) {
    if (device.kind === 'audioinput') {
      inputCount += 1;
      inputs.push({
        deviceId: device.deviceId,
        label: device.label || `Microphone ${inputCount}`,
      });
    } else if (device.kind === 'audiooutput') {
      outputCount += 1;
      outputs.push({
        deviceId: device.deviceId,
        label: device.label || `Speaker ${outputCount}`,
      });
    }
  }
  return { inputs, outputs };
}

/**
 * Route a spoken reply to the chosen speaker.
 *
 * Browsers without `setSinkId` ignore this and use the system output.
 */
export async function applyAudioOutput(el: HTMLMediaElement): Promise<void> {
  const id = preferredOutputDevice();
  if (!id) return;
  const sink = el as HTMLMediaElement & {
    setSinkId?: (deviceId: string) => Promise<void>;
  };
  if (typeof sink.setSinkId !== 'function') return;
  try {
    await sink.setSinkId(id);
  } catch {
    /* Device gone, or blocked: keep the system output. */
  }
}

/** Play a short tone on the chosen device so the user can check it. */
export async function playTestTone(deviceId?: string): Promise<void> {
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctor) throw new Error('Audio is not available in this browser.');
  const ctx = new Ctor();
  const sink = ctx as AudioContext & {
    setSinkId?: (id: string) => Promise<void>;
  };
  if (deviceId && typeof sink.setSinkId === 'function') {
    try {
      await sink.setSinkId(deviceId);
    } catch {
      /* Older browser: the tone plays on the system output. */
    }
  }
  const oscillator = ctx.createOscillator();
  const gain = ctx.createGain();
  oscillator.frequency.value = 440;
  gain.gain.value = 0.15;
  oscillator.connect(gain);
  gain.connect(ctx.destination);
  oscillator.start();
  oscillator.stop(ctx.currentTime + 0.35);
  await new Promise<void>((resolve) => {
    window.setTimeout(() => {
      void ctx.close();
      resolve();
    }, 450);
  });
}
