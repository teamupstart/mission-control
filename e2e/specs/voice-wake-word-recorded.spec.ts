import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expect, test } from "../fixtures/test.ts";
import { runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { nativeListenerRun } from "../fixtures/voice-native-listener.ts";
import { mixPlaylist, type PlaylistWindow } from "../fixtures/voice-prefix-fixtures.ts";
import { concat, reseed, silence, speech } from "../fixtures/voice-preview-fixtures.ts";

// The wake word against synthesized speech, through the release Swift listener and its speech model
// (docs/voice.md, "Wake word measurements"). voice-wake-word.spec.ts covers the same rules with typed
// phrases on every platform. The voices are macOS `say`, not people.

const VOICES = ["Samantha", "Daniel", "Karen", "Moira", "Rishi"];
const ROSTER = ["Steve", "Carol", "Quinn", "Luna"];
/** The breath: longer than the half second that ends a phrase during a countdown, shorter than the End-of-speech delay. */
const BREATH_S = 0.7;

interface Clip {
  voice: string;
  /** What is said. More than one part is one message with a breath between the parts. */
  said: string[];
  /** The agent the message is for, or null when nothing may happen. */
  expected: string | null;
}
interface Heard { id: string; time: number; text: string; matchedName: string | null; rule: string; outcome: string }
interface Drawn { at: number; kind: "transcript" | "card"; text: string }

/** Every live transcript and voice card the page draws, with the time it was drawn. A countdown's ticking is not a change. */
async function recordScreen(page: Page): Promise<() => Promise<Drawn[]>> {
  await page.evaluate(() => {
    const drawn: { at: number; kind: "transcript" | "card"; text: string }[] = [];
    (window as Window & { voiceDrawn?: typeof drawn }).voiceDrawn = drawn;
    let shown = new Set<string>();
    new MutationObserver(() => {
      const now = new Set<string>();
      for (const node of document.querySelectorAll<HTMLElement>('aside[aria-label="Live voice transcript"], [role="status"]')) {
        const kind = node.tagName === "ASIDE" ? "transcript" : "card";
        const text = node.innerText.replace(/\s+/gu, " ").replace(/\d+ ?s\b/gu, "").trim();
        if (!text) continue;
        now.add(kind + text);
        if (!shown.has(kind + text)) drawn.push({ at: Date.now(), kind, text });
      }
      shown = now;
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  return () => page.evaluate(() => (window as Window & { voiceDrawn?: Drawn[] }).voiceDrawn!);
}

async function play(page: Page, daemon: DaemonHandle, name: string, clips: Clip[], options: { endOfSpeechMs: number; cancelSeconds: number; afterS: number }) {
  await setupCards(page, daemon, options.cancelSeconds);
  await setFeatureFlag(daemon.baseURL, "voice-wake-word", true);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", {
    data: { wakeWordRequired: true, listeningMode: "always-on", endOfSpeechMs: options.endOfSpeechMs, showTranscript: true, transcriptWords: 100 },
  })).ok()).toBe(true);
  for (const agent of ROSTER) await runningAgent(page, daemon, agent);
  await page.goto(daemon.baseURL + "/#/fleet");
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  reseed(11);
  const wav = join(daemon.home, name + ".wav");
  const windows = mixPlaylist(wav, clips.map(clip => ({ case: clip, afterS: options.afterS,
    spoken: concat(...clip.said.flatMap((part, i) => [...(i ? [silence(BREATH_S)] : []), speech(daemon.home, clip.voice, part)])) })));
  const drawn = await recordScreen(page);
  const { fedAt, phrases } = await nativeListenerRun(daemon, models!, wav);
  await page.waitForTimeout(1500);
  const entries: Heard[] = (await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json()).entries;
  const screen = await drawn();
  const rows = windows.map(window => ({ voice: window.case.voice, said: window.case.said.join(" <breath> "), expected: window.case.expected,
    // An entry is dated by its speech onset, which the detector can place slightly before the first sound.
    heard: entries.filter(entry => within(window, entry.time - fedAt + 300)).map(({ text, matchedName, rule, outcome }) => ({ text, matchedName, rule, outcome })),
    drawn: screen.filter(item => within(window, item.at - fedAt)).map(({ kind, text }) => ({ kind, text })) }));
  const outside = entries.filter(entry => !windows.some(window => within(window, entry.time - fedAt + 300)));
  // Labels, recognized text and counts only, never audio.
  const dir = artifactsDir("voice-wake-word-recorded");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name + ".json"), JSON.stringify({ phrases, rows, outside }, null, 1));
  console.log(rows.map(row => `${row.voice}: "${row.said}" -> ${row.heard.map(e => `${e.rule} ${e.matchedName}: "${e.text}"`).join(" | ") || "nothing"}`).join("\n"));
  return { rows, outside, phrases, screen };
}
const within = (window: PlaylistWindow<Clip>, ms: number) => ms >= window.startMs && ms < window.endMs;

type Row = Awaited<ReturnType<typeof play>>["rows"][number];
/** One message, to the agent it was for, with what was said to them. The speech model can still mishear a later word. */
const reached = (row: Row) => row.heard.length === 1 && row.heard[0]!.matchedName === row.expected && /\b(?:check|run) the\b/iu.test(row.heard[0]!.text);
const models = process.env.MISSION_LONG_VOICE_MODELS;

test.skip(process.platform !== "darwin" || !models, "Requires installed macOS FluidAudio models");

test("recorded speech acts only when the wake word opens it", async ({ dashboard: page, daemon }) => {
  test.setTimeout(600_000);
  const clips = VOICES.flatMap((voice, i): Clip[] => [
    { voice, said: ["Steve, check the build."], expected: null },
    { voice, said: ["Houston, Quinn, check the build."], expected: "Quinn" },
    { voice, said: [["We should paint the kitchen this weekend.", "The last train leaves at nine.", "Carol, run the tests.", "Did you see the game last night?", "Luna, report status."][i]!], expected: null },
    { voice, said: [["Houston, Steve, run the tests.", "Houston, Carol, run the tests.", "Houston, Luna, run the tests.", "Um, Houston, Steve, run the tests.", "Houston, Carol, run the tests."][i]!],
      expected: ["Steve", "Carol", "Luna", "Steve", "Carol"][i]! },
    // The word after other talk with no pause: too late in the phrase to count.
    { voice, said: ["And so we drove all day Houston, Steve, check the logs."], expected: null },
  ]);
  const { rows, outside, screen } = await play(page, daemon, "gate", clips, { endOfSpeechMs: 1000, cancelSeconds: 1, afterS: 3.5 });

  expect(outside).toEqual([]);
  for (const row of rows.filter(row => !row.expected)) expect(row, `“${row.said}” must do nothing`).toMatchObject({ heard: [], drawn: [] });
  expect(screen.filter(item => /houston/iu.test(item.text)), "the wake word is never drawn").toEqual([]);
  const woken = rows.filter(row => row.expected);
  for (const row of woken) {
    expect(row.heard, "one phrase, woken").toHaveLength(1);
    expect(row.drawn.map(item => item.kind)).toEqual(expect.arrayContaining(["transcript", "card"]));
  }
  // The speech model can mishear a name past recognition. That may ask who the message is for, never guess.
  const missed = woken.filter(row => !reached(row));
  expect(missed.filter(row => row.heard[0]!.matchedName !== null)).toEqual([]);
  expect(missed.length, JSON.stringify(missed)).toBeLessThanOrEqual(1);
  console.log(`gate: ${rows.length - woken.length} clips did nothing, ${woken.length - missed.length} of ${woken.length} reached their agent`);
});

test("recorded speech keeps its message across a short breath during a countdown", async ({ dashboard: page, daemon }) => {
  test.setTimeout(600_000);
  const clips: Clip[] = [
    // This message counts down through the whole recording, so the listener ends each phrase after half a second.
    { voice: "Samantha", said: ["Houston, Carol, run the tests."], expected: "Carol" },
    ...VOICES.flatMap((voice): Clip[] => [
      { voice, said: ["Houston.", "Steve, check the build."], expected: "Steve" },
      { voice, said: ["Houston, Quinn.", "Check the logs."], expected: "Quinn" },
    ]),
    // Without the word the same phrase still does nothing.
    { voice: "Daniel", said: ["Steve, check the weather."], expected: null },
  ];
  const { rows, outside, phrases, screen } = await play(page, daemon, "breath", clips, { endOfSpeechMs: 2000, cancelSeconds: 30, afterS: 3 });

  expect(phrases, "the listener itself cut every message at its breath").toBe(clips.reduce((sum, clip) => sum + clip.said.length, 0));
  expect(outside).toEqual([]);
  expect(rows.at(-1)).toMatchObject({ heard: [], drawn: [] });
  expect(screen.filter(item => /houston/iu.test(item.text))).toEqual([]);
  expect(rows.filter(row => row.expected && !reached(row))).toEqual([]);
  console.log(`breath: ${clips.filter(clip => clip.said.length > 1).length} messages split in two, all sent whole`);
});
