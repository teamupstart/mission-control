import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { HIBERNATE_OPEN_RUN_REFUSAL } from "../../src/shared/hibernation.ts";
import type { WorkflowRunSummary } from "../../src/shared/workflow.ts";

/**
 * Hibernating a task (issue #1547), end to end: the Pause menu's Hibernate reaches the route,
 * the daemon really ends the agent's process, and the task leaves the board for the Backlog's
 * Hibernated section - where it survives a daemon restart, says why a Resume failed, and
 * Retry reopens the SAME conversation under the same session in the same worktree.
 *
 * A real Agent SDK session whose driver child is the fake Claude, so the process ending and
 * coming back is observable in the process table without spending a token.
 */

const EVIDENCE = artifactsDir("task-hibernation");

interface LiveSession {
  id: string;
  name: string;
  state: string;
  cwd: string | null;
  agentSessionId: string | null;
}

interface WireTask {
  id: string;
  title: string;
  status: string;
  sessionId: string | null;
  worktreePath: string | null;
  closedHibernation?: { record: { sessionId: string; agentSessionId: string } | null } | null;
  hibernation?: { sessionId: string; agentSessionId: string; failure: { reason: string } | null } | null;
}

async function sessions(daemon: DaemonHandle): Promise<LiveSession[]> {
  return (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as LiveSession[];
}

async function taskById(daemon: DaemonHandle, id: string): Promise<WireTask | undefined> {
  const tasks = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as WireTask[];
  return tasks.find((task) => task.id === id);
}

async function putUi(daemon: DaemonHandle, body: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.ok, "the daemon accepted the UI preference").toBe(true);
}

async function dispatchIdle(page: Page, daemon: DaemonHandle, title: string, kind: "ship" | "scout" = "ship"): Promise<LiveSession> {
  const before = new Set((await sessions(daemon)).map((s) => s.id));
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  if (kind === "scout") await dialog.getByRole("combobox", { name: "Kind", exact: true }).selectOption(kind);
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(
    kind === "scout" ? `E2E_SCOUT_NO_SUBMIT ${title}` : `${title}: say hello`,
  );
  await dialog.getByRole("button", { name: /Backlog details/ }).click();
  await dialog.getByPlaceholder("summarized from the task if left blank").fill(title);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  let fresh: LiveSession | undefined;
  await expect.poll(async () => {
    fresh = (await sessions(daemon)).find((s) => !before.has(s.id) && s.state !== "exited");
    return fresh?.cwd && fresh.agentSessionId ? fresh.state : "";
  }, { timeout: 60_000, message: `the dispatch for "${title}" settled idle` }).toBe("idle");
  return fresh!;
}

/** Every process under the daemon running the fake Claude: the SDK driver's child and below. */
async function fakeAgents(daemon: DaemonHandle): Promise<number> {
  const health = (await (await fetch(`${daemon.baseURL}/api/health`)).json()) as { pid: number };
  const table = execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }));
  const under = new Set([health.pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of table) {
      if (!under.has(p.pid) && under.has(p.ppid)) {
        under.add(p.pid);
        grew = true;
      }
    }
  }
  return table.filter((p) => under.has(p.pid) && /fake-claude/.test(p.command)).length;
}

async function shoot(page: Page, target: Locator | Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/task-hibernation/${name}.png`);
}

function boardCard(page: Page, name: string): Locator {
  return page.locator(".tile").filter({ has: page.locator(".tile-name", { hasText: name }) });
}

test("Hibernate parks a task in the Backlog across a restart, and Retry reopens the same conversation after a failed Resume", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  const session = await dispatchIdle(page, daemon, "Hibernate ledger");
  await putUi(daemon, { layout: "board" });
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible();

  const card = boardCard(page, session.name);
  await expect(card).toBeVisible();
  await expect.poll(() => fakeAgents(daemon), { message: "the agent is running" }).toBeGreaterThan(0);

  // Uncommitted work in the task's worktree, which every step below must leave exactly as it is.
  const localChange = join(session.cwd!, "hibernation-local-change.txt");
  const localContent = `work in progress ${Date.now()}\n`;
  writeFileSync(localChange, localContent);
  const keptLocally = (where: string): void => {
    expect(existsSync(localChange), `the local change exists ${where}`).toBe(true);
    expect(readFileSync(localChange, "utf8"), `the local change is unchanged ${where}`).toBe(localContent);
    expect(execFileSync("git", ["-C", session.cwd!, "status", "--porcelain", "--", "hibernation-local-change.txt"], { encoding: "utf8" }),
      `git still sees the local change ${where}`).toContain("hibernation-local-change.txt");
  };

  // Hibernate from the card's run chip: the pause menu every placement opens.
  await card.getByRole("button", { name: "Pause controls: Running" }).click();
  const menu = page.getByRole("menu", { name: "Pause" });
  const hibernate = menu.getByRole("menuitem", { name: /^Hibernate/ });
  await expect(hibernate).toBeEnabled();
  await expect(hibernate).toContainText("frees its memory");
  await shoot(page, page, "pause-menu-hibernate");
  await hibernate.click();

  // The task leaves the board for the Backlog's Hibernated section.
  const shelf = page.getByRole("region", { name: "Hibernated tasks" });
  const row = shelf.getByRole("listitem", { name: `Hibernated task: ${session.name}` });
  await expect(row).toBeVisible();
  await expect(row.getByRole("button", { name: "Resume" })).toBeVisible();
  // A clean hibernation, and only a clean one, says its agent's memory is free.
  await expect(row.locator(".bl-hib-meta")).toHaveAccessibleDescription(/Its agent is stopped and uses no memory\./);
  await expect(card, "the stopped card leaves the board").toHaveCount(0, { timeout: 30_000 });
  // With no session left on the board, the Backlog still draws the hibernated task rather than
  // the fleet's "No agent sessions detected" screen hiding it, and the Line names it.
  await expect(row).toBeVisible();
  await expect(page.getByText("1 hibernated", { exact: true })).toBeVisible();
  await expect.poll(() => fakeAgents(daemon), { message: "the agent's process ended" }).toBe(0);
  const task = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json() as WireTask[])
    .find((t) => t.hibernation?.sessionId === session.id)!;
  expect(task.status).toBe("hibernated");
  expect(task.hibernation?.agentSessionId).toBe(session.agentSessionId);
  expect(task.worktreePath).toBe(session.cwd);
  keptLocally("after Hibernate");
  await shoot(page, page.locator("section.board-backlog"), "backlog-hibernated");

  // Across a restart it stays hibernated, and nothing relaunches it.
  await daemon.shutdown();
  await daemon.restart();
  await page.reload();
  await expect(page.getByRole("region", { name: "Hibernated tasks" })
    .getByRole("listitem", { name: `Hibernated task: ${session.name}` })).toBeVisible();
  expect((await taskById(daemon, task.id))?.status).toBe("hibernated");
  expect((await sessions(daemon)).some((s) => s.id === session.id)).toBe(false);
  expect(await fakeAgents(daemon)).toBe(0);
  keptLocally("after a restart");
  await expect(page.locator("section.board-backlog .board-col-n"), "the Backlog head counts it").toHaveText("1");

  // The Line's Backlog drawer - the Backlog of the Console layout - carries the same section.
  const lineBacklog = page.getByRole("navigation", { name: "The Line" }).getByRole("button", { name: /^Backlog,/ });
  await lineBacklog.click();
  const drawer = page.getByRole("region", { name: "Backlog drawer" });
  await expect(drawer.getByRole("listitem", { name: `Hibernated task: ${session.name}` })
    .getByRole("button", { name: "Resume" })).toBeVisible();
  await shoot(page, drawer, "line-backlog-drawer");
  await lineBacklog.click();
  await expect(drawer).toBeHidden();

  // The Console has no Backlog column, and with no session left it draws no fleet at all. The
  // Line and the Backlog drawer it opens sit outside that gate, so Resume stays one click away
  // - from the strip, and with the Line switched off from its stages loose on the page.
  for (const lineHidden of [false, true]) {
    await putUi(daemon, { layout: "console", lineHidden });
    await page.reload();
    await expect(page.getByText("No agent sessions detected"), "the Console has no session to draw").toBeVisible();
    const stages = lineHidden
      ? page.getByRole("group", { name: "Line drawers" })
      : page.getByRole("navigation", { name: "The Line" });
    const backlogStage = stages.getByRole("button", { name: /^Backlog,/ });
    await backlogStage.click();
    const consoleDrawer = page.getByRole("region", { name: "Backlog drawer" });
    await expect(consoleDrawer.getByRole("listitem", { name: `Hibernated task: ${session.name}` })
      .getByRole("button", { name: "Resume" })).toBeVisible();
    await shoot(page, page, lineHidden ? "console-line-off-backlog-drawer" : "console-backlog-drawer");
    await backlogStage.click();
    await expect(consoleDrawer).toBeHidden();
  }
  await putUi(daemon, { layout: "board", lineHidden: false });
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible();

  // A Resume that cannot reopen the conversation says why and keeps the work.
  const worktree = task.worktreePath!;
  const aside = `${worktree}-aside`;
  renameSync(worktree, aside);
  const parkedRow = page.getByRole("region", { name: "Hibernated tasks" })
    .getByRole("listitem", { name: `Hibernated task: ${session.name}` });
  try {
    await parkedRow.getByRole("button", { name: "Resume" }).click();
    await expect(parkedRow.getByRole("alert").first()).toContainText("Could not resume");
    await expect(parkedRow.getByRole("alert").first()).toContainText("no longer exists");
    await expect(parkedRow.getByRole("button", { name: "Retry" })).toBeVisible();
    // With a failure on record the card claims nothing about the agent, and points at the note.
    await expect(parkedRow.locator(".bl-hib-meta")).toHaveAccessibleDescription(/See the note below: its agent may not have stopped cleanly\./);
    expect((await taskById(daemon, task.id))?.status).toBe("hibernated");
    await shoot(page, page.locator("section.board-backlog"), "backlog-resume-failed");
  } finally {
    renameSync(aside, worktree);
  }
  keptLocally("after a failed Resume");

  // Retry reopens the same conversation, under the same session, back on the board.
  await parkedRow.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("region", { name: "Hibernated tasks" })).toHaveCount(0, { timeout: 30_000 });
  await expect(boardCard(page, session.name)).toBeVisible();
  await expect.poll(async () => {
    const back = (await sessions(daemon)).find((s) => s.id === session.id);
    return back ? { state: back.state, agentSessionId: back.agentSessionId } : null;
  }, { timeout: 30_000, message: "the same session came back idle on the same conversation" })
    .toEqual({ state: "idle", agentSessionId: session.agentSessionId });
  const resumed = await taskById(daemon, task.id);
  expect(resumed?.status).toBe("running");
  expect(resumed?.sessionId).toBe(session.id);
  expect(resumed?.worktreePath).toBe(worktree);
  keptLocally("after Retry reopened the conversation");
  await expect.poll(() => fakeAgents(daemon), { message: "the agent runs again" }).toBeGreaterThan(0);
  await shoot(page, page.locator("main.board"), "board-resumed");
});

test("Hibernate is unavailable, and says why, while a workflow run is open on the session", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const session = await dispatchIdle(page, daemon, "Hibernate held");
  await putUi(daemon, { layout: "board" });
  // The daemon's own snapshot, plus a run in progress for this session, delivered the way the
  // event stream delivers it: the route refuses Hibernate for such a session, so the menu must too.
  const stream = await fetch(`${daemon.baseURL}/events`);
  expect(stream.ok).toBe(true);
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (!text.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("SSE closed before its snapshot");
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  const snapshot = JSON.parse(text.split("\n").find((line) => line.startsWith("data: "))!.slice(6));
  // An older run of the repository that is still open, and a newer one that has completed: the
  // card shows the newest, but the older one holds the session all the same.
  const run: WorkflowRunSummary = {
    id: "run-open", bindingId: "binding-open", workflowId: "workflow-open", workflowName: "No-Mistakes Review",
    workflowVersion: 1, sessionId: session.id, noteKey: session.agentSessionId!, status: "running", phase: "review",
    round: 1, maxRepairRounds: 3, activePersonaNames: [], failedPersonaCount: 0, bypassedPersonaReview: false,
    gate: "none", gatePrNumber: null, gateHeadShort: null, reviewPosture: null,
    uncertainDeliveryCount: 0, refusedDeliveryCount: 0, updatedAt: Date.now() - 60_000,
  };
  const newer: WorkflowRunSummary = { ...run, id: "run-done", status: "completed", phase: "done", updatedAt: Date.now() };
  await page.route("**/events", (route) => route.fulfill({
    contentType: "text/event-stream",
    body: `data: ${JSON.stringify({ ...snapshot, workflowRunSummaries: [...(snapshot.workflowRunSummaries ?? []), run, newer] })}\n\n`,
  }));
  await page.reload();
  const card = boardCard(page, session.name);
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: /^Pause controls:/ }).click();
  const hibernate = page.getByRole("menu", { name: "Pause" }).getByRole("menuitem", { name: /^Hibernate/ });
  await expect(hibernate).toBeDisabled();
  await expect(hibernate).toContainText(HIBERNATE_OPEN_RUN_REFUSAL);
  await shoot(page, page.getByRole("menu", { name: "Pause" }), "pause-menu-hibernate-held");
});

test("a hibernated task's age keeps counting past its first hour", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const session = await dispatchIdle(page, daemon, "Hibernate clock");
  await putUi(daemon, { layout: "board" });
  // The page's clock, so hours can pass in a moment. It keeps running at normal speed until
  // fast-forwarded, so everything else on the page behaves as it always does.
  await page.clock.install();
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible();
  const card = boardCard(page, session.name);
  await card.getByRole("button", { name: "Pause controls: Running" }).click();
  await page.getByRole("menu", { name: "Pause" }).getByRole("menuitem", { name: /^Hibernate/ }).click();
  const row = page.getByRole("region", { name: "Hibernated tasks" })
    .getByRole("listitem", { name: `Hibernated task: ${session.name}` });
  await expect(row).toContainText(/Hibernated (just now|\d+s ago)/);

  // Past the first hour it still moves on: a clock that stopped there would read "2h ago" for days.
  await page.clock.fastForward("02:00:00");
  await expect(row).toContainText("Hibernated 2h ago");
  await page.clock.fastForward("03:00:00");
  await expect(row).toContainText("Hibernated 5h ago");
});

for (const [action, status] of [["Mark done", "done"], ["Cancel task", "cancelled"]] as const) {
  test(`Close without resuming: ${action} after a failed Resume keeps local and ignored files`, async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    const session = await dispatchIdle(page, daemon, `Parked ${status} task`);
    await putUi(daemon, { layout: "board" });
    await page.reload();
    const cwd = session.cwd!;
    writeFileSync(join(cwd, ".gitignore"), "local.secret\n");
    writeFileSync(join(cwd, "local.secret"), "ignored work");
    writeFileSync(join(cwd, "notes.txt"), "untracked work");
    execFileSync("git", ["-C", cwd, "check-ignore", "local.secret"]);
    await boardCard(page, session.name).getByRole("button", { name: "Pause controls: Running" }).click();
    await page.getByRole("menuitem", { name: /^Hibernate/ }).click();
    const row = page.getByRole("listitem", { name: `Hibernated task: ${session.name}` });
    await expect(row.getByRole("button", { name: "Resume" })).toBeVisible();
    await expect(row.getByRole("button", { name: action })).toBeEnabled();
    const task = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json() as WireTask[])
      .find((t) => t.hibernation?.sessionId === session.id)!;
    const aside = cwd + "-aside";
    renameSync(cwd, aside);
    try {
      await row.getByRole("button", { name: "Resume" }).click();
      await expect(row.getByRole("alert").first()).toContainText("no longer exists");
      await shoot(page, row, `failed-${status}`);
      if (status === "cancelled") {
        await page.getByRole("navigation", { name: "The Line" }).getByRole("button", { name: /^Backlog,/ }).click();
      }
      const card = status === "cancelled"
        ? page.getByRole("region", { name: "Backlog drawer" }).getByRole("listitem", { name: `Hibernated task: ${session.name}` })
        : row;
      const closeAction = card.getByRole("button", { name: action });
      await expect(closeAction).toHaveAccessibleDescription(`${action} without resuming the agent`);
      await closeAction.click();
      const dialog = page.getByRole("dialog", { name: /without resuming/i });
      await expectContentClearsBorder(dialog);
      await expect(dialog).toContainText("keep");
      await expect(dialog).toContainText("Git-ignored");
      await expect(dialog).toContainText(/uncommitted/i);
      await expect(dialog.getByRole("button", { name: "Keep hibernated" })).toHaveAccessibleDescription(/leave the task hibernated/);
      const confirm = dialog.getByRole("button", { name: action, exact: true });
      await expect(confirm).toHaveAccessibleDescription(/keep all checkouts/);
      await shoot(page, dialog, `confirm-${status}`);
      await confirm.hover();
      await expect(page.locator(".tooltip").filter({ hasText: "keep all checkouts" })).toBeVisible();
      if (process.env.MC_E2E_EVIDENCE === "1") {
        // The tooltip is portaled outside the dialog and can extend past its edge.
        await page.screenshot({ path: join(EVIDENCE, `tooltip-${status}.png`) });
      }
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(card).toBeVisible();
      await closeAction.click();
      await confirm.click();
      await expect(row).toHaveCount(0);
      await expect(page.getByRole("region", { name: "Hibernated tasks" })).toHaveCount(0);
    } finally {
      renameSync(aside, cwd);
    }
    await daemon.shutdown();
    await daemon.restart();
    await page.reload();
    await expect(page.getByText("No agent sessions detected")).toBeVisible();
    const closed = await taskById(daemon, task.id);
    expect(closed).toMatchObject({
      status, sessionId: null, worktreePath: cwd,
      closedHibernation: { record: { sessionId: session.id, agentSessionId: session.agentSessionId } },
    });
    expect(await fakeAgents(daemon)).toBe(0);
    expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe("untracked work");
    expect(readFileSync(join(cwd, "local.secret"), "utf8")).toBe("ignored work");
    await page.keyboard.press("Shift+P");
    const sitrep = page.getByRole("dialog", { name: "Sitrep" });
    const outcome = sitrep.locator(".report-row").filter({ hasText: task.title });
    await expect(outcome).toContainText(status);
    await expect(outcome).toContainText("Closed without resuming");
    if (status === "cancelled") {
      await outcome.getByRole("button", { name: "Reschedule" }).click();
      await expect(outcome).toContainText("Git-ignored");
      await outcome.getByRole("button", { name: "✕" }).click();
    }
    await outcome.getByRole("button", { name: "Clean up" }).click();
    const warning = outcome.getByText(/including uncommitted, untracked and Git-ignored files/);
    await expect(warning).toBeVisible();
    const message = await outcome.getByText("Closed without resuming").boundingBox();
    expect((await warning.boundingBox())!.y).toBeGreaterThanOrEqual(message!.y + message!.height);
    expect(await outcome.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await shoot(page, sitrep, `outcome-${status}`);
  });
}

test("a hibernated scout without a report stays parked on 409 until Mark done anyway", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const session = await dispatchIdle(page, daemon, "Incomplete scout", "scout");
  await putUi(daemon, { layout: "board" });
  await page.reload();
  await boardCard(page, session.name).getByRole("button", { name: "Pause controls: Running" }).click();
  await page.getByRole("menuitem", { name: /^Hibernate/ }).click();
  const row = page.getByRole("listitem", { name: `Hibernated task: ${session.name}` });
  await row.getByRole("button", { name: "Mark done" }).click();
  const dialog = page.getByRole("dialog", { name: "Mark done without resuming?" });
  await expectContentClearsBorder(dialog);
  const task = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json() as WireTask[])
    .find((t) => t.hibernation?.sessionId === session.id)!;
  const close = async (name: string) => {
    const response = page.waitForResponse(`**/api/tasks/${task.id}/close-hibernated`);
    await dialog.getByRole("button", { name, exact: true }).click();
    return response;
  };

  const refused = await close("Mark done");
  expect(refused.status()).toBe(409);
  const body = await refused.json();
  expect(body).toMatchObject({
    ok: false, confirmIncompleteScout: true,
    problems: [expect.stringContaining("has not submitted a report")],
  });
  expect(body.error).toBe(body.problems[0]);
  expect(await taskById(daemon, task.id)).toMatchObject({
    status: "hibernated", hibernation: task.hibernation, worktreePath: session.cwd,
  });
  await expect(dialog.getByRole("alert")).toContainText(body.error);
  await expect(dialog.getByRole("button", { name: "Mark done anyway" })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Mark done anyway" })).toHaveAccessibleDescription(/incomplete scout archive/);
  await shoot(page, dialog, "scout-incomplete");
  const confirmed = await close("Mark done anyway");
  expect(confirmed.request().postDataJSON()).toMatchObject({ confirmIncompleteScout: true });
  expect(confirmed.status()).toBe(200);
  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(0);
  expect(await taskById(daemon, task.id)).toMatchObject({
    status: "done", closedHibernation: { record: task.hibernation }, worktreePath: session.cwd,
  });
});
