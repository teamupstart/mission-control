import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { serveStallPoll } from "../fixtures/stall-poll.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { Stall, StallFacts } from "../../src/shared/stall.ts";
import type { MissionReport, Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: inbox nudge rows (`session_stuck`) must withdraw immediately as soon as their
 * owning session enters `working` state, and must never surface in the Attention Inbox while the
 * session is `working`, without waiting for a manual dismiss or stall poll cycle. Explicit
 * non-nudge items (`request_input` questions and agent reports) must stay intact, and returning
 * to `idle` after working must not pop an old Foreman escalation back up.
 */

const EVIDENCE = artifactsDir("inbox-nudge-working");

async function capture(target: Locator, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch((error: unknown) => {
    console.warn(`[evidence] tooltip remained visible before capturing ${name}:`, error);
  });
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-nudge-working/${name}.png`);
}

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();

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

async function startIdleSession(daemon: DaemonHandle, title: string): Promise<Session> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo,
    title,
    intent: title.toLowerCase(),
    kind: "chat",
    agent: "claude",
    runtime: "sdk",
    workflowId: null,
  });
  let session!: Session;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  return session;
}

async function fileQuestion(daemon: DaemonHandle, session: Session, title: string): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {},
      cwd: session.cwd,
      sessionId: session.id,
      kind: "input",
      title,
      body: "Which target format should we emit?",
      snoozable: true,
      asyncCapable: true,
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

async function postReport(daemon: DaemonHandle, session: Session, title: string): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/mcp/reports`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {},
      cwd: session.cwd,
      sessionId: session.id,
      title,
      body: "Diagnostic notes saved.",
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

function stall(sessionId: string, reason: string, facts: StallFacts, fingerprint: string): Stall {
  return { sessionId, kind: facts.kind, forMs: 21 * 60_000, reason, facts, fingerprint };
}

const inboxDialog = (page: Page) => page.getByRole("dialog", { name: "Attention inbox" });
const tabCount = (inbox: Locator, name: "All" | "To answer" | "To read" | "Snoozed") =>
  inbox.getByRole("tab", { name: new RegExp(`^${name}`) }).locator(".inbox-split-count");

async function openInbox(page: Page): Promise<Locator> {
  const inbox = inboxDialog(page);
  const button = page.locator("button.pulse-seg", { hasText: "to answer" })
    .or(page.getByRole("button", { name: /^Inbox\b/ }))
    .first();
  await expect(async () => {
    if (!(await inbox.isVisible())) await button.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  await expectContentClearsBorder(inbox);
  return inbox;
}

test("transitioning to working immediately withdraws inbox nudges over SSE while keeping explicit questions and reports", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  const title = "Fix nudge cleanup";
  const session = await startIdleSession(daemon, title);
  const id = session.id;

  // Add non-nudge items (an explicit request_input question and an unread report) alongside an
  // active Stuck nudge row.
  const questionTitle = "Choose output schema";
  const reportTitle = "Pre-flight diagnosis";
  await fileQuestion(daemon, session, questionTitle);
  await postReport(daemon, session, reportTitle);

  // Serve a persistent stall from `/api/away/stalls` even after the session enters `working`, so
  // only live SSE reconciliation can withdraw the nudge without waiting for a poll cycle.
  let served: Stall[] = [
    stall(
      id,
      "escalated to you 6m ago, still unanswered",
      { kind: "escalated", text: "Approve the migration?" },
      "escalated-working-test",
    ),
  ];
  await serveStallPoll(page, () => served);

  const inbox = await openInbox(page);
  const listbox = inbox.getByRole("listbox", { name: "Inbox items" });
  const stuckOption = listbox.getByRole("option").filter({ hasText: "Foreman escalation unanswered" });
  const questionOption = listbox.getByRole("option").filter({ hasText: questionTitle });
  const reportOption = listbox.getByRole("option").filter({ hasText: reportTitle });

  await expect(stuckOption).toHaveCount(1, { timeout: 15_000 });
  await expect(questionOption).toHaveCount(1);
  await expect(reportOption).toHaveCount(1);
  await expect(tabCount(inbox, "To answer")).toHaveText("2");
  await expect(tabCount(inbox, "To read")).toHaveText("1");
  await stuckOption.click();
  await expect(inbox.getByRole("region", { name: `${title} is stuck` })).toContainText("Foreman escalated: Approve the migration?");
  await capture(inbox, "01-nudge-visible-while-idle", page);

  // Transition the session to `working` while `/api/away/stalls` still serves the stale nudge.
  await api(daemon, `/api/sessions/${encodeURIComponent(id)}/send`, {
    text: "hold the current turn open for queued review setup",
    submit: true,
  });
  await expect.poll(() => sessionState(daemon, id), { timeout: 15_000 }).toBe("working");

  // The nudge row disappears immediately and counts update cleanly; explicit question and report stay.
  await expect(stuckOption).toHaveCount(0, { timeout: 5_000 });
  await expect(inbox.getByRole("region", { name: `${title} is stuck` })).toHaveCount(0);
  await expect(tabCount(inbox, "To answer")).toHaveText("1");
  await expect(tabCount(inbox, "To read")).toHaveText("1");
  await expect(questionOption).toHaveCount(1);
  await expect(reportOption).toHaveCount(1);
  await capture(inbox, "02-nudge-withdrawn-while-working", page);

  // Even if `/api/away/stalls` reports a `silent-working` stall while the session is `working`,
  // no nudge row is surfaced in the Inbox.
  served = [
    stall(
      id,
      "working but silent for 12m (last: Running npm test)",
      { kind: "silent-working", activity: "Running npm test", quietSince: 0 },
      "silent-working-test",
    ),
  ];
  await page.waitForResponse((response) => response.url().endsWith("/api/away/stalls"), { timeout: 15_000 });
  await expect(listbox.getByRole("option").filter({ hasText: "Silent while working" })).toHaveCount(0);
  await expect(tabCount(inbox, "To answer")).toHaveText("1");
  await expect(questionOption).toHaveCount(1);
});

test("real daemon escalation stall withdraws immediately on working and does not reappear on idle", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "inbox-title-bar", enabled: true }, "PUT");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "editable-intent", enabled: false }, "PUT");
  await api(daemon, "/api/away", { detectStalls: true, stallEscalationMinutes: 1 }, "PUT");

  const title = "Real escalation withdrawal";
  const session = await startIdleSession(daemon, title);
  const id = session.id;

  await api(daemon, `/api/sessions/${encodeURIComponent(id)}/note`, {
    disposition: "escalated",
    brief: "Approve the schema change?",
  }, "PUT");

  await expect.poll(async () => {
    const stalls = await api<Stall[]>(daemon, "/api/away/stalls");
    return stalls.find((s) => s.sessionId === id)?.kind ?? null;
  }, { timeout: 180_000, intervals: [2_000] }).toBe("escalated");

  await expect.poll(async () => {
    const counts = await api<MissionReport["counts"]>(daemon, "/api/report/counts");
    return counts.inbox?.asks ?? 0;
  }, { timeout: 15_000 }).toBe(1);

  await expect(page.getByRole("button", { name: /^Inbox, 1 to answer/ })).toBeVisible({ timeout: 15_000 });
  const inbox = await openInbox(page);
  await expect(inbox.getByRole("region", { name: `${title} is stuck` })).toContainText("Approve the schema change?", { timeout: 15_000 });

  // Entering `working` clears both the daemon's stalls/counts and the Inbox immediately.
  await api(daemon, `/api/sessions/${encodeURIComponent(id)}/send`, {
    text: "hold the current turn open for queued review setup",
    submit: true,
  });
  await expect.poll(() => sessionState(daemon, id), { timeout: 15_000 }).toBe("working");

  // Daemon stalls and report counts drop immediately without waiting out the 5s watcher debounce.
  await expect.poll(async () => {
    const stalls = await api<Stall[]>(daemon, "/api/away/stalls");
    return stalls.some((s) => s.sessionId === id);
  }, { timeout: 3_000, intervals: [200] }).toBe(false);
  await expect.poll(async () => {
    const counts = await api<MissionReport["counts"]>(daemon, "/api/report/counts");
    return counts.inbox?.asks ?? -1;
  }, { timeout: 3_000, intervals: [200] }).toBe(0);
  await expect(inbox.getByRole("region", { name: `${title} is stuck` })).toHaveCount(0);

  // Returning to `idle` after working must not pop the old escalation back up.
  await api(daemon, `/api/sessions/${encodeURIComponent(id)}/interrupt`, {});
  await expect.poll(() => sessionState(daemon, id), { timeout: 10_000 }).toBe("idle");
  await page.waitForTimeout(6_000);
  const stallsAfterIdle = await api<Stall[]>(daemon, "/api/away/stalls");
  expect(stallsAfterIdle.some((s) => s.sessionId === id)).toBe(false);
  const countsAfterIdle = await api<MissionReport["counts"]>(daemon, "/api/report/counts");
  expect(countsAfterIdle.inbox?.asks).toBe(0);
  await expect(inbox.getByRole("region", { name: `${title} is stuck` })).toHaveCount(0);
});
