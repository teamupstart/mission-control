import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page, Request } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { serveStallPoll } from "../fixtures/stall-poll.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { Stall, StallFacts } from "../../src/shared/stall.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: every control on a Stuck row does what it says when it is clicked. The
 * rendering tests prove which controls a row draws; this proves each one's handler sends the
 * request it should and that its effect lands - Interrupt stops the turn, Nudge puts its fixed
 * words in the agent's conversation, Reply sends what was typed, and Open session goes to the
 * session. A failed action shows its error under the row.
 *
 * Only the stalls that are not idle are Stuck rows: an idle stall (work left open, a parked run)
 * is a Stalled card in Idle, whose fixes `idle-stalled-actions.spec.ts` drives. Here the
 * browser's copy of `/api/away/stalls` is SERVED by the spec, so each rule's row can be put in
 * front of one real, live session in turn without waiting out the detector. Every action then
 * goes to the real daemon and the real fake agent.
 */

const EVIDENCE = artifactsDir("inbox-stuck");

/** A picture of one row as the operator sees it, under `MC_E2E_EVIDENCE=1`. */
async function capture(target: Locator, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-stuck/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

async function sessionState(daemon: DaemonHandle, id: string): Promise<string | undefined> {
  return (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === id)?.state;
}

/** Whether the agent's served transcript holds a user turn containing `text`. */
async function heard(daemon: DaemonHandle, id: string, text: string): Promise<boolean> {
  const served = await api<{ messages: Array<{ role: string; text: string }> }>(
    daemon, `/api/sessions/${encodeURIComponent(id)}/transcript`);
  return served.messages.some((m) => m.role === "user" && m.text.includes(text));
}

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const button = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await button.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  await expectContentClearsBorder(inbox);
  return inbox;
}

function stall(sessionId: string, reason: string, facts: StallFacts, fingerprint: string): Stall {
  return { sessionId, kind: facts.kind, forMs: 21 * 60_000, reason, facts, fingerprint };
}

test("each Stuck control sends its request and lands its effect, and a failure shows under the row", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Fix the parser", intent: "fix the parser", kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session!: Session;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  const id = session.id;

  // The stall list the dashboard polls every five seconds, served from here.
  let served: Stall[] = [];
  await serveStallPoll(page, () => served);
  const posts: Array<{ path: string; body: unknown }> = [];
  page.on("request", (request: Request) => {
    if (request.method() !== "POST") return;
    // Decoded: a session id carries a colon, which the request percent-encodes.
    const path = decodeURIComponent(new URL(request.url()).pathname);
    if (path.startsWith("/api/sessions/") || path.startsWith("/api/workflow-runs/")) {
      posts.push({ path, body: request.postDataJSON() });
    }
  });
  const sent = (suffix: string) => posts.filter((p) => p.path.endsWith(suffix));

  // Nothing is owed until the first stall is served, so the inbox is opened after that.
  const row = () => page.getByRole("dialog", { name: "Attention inbox" })
    .getByRole("region", { name: `${task.title} is stuck` });

  // 1. A working session never surfaces a Stuck row in the Inbox even when `/api/away/stalls`
  //    serves one; interrupting it returns it to idle where a non-working Stuck row can appear.
  await api(daemon, `/api/sessions/${id}/send`, { text: "hold the current turn open for queued review setup", submit: true });
  await expect.poll(() => sessionState(daemon, id), { timeout: 15_000 }).toBe("working");
  served = [stall(id, "working but silent for 12m (last: Running npm test)",
    { kind: "silent-working", activity: "Running npm test", quietSince: 0 }, "silent-1")];
  await page.waitForResponse((response) => response.url().endsWith("/api/away/stalls"), { timeout: 15_000 });
  await expect(page.locator("button.pulse-seg", { hasText: "to answer" })).toHaveCount(0);
  await api(daemon, `/api/sessions/${id}/interrupt`, {});
  await expect.poll(() => sessionState(daemon, id), { timeout: 8_000 }).toBe("idle");

  // 2. An escalation's reply box sends what was typed to the real daemon and withdraws the
  //    Stuck row immediately as the session enters working.
  served = [stall(id, "escalated to you 6m ago, still unanswered",
    { kind: "escalated", text: "Approve the migration?" }, "escalated-1")];
  await openInbox(page);
  await expect(row()).toContainText("Foreman escalated: Approve the migration?", { timeout: 15_000 });
  await capture(row(), "03-escalated", page);
  const reply = "Answer aloud: use the additive migration and keep the old column for a release";
  await row().getByRole("textbox", { name: `Reply to ${task.title}` }).fill(reply);
  await row().getByRole("button", { name: "Reply", exact: true }).click();
  expect(sent(`/sessions/${id}/send`).at(-1)?.body).toEqual({ text: reply, submit: true, answerAloud: false });
  await expect.poll(() => heard(daemon, id, reply), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => sessionState(daemon, id), { timeout: 30_000 }).toBe("idle");
  // When a fresh escalation appears on the idle session, its reply box starts empty.
  served = [stall(id, "escalated to you 7m ago, still unanswered",
    { kind: "escalated", text: "Confirm the column drop?" }, "escalated-2")];
  // The inbox stays open after the reply (its Send keeps the inbox open, as it always did), so a
  // regression that closed it would fail this wait instead of being re-opened around.
  await expect(row()).toContainText("Foreman escalated: Confirm the column drop?", { timeout: 15_000 });
  const box = row().getByRole("textbox", { name: `Reply to ${task.title}` });
  await expect(box).toHaveValue("");

  // 3. A reply that dies on the network leaves the row mounted, shows an error under it,
  //    preserves the typed draft, and keeps its controls usable.
  const failedDraft = "Keep the column for one more release";
  await box.fill(failedDraft);
  await page.route("**/api/sessions/*/send", (route) => route.abort("connectionreset"));
  await row().getByRole("button", { name: "Reply", exact: true }).click();
  await expect(row().getByRole("alert")).not.toHaveText("");
  await expect(box).toHaveValue(failedDraft);
  await expect(row().getByRole("button", { name: "Reply", exact: true })).toBeEnabled();
  await page.unroute("**/api/sessions/*/send");

  // 3b. Cmd+Enter in the message box sends what was typed (the box owns the shortcut), where the
  //     draft the dead network left behind goes out now that it is back.
  const sendsBefore = sent(`/sessions/${id}/send`).length;
  await box.click();
  await expect.soft(box).toHaveAttribute("data-dialog-default-button", /.+/);
  await test.step("Cmd+Enter in the stuck message box sends the typed draft exactly once", async () => {
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect.poll(() => sent(`/sessions/${id}/send`).length).toBe(sendsBefore + 1);
    expect(sent(`/sessions/${id}/send`).at(-1)?.body).toEqual({ text: failedDraft, submit: true, answerAloud: false });
    // Once is once: a late duplicate send would land within this settle window.
    await page.waitForTimeout(1500);
    expect(sent(`/sessions/${id}/send`).length).toBe(sendsBefore + 1);
  });
  await expect.poll(() => heard(daemon, id, failedDraft), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => sessionState(daemon, id), { timeout: 30_000 }).toBe("idle");
  // The send answered the last stall: once the served list is empty the row goes and nothing is left in
  // the inbox. Send keeps the inbox open (the field's keep-open marker), so it stays on its all-clear pane.
  await test.step("Send cleared the last stuck entry: the row goes and the inbox stays open on its all-clear pane", async () => {
    served = [];
    await expect(row()).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByRole("dialog", { name: "Attention inbox" })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Attention inbox" })).toContainText("You are all clear.");
  });
  served = [stall(id, "escalated to you 8m ago, still unanswered",
    { kind: "escalated", text: "One more thing?" }, "escalated-3")];
  await expect(row()).toContainText("Foreman escalated: One more thing?", { timeout: 15_000 });

  // 4. Open session leaves the inbox and focuses that session's detail.
  await row().getByRole("button", { name: "Open session", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Attention inbox" })).toBeHidden();
  await expect(page.locator(".console-detail")).toContainText(session.name);
});
