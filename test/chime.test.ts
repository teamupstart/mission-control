import assert from "node:assert/strict";
import test from "node:test";
import { chimeGate, chimeVoice, playChime, recordFallbackSound, unlockAudio } from "../src/web/lib/chime.ts";

test("chime availability distinguishes autoplay suspension, rate limiting and playback failures", (t) => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const browser: { AudioContext?: unknown } = {};
  Object.defineProperty(globalThis, "window", { configurable: true, value: browser });
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  assert.equal(playChime("attention"), "unavailable", "missing Web Audio permits fallback");
  browser.AudioContext = class { constructor() { throw new Error("audio initialization failed"); } };
  assert.equal(playChime("attention"), "unavailable", "initialization failure permits fallback");

  let audioState = "suspended";
  let starts = 0;
  let oscillators = 0;
  let failStart = false;
  let failStop = false;
  browser.AudioContext = class {
    get state() { return audioState; }
    currentTime = 0;
    destination = {};
    async resume() { audioState = "running"; }
    createOscillator() {
      oscillators++;
      return {
        frequency: { value: 0 },
        connect: (gain: { connect: () => void }) => gain,
        start() {
          if (failStart) throw new Error("playback failed");
          starts++;
        },
        stop() { if (failStop) throw new Error("stop failed"); },
      };
    }
    createGain() {
      return { connect() {}, gain: {
        setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {},
      } };
    }
  };
  assert.equal(playChime("attention"), "unavailable");
  assert.equal(oscillators, 0, "suspended audio must not queue a delayed duplicate chime");
  recordFallbackSound("info");
  assert.equal(playChime("info"), "rate-limited", "a delivered system tone consumes the shared gate");
  now += 400;
  assert.equal(playChime("attention"), "unavailable", "urgent fallback can cut through an info tone");
  recordFallbackSound("attention");
  assert.equal(playChime("attention"), "rate-limited", "separate fallback alerts stay quiet in a burst");
  unlockAudio();
  assert.equal(starts, 0, "unlock must not replay an alert already handled by the OS");
  now += 1_199;
  assert.equal(playChime("attention"), "rate-limited", "unlock does not bypass the fallback's rate gate");
  now += 1;
  assert.equal(playChime("info"), "played", "the fallback gate reopens after 1200ms");
  assert.equal(starts, 1);
  now += 400;
  assert.equal(playChime("attention"), "played", "urgent audio cuts through a recent info chime");
  assert.equal(starts, 3);
  assert.equal(playChime("attention"), "rate-limited", "throttling must not enable the OS tone");
  assert.equal(starts, 3);

  now += 1_300;
  failStart = true;
  assert.equal(playChime("attention"), "unavailable");
  failStart = false;
  failStop = true;
  assert.equal(playChime("attention"), "played", "a started note prevents a duplicate fallback");
  assert.equal(starts, 4);
  assert.equal(playChime("attention"), "rate-limited");
  now += 1_300;
  audioState = "closed";
  assert.equal(playChime("attention"), "unavailable");
});

test("the achievement chimes are their own figures, distinct from the alert and voice routing chimes", () => {
  const unlock = chimeVoice("achievement");
  const level = chimeVoice("achievement-level");
  // A short rising two-note figure, and a longer one for a level-up that opens the same way.
  assert.equal(unlock.notes.length, 2);
  assert.ok(unlock.notes[1]! > unlock.notes[0]!, "rising");
  assert.ok(level.notes.length > unlock.notes.length);
  assert.deepEqual(level.notes.slice(0, 1), unlock.notes.slice(0, 1));
  assert.ok(level.ring > unlock.ring, "the level-up rings a little longer");
  for (const kind of ["info", "attention"] as const) {
    const alert = chimeVoice(kind);
    assert.notDeepEqual({ notes: unlock.notes, wave: unlock.wave }, { notes: alert.notes, wave: alert.wave }, `distinct from ${kind}`);
    assert.notDeepEqual({ notes: level.notes, wave: level.wave }, { notes: alert.notes, wave: alert.wave }, `level distinct from ${kind}`);
  }
  // They keep the shared rate limit, and an urgent alert still cuts through one.
  assert.equal(chimeGate(1000, 500, "achievement", "info"), false);
  assert.equal(chimeGate(1000, 500, "attention", "achievement"), true);
  assert.equal(chimeGate(1000, 500, "attention", "attention"), false);
  assert.equal(chimeGate(2000, 500, "achievement-level", "achievement"), true);
});
