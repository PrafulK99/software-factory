/**
 * The speech engines this build has. None yet: there is no speech recognition module in the app,
 * so the composer has no dictate button. An on-device adapter, then a paired-computer one, go here.
 */
import type { VoiceCaptureAdapter } from "./controller.ts";

export const voiceAdapters: readonly VoiceCaptureAdapter[] = [];
