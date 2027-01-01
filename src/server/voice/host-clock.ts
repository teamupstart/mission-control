import { nativeStateLockAddonPath } from "../state-ownership-native.ts";
import { loadVoiceHostClock } from "./native-clock.ts";

let readHostClock: (() => number) | undefined;
/** Microseconds on the listener and shell's host clock, including across process restarts. */
export function voiceHostTimeUs(): number {
  readHostClock ??= loadVoiceHostClock(nativeStateLockAddonPath());
  return readHostClock();
}

/** Allow a final Core Audio tap, its 20 ms VAD frame and a loopback POST to arrive. */
export const ONSET_TRANSIT_MS = 250;
