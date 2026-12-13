import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";
import type { Session, Task } from "../../src/shared/types.ts";

// A resident ships nothing, so when Mission Control dies under it (a crash, a reboot) it must
// not be parked in Session history waiting for someone to click "End without shipping" and
// launch it again. With Managed session completion on, the daemon reopens the same session and
// conversation in place; when that is impossible it relaunches the profile and completes the old
// episode itself. Every agent binary is the fake from `fixtures/fake-agents.ts`: no tokens.

const RESIDENT = "Overnight watcher";
const EVIDENCE = artifactsDir("residents-crash-recovery");

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

/** Launch a repository-free resident and wait until its session is an enrolled managed episode. */
async function launchManagedResident(daemon: DaemonHandle): Promise<{ task: Task; session: Session }> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  const personas = await api<Array<{ id: string; name: string }>>(daemon, "/api/personas");
  const profile = await api<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: RESIDENT },
    persona: { personaId: personas.find((p) => p.name === "Code Risk Reviewer")!.id },
    execution: { model: "claude-fable-5" },
    // A long cadence keeps the resident standing by rather than iterating under the test.
    loop: { enabled: true, delaySeconds: 3600, minDelaySeconds: 60, maxDelaySeconds: 3600 },
  } });
  await api(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: null, requestId: "launch-overnight-watcher" });
  let session: Session | undefined;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.kind === "resident");
    return !!(session?.agentSessionId && session.managedEpisode && !session.managedEpisode.refusal && session.state === "idle");
  }, { timeout: 60_000 }).toBe(true);
  const task = (await api<Task[]>(daemon, "/api/tasks")).find((t) => t.id === session!.task!.id)!;
  return { task, session: session! };
}

async function openBoard(page: Page, daemon: DaemonHandle): Promise<void> {
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
}

async function capture(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(EVIDENCE, `${name}.png`), animations: "disabled" });
}

const openRuns = (daemon: DaemonHandle) => withDaemonDb(daemon, (db) =>
  db.prepare("SELECT id, task_id FROM resident_runs WHERE ended_at IS NULL AND launch_state = 'launched'").all() as Array<{ id: string; task_id: string }>);

test("a resident a daemon crash interrupted reopens in place instead of waiting in Session history", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const { task, session } = await launchManagedResident(daemon);
  const [run] = openRuns(daemon);

  await daemon.crash();
  await daemon.restart();

  // The SAME session and conversation come back: not a new run, not a new task.
  await expect.poll(async () => {
    const back = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === session.id);
    return back ? { state: back.state, agentSessionId: back.agentSessionId, task: back.task?.id } : null;
  }, { timeout: 90_000 }).toEqual({ state: "idle", agentSessionId: session.agentSessionId, task: task.id });
  expect(openRuns(daemon)).toEqual([run]);
  expect((await api<Task[]>(daemon, "/api/tasks")).find((t) => t.id === task.id)?.status).toBe("running");

  await openBoard(page, daemon);
  // Nothing for the operator to complete: no Session history column, and the resident is live.
  await expect(page.getByRole("button", { name: "Residents - 1 live", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Managed session history" })).toHaveCount(0);
  await expect(page.getByText("Unexpected exit")).toHaveCount(0);
  await capture(page, "reopened-after-crash");
});

test("a resident whose conversation cannot be reopened after a crash is relaunched and its old episode completed", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const { task, session } = await launchManagedResident(daemon);

  await daemon.crash();
  // The run's private working directory is gone, so its conversation cannot be reopened there.
  rmSync(task.repoRoot, { recursive: true, force: true });
  await daemon.restart();

  let replacement: Task | undefined;
  await expect.poll(async () => {
    replacement = (await api<Task[]>(daemon, "/api/tasks")).find((t) => t.kind === "resident" && t.id !== task.id && t.status === "running");
    return !!replacement;
  }, { timeout: 120_000 }).toBe(true);
  await expect.poll(async () => {
    const old = (await api<Task[]>(daemon, "/api/tasks")).find((t) => t.id === task.id);
    return old ? { status: old.status, outcome: old.outcome } : null;
  }, { timeout: 60_000 }).toEqual({ status: "done", outcome: "Ended without shipping" });
  expect(openRuns(daemon).map((r) => r.task_id)).toEqual([replacement!.id]);
  await expect.poll(async () => (await api<Session[]>(daemon, "/api/sessions")).some((s) => s.task?.id === replacement!.id && s.id !== session.id),
    { timeout: 60_000 }).toBe(true);

  await openBoard(page, daemon);
  await expect(page.getByRole("button", { name: "Residents - 1 live", exact: true })).toBeVisible();
  // The old episode was completed for the operator, so no Recoverable card asks them to.
  await expect(page.getByText("Recoverable", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Unexpected exit")).toHaveCount(0);
  await capture(page, "relaunched-after-crash");
});

test("a resident an older build left stranded in Session history recovers on upgrade without being completed by hand", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const { task, session } = await launchManagedResident(daemon);
  const [run] = openRuns(daemon);

  await daemon.crash();
  // Exactly what an older build left behind after the operator's restart: the session exited,
  // the episode Recoverable waiting for "End without shipping", and no record of how it ended.
  withDaemonDb(daemon, (db) => {
    db.prepare("UPDATE sdk_sessions SET status = 'exited' WHERE id = ?").run(session.id);
    db.prepare("UPDATE managed_episodes SET state = 'recoverable' WHERE session_id = ?").run(session.id);
    db.exec("ALTER TABLE sdk_sessions DROP COLUMN ended_unexpectedly_at");
  });
  await daemon.restart();

  await expect.poll(async () => {
    const back = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === session.id);
    return back ? { state: back.state, agentSessionId: back.agentSessionId, task: back.task?.id } : null;
  }, { timeout: 90_000 }).toEqual({ state: "idle", agentSessionId: session.agentSessionId, task: task.id });
  expect(openRuns(daemon)).toEqual([run]);

  await openBoard(page, daemon);
  await expect(page.getByRole("button", { name: "Residents - 1 live", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Managed session history" })).toHaveCount(0);
  await expect(page.getByText("Recoverable", { exact: true })).toHaveCount(0);
  await capture(page, "stranded-recovered-on-upgrade");
});

test("a resident whose agent process the OS kills while Mission Control keeps running reopens in place by itself", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const { task, session } = await launchManagedResident(daemon);
  const [run] = openRuns(daemon);
  const child = withDaemonDb(daemon, (db) => db.prepare(`SELECT c.pid AS pid FROM sdk_child_lifetimes c JOIN sdk_sessions s
    ON s.id = c.session_id AND s.driver_instance = c.driver_instance WHERE s.id = ? AND c.closed = 0`).get(session.id) as { pid: number } | undefined);
  expect(child, "the resident's agent runs as a tracked child of the daemon").toBeTruthy();
  const before = withDaemonDb(daemon, (db) => (db.prepare("SELECT driver_instance AS d FROM sdk_sessions WHERE id = ?").get(session.id) as { d: string }).d);

  // What macOS did to every agent on 2026-12-09: the daemon stays up, its child dies.
  process.kill(Number(child!.pid), "SIGKILL");

  // A new driver adopts the SAME session and conversation; no new run or task.
  await expect.poll(() => withDaemonDb(daemon, (db) =>
    (db.prepare("SELECT driver_instance AS d FROM sdk_sessions WHERE id = ?").get(session.id) as { d: string }).d), { timeout: 90_000 }).not.toBe(before);
  await expect.poll(async () => {
    const back = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === session.id);
    return back ? { state: back.state, agentSessionId: back.agentSessionId, task: back.task?.id } : null;
  }, { timeout: 90_000 }).toEqual({ state: "idle", agentSessionId: session.agentSessionId, task: task.id });
  expect(openRuns(daemon)).toEqual([run]);

  await openBoard(page, daemon);
  await expect(page.getByRole("button", { name: "Residents - 1 live", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Managed session history" })).toHaveCount(0);
  await expect(page.getByText("Unexpected exit")).toHaveCount(0);
  await capture(page, "reopened-after-os-kill");
});
