import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: the keyboard path through the Replies reads correctly in both skins. Keyboard
 * focus on Mark read is visible and its tooltip names Cmd+Enter; after the chord the next Reply is
 * the selected row, with the "Moved on" line and focus ready on the pane; and a conversation card's
 * Mark N read names Cmd+Enter in its tooltip only while no original is selected (once one is, that
 * original's own Mark read is the default). Each state is captured in Orca Dark and Orca Light when
 * `MC_E2E_EVIDENCE=1`, and the words and focus are asserted either way.
 *
 * Real daemon, routes and SSE, and the built dashboard. Replies are seeded as `ReplyManager` files
 * them, because filing one for real is a spoken round trip through the voice listener.
 */

const EVIDENCE = artifactsDir("inbox-cmd-enter-visual");

async function capture(page: Page, target: Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`), animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/inbox-cmd-enter-visual/${name}.png`);
}

async function setFlag(daemon: DaemonHandle, id: string, enabled: boolean): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "flag", id, enabled }),
  });
  expect(res.ok, `${id}: ${res.status}`).toBe(true);
}

async function setSkin(daemon: DaemonHandle, skin: "orca-dark" | "orca-light"): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ skin }),
  });
  expect(res.ok).toBe(true);
}

async function seeded(page: Page, daemon: DaemonHandle, names: readonly string[], key: (name: string) => string | null): Promise<void> {
  await setFlag(daemon, "voice", true);
  await setFlag(daemon, "voice-spoken-replies", true);
  await setFlag(daemon, "voice-inbox-replies", false);
  const created = await page.request.post(`${daemon.baseURL}/api/tasks`, { data: {
    repoRoot: daemon.repo, title: "Probe session", intent: "probe session", kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  } });
  const task = await created.json() as Task;
  let session!: Session;
  await expect.poll(async () => {
    session = ((await (await page.request.get(`${daemon.baseURL}/api/sessions`)).json()) as Session[]).find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  const at = Date.now();
  names.forEach((name, index) => withDaemonDb(daemon, db => db.prepare(`INSERT INTO voice_replies (request_id, session_id, speaker_key, voice_id, author_name,
      author_spoken_name, task_id, repository, channel, written_text, takeaway, state, staged_at, confirmed_at, filed_at, conversation_key)
    VALUES (?, ?, ?, 'supertonic-3/F1', 'Probe session', 'Finch', ?, ?, 'voice', ?, ?, 'filed', ?, ?, ?, ?)`)
    .run(`r-${name}`, session.id, `session:${session.id}`, task.id, daemon.repo, `Reply ${name} text.`, `Reply ${name} text.`, at + index, at + index, at + index, key(name))));
  await setFlag(daemon, "voice-inbox-replies", true);
}

async function openInbox(page: Page, daemon: DaemonHandle): Promise<Locator> {
  await page.goto(daemon.baseURL + "/#/fleet");
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toRead = page.locator("button.pulse-seg", { hasText: "to read" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toRead.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

const focusRing = (button: Locator) => button.evaluate((node) => {
  const style = getComputedStyle(node);
  return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, boxShadow: style.boxShadow };
});

for (const skin of ["orca-dark", "orca-light"] as const) {
  test(`${skin}: Mark read shows keyboard focus and a Cmd+Enter tooltip, and the chord leaves the next Reply selected`, async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1400, height: 900 });
    await setSkin(daemon, skin);
    await seeded(page, daemon, ["alpha", "bravo", "charlie"], () => null);
    const inbox = await openInbox(page, daemon);
    const pane = inbox.getByRole("region", { name: "Selected item" });
    const list = inbox.getByRole("listbox", { name: "Inbox items" });
    await expect(list.getByRole("option", { selected: true })).toContainText("Reply alpha text.");

    // Keyboard focus on Mark read: a visible ring, and the tooltip names the shortcut.
    const markRead = pane.getByRole("button", { name: "Mark read" });
    await page.keyboard.press("Tab");
    await markRead.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(markRead).toBeFocused();
    const ring = await focusRing(markRead);
    expect(ring.outlineStyle !== "none" || ring.boxShadow !== "none", `a visible keyboard focus indicator in ${skin}`).toBe(true);
    await expect(page.locator(".tooltip", { hasText: "Cmd+Enter" }).first()).toBeVisible();
    await capture(page, inbox, `${skin}-01-focus-and-tooltip`);

    // The chord: the next Reply is the selected row, the line says so, and focus waits on the pane.
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(list.getByRole("option", { selected: true })).toContainText("Reply bravo text.");
    await expect(pane.getByText("Done. Moved on to the next item.")).toBeVisible();
    await expect(pane).toBeFocused();
    await capture(page, inbox, `${skin}-02-next-reply-selected`);
  });

  test(`${skin}: a conversation card's Mark N read names Cmd+Enter only while no original is selected`, async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1400, height: 900 });
    await setSkin(daemon, skin);
    await setFlag(daemon, "focused-inbox", true);
    await seeded(page, daemon, ["alpha", "bravo"], () => "conv:first");
    const inbox = await openInbox(page, daemon);
    const pane = inbox.getByRole("region", { name: "Selected item" });

    const markAll = pane.getByRole("button", { name: "Mark 2 read" });
    await page.keyboard.press("Tab");
    await markAll.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(markAll).toBeFocused();
    await expect(page.locator(".tooltip", { hasText: "(Cmd+Enter)" }).first()).toBeVisible();
    await expect(markAll).toHaveAttribute("data-dialog-default", "keep-open");
    await capture(page, inbox, `${skin}-03-group-tooltip-no-original`);

    // With one original selected, that original's Mark read is the default and the group's tooltip drops the hint.
    await pane.getByRole("button", { name: "Show 2 originals" }).click();
    await pane.getByRole("button", { name: /^Select reply 2 of 2/ }).click();
    await page.mouse.move(0, 0);
    await page.keyboard.press("Tab");
    await markAll.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(markAll).toBeFocused();
    await expect(markAll).not.toHaveAttribute("data-dialog-default", "true");
    await expect(page.locator(".tooltip", { hasText: "listed unread replies" }).first()).toBeVisible();
    await expect(page.locator(".tooltip", { hasText: "(Cmd+Enter)" })).toHaveCount(0);
    await capture(page, inbox, `${skin}-04-group-tooltip-original-selected`);
  });
  test(`${skin}: the empty list on a tab with nothing keeps its line clear of the panel border`, async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1400, height: 900 });
    await setSkin(daemon, skin);
    await seeded(page, daemon, ["alpha"], () => null);
    const inbox = await openInbox(page, daemon);
    // The Snoozed tab lists nothing, so the list column draws its empty-state line.
    await inbox.getByRole("tab", { name: /^Snoozed/ }).click();
    const empty = inbox.locator(".inbox-split-list .inbox-empty");
    await expect(empty).toBeVisible();
    await expectContentClearsBorder(inbox);
    const gap = await empty.evaluate((node) => {
      const text = node.getBoundingClientRect();
      const panel = node.closest("[role='dialog']")!.getBoundingClientRect();
      return Math.min(text.left - panel.left, panel.right - text.right);
    });
    expect(gap, `the empty line's distance from the panel border in ${skin}`).toBeGreaterThanOrEqual(18);
    await capture(page, inbox, `${skin}-05-empty-list`);
  });

}
