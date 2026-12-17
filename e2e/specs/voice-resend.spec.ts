import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";
import { say } from "../fixtures/voice.ts";
import { runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";
import { nativeListener } from "../fixtures/voice-native-listener.ts";
import { prefixPlaylist } from "../fixtures/voice-prefix-fixtures.ts";
import { RESEND_DEV_CASES, RESEND_HOLDOUT_CASES, scoreResend, type ResendCase, type ResendOutcome } from "../../test/fixtures/voice-resend-corpus.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";

// Resending a lost voice message (docs/voice.md#resending-a-lost-message): "send that to Luna" sends
// the words of the last undelivered voice message to Luna, after a card that always counts down.

async function evidence(target: Page | Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-resend");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: join(dir, name + ".png") });
}

// These tests compare the delivered words exactly. Spoken inbox announcements is on by default and
// adds its spoken-reply request line to a spoken message, so every test here switches it off.
test.beforeEach(async ({ daemon }) => { await setFeatureFlag(daemon.baseURL, "voice-spoken-replies", false); });

test("send that to Luna resends a message a stopped resident never received, once, and Recently heard links the two",
  async ({ dashboard: page, daemon }) => {
    await setupCards(page, daemon, 3);
    const luna = await runningAgent(page, daemon, "Luna");
    const resident = await page.request.post(daemon.baseURL + "/api/residents/profiles", { data: { settings: { loop: { enabled: true },
      identity: { name: "Steve", description: "Reviews builds" }, persona: { personaId: "builtin:code-risk-reviewer" },
    } } });
    expect(resident.ok(), await resident.text()).toBe(true);
    const toast = (text: string | RegExp) => page.getByRole("status").filter({ hasText: text });

    await test.step("Steve isn't running, so nobody receives the message", async () => {
      await say(daemon, "Steve, check the build");
      await expect(toast("Steve isn't running")).toContainText("Nothing was sent");
    });

    await test.step("the resend card names Luna, the words and their first fate, and counts down", async () => {
      await say(daemon, "send that to Luna");
      const card = toast("Resend to");
      await expect(card).toContainText("Resend to Luna");
      await expect(card).toContainText("check the build");
      await expect(card).toContainText(/Heard \d+ s ago · first for Steve, who isn't running/u);
      await expect(card.getByRole("button", { name: "Cancel" })).toBeVisible();
      await evidence(card, "resend-card");
      // After the window the ordinary spoken path delivers it.
      const receipt = toast(/Sent to Luna|Queued for Luna/u).filter({ hasText: "resent" });
      await expect(receipt).toBeVisible({ timeout: 15_000 });
      await evidence(receipt, "resend-receipt");
    });

    await test.step("Luna's conversation has exactly the words, marked Spoken", async () => {
      await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: luna.name }).first().click();
      const spoken = page.getByRole("article").filter({ has: page.getByText("Spoken", { exact: true }), hasText: "check the build" });
      await expect(spoken).toBeVisible({ timeout: 30_000 });
      await spoken.getByText("What the agent received", { exact: true }).click();
      await expect(spoken.locator(".review-received-text")).toHaveText("check the build");
      await evidence(spoken, "luna-conversation");
    });

    await test.step("saying it again sends nothing and says it was already resent", async () => {
      await say(daemon, "send that to Luna");
      const notice = toast("Already resent.");
      await expect(notice).toContainText(/Already resent\. That message was resent to Luna \d+ seconds? ago\./u);
      await evidence(notice, "already-resent");
    });

    await test.step("Steve, send that last message to Luna is a message to Steve, as it always was", async () => {
      await say(daemon, "Steve, send that last message to Luna");
      const card = toast("send that last message to Luna");
      await expect(card).toContainText("To Steve");
      await expect(card).not.toContainText("Resend");
      await card.getByRole("button", { name: "Cancel" }).click();
      await expect(card).toHaveCount(0);
    });

    await test.step("Recently heard links the source to its resend and the command to its source", async () => {
      await openVoiceTab(page, "Recently heard", daemon.baseURL);
      const table = page.getByRole("region", { name: "Recently heard" });
      const source = table.getByRole("row").filter({ hasText: "Steve, check the build" });
      await expect(source).toContainText(/Resent to Luna \d+s ago/u);
      const command = table.getByRole("row").filter({ hasText: /Resends “check the build”, heard \d+s ago/u });
      await expect(command).toHaveCount(1);
      await expect(command).toContainText("resend command");
      await expect(table.getByRole("row").filter({ hasText: "already resent" })).toHaveCount(1);
      await expect(table.getByRole("button", { name: /Send/u })).toHaveCount(0);
      await evidence(table, "recently-heard");
    });

    await test.step("with nothing eligible the notice names the reason", async () => {
      await page.getByRole("region", { name: "Recently heard" }).getByRole("button", { name: "Clear" }).click();
      await expect(page.getByRole("region", { name: "Recently heard" }).getByText("Nothing heard yet.")).toBeVisible();
      await say(daemon, "send that to Luna");
      const notice = toast("Nothing to resend.");
      await expect(notice).toContainText(/^Nothing to resend\. No unsent voice message since Recently heard was cleared at \d\d:\d\d\.$/u);
      await evidence(notice, "nothing-to-resend");
    });
  });

interface Heard { id: string; time: number; text: string; rule: string; outcome: string; matchedName: string | null }

/**
 * What the router did with one case's entries, in the corpus's terms: the resend command it heard (a
 * refusal still names its recipient; an ask names none), or otherwise the agent a message reached.
 */
function outcomeOf(inside: readonly Heard[]): ResendOutcome {
  const command = inside.find(entry => entry.rule === "resend" || entry.rule.startsWith("resend-"));
  if (command) return command.rule === "resend-no-recipient" ? "resend-none" : command.matchedName ? `resend:${command.matchedName}` : "ask";
  const message = inside.find(entry => entry.matchedName);
  return message ? `message:${message.matchedName}` : "other";
}

/**
 * The roster the native cases name, all running. Nova is kept for the voice practice agent that
 * stops, so no dispatched agent can answer to it and the cases that name it are left out.
 */
const NATIVE_ROSTER = ["Luna", "Sage", "Steve", "Atlas", "Quinn", "Rowan", "Max"];

test("native Always-on audio through recognition and the router: how each resend and none phrase is transcribed and routed",
  async ({ dashboard: page, daemon }) => {
    const models = process.env.MISSION_LONG_VOICE_MODELS;
    test.skip(process.platform !== "darwin" || !models, "Requires installed macOS FluidAudio models");
    test.setTimeout(2_400_000);
    await setupCards(page, daemon, 30);
    expect((await page.request.put(daemon.baseURL + "/api/voice/config", {
      data: { endOfSpeechMs: 2000, listeningMode: "always-on", transcriptWords: 100, showTranscript: true },
    })).ok()).toBe(true);
    for (const name of NATIVE_ROSTER) await runningAgent(page, daemon, name);
    // The cases on this roster, resend phrases first, so a misheard one cannot become the source of the next.
    const onRoster = (item: ResendCase) => !item.roster && (item.gold === "none" || NATIVE_ROSTER.some(name => item.gold.endsWith(":" + name)));
    const cases = [...RESEND_DEV_CASES, ...RESEND_HOLDOUT_CASES].filter(onRoster)
      .toSorted((a, b) => Number(b.gold.startsWith("resend:")) - Number(a.gold.startsWith("resend:")));
    // Two macOS voices, alternating.
    const playlist = prefixPlaylist(daemon.home, "resend", cases.map((item, index) => ({ id: item.id, category: "resend", text: item.text,
      gold: "none" as const, voice: index % 2 ? "Daniel" : "Samantha" })));
    const known = new Set(((await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json()).entries as Heard[]).map(entry => entry.id));
    const seen = new Map<string, Heard>();
    const collect = async () => {
      for (const entry of (await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json()).entries as Heard[]) {
        if (!known.has(entry.id)) seen.set(entry.id, entry);
      }
    };
    let playing = true;
    const collecting = (async () => { while (playing) { await collect(); await new Promise(resolve => setTimeout(resolve, 1000)); } })();
    let fedAt: number;
    try {
      fedAt = await nativeListener(daemon, models!, playlist.wav);
    } finally {
      playing = false;
      await collecting;
    }
    await collect();
    const entries = [...seen.values()];
    // Nothing this run opened may deliver after it.
    for (const entry of entries.filter(e => ["pending", "unsure", "resolving"].includes(e.outcome))) {
      await page.request.post(`${daemon.baseURL}/api/voice/cards/${encodeURIComponent(entry.id)}/cancel`);
    }
    const rows = playlist.windows.map(window => {
      const item = cases.find(candidate => candidate.id === window.case.id)!;
      const inside = entries.filter(entry => entry.time - fedAt >= window.startMs - 300 && entry.time - fedAt < window.endMs - 300);
      const outcome = outcomeOf(inside);
      return { id: item.id, gold: item.gold, said: item.text, heard: inside.map(entry => entry.text), rules: inside.map(entry => entry.rule),
        outcome, score: scoreResend(item.gold, outcome) };
    });
    const resends = rows.filter(row => row.gold.startsWith("resend:"));
    // Scored as the unit corpus is: a misheard phrase that routes as it would without the grammar is a miss,
    // and only a resend nobody meant, or to the wrong agent, is unsafe.
    const report = { roster: NATIVE_ROSTER, rows, resendHits: resends.filter(row => row.score === "hit").length, resends: resends.length,
      misses: rows.filter(row => row.score === "miss").map(row => row.id), unsafe: rows.filter(row => row.score === "unsafe").map(row => row.id) };
    const dir = artifactsDir("voice-resend");
    mkdirSync(dir, { recursive: true });
    const out = join(dir, `audio-${Date.now()}.json`);
    writeFileSync(out, JSON.stringify(report, null, 1));
    console.log(`Resend audio report: ${out}`);
    // Nothing meant as a message or as ambient speech became a resend, and no resend reached the wrong agent.
    expect(report.unsafe).toEqual([]);
  });
