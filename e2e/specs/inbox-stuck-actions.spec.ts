import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page, Request } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { serveStallPoll } from "../fixtures/stall-poll.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { INBOX_MESSAGES } from "../../src/shared/inbox.ts";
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

  // 1. Silent while working: Interrupt stops the turn the agent is in.
  await api(daemon, `/api/sessions/${id}/send`, { text: "hold the current turn open for queued review setup", submit: true });
  await expect.poll(() => sessionState(daemon, id), { timeout: 15_000 }).toBe("working");
  served = [stall(id, "working but silent for 12m (last: Running npm test)",
    { kind: "silent-working", activity: "Running npm test", quietSince: 0 }, "silent-1")];
  await openInbox(page);
  await expect(row()).toContainText("Silent while working");
  await expect(row()).toContainText("Last activity: Running npm test");
  await capture(row(), "02-silent-working", page);
  await row().getByRole("button", { name: "Interrupt", exact: true }).click();
  await expect(row().getByRole("status")).toHaveText("Interrupted.");
  expect(sent(`/sessions/${id}/interrupt`)).toHaveLength(1);
  // Well inside the fifteen seconds the held turn would otherwise have run.
  await expect.poll(() => sessionState(daemon, id), { timeout: 8_000 }).toBe("idle");

  // 2. Nudge puts its fixed words in the agent's conversation.
  await row().getByRole("button", { name: "Nudge", exact: true }).click();
  await expect(row().getByRole("status")).toHaveText("Nudge sent.");
  expect(sent(`/sessions/${id}/inbox-message`).at(-1)?.body).toEqual({ kind: "nudge" });
  await expect.poll(() => heard(daemon, id, INBOX_MESSAGES.nudge), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => sessionState(daemon, id), { timeout: 30_000 }).toBe("idle");

  // 3. An escalation's reply box sends exactly what was typed, as an ordinary message.
  served = [stall(id, "escalated to you 6m ago, still unanswered",
    { kind: "escalated", text: "Approve the migration?" }, "escalated-1")];
  await expect(row()).toContainText("Foreman escalated: Approve the migration?", { timeout: 15_000 });
  await capture(row(), "03-escalated", page);
  const reply = "Answer aloud: use the additive migration and keep the old column for a release";
  await row().getByRole("textbox", { name: `Reply to ${task.title}` }).fill(reply);
  await row().getByRole("button", { name: "Reply", exact: true }).click();
  await expect(row().getByRole("status")).toHaveText("Message sent.");
  expect(sent(`/sessions/${id}/send`).at(-1)?.body).toEqual({ text: reply, submit: true, answerAloud: false });
  await expect(row().getByRole("textbox", { name: `Reply to ${task.title}` })).toHaveValue("");
  await expect.poll(() => heard(daemon, id, reply), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => sessionState(daemon, id), { timeout: 30_000 }).toBe("idle");

  // 3b. A draft typed while a reply is still sending survives that reply's success: only the
  //     words that were sent leave the box. The send is held until the new draft is typed, and
  //     then a second time with a draft that repeats the sent words exactly, which is kept too:
  //     what matters is that the operator typed after sending, not what they typed.
  let releaseSend!: () => void;
  const sendHeld = new Promise<void>((resolve) => { releaseSend = resolve; });
  await page.route("**/api/sessions/*/send", async (route) => {
    await sendHeld;
    await route.continue();
  });
  const box = row().getByRole("textbox", { name: `Reply to ${task.title}` });
  const firstReply = "Ship the additive migration first";
  const nextDraft = "Then drop the old column next release";
  await box.fill(firstReply);
  await row().getByRole("button", { name: "Reply", exact: true }).click();
  await expect.poll(() => sent(`/sessions/${id}/send`).at(-1)?.body).toEqual({ text: firstReply, submit: true, answerAloud: false });
  await box.fill(nextDraft);
  const replied = page.waitForResponse("**/api/sessions/*/send");
  releaseSend();
  expect((await replied).ok()).toBe(true);
  await expect(row().getByRole("status")).toHaveText("Message sent.");
  await expect(box).toHaveValue(nextDraft);
  await page.unroute("**/api/sessions/*/send");
  await expect.poll(() => heard(daemon, id, firstReply), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => sessionState(daemon, id), { timeout: 30_000 }).toBe("idle");

  let releaseRepeat!: () => void;
  const repeatHeld = new Promise<void>((resolve) => { releaseRepeat = resolve; });
  await page.route("**/api/sessions/*/send", async (route) => {
    await repeatHeld;
    await route.continue();
  });
  const repeated = "Confirm the column drop";
  await box.fill(repeated);
  await row().getByRole("button", { name: "Reply", exact: true }).click();
  await expect.poll(() => sent(`/sessions/${id}/send`).at(-1)?.body).toEqual({ text: repeated, submit: true, answerAloud: false });
  // Retyped from empty to the identical words while the send is pending.
  await box.fill("");
  await box.pressSequentially(repeated);
  const repeatReplied = page.waitForResponse("**/api/sessions/*/send");
  releaseRepeat();
  expect((await repeatReplied).ok()).toBe(true);
  await expect(row().getByRole("status")).toHaveText("Message sent.");
  await expect(box).toHaveValue(repeated);
  await page.unroute("**/api/sessions/*/send");
  await expect.poll(() => heard(daemon, id, repeated), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => sessionState(daemon, id), { timeout: 30_000 }).toBe("idle");
  await box.fill("");

  // 4. A request that dies on the network shows an error under the row and leaves its controls
  //     usable, rather than holding them disabled with nothing said.
  served = [stall(id, "working but silent for 30m", { kind: "silent-working", activity: null, quietSince: 0 }, "silent-2")];
  await expect(row()).toContainText("Silent while working", { timeout: 15_000 });
  await page.route("**/api/sessions/*/inbox-message", (route) => route.abort("connectionreset"));
  await row().getByRole("button", { name: "Nudge", exact: true }).click();
  await expect(row().getByRole("alert")).not.toHaveText("");
  await expect(row().getByRole("button", { name: "Nudge", exact: true })).toBeEnabled();
  await page.unroute("**/api/sessions/*/inbox-message");

  // 5. Open session leaves the inbox and focuses that session's detail.
  await row().getByRole("button", { name: "Open session", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Attention inbox" })).toBeHidden();
  await expect(page.locator(".console-detail")).toContainText(session.name);
});
