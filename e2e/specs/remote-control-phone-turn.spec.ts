import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";

import { REMOTE_CONTROL_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";

/**
 * A message the operator types on the phone into a Remote Control session (`remote-control`
 * preview, Phase 4 of docs/plans/remote-control-sdk-sessions), through the picked mock-up view 6:
 * the turn reads as the operator's own ("you"), in its own cyan, tagged "via Remote Control
 * (Android)" in both renderings, the card works while it runs and idles after, and Goal takes it
 * as the operator's steering.
 *
 * The CLI is the e2e fake (`fake-claude.mjs`): a `remote-control-phone-prompt.json` in the record
 * dir makes it type the prompt the way the real CLI reports a phone message (lifecycle frames, the
 * SDK prompt hook, the transcript row), and holds the turn until `remote-control-phone-release`.
 * Nothing reaches claude.ai or spends a token.
 */

const EVIDENCE_TOPIC = "remote-control-phone-turn";
const EVIDENCE = artifactsDir(EVIDENCE_TOPIC);
const PHONE_TEXT = "use the staging database for the migration test";

async function capture(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/${EVIDENCE_TOPIC}/${name}.png`);
}

interface SessionView {
  state: string;
  remoteControl?: { state: string };
  goal: { focus?: string | null; promptRevision?: number } | null;
}

async function onlySession(daemon: DaemonHandle): Promise<SessionView> {
  const response = await fetch(`${daemon.baseURL}/api/sessions`);
  const sessions = await response.json() as SessionView[];
  return sessions[0]!;
}

async function dispatch(page: Page, daemon: DaemonHandle, task: string): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(task);
  await dialog.getByLabel("Kind").selectOption("ship");
  // No post-work Workflow: this repository is not allowlisted for Live delivery.
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
}

async function setView(page: Page, card: Locator, view: "Chat" | "Terminal"): Promise<void> {
  const toggle = card.locator(".detail-tabs").getByRole("button", { name: "Conversation view" });
  if ((await toggle.getAttribute("aria-label")) === `Conversation view: ${view}`) return;
  await toggle.click();
  await page.getByRole("menuitemradio", { name: view }).click();
  await expect(toggle).toHaveAttribute("aria-label", `Conversation view: ${view}`);
}

test.describe("a Remote Control session", () => {
  test("a phone message shows as the operator's tagged turn, works the card until its reply, and steers Goal", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, true);
    await dispatch(page, daemon, "prepare the users table migration");

    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const card = page.locator(".console-detail");
    await expect(card).toContainText("Agent SDK");
    // The opening turn finished: the session is idle before the phone speaks.
    await expect.poll(async () => (await onlySession(daemon)).state, { timeout: 30_000 }).toBe("idle");
    const revisionBefore = (await onlySession(daemon)).goal?.promptRevision ?? 0;

    const toggle = card.getByRole("switch", { name: "Remote Control" });
    await toggle.click();
    await page.getByRole("dialog", { name: /^Turn on Remote Control/ }).getByRole("button", { name: "Turn on Remote Control" }).click();
    await expect(card.getByRole("status").filter({ hasText: "Remote Control on" })).toBeVisible();

    // The operator types on the phone.
    writeFileSync(join(daemon.recordDir, "remote-control-phone-prompt.json"), JSON.stringify({ text: PHONE_TEXT, platform: "android" }));

    // Terminal rendering: the operator on claude.ai, in cyan, with the device named.
    await setView(page, card, "Terminal");
    const terminal = card.getByRole("region", { name: "Conversation terminal" });
    const phoneTurn = terminal.getByRole("article", { name: "you" }).filter({ hasText: PHONE_TEXT });
    await expect(phoneTurn).toBeVisible({ timeout: 30_000 });
    await expect(phoneTurn).toHaveAttribute("aria-label", "you");
    await expect(phoneTurn.locator(".pty-host")).toHaveText("you@claude.ai");
    await expect(phoneTurn.getByText("via Remote Control (Android)", { exact: true })).toBeVisible();
    await expect(phoneTurn).toHaveClass(/pty-remote/);

    // The turn is running: the card works until the reply, then idles.
    await expect.poll(async () => (await onlySession(daemon)).state).toBe("working");
    await expect(card.getByRole("region", { name: "Session status" })).toContainText(/claude: (working|running)/);
    await capture(card, "01-terminal-phone-turn-working");

    writeFileSync(join(daemon.recordDir, "remote-control-phone-release"), "");
    await expect(terminal.getByText(`Phone reply: ${PHONE_TEXT}`)).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await onlySession(daemon)).state, { timeout: 30_000 }).toBe("idle");
    expect((await onlySession(daemon)).remoteControl?.state).toBe("on");

    // Goal took the phone words as the operator's steering, exactly once.
    await expect.poll(async () => (await onlySession(daemon)).goal?.promptRevision ?? 0, { timeout: 30_000 }).toBe(revisionBefore + 1);

    // Chat rendering: still "you", in its own cyan, with the same tag.
    await setView(page, card, "Chat");
    // The reply quotes the words, so the turn is found by its author as well.
    const bubble = card.getByRole("article", { name: "you" }).filter({ hasText: PHONE_TEXT });
    await expect(bubble).toBeVisible();
    await expect(bubble).toHaveAttribute("aria-label", "you");
    await expect(bubble).toHaveClass(/turn-user/);
    await expect(bubble).toHaveClass(/turn-remote/);
    await expect(bubble.locator(".turn-role")).toContainText("via Remote Control (Android)");
    await capture(card, "02-chat-phone-turn");

    // The card's quiet Remote mark (Phase 3, D23) is on the board tile while Remote Control is on.
    await fetch(`${daemon.baseURL}/api/ui/config`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ layout: "board" }),
    });
    await page.reload();
    const tile = page.locator(".tile").filter({ hasText: /prepare the users table migration/i });
    await expect(tile.locator(".tile-foot")).toContainText("Remote");
    await capture(tile, "03-card-remote-mark");
    await fetch(`${daemon.baseURL}/api/ui/config`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ layout: "console" }),
    });

    // With the preview off the same turn is the operator's plain turn: no tag anywhere.
    await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, false);
    await page.reload();
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    await setView(page, page.locator(".console-detail"), "Chat");
    const plain = page.locator(".console-detail").getByRole("article", { name: "you" }).filter({ hasText: PHONE_TEXT });
    await expect(plain).toBeVisible();
    await expect(plain).toHaveAttribute("aria-label", "you");
    await expect(plain).not.toHaveClass(/turn-remote/);
    await expect(page.locator(".console-detail").getByText("via Remote Control (Android)")).toHaveCount(0);
  });
});
