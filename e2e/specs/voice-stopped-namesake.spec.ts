import type { Page } from "@playwright/test";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { say } from "../fixtures/voice.ts";
import type { SpokenName } from "../../src/shared/voice-names.ts";

// A name nobody can deliver to is not a choice: with Steve running and the resident Homer stopped,
// a sentence naming both goes to Steve with no card asking who or whether to split.

const SENTENCE = "Steve, check the build, and Homer, review the PR";

async function stoppedResident(page: Page, daemon: DaemonHandle, name: string) {
  const created = await page.request.post(daemon.baseURL + "/api/residents/profiles", { data: { settings: { loop: { enabled: true },
    identity: { name, description: "Reviews pull requests" }, persona: { personaId: "builtin:code-risk-reviewer" },
  } } });
  expect(created.ok(), await created.text()).toBe(true);
  await expect.poll(async () => {
    const roster: SpokenName[] = (await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json()).state.roster;
    return roster.find(row => row.name === name)?.state;
  }).toBe("not-running");
}

async function heardEntry(page: Page, daemon: DaemonHandle, text: string) {
  const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as
    { entries: { text: string; rule: string; matchedName: string | null; outcome: string }[] };
  return entries.find(entry => entry.text === text);
}

test("a sentence naming a running session and a stopped resident goes to the running one without asking", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  await runningAgent(page, daemon, "Steve");
  await stoppedResident(page, daemon, "Homer");
  await say(daemon, SENTENCE);
  const card = page.getByRole("status").filter({ hasText: "check the build, and Homer, review the PR" });
  await expect(card.getByRole("button", { name: "Send now" })).toBeVisible();
  await expect(card).toContainText("Steve");
  await expect(page.getByRole("status").filter({ hasText: "Who is this for?" })).toHaveCount(0);
  await captureCard(card, "stopped-namesake-routes");
  await card.getByRole("button", { name: "Send now" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Sent to Steve" })).toBeVisible();
  // Recently heard records it as any exact address to Steve.
  await expect.poll(async () => {
    const entry = await heardEntry(page, daemon, SENTENCE);
    return entry && [entry.rule, entry.matchedName, entry.outcome];
  }).toEqual(["exact", "Steve", "sent"]);
});

test("a sentence naming two running agents still asks who or whether to split", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  for (const name of ["Steve", "Homer"]) await runningAgent(page, daemon, name);
  await say(daemon, SENTENCE);
  const unsure = page.getByRole("status").filter({ hasText: "Who is this for?" });
  await expect(unsure.getByRole("button", { name: /Steve/ })).toBeVisible();
  await expect(unsure.getByRole("button", { name: /Homer/ })).toBeVisible();
  await expect(unsure.getByRole("button", { name: "Send now" })).toHaveCount(0);
  await captureCard(unsure, "two-running-asks");
});

test("a message whose only target is a stopped resident still reports it isn't running", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  await stoppedResident(page, daemon, "Homer");
  await say(daemon, "Homer, review the PR");
  const pending = page.getByRole("status").filter({ hasText: "review the PR" });
  await pending.getByRole("button", { name: "Send now" }).click();
  const card = page.getByRole("status").filter({ hasText: "Homer isn't running" });
  await expect(card).toContainText("Nothing was sent");
  await expect(card).toContainText("Relaunch, then say it again.");
  await expect(card.getByRole("button", { name: "Relaunch Homer" })).toBeVisible();
  await captureCard(card, "stopped-only-target");
});
