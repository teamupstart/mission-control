// A short alert chime synthesized with the Web Audio API - no asset file, so no
// bundle/CSP concerns. Two rising notes for "attention", one soft note for "info".
//
// Achievements have their own two kinds, distinct from both: `achievement`, a short rising
// figure on a softer triangle tone, and `achievement-level`, the same figure carried two notes
// further for a level-up. They share the rate limit and the `unlockAudio()` gesture rule.

import type { AlertSeverity } from "@shared/alerts.ts";

/** Every chime this module plays: an alert's severity, or an achievement unlock. */
export type ChimeKind = AlertSeverity | "achievement" | "achievement-level";

interface ChimeVoice {
  notes: readonly number[];
  wave: OscillatorType;
  /** Seconds between note starts. */
  step: number;
  /** Seconds each note rings for. */
  ring: number;
}

const VOICES: Record<ChimeKind, ChimeVoice> = {
  attention: { notes: [880, 1174.7], wave: "sine", step: 0.12, ring: 0.22 },
  // The voice routing chime: one soft note.
  info: { notes: [660], wave: "sine", step: 0.12, ring: 0.22 },
  // A rising fifth, C6 to G6, on a triangle: brighter than `info`, rounder than `attention`.
  achievement: { notes: [1046.5, 1568], wave: "triangle", step: 0.1, ring: 0.32 },
  // C6, E6, G6, C7: the same opening carried up to the octave, a little longer.
  "achievement-level": { notes: [1046.5, 1318.5, 1568, 2093], wave: "triangle", step: 0.11, ring: 0.42 },
};

/** The notes, wave and timing a kind plays. Pure, for the test that keeps the kinds distinct. */
export function chimeVoice(kind: ChimeKind): ChimeVoice {
  return VOICES[kind];
}

const RATE_MS = 1200;
let ctx: AudioContext | null = null;
let lastPlayed = 0;
let lastSeverity: ChimeKind = "info";

/**
 * Rate-limit decision, but severity-aware: an urgent "attention" tone is allowed to
 * cut through a recent "info" chime (e.g. an AFK task-done at t=0 then a needs-input
 * at t=400ms), so the important sound is never masked by a trivial one. Pure, tested.
 */
export function chimeGate(
  now: number,
  since: number,
  severity: ChimeKind,
  prevSeverity: ChimeKind,
): boolean {
  if (now - since >= RATE_MS) return true;
  // An attention tone cuts through anything that is not itself urgent, an unlock's chime included.
  return severity === "attention" && prevSeverity !== "attention";
}

function context(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AC =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return null;
  if (!ctx) ctx = new AC();
  return ctx;
}

/** Resume the AudioContext from a user gesture, satisfying the autoplay policy. */
export function unlockAudio(): void {
  void context()?.resume();
}

/** Count a successfully requested OS tone in the same burst gate as Web Audio. */
export function recordFallbackSound(severity: AlertSeverity): void {
  lastPlayed = Date.now();
  lastSeverity = severity;
}

/**
 * Report unavailable audio separately from deliberate rate limiting, so desktop
 * delivery can supply a fallback without defeating the chime's burst suppression.
 */
export function playChime(severity: ChimeKind): "played" | "rate-limited" | "unavailable" {
  const now = Date.now();
  if (!chimeGate(now, lastPlayed, severity, lastSeverity)) return "rate-limited";
  let started = false;
  try {
    const ac = context();
    // Do not queue notes on a suspended context: a notification fallback sounds now,
    // and those queued notes would otherwise play again at the next user gesture.
    if (!ac || ac.state !== "running") return "unavailable";

    const t0 = ac.currentTime;
    const voice = VOICES[severity];
    for (const [i, freq] of voice.notes.entries()) {
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = voice.wave;
      osc.frequency.value = freq;
      const start = t0 + i * voice.step;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.15, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + voice.ring);
      osc.connect(gain).connect(ac.destination);
      osc.start(start);
      started = true;
      osc.stop(start + voice.ring + 0.02);
    }
  } catch {
    // Audio initialization/playback can fail. Once a note started, suppress the OS
    // fallback even if a later note failed, so the alert never gets two sound sources.
  }
  if (!started) return "unavailable";
  lastPlayed = now;
  lastSeverity = severity;
  return "played";
}

/**
 * Play a chime from a click, the way Settings > Achievements' Hear it does: the click is the
 * gesture that unlocks audio, and a context the browser had suspended is resumed first rather
 * than the click going silent.
 */
export function hearChime(kind: ChimeKind): void {
  unlockAudio();
  if (playChime(kind) !== "unavailable") return;
  void context()?.resume().then(() => { playChime(kind); }, () => {});
}
