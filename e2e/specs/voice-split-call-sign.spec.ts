import type { HeardEntry } from "../../src/shared/voice-routing.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { captureCard, holdToTalk, runningAgent } from "../fixtures/voice-cards.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * A recognizer can write the call sign Bugfix as two words, "Bug fix". Before the fix a push-to-talk
 * hold ignored it, or offered Buck (a sound-alike of "Bug") or Fig (after dropping "Bug" as a prefix).
 * No model tokens are spent: the agents are the faked SDK sessions.
 */
test("a push-to-talk hold that splits a call sign into two words opens that call sign's card, never a sound-alike's", async ({ daemon, dashboard: page }) => {
  for (const callSign of ["Bugfix", "Buck", "Fig"]) await runningAgent(page, daemon, callSign);
  const { hold, stop } = await holdToTalk(page, daemon);
  try {
    const text = "Bug fix, check the failing test.";
    await hold(text);
    const card = page.getByRole("status").filter({ hasText: "check the failing test." });
    await expect(card).toContainText("Bugfix");
    await expect(card).not.toContainText("Buck");
    await expect(card).not.toContainText("Fig");
    const sendNow = card.getByRole("button", { name: "Send now", exact: true });
    await expect(sendNow).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Who is this for?" })).toHaveCount(0);
    await page.mouse.move(0, 0);
    await captureCard(card, "split-call-sign-hold");

    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
    const entry = entries.find(row => row.text === text);
    expect(entry && { matchedName: entry.matchedName, suggested: entry.suggested, prefix: entry.prefix })
      .toEqual({ matchedName: "Bugfix", suggested: undefined, prefix: undefined });

    await sendNow.click();
    await expect.poll(() => withDaemonDb(daemon, db => db.prepare("SELECT spoken_words FROM session_spoken_turns").all().map(row => row.spoken_words)))
      .toEqual(["check the failing test."]);
  } finally {
    stop();
  }
});
