import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { serveStallPoll } from "../fixtures/stall-poll.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { createTask, createWorkStream, enableWorkStreams, setLayout } from "../fixtures/work-streams.ts";
import type { Stall, StallFacts } from "../../src/shared/stall.ts";
import type { MissionReport, Session } from "../../src/shared/types.ts";

/**
 * What is at stake: acting on one stuck session or stalled workflow run must remove only that
 * entry from the Attention Inbox while leaving sibling stuck entries listed with accurate counts.
 * Filtering Fleet to a work stream must not dump out-of-stream idle stalls (`unfinished-work` /
 * `workflow-parked`) into the Inbox where opening one session (clearing the filter to All streams)
 * would make all of them vanish at once.
 */

test.use({ legacyInbox: false });

const EVIDENCE = artifactsDir("inbox-stuck-isolation");

async function capture(target: Page | Locator, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-stuck-isolation/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

async function sessionState(daemon: DaemonHandle, id: string): Promise<string | undefined> {
  return (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === id)?.state;
}

async function waitIdleSessionForTask(daemon: DaemonHandle, taskId: string): Promise<Session> {
  let found!: Session;
  await expect.poll(async () => {
    const live = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === taskId);
    if (live) found = live;
    return live?.agentSessionId ? live.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  return found;
}

function mkStall(session: Session, reason: string, facts: StallFacts, fingerprint: string): Stall {
  const since = session.lastActivity ?? session.firstSeen;
  return { sessionId: session.id, kind: facts.kind, forMs: 25 * 60_000, since, reason, facts, fingerprint };
}

const inboxDialog = (page: Page) => page.getByRole("dialog", { name: "Attention inbox" });
const tabCount = (inbox: Locator, name: "All" | "To answer" | "To read" | "Snoozed") =>
  inbox.getByRole("tab", { name: new RegExp(`^${name}`) }).locator(".inbox-split-count");

async function openInbox(page: Page): Promise<Locator> {
  const inbox = inboxDialog(page);
  const button = page.getByRole("button", { name: /^Inbox\b/ }).first();
  await expect(async () => {
    if (!(await inbox.isVisible())) await button.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  await expectContentClearsBorder(inbox);
  return inbox;
}

test("opening and prompting one stuck session under a work-stream filter leaves sibling stuck sessions listed and keeps idle stalls out of Inbox", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await enableWorkStreams(daemon.baseURL);
  for (const id of ["inbox-title-bar", "focused-inbox"]) {
    await api(daemon, "/api/feature-flags", { kind: "flag", id, enabled: true }, "PUT");
  }
  await setLayout(daemon.baseURL, "board");

  const payments = await createWorkStream(daemon.baseURL, "Payments", "#e0714a");
  const auth = await createWorkStream(daemon.baseURL, "Auth", "#7b7ef0");

  const payTask = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo, title: "Payments worker", intent: "payments worker", workStreamId: payments.id, backlog: false,
  });
  const escTask1 = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo, title: "Escalated alpha", intent: "escalated alpha", workStreamId: auth.id, backlog: false,
  });
  const escTask2 = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo, title: "Escalated beta", intent: "escalated beta", workStreamId: auth.id, backlog: false,
  });
  const idleTask1 = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo, title: "Idle stalled gamma", intent: "idle stalled gamma", workStreamId: auth.id, backlog: false,
  });

  await waitIdleSessionForTask(daemon, payTask.id);
  const esc1 = await waitIdleSessionForTask(daemon, escTask1.id);
  const esc2 = await waitIdleSessionForTask(daemon, escTask2.id);
  const idle1 = await waitIdleSessionForTask(daemon, idleTask1.id);

  // Serve two Inbox-eligible escalated stalls plus one out-of-stream idle stall.
  // Before the fix, filtering to Payments promoted `idle1` into the Inbox (making 3 items) and
  // opening one out-of-stream session reset to All streams, dropping `idle1` from Inbox on open.
  const served: Stall[] = [
    mkStall(
      esc1,
      "escalated to you 8m ago, still unanswered",
      { kind: "escalated", text: "Approve alpha deploy?" },
      "esc-alpha",
    ),
    mkStall(
      esc2,
      "escalated to you 6m ago, still unanswered",
      { kind: "escalated", text: "Approve beta deploy?" },
      "esc-beta",
    ),
    mkStall(
      idle1,
      "idle 25m with work unfinished",
      { kind: "unfinished-work", task: { id: idleTask1.id, title: "Idle stalled gamma" }, queueOpen: 0 },
      "idle-gamma",
    ),
  ];
  await serveStallPoll(page, () => served);

  // Filter Fleet to Payments (excluding all three Auth sessions from the visible Board).
  await page.goto(`${daemon.baseURL}/#/fleet?stream=${payments.id}`);
  await expect(page.getByRole("region", { name: "Active work stream filter" })).toContainText("Payments", { timeout: 20_000 });

  // Inbox counts ONLY the 2 genuine Inbox stuck rows, NOT the out-of-stream idle stall.
  await expect(page.getByRole("button", { name: /^Inbox, 2 to answer/ })).toBeVisible({ timeout: 20_000 });
  const inbox = await openInbox(page);
  const listbox = inbox.getByRole("listbox", { name: "Inbox items" });
  const alphaOption = listbox.getByRole("option").filter({ hasText: "Escalated alpha" });
  const betaOption = listbox.getByRole("option").filter({ hasText: "Escalated beta" });
  const gammaOption = listbox.getByRole("option").filter({ hasText: "Idle stalled gamma" });

  await expect(alphaOption).toHaveCount(1);
  await expect(betaOption).toHaveCount(1);
  await expect(gammaOption).toHaveCount(0);
  await expect(tabCount(inbox, "To answer")).toHaveText("2");
  await capture(inbox, "01-two-stuck-filtered-stream", page);

  // Click "Open session" on Escalated alpha -> cross-stream reveal switches to All streams.
  await alphaOption.click();
  const alphaCard = inbox.getByRole("region", { name: "Escalated alpha is stuck" });
  await expect(alphaCard).toContainText("Approve alpha deploy?");
  await alphaCard.getByRole("button", { name: "Open session" }).click();

  await expect(inbox).toBeHidden();
  await expect(page).toHaveURL(/#\/fleet$/);
  await expect(page.getByText(/Switched this window from Payments to All streams to reveal/i)).toBeVisible();
  // Opening the session alone must NOT clear any stuck session from Inbox.
  await expect(page.getByRole("button", { name: /^Inbox, 2 to answer/ })).toBeVisible();

  // Prompt Escalated alpha so it enters working.
  await api(daemon, `/api/sessions/${encodeURIComponent(esc1.id)}/send`, {
    text: "hold the current turn open for queued review setup",
    submit: true,
    origin: "human",
  });
  await expect.poll(() => sessionState(daemon, esc1.id), { timeout: 15_000 }).toBe("working");

  // Only Escalated alpha leaves Inbox; Escalated beta remains listed with count = 1.
  await expect(page.getByRole("button", { name: /^Inbox, 1 to answer/ })).toBeVisible({ timeout: 10_000 });
  const reopened = await openInbox(page);
  const reopenedList = reopened.getByRole("listbox", { name: "Inbox items" });
  await expect(reopenedList.getByRole("option").filter({ hasText: "Escalated alpha" })).toHaveCount(0);
  await expect(reopenedList.getByRole("option").filter({ hasText: "Escalated beta" })).toHaveCount(1);
  await expect(tabCount(reopened, "To answer")).toHaveText("1");
  await expect(reopened.getByRole("region", { name: "Escalated beta is stuck" })).toContainText("Approve beta deploy?");
  await capture(reopened, "02-sibling-stuck-preserved-after-prompt", page);

  // Close Inbox, return to Board, and verify Idle stalled gamma is still in Idle -> Stalled.
  await page.keyboard.press("Escape");
  await expect(reopened).toBeHidden();
  await page.getByRole("button", { name: "Back to the board" }).click();
  await expect(page.getByRole("group", { name: `Why ${idle1.name} stalled` })).toBeVisible({ timeout: 15_000 });
});

test("prompting one of two stuck workflow run sessions removes only its workflow card and keeps the other listed with accurate counts", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-inbox-cards", enabled: true }, "PUT");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "inbox-title-bar", enabled: true }, "PUT");

  const t1 = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo, title: "Workflow alpha", intent: "workflow alpha", backlog: false,
  });
  const t2 = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo, title: "Workflow beta", intent: "workflow beta", backlog: false,
  });
  const s1 = await waitIdleSessionForTask(daemon, t1.id);
  const s2 = await waitIdleSessionForTask(daemon, t2.id);

  const reviewer = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Strict workflow reviewer",
    guidanceMarkdown: "# Strict workflow reviewer\n\nE2E_FAIL_VERDICT",
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Dual review",
    draft: {
      nodes: [
        { id: "session-node", kind: "session", position: { x: 0, y: 0 } },
        { id: "reviewer", kind: "persona", personaId: reviewer.id, position: { x: 220, y: 0 } },
        { id: "end-node", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "e-submit", source: "session-node", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
        { id: "e-pass", source: "reviewer", sourcePort: "pass", target: "end-node", targetPort: "terminal" },
        { id: "e-fail", source: "reviewer", sourcePort: "fail", target: "session-node", targetPort: "return_for_changes" },
      ],
    },
  });
  const published = await api<{ version: { id: string } }>(
    daemon, `/api/workflows/${workflow.workflow.id}/publish`, { expectedDraftRevision: 1 },
  );
  const bind1 = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id, sessionId: s1.id, deliveryMode: "preview", maxRepairRounds: 1,
  });
  const bind2 = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id, sessionId: s2.id, deliveryMode: "preview", maxRepairRounds: 1,
  });
  const run1 = await api<{ run: { id: string } }>(
    daemon, `/api/workflow-bindings/${bind1.id}/submit`, { requestId: "dual-run-1" },
  );
  const run2 = await api<{ run: { id: string } }>(
    daemon, `/api/workflow-bindings/${bind2.id}/submit`, { requestId: "dual-run-2" },
  );
  for (const runId of [run1.run.id, run2.run.id]) {
    await expect.poll(async () =>
      (await api<{ run: { status: string } }>(daemon, `/api/workflow-runs/${runId}`)).run.status,
    { timeout: 40_000 }).toBe("waiting_for_session");
  }

  await page.reload();
  await expect(page.getByRole("button", { name: /^Inbox, 2 to answer/ })).toBeVisible({ timeout: 20_000 });
  const inbox = await openInbox(page);
  const listbox = inbox.getByRole("listbox", { name: "Inbox items" });
  await expect(listbox.getByRole("option").filter({ hasText: "Workflow alpha" })).toHaveCount(1);
  await expect(listbox.getByRole("option").filter({ hasText: "Workflow beta" })).toHaveCount(1);
  await expect(tabCount(inbox, "To answer")).toHaveText("2");

  // Prompt Workflow alpha -> only its card withdraws; Workflow beta stays listed with count = 1.
  await api(daemon, `/api/sessions/${encodeURIComponent(s1.id)}/send`, {
    text: "E2E_HOLD_TURN_UNTIL_RELEASED Work on the review findings",
    submit: true,
    origin: "human",
  });
  await expect.poll(() => sessionState(daemon, s1.id), { timeout: 15_000 }).toBe("working");

  await expect(listbox.getByRole("option").filter({ hasText: "Workflow alpha" })).toHaveCount(0, { timeout: 10_000 });
  await expect(listbox.getByRole("option").filter({ hasText: "Workflow beta" })).toHaveCount(1);
  await expect(tabCount(inbox, "To answer")).toHaveText("1");
  await expect.poll(async () => (await api<MissionReport["counts"]>(daemon, "/api/report/counts")).inbox?.asks)
    .toBe(1);
  await capture(inbox, "03-sibling-workflow-card-preserved", page);
});
