/**
 * Dictation into the prompt composer. The speech engine is injected: on-device recognition first,
 * a transcriber on the paired computer if there is one.
 *
 * Pure TypeScript: no React Native imports.
 */

export type VoiceCapture = {
  /** Ends recording. The transcript still arrives through `onFinal`. */
  stop(): void | Promise<void>;
  /** Throws the recording away. */
  cancel(): void;
};

export type VoiceCaptureEvents = {
  onPartial(text: string): void;
  onFinal(text: string): void;
  onError(message: string): void;
};

export interface VoiceCaptureAdapter {
  readonly engine: "on_device" | "host";
  isAvailable(): boolean | Promise<boolean>;
  /** Asks for the microphone and speech permissions. Called only when the user taps dictate. */
  requestPermission(): Promise<boolean>;
  start(events: VoiceCaptureEvents): Promise<VoiceCapture>;
}

export type VoiceStatus = "idle" | "requesting_permission" | "listening" | "transcribing" | "error";

export type VoiceState = { status: VoiceStatus; partial: string; error?: string };

export const UNAVAILABLE_MESSAGE =
  "Dictation isn’t available in this build. Use the microphone key on your keyboard.";

/** Whether to show the dictate button at all. Without an engine it could only report an error. */
export const offersDictation = (adapters: readonly VoiceCaptureAdapter[]): boolean =>
  adapters.length > 0;

/** Appends dictated text to what is already typed. */
export function insertTranscript(draft: string, transcript: string): string {
  const text = transcript.trim();
  if (!text) return draft;
  if (!draft) return text;
  return /\s$/.test(draft) ? draft + text : `${draft} ${text}`;
}

export function createVoiceController(options: {
  adapters: readonly VoiceCaptureAdapter[];
  onTranscript: (text: string) => void;
}) {
  let state: VoiceState = { status: "idle", partial: "" };
  let capture: VoiceCapture | undefined;
  /** Bumped on every start and cancel, so a late callback from an old recording is ignored. */
  let generation = 0;
  const listeners = new Set<() => void>();

  function publish(next: VoiceState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function fail(message: string) {
    generation++;
    capture?.cancel();
    capture = undefined;
    publish({ status: "error", partial: "", error: message });
  }

  function cancel() {
    generation++;
    capture?.cancel();
    capture = undefined;
    publish({ status: "idle", partial: "" });
  }

  async function start(): Promise<void> {
    if (state.status !== "idle" && state.status !== "error") return;
    const run = ++generation;
    publish({ status: "requesting_permission", partial: "" });
    try {
      let adapter: VoiceCaptureAdapter | undefined;
      for (const candidate of options.adapters) {
        if (await candidate.isAvailable()) {
          adapter = candidate;
          break;
        }
      }
      if (run !== generation) return;
      if (!adapter) return fail(UNAVAILABLE_MESSAGE);
      const allowed = await adapter.requestPermission();
      if (run !== generation) return;
      if (!allowed) return fail("Microphone or speech recognition access was not allowed.");
      const started = await adapter.start({
        onPartial(text) {
          if (run === generation) publish({ ...state, partial: text });
        },
        onFinal(text) {
          if (run !== generation) return;
          generation++;
          capture = undefined;
          publish({ status: "idle", partial: "" });
          if (text.trim()) options.onTranscript(text.trim());
        },
        onError(message) {
          if (run === generation) fail(message);
        },
      });
      // Cancelled, finished or failed while it was starting.
      if (run !== generation) return started.cancel();
      capture = started;
      publish({ ...state, status: "listening" });
    } catch {
      if (run === generation) fail("Dictation could not start.");
    }
  }

  async function stop(): Promise<void> {
    if (state.status !== "listening" || !capture) return;
    const run = generation;
    publish({ ...state, status: "transcribing" });
    try {
      await capture.stop();
    } catch {
      if (run === generation) fail("Dictation could not be transcribed.");
    }
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    start,
    stop,
    cancel,
    /** What the microphone button does in each state. */
    toggle(): Promise<void> {
      if (state.status === "listening") return stop();
      if (state.status === "idle" || state.status === "error") return start();
      cancel();
      return Promise.resolve();
    },
  };
}

export type VoiceController = ReturnType<typeof createVoiceController>;
