import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { Session, Task } from "../../src/shared/types.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";

/**
 * What is at stake: the daemon's real stall detector feeds the dashboard. An idle resident between
 * turns raises no stall, while an ordinary session idle with work open does, and that idle stall
 * is drawn as a Stalled card in Idle rather than as an inbox Stuck row. A real parked workflow
 * run's Stalled card resubmits that run through the daemon. The Stuck rows the inbox still draws
 * (stalls that are not idle) are driven by `inbox-stuck-actions.spec.ts`; the Stalled card's other
 * fixes by `idle-stalled.spec.ts` and `idle-stalled-actions.spec.ts`.
 *
 * Real daemon, real stall detector, real routes and the real built dashboard; the agents are
 * the suite's fakes. The idle rule's threshold is lowered to its one-minute floor and the spec
 * waits it out, as `line-review-parked-run.spec.ts` does: the clock the rule reads is the
 * session's in-memory `lastActivity`, which is not stored in the database, so there is no row
 * to age instead.
 */

const EVIDENCE = artifactsDir("inbox-stuck");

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

/** Dispatch one fake agent on a task and wait for its first turn to settle. */
async function dispatch(daemon: DaemonHandle, title: string): Promise<{ task: Task; session: Session }> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title, intent: title.toLowerCase(), kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session!: Session;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  return { task, session };
}

/**
 * Put the dashboard in the Board layout, where a Stalled card's facts and fixes are drawn. The
 * fixture pins Console; written to the daemon as `idle-stalled.spec.ts` does it.
 */
async function useBoardLayout(page: Page, daemon: DaemonHandle): Promise<void> {
  const { config } = await api<{ config?: { layout?: string } }>(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  expect(config?.layout, "the daemon accepted the Board layout").toBe("board");
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible();
}

const toAnswer = (page: Page) => page.locator("button.pulse-seg", { hasText: "to answer" });
const stalledCard = (page: Page, session: Session) => page.getByRole("group", { name: `Why ${session.name} stalled` });

test("an idle resident between turns raises no stall while an unfinished task is a Stalled card, and neither is an inbox row", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await api(daemon, "/api/away", { detectStalls: true, stallUnfinishedMinutes: 1 }, "PUT");
  const profile = await api<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: "Between-turn inspector" },
    instructions: { markdown: "Wait for your next scheduled inspection." },
    workspace: { defaultRepoRoot: daemon.repo },
    execution: { model: "claude-fable-5" },
    loop: { enabled: true, prompt: "Inspect again.", delaySeconds: 3600, minDelaySeconds: 1 },
  } });
  await api(daemon, `/api/residents/profiles/${profile.id}/launch`, {
    repoRoot: daemon.repo, requestId: "inbox-resident-idle",
  });
  let resident!: Session;
  await expect.poll(async () => {
    resident = (await api<Session[]>(daemon, "/api/sessions")).find(s => s.task?.kind === "resident")!;
    return resident?.state;
  }, { timeout: 60_000 }).toBe("idle");
  expect(resident.task?.status).toBe("running");

  // Launch the control afterward: once it stalls, the resident's quiet clock has also
  // crossed the same threshold. Neither the detector nor its HTTP response is mocked.
  const ordinary = await dispatch(daemon, "Unfinished parser repair");
  await expect.poll(async () => {
    const stalls = await api<Array<{ sessionId: string }>>(daemon, "/api/away/stalls");
    return stalls.some(s => s.sessionId === ordinary.session.id);
  }, { timeout: 180_000, intervals: [2_000] }).toBe(true);

  await useBoardLayout(page, daemon);
  await expect(stalledCard(page, ordinary.session)).toBeVisible({ timeout: 15_000 });
  await expect(stalledCard(page, resident)).toHaveCount(0);
  await page.waitForTimeout(6_000); // one stall poll, so a row that was coming would be drawn
  await expect(toAnswer(page)).toHaveCount(0);
  const stalls = await api<Array<{ sessionId: string }>>(daemon, "/api/away/stalls");
  expect(stalls.map(s => s.sessionId)).toEqual([ordinary.session.id]);
  const current = (await api<Session[]>(daemon, "/api/sessions")).find(s => s.id === resident.id)!;
  expect(current.state).toBe("idle");
  expect(current.task?.status).toBe("running");
  expect(current.lastActivity).toBe(resident.lastActivity);
  await capture(page.locator("main.board"), "resident-between-turns", page);
});

/**
 * One real workflow run parked in `waiting_for_session` that nothing reopens on its own: a
 * manual resumption policy and a Preview binding. Built as `line-review-parked-run.spec.ts`
 * builds it - a dispatched fake agent, a persona the fake reviewer always fails, and a
 * submission - so the run is the daemon's own, not a served stall.
 */
async function seedParkedRun(page: Page, daemon: DaemonHandle, name: string): Promise<{ runId: string; sessionId: string }> {
  const before = new Set((await api<Session[]>(daemon, "/api/sessions")).map((s) => s.id));
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(`park a ${name} run`);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  let sessionId = "";
  await expect.poll(async () => {
    const live = (await api<Session[]>(daemon, "/api/sessions")).find((s) => !before.has(s.id) && s.state !== "exited");
    sessionId = live?.id ?? "";
    return live?.state ?? "";
  }, { timeout: 60_000 }).toBe("idle");
  const persona = await api<{ id: string }>(daemon, "/api/personas", {
    name: `Strict reviewer ${name}`,
    guidanceMarkdown: `# Strict reviewer ${name}\n\nE2E_FAIL_VERDICT`,
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name,
    resumptionPolicy: "manual",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "reviewer", kind: "persona", personaId: persona.id, position: { x: 220, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "submit", source: "session", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
        { id: "pass", source: "reviewer", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "fail", source: "reviewer", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  const published = await api<{ version: { id: string } }>(
    daemon, `/api/workflows/${workflow.workflow.id}/publish`, { expectedDraftRevision: 1 });
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id, sessionId, deliveryMode: "preview", maxRepairRounds: 4,
  });
  const submitted = await api<{ run: { id: string } }>(
    daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: `e2e-stuck-${name}` });
  await expect.poll(async () => (await runOf(daemon, submitted.run.id)).status, { timeout: 60_000 })
    .toBe("waiting_for_session");
  return { runId: submitted.run.id, sessionId };
}

/** A run's status and round, from the run summaries (the detail carries no round). */
async function runOf(daemon: DaemonHandle, runId: string): Promise<{ status: string; round: number }> {
  const page = await api<{ items: Array<{ id: string; status: string; round: number }> }>(
    daemon, "/api/workflow-runs?limit=200");
  const run = page.items.find((item) => item.id === runId);
  if (!run) throw new Error(`run ${runId} is not in the run list`);
  return run;
}

test("Resubmit on a real parked run's Stalled card reopens that run through the daemon", async ({ dashboard: page, daemon }) => {
  test.setTimeout(330_000);
  await api(daemon, "/api/away", { detectStalls: true, stallUnfinishedMinutes: 1 }, "PUT");
  const { runId, sessionId } = await seedParkedRun(page, daemon, "Stuck review");
  const parked = await runOf(daemon, runId);

  // The real detector raises the stall, with the facts that make Resubmit the remedy.
  await expect.poll(async () => {
    const stalls = await api<Array<{ sessionId: string; kind: string; facts?: { resubmittable?: boolean } }>>(daemon, "/api/away/stalls");
    const mine = stalls.find((s) => s.sessionId === sessionId);
    return mine ? `${mine.kind}:${mine.facts?.resubmittable}` : null;
  }, { timeout: 180_000, intervals: [2_000] }).toBe("workflow-parked:true");

  await useBoardLayout(page, daemon);
  const session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === sessionId)!;
  const row = stalledCard(page, session);
  await expect(row).toContainText(`a resubmission to reopen Stuck review round ${parked.round}.`, { timeout: 15_000 });
  await expect(row.getByRole("button", { name: "Tell it to push" })).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Continue" })).toHaveCount(0);
  await capture(row, "07-real-parked-resubmit", page);

  // Open run leaves the Board for that run's page on the Runs page.
  await row.getByRole("button", { name: "Open run", exact: true }).click();
  await expect.poll(() => new URL(page.url()).hash).toBe(`#/runs/${encodeURIComponent(runId)}`);
  await expect(page.getByText("Stuck review").first()).toBeVisible();
  await page.goBack();
  await expect(row).toBeVisible({ timeout: 15_000 });

  // One Stalled action starts a review on the same head.
  const submitted = page.waitForResponse(`**/api/workflow-runs/${runId}/resubmit`);
  await row.getByRole("button", { name: "Resubmit", exact: true }).click();
  expect((await submitted).ok()).toBe(true);
  await expect.poll(async () => (await runOf(daemon, runId)).round).toBe(parked.round + 1);
  await expect(row.getByRole("alert")).toHaveCount(0);

  // The Inbox evidence composer can also start a review on the unchanged checkout.
  const preview = (enabled: boolean) => api(daemon, "/api/feature-flags",
    { kind: "flag", id: "workflow-inbox-cards", enabled }, "PUT");
  await preview(true);
  const inboxLink = row.getByRole("button", { name: "In your Inbox" });
  await expect(inboxLink).toBeVisible({ timeout: 20_000 });
  await expect(row.getByRole("button", { name: /Dismiss .* from Stalled/ })).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Resubmit", exact: true })).toHaveCount(0);
  await inboxLink.click();
  const card = page.getByRole("region", { name: "Workflow run: Stuck review" });
  await expect(page.getByRole("option").filter({ hasText: "Stuck review" })).toHaveCount(1);
  await card.getByRole("button", { name: "Preview fresh evidence", exact: true }).click({ timeout: 20_000 });
  // Submit fresh capture is the run card's dialog default, so the keyboard presses it.
  const submitCapture = card.getByRole("button", { name: "Submit fresh capture" });
  await expect.soft(submitCapture).toHaveAttribute("data-dialog-default", "keep-open");
  await submitCapture.focus();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(async () => {
    const next = await runOf(daemon, runId);
    return next.round === parked.round + 2 && next.status === "waiting_for_session";
  }, { timeout: 60_000 }).toBe(true);
  await expect(card.getByRole("button", { name: "Preview unchanged", exact: true })).toHaveCount(0);
  await preview(false);
  await expect(card).toBeHidden();
  await page.keyboard.press("Escape");

  // The next parked round again offers the ordinary Stalled action with the flag off.
  const resubmit = row.getByRole("button", { name: "Resubmit", exact: true });
  await expect(resubmit).toBeVisible({ timeout: 30_000 });
  await expect(row.getByRole("button", { name: "In your Inbox" })).toHaveCount(0);
  // The session's fix lands in its checkout, as it does when an agent fixed the findings and
  // went quiet. Now Resubmit opens the next round.
  const cwd = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === sessionId)!.cwd!;
  writeFileSync(join(cwd, "stuck-fix.txt"), "the findings are fixed\n");
  execFileSync("git", ["-C", cwd, "add", "stuck-fix.txt"]);
  execFileSync("git", ["-C", cwd, "-c", "user.name=E2E", "-c", "user.email=e2e@example.invalid", "commit", "-q", "-m", "fix the findings"]);
  // Keep the previous round in every stall poll so only a live run update can retire its controls.
  const previousRound = await api(daemon, "/api/away/stalls");
  await page.route("**/api/away/stalls", route => route.fulfill({ json: previousRound }));
  await resubmit.click();

  // The daemon opened the next round on the same run.
  await expect.poll(async () => (await runOf(daemon, runId)).round, { timeout: 60_000 }).toBe(parked.round + 3);
  // And the session is no longer stalled on that round.
  await expect(row.filter({ hasText: `Stuck review round ${parked.round + 2} never reopened` }))
    .toHaveCount(0, { timeout: 30_000 });
});
