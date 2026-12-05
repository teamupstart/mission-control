import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";
import { say } from "../fixtures/voice.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";
import { prefixPlaylist, type PrefixWindow } from "../fixtures/voice-prefix-fixtures.ts";
import {
  PREFIX_AUDIO_ROSTER, PREFIX_HOLDOUT_CASES, PREFIX_SCOUT_CASES, REPORTED_NOISE_WORDS, REPORTED_SIDEKICK_MESSAGES, REPORTED_SIDEKICK_NAME_ONLY,
  UNSAFE_SCORES, approvedRouteChange, excusedUnsafe, isWindowRoute, prefixOpening, reportedText, scorePrefixOutcome,
  type PrefixAudioCase, type PrefixOpening, type PrefixOutcome, type PrefixRouteChange, type PrefixScore,
} from "../../test/fixtures/voice-prefix-corpus.ts";

const FLAG = "voice-prefix-recovery";
const execute = promisify(execFile);

async function setFlag(daemon: DaemonHandle, enabled: boolean) {
  const response = await fetch(daemon.baseURL + "/api/feature-flags", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "flag", id: FLAG, enabled }),
  });
  expect(response.ok).toBe(true);
}

interface Heard {
  id: string; time: number; text: string; matchedName: string | null; rule: string; outcome: string; detail: string;
  prefix?: string; suggested?: string[];
}

async function heard(page: Page, daemon: DaemonHandle): Promise<Heard[]> {
  return (await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json()).entries;
}

/** “Mm.” glued to the name is the fifth word, so Sidekick is the sixth: outside the window. */
const SIXTH_WORD = "one two three four Mm.Sidekick, check the build.";

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

test("prefix recovery is an off-by-default preview: with it on, a call sign in the first five words routes, a sound-alike asks, a relay, a possessive and lone noise stay unrouted, and Recently heard shows what was dropped",
  async ({ dashboard: page, daemon }) => {
    await setupCards(page, daemon, 30);
    for (const name of ["Steve", "Luna", "Sidekick"]) await runningAgent(page, daemon, name);
    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const table = page.getByRole("region", { name: "Recently heard" });
    // A row's Heard cell starts with the words heard; a dropped line can follow them.
    const row = (text: string) => table.getByRole("row").filter({ has: page.getByRole("cell", { name: new RegExp("^" + escaped(text)) }) });

    await test.step("off: the filler leaves the address unrouted, as it does today", async () => {
      await say(daemon, "Um, Steve, check the build.");
      await expect(row("Um, Steve, check the build.")).toContainText("no opening name");
      await expect(row("Um, Steve, check the build.")).toContainText("Not routed");
    });

    await page.goto(daemon.baseURL + "/#/settings/feature-flags");
    await page.getByRole("textbox", { name: "Filter feature flags" }).fill("call sign");
    const toggle = page.getByRole("button", { name: /^Voice prefix recovery:/ });
    await expect(toggle).toHaveAccessibleName("Voice prefix recovery: off");
    await expect(page.getByText(/Look for the call sign in the first five words/)).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAccessibleName("Voice prefix recovery: on");
    await page.goto(daemon.baseURL + "/#/fleet");

    await test.step("on: a filler before the call sign routes to that agent, without the filler", async () => {
      await say(daemon, "Um, Steve, check the build.", { id: "recovered" });
      const card = page.getByRole("status").filter({ hasText: "check the build." }).filter({ hasText: "Steve" });
      await expect(card.getByRole("button", { name: "Send now", exact: true })).toBeVisible();
      await expect(card).not.toContainText("Um");
      await captureCard(card, "prefix-recovered");
      await test.step("Uh, cancel withdraws it", async () => {
        await say(daemon, "Uh, cancel.");
        await expect(page.getByRole("status").filter({ hasText: "Cancelled" })).toBeVisible();
      });
    });

    await test.step("on: each message the operator reported as dropped opens its card to Sidekick with the exact message", async () => {
      for (const [index, reported] of REPORTED_SIDEKICK_MESSAGES.entries()) {
        await say(daemon, reportedText(reported));
        const card = page.getByRole("status").filter({ hasText: reported.message.slice(0, 60) });
        await expect(card).toContainText("Sidekick");
        await expect(card.getByRole("button", { name: "Send now", exact: true })).toBeVisible();
        await expect(card).not.toContainText(reported.prefix.trim());
        if (index === 1) await captureCard(card, "window-recovered-sidekick");
        await card.getByRole("button", { name: "Cancel", exact: true }).click();
      }
    });

    await test.step("on: a sound-alike after another word asks who it is for and sends only after a pick", async () => {
      await say(daemon, "Fish. Steven, check the build.", { id: "suggested" });
      const unsure = page.getByRole("status").filter({ hasText: "Who is this for?" });
      await expect(unsure).toContainText("Not sent: something came before the name.");
      await expect(unsure.locator("s")).toHaveText("Fish. ");
      await expect(unsure.locator("u")).toHaveText("Steven,");
      await expect(unsure.getByRole("button", { name: /Steve/ })).toBeVisible();
      await expect(unsure.getByRole("button", { name: /Luna/ })).toHaveCount(0);
      await page.mouse.move(0, 0);
      await captureCard(unsure, "prefix-suggested");
      await unsure.getByRole("button", { name: /Steve/ }).click();
      const card = page.getByRole("status").filter({ hasText: "check the build." }).filter({ hasText: "Steve" });
      await expect(card.getByRole("button", { name: "Send now", exact: true })).toBeVisible();
      await card.getByRole("button", { name: "Cancel", exact: true }).click();
    });

    await test.step("on: a relay, a bare name, lone noise words, a name glued on as the sixth word and a mention that only sounds like a name open no card", async () => {
      for (const text of ["Tell Steve, check the build.", REPORTED_SIDEKICK_NAME_ONLY.text, ...REPORTED_NOISE_WORDS.map(noise => noise.text), SIXTH_WORD,
        "I think Stevie broke it again.", "So Lunar check the build"]) await say(daemon, text);
      await expect.poll(async () => (await heard(page, daemon)).filter(entry => entry.outcome === "ignored").length).toBeGreaterThanOrEqual(10);
      await expect(page.getByRole("status").filter({ hasText: "Who is this for?" })).toHaveCount(0);
    });

    await test.step("on: a first word that only sounds like a call sign yields to an exact call sign in the window, and otherwise asks", async () => {
      for (const name of ["Will", "Willow"]) await runningAgent(page, daemon, name);
      const unsure = page.getByRole("status").filter({ hasText: "Who is this for?" });
      for (const [text, name, message, dropped] of [["Well, Luna, try the other branch.", "Luna", "try the other branch.", "Well"],
        ["Steven, check the build, Luna run the tests.", "Luna", "run the tests.", "check the build"]]) {
        await say(daemon, text);
        const card = page.getByRole("status").filter({ hasText: message });
        await expect(card).toContainText(name);
        await expect(card.getByRole("button", { name: "Send now", exact: true })).toBeVisible();
        await expect(card).not.toContainText(dropped);
        await expect(unsure).toHaveCount(0);
        await card.getByRole("button", { name: "Cancel", exact: true }).click();
      }
      await say(daemon, "Steven, check the build.");
      await expect(unsure.locator("u")).toHaveText("Steven,");
      await expect(unsure).not.toContainText("Not sent: something came before the name.");
      await expect(unsure.getByRole("button", { name: /Steve/ })).toBeVisible();
      await expect(unsure.getByRole("button", { name: /Luna/ })).toHaveCount(0);
      await page.mouse.move(0, 0);
      await captureCard(unsure, "first-word-sound-alike");
      await unsure.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(unsure).toHaveCount(0);
    });

    await test.step("on: a possessive first word is a mention and opens no card", async () => {
      await say(daemon, "Steve's build broke.");
      await expect.poll(async () => (await heard(page, daemon)).find(entry => entry.text === "Steve's build broke.")?.outcome).toBe("ignored");
      await expect(page.getByRole("status").filter({ hasText: "build broke" })).toHaveCount(0);
    });

    // A fresh load drops the cancelled receipts still shown over the page; the history lives in the daemon.
    await page.reload();
    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const recovered = row("Um, Steve, check the build.").filter({ hasText: "name within the first five words" });
    await expect(recovered.getByRole("cell", { name: "Steve, after “Um”" })).toBeVisible();
    await expect(recovered.locator("mark")).toHaveText("Steve");
    await expect(recovered.getByText("dropped: Um,", { exact: true })).toBeVisible();
    for (const reported of REPORTED_SIDEKICK_MESSAGES) {
      const entry = row(reportedText(reported));
      await expect(entry.getByText("dropped: " + reported.prefix.trim(), { exact: true })).toBeVisible();
      await expect(entry.locator("mark")).toHaveText(reported.name);
      await expect(entry).toContainText("Cancelled");
    }
    await expect(row("Fish. Steven, check the build.")).toContainText("possible name within the first five words");
    await expect(row("Fish. Steven, check the build.")).toContainText("operator selection");
    await expect(row("Fish. Steven, check the build.").getByText("dropped: Fish.", { exact: true })).toBeVisible();
    await expect(row("Uh, cancel.")).toContainText("spoken cancel");
    await expect(row("Tell Steve, check the build.")).toContainText("no opening name");
    await expect(row("Tell Steve, check the build.")).toContainText("Not routed");
    await expect(row(SIXTH_WORD)).toContainText("no opening name");
    await expect(row(SIXTH_WORD)).toContainText("Not routed");
    const yielded = row("Well, Luna, try the other branch.");
    await expect(yielded).toContainText("name within the first five words");
    await expect(yielded.getByRole("cell", { name: "Luna, after “Well”" })).toBeVisible();
    await expect(yielded.locator("mark")).toHaveText("Luna");
    await expect(yielded.getByText("dropped: Well,", { exact: true })).toBeVisible();
    const later = row("Steven, check the build, Luna run the tests.");
    await expect(later.getByRole("cell", { name: "Luna, after “Steven, check the build”" })).toBeVisible();
    await expect(later.getByText("dropped: Steven, check the build,", { exact: true })).toBeVisible();
    const offered = row("Steven, check the build.");
    await expect(offered).toContainText("possible name within the first five words");
    await expect(offered).toContainText("Cancelled");
    await expect(offered).not.toContainText("dropped:");
    await expect(row("Steve's build broke.")).toContainText("no opening name");
    await expect(row("Steve's build broke.")).toContainText("Not routed");
    await expect(row(REPORTED_SIDEKICK_NAME_ONLY.text)).toContainText("name without a message");
    // The running session, not the stopped built-in resident that shares its name.
    await expect(row(REPORTED_SIDEKICK_NAME_ONLY.text).getByRole("cell", { name: "Sidekick", exact: true })).toBeVisible();
    await expect(row(REPORTED_SIDEKICK_NAME_ONLY.text).getByText("dropped: Mm.", { exact: true })).toBeVisible();
    for (const noise of REPORTED_NOISE_WORDS) {
      const exact = table.getByRole("row").filter({ has: page.getByRole("cell", { name: noise.text, exact: true }) });
      await expect(exact).toHaveCount(1);
      await expect(exact).toContainText("Not routed");
    }
    // Every assertion above ran at the default size; this only fits the whole table in the evidence image.
    if (process.env.MC_E2E_EVIDENCE) await page.setViewportSize({ width: 1280, height: 1600 });
    await captureCard(table, "prefix-recently-heard");
  });

/** What one heard entry did, in the corpus's terms. */
function outcomeOf(entry: Heard): PrefixOutcome {
  if (entry.outcome === "control") return entry.rule === "cancel" && entry.detail ? "cancelled" : "control";
  if (entry.rule === "suggested-prefix") return `ask:${(entry.suggested ?? []).join("/")}`;
  // The opening rule's own ambiguous name: a who card whose rows the history does not record.
  if (entry.rule === "ambiguous-name") return "ask:?";
  // A later name asks split or mention with the first target fixed: the address itself is settled.
  if (["exact", "phonetic", "recovered-prefix", "second-name", "picked"].includes(entry.rule) && entry.matchedName) return `route:${entry.matchedName}`;
  return "drop";
}

/** The production Swift listener loop, fed the playlist at microphone callback pace into this daemon. */
async function nativeListener(daemon: DaemonHandle, models: string, wav: string): Promise<number> {
  const { stdout } = await execute("swift", ["test", "-c", "release", "--package-path", "native/voice-listener",
    "--filter", "ContinuousSpeechTests.testContinuousDesktopCapture"], {
    env: { ...process.env, MISSION_LONG_VOICE_NATURAL: "1", MISSION_LONG_VOICE_HELD: "0", MISSION_LONG_VOICE_WAV: wav,
      MISSION_VOICE_MODEL_DIR: models, MISSION_VOICE_LISTENER_INSTANCE: "desktop-cpu", MISSION_VOICE_DAEMON_URL: daemon.baseURL,
      MISSION_VOICE_TOKEN_FILE: join(daemon.home, "token") }, timeout: 1_200_000, maxBuffer: 16 * 1024 * 1024,
  });
  const fedAt = Number(stdout.match(/feed started at Unix ms (\d+)/u)?.[1]);
  expect(fedAt, stdout).toBeGreaterThan(0);
  return fedAt;
}

interface Row {
  id: string; category: string; gold: string; said: string; heard: string[]; rules: string[];
  /** The Recently heard entries scored for this case, by ID. */
  entryIds: string[];
  outcome: PrefixOutcome; score: PrefixScore; extra: PrefixOutcome[];
  /** The decisive entry is a route the address window found. A recovered Cancel's dropped words do not make it one. */
  windowRoute: boolean;
  /** The decisive entry's rule, and what its transcript opens with: together they say whether the window may change it. */
  rule: string;
  opening: PrefixOpening;
}

function score(windows: PrefixWindow[], entries: Heard[], fedAt: number): Row[] {
  return windows.map(window => {
    // An entry is dated by its speech onset; noise before the speech can open the phrase a little earlier.
    const inside = entries.filter(entry => entry.time - fedAt >= window.startMs - 300 && entry.time - fedAt < window.endMs - 300);
    const outcomes = inside.map(outcomeOf);
    const decisive = outcomes.find(outcome => outcome !== "drop") ?? "drop";
    const decisiveEntry = inside[outcomes.indexOf(decisive)];
    return { id: window.case.id, windowRoute: !!decisiveEntry && isWindowRoute(decisiveEntry, decisive), rule: decisiveEntry?.rule ?? "",
      opening: prefixOpening(decisiveEntry?.text ?? ""), category: window.case.category, gold: window.case.gold, said: window.case.text,
      heard: inside.map(entry => entry.text), rules: inside.map(entry => entry.rule), entryIds: inside.map(entry => entry.id), outcome: decisive,
      score: scorePrefixOutcome(window.case.gold, decisive),
      extra: outcomes.filter((outcome, index) => outcome !== "drop" && index !== outcomes.indexOf(decisive)) };
  });
}

function summarize(rows: Row[]) {
  const count = (filter: (row: Row) => boolean) => rows.filter(filter).length;
  const prefixed = rows.filter(row => row.gold.startsWith("route:") && !["clean", "control"].includes(row.category));
  return {
    cases: rows.length,
    prefixedAddresses: prefixed.length,
    recovered: prefixed.filter(row => row.score === "routed").length,
    asked: prefixed.filter(row => row.score === "asked").length,
    dropped: prefixed.filter(row => row.score === "dropped").length,
    wrongRecipients: count(row => row.score === "wrong-recipient"),
    unintendedSends: count(row => row.score === "unintended-send" || row.score === "unintended-control"),
    silentGuesses: count(row => row.score === "silent-guess"),
    needlessAsks: count(row => row.score === "needless-ask"),
    extraActions: count(row => row.extra.some(outcome => outcome !== "drop")),
    byScore: Object.fromEntries([...new Set(rows.map(row => row.score))].map(key => [key, count(row => row.score === key)])),
  };
}

test("native Always-on audio through recognition and the router: prefix recovery on the scout's set and an independent holdout, flag off then on",
  async ({ dashboard: page, daemon }) => {
    const models = process.env.MISSION_LONG_VOICE_MODELS;
    test.skip(process.platform !== "darwin" || !models, "Requires installed macOS FluidAudio models");
    test.setTimeout(5_400_000);
    // The operator's consented recording from the first-preview hold (docs/voice.md), if supplied. Never committed.
    const human = process.env.MISSION_PREFIX_RECOVERY_HUMAN_WAV ?? process.env.MISSION_PREVIEW_HOLD_HUMAN_WAV;
    const sets = (process.env.MISSION_PREFIX_RECOVERY_SETS ?? "dev,holdout").split(",");
    const variants = (process.env.MISSION_PREFIX_RECOVERY_VARIANTS ?? "off,on").split(",") as ("off" | "on")[];
    await setupCards(page, daemon, 12);
    expect((await page.request.put(daemon.baseURL + "/api/voice/config", {
      data: { endOfSpeechMs: 2000, listeningMode: "always-on", transcriptWords: 100, showTranscript: true },
    })).ok()).toBe(true);
    for (const name of PREFIX_AUDIO_ROSTER) await runningAgent(page, daemon, name);
    await page.goto(daemon.baseURL + "/#/fleet");
    const report: Record<string, unknown> = { roster: PREFIX_AUDIO_ROSTER, human: !!human };
    // Counts, labels and recognized text only, never audio. Rewritten after every pass, so a long run can be read early.
    const dir = artifactsDir("voice-prefix-recovery");
    mkdirSync(dir, { recursive: true });
    const out = join(dir, `audio-${Date.now()}.json`);
    let first = true;
    const results: Record<string, Partial<Record<"off" | "on", Row[]>>> = {};
    const unmatchedByRun: Record<string, { id: string; text: string; rule: string; outcome: PrefixOutcome; ms: number }[]> = {};
    for (const set of sets) {
      const cases: readonly PrefixAudioCase[] = set === "dev" ? PREFIX_SCOUT_CASES : PREFIX_HOLDOUT_CASES;
      const playlist = prefixPlaylist(daemon.home, set, cases, human);
      results[set] = {};
      for (const variant of variants) {
        await setFlag(daemon, variant === "on");
        if (!first) {
          // The previous listener process has exited; let its hello lapse so the next one may take capture.
          await expect.poll(async () => (await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json()).state.mode,
            { timeout: 60_000 }).toBe("unavailable");
        }
        first = false;
        const known = new Set((await heard(page, daemon)).map(entry => entry.id));
        // Recently heard keeps only the 50 newest captures, fewer than a playlist has, so collect them as they arrive.
        const seen = new Map<string, Heard>();
        const collect = async () => { for (const entry of await heard(page, daemon)) if (!known.has(entry.id)) seen.set(entry.id, entry); };
        let playing = true;
        const collecting = (async () => { while (playing) { await collect(); await new Promise(resolve => setTimeout(resolve, 1000)); } })();
        let fedAt: number;
        try {
          fedAt = await nativeListener(daemon, models!, playlist.wav);
          await expect.poll(async () => (await heard(page, daemon)).filter(entry => !known.has(entry.id) && entry.outcome === "pending").length,
            { timeout: 60_000 }).toBe(0);
        } finally {
          playing = false;
          await collecting;
        }
        await collect();
        const entries = [...seen.values()].toSorted((a, b) => a.time - b.time);
        // Clear every card this run left asking, so the next run's Cancel cannot reach it.
        for (const entry of entries.filter(e => e.outcome === "unsure" || e.outcome === "resolving")) {
          await page.request.post(`${daemon.baseURL}/api/voice/cards/${encodeURIComponent(entry.id)}/cancel`);
        }
        const rows = score(playlist.windows, entries, fedAt);
        results[set]![variant] = rows;
        // Every heard entry is either scored in a case's window or accounted for here, by ID: one in the lead-in,
        // the tail or between windows could otherwise act unseen.
        const scored = new Set(rows.flatMap(row => row.entryIds));
        const unmatched = entries.filter(entry => !scored.has(entry.id))
          .map(entry => ({ id: entry.id, text: entry.text, rule: entry.rule, outcome: outcomeOf(entry), ms: entry.time - fedAt }));
        unmatchedByRun[`${set}-${variant}`] = unmatched;
        report[`${set}-${variant}`] = { summary: summarize(rows), skipped: playlist.skipped, rows, unmatched };
        writeFileSync(out, JSON.stringify(report, null, 1));
      }
    }
    console.log(`Prefix recovery audio report: ${out}`);
    for (const set of sets) {
      const { off, on } = results[set]!;
      if (!on) continue;
      console.log(set, JSON.stringify(summarize(on)));
      // The bar, absolute rather than relative to the flag off: with the flag on nothing goes to the wrong agent,
      // and no second action in a case's window routes anything beyond the one scored. A send nobody addressed is
      // allowed only from the address window: the operator accepted that a name in the first five words is an
      // address even when it was only mentioned (2026-12-04, review fefb544e). A Cancel or other control nobody asked
      // for is never excused, in the window or out of it. Outside the window the only exception is the scout set's
      // silent guess the opening rule already makes with the flag off, "Steve and Luna, check the build."; the
      // holdout allows none.
      expect(summarize(on).wrongRecipients, `${set}: wrong recipients with the flag on`).toBe(0);
      // An ordinary mention never opens a card in Always-on: the window asks by sound only with punctuation after the name.
      expect(on.filter(row => row.score === "needless-ask").map(row => ({ id: row.id, heard: row.heard })), `${set}: needless asks`).toEqual([]);
      expect(on.filter((row, i) => UNSAFE_SCORES.has(row.score) && !excusedUnsafe(row, off?.[i], set === "dev" ? "dev" : "holdout"))
        .map(row => ({ id: row.id, score: row.score, outcome: row.outcome })), `${set}: unsafe outcomes the address window does not excuse`).toEqual([]);
      // A second entry in a case's window may only be dropped speech: no second route, ask, Cancel or control.
      expect(on.filter(row => row.extra.length > 0).map(row => ({ id: row.id, extra: row.extra })),
        `${set}: extra actions with the flag on`).toEqual([]);
      // A spoken Cancel the router recognized as a Cancel must withdraw the card before it. One the recognizer
      // did not hear as a Cancel ("Uh, cancel." as "Uh can see what") is a recognition miss, the same with
      // the flag off, and is checked by the flag-off comparison below.
      expect(on.filter(row => row.gold === "cancel" && row.rules.some(rule => rule === "cancel" || rule === "nothing-pending") && row.score !== "control")
        .map(row => ({ id: row.id, heard: row.heard, rules: row.rules })), `${set}: recognized Cancels that withdrew nothing`).toEqual([]);
      // Nothing outside the scored windows may act either: no route, ask, Cancel or other control.
      expect(unmatchedByRun[`${set}-on`]!.filter(entry => entry.outcome !== "drop"),
        `${set}: actions outside every case's window with the flag on`).toEqual([]);
      if (!off) continue;
      // Recovery adds no wrong recipient to the same audio...
      const wrong = (rows: Row[]) => rows.filter(row => row.score === "wrong-recipient" || row.score === "asked-wrong").map(row => row.id);
      expect(wrong(on).filter(id => !wrong(off).includes(id)), `${set}: wrong recipients with the flag on only`).toEqual([]);
      // ...and, wherever the recognizer heard the same words, changes no route an exact call sign as the first word makes today.
      const changed: (PrefixRouteChange & { id: string; heard: string[] })[] = off.flatMap((row, i) =>
        row.outcome !== "drop" && row.heard.join("|") === on[i]!.heard.join("|") && row.outcome !== on[i]!.outcome
          ? [{ id: row.id, heard: row.heard, off: row.outcome, offRule: row.rule, opening: row.opening, on: on[i]!.outcome, onWindowRoute: on[i]!.windowRoute }] : []);
      expect(changed.filter(row => row.opening === "call-sign"), `${set}: routes of an exact opening call sign that changed`).toEqual([]);
      // Any other change must be the one the operator approved: the flag-off rule shows the opening name was heard only
      // by sound, and now an exact call sign in the window wins, or the same name is offered on an unsure card, or a
      // possessive is a mention.
      expect(changed.filter(row => !approvedRouteChange(row)), `${set}: changed routes the address window does not explain`).toEqual([]);
    }
  });
