import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
// episode itself. A resident a clean restart or upgrade could not resume takes the same path, and
// one recovery gives up on is completed with the reason on its task. None of them asks the
// operator anything. Every agent binary is the fake from `fixtures/fake-agents.ts`: no tokens.

const RESIDENT = "Overnight watcher";
const EVIDENCE = artifactsDir("residents-crash-recovery");

// The fake Codex otherwise names a new conversation per process, so a resume could not keep one.
test.use({ daemonEnv: { MC_E2E_CODEX_THREAD_ID: "01999999-8888-7000-8000-000000000001" } });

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
async function launchManagedResident(daemon: DaemonHandle, over: { execution?: Record<string, unknown> } = {}): Promise<{ task: Task; session: Session; profile: ResidentProfile }> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  const personas = await api<Array<{ id: string; name: string }>>(daemon, "/api/personas");
  const profile = await api<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: RESIDENT },
    persona: { personaId: personas.find((p) => p.name === "Code Risk Reviewer")!.id },
    execution: over.execution ?? { model: "claude-fable-5" },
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
  return { task, session: session!, profile };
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

const taskNow = async (daemon: DaemonHandle, id: string) => (await api<Task[]>(daemon, "/api/tasks")).find((t) => t.id === id);

const episodeOf = (daemon: DaemonHandle, sessionId: string) => withDaemonDb(daemon, (db) =>
  db.prepare("SELECT state, disposition FROM managed_episodes WHERE session_id = ?").get(sessionId) as { state: string; disposition: string | null });

/** The live agent process behind a session, as the daemon tracks it. */
const agentPid = (daemon: DaemonHandle, sessionId: string) => withDaemonDb(daemon, (db) => (db.prepare(`SELECT c.pid AS pid FROM sdk_child_lifetimes c
  JOIN sdk_sessions s ON s.id = c.session_id AND s.driver_instance = c.driver_instance WHERE s.id = ? AND c.closed = 0`).get(sessionId) as { pid: number } | undefined)?.pid);

/** The Board, once it has read and drawn session history, holds nothing to resume, complete or end without shipping. */
async function expectNothingToAnswer(page: Page): Promise<void> {
  const read = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/managed-episodes" && r.ok());
  await page.reload();
  await read;
  await expect(page.getByRole("button", { name: /^Residents/ }).first()).toBeVisible();
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(page.getByRole("region", { name: "Managed session history" })).toHaveCount(0);
  await expect(page.getByText("Unexpected exit")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "End without shipping" })).toHaveCount(0);
}

/**
 * While the daemon is down, record one more agent process for the session that is still running,
 * so the successor cannot prove the old runtime gone and recovery has to wait. `release` ends it.
 */
function holdDeparture(daemon: DaemonHandle, sessionId: string): { release: () => void } {
  const agent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  withDaemonDb(daemon, (db) => db.prepare(`INSERT INTO sdk_child_lifetimes(session_id,driver_instance,daemon_instance,pid,birth)
    SELECT id, driver_instance, tracked_child_daemon, ?, NULL FROM sdk_sessions WHERE id = ?`).run(agent.pid!, sessionId));
  return { release: () => { agent.kill("SIGKILL"); } };
}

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

test("a resident a clean restart could not resume is relaunched, and its old episode completed, without a prompt", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const { task, session } = await launchManagedResident(daemon);

  // An upgrade: the daemon stops cleanly, and the next one cannot resume the conversation.
  await daemon.shutdown();
  rmSync(task.repoRoot, { recursive: true, force: true });
  await daemon.restart();
  await expect.poll(() => daemon.readLog(), { timeout: 60_000 }).toContain(`could not resume ${session.id}`);

  await expect.poll(async () => (await taskNow(daemon, task.id))?.status, { timeout: 60_000 }).toBe("done");
  expect((await taskNow(daemon, task.id))?.outcome).toBe("Ended without shipping");
  // The old task is completed once its replacement is accepted, which may still be starting.
  await expect.poll(async () => {
    const [run] = openRuns(daemon);
    return !!run && run.task_id !== task.id && (await api<Session[]>(daemon, "/api/sessions")).some((s) => s.task?.id === run.task_id);
  }, { timeout: 60_000, message: "the resident is running again as a new run" }).toBe(true);

  await openBoard(page, daemon);
  await expect(page.getByRole("button", { name: "Residents - 1 live", exact: true })).toBeVisible();
  await expectNothingToAnswer(page);
  await capture(page, "relaunched-after-clean-restart");
});

test("a Codex resident keeps its conversation across a clean restart when hundreds of newer Codex conversations exist", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  mkdirSync(join(daemon.home, ".codex"), { recursive: true });
  writeFileSync(join(daemon.home, ".codex/models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-6.1-sol", context_window: 272_000, effective_context_window_percent: 95 },
  ] }));
  const { task, session } = await launchManagedResident(daemon, { execution: { agent: "codex", model: "gpt-6.1-sol" } });
  const rollout = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === session.id)!.transcriptPath!;

  await daemon.shutdown();
  // The whole file, header included: every fake Codex process writes one named for its start
  // millisecond, so with one pinned id a preflight started with the session can share its file.
  writeFileSync(rollout, [
    { type: "session_meta", payload: { id: session.agentSessionId, timestamp: new Date().toISOString(), cwd: session.cwd, source: "app-server", thread_source: "user" } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 20_000 }, model_context_window: 272_000 } } },
  ].map((line) => JSON.stringify({ timestamp: new Date().toISOString(), ...line }) + "\n").join(""));
  // The fake reports no usage, so record what a real answered turn does: a request was sent.
  withDaemonDb(daemon, (db) => db.prepare("UPDATE sdk_sessions SET context_fixed_tokens = 15000, context_request_recorded = 1 WHERE id = ?").run(session.id));
  // A busy machine: more newer conversations than one bounded content scan reads.
  for (let i = 0; i < 450; i += 1) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    writeFileSync(join(dirname(rollout), `rollout-9999-12-31T00-00-00-${id}.jsonl`), JSON.stringify({ type: "session_meta",
      payload: { id, timestamp: new Date().toISOString(), cwd: "/elsewhere", source: "app-server", thread_source: "user" } }) + "\n");
  }
  await daemon.restart();

  await expect.poll(async () => {
    const back = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === session.id);
    return back ? { state: back.state, agentSessionId: back.agentSessionId, task: back.task?.id } : null;
  }, { timeout: 60_000 }).toEqual({ state: "idle", agentSessionId: session.agentSessionId, task: task.id });
  expect(daemon.readLog()).not.toContain(`could not resume ${session.id}`);
  expect(openRuns(daemon).map((r) => r.task_id)).toEqual([task.id]);
  await openBoard(page, daemon);
  await expect(page.getByRole("button", { name: "Residents - 1 live", exact: true })).toBeVisible();
  await expectNothingToAnswer(page);
});

test("a resident still being recovered asks for nothing, and is not ended meanwhile", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const { task, session } = await launchManagedResident(daemon);
  const [run] = openRuns(daemon);

  await daemon.crash();
  const held = holdDeparture(daemon, session.id);
  try {
    await daemon.restart();
    await expect.poll(() => episodeOf(daemon, session.id).state, { timeout: 60_000 }).toBe("recoverable");
    await openBoard(page, daemon);
      await expectNothingToAnswer(page);
    await capture(page, "recovering-asks-nothing");
    // Recovery really was still pending while the Board was read, and nothing completed it.
    expect(episodeOf(daemon, session.id)).toEqual({ state: "recoverable", disposition: null });
    expect((await taskNow(daemon, task.id))?.status).toBe("running");
  } finally {
    held.release();
  }
  await expect.poll(async () => (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === session.id)?.state, { timeout: 60_000 }).toBe("idle");
  expect(openRuns(daemon)).toEqual([run]);
  await expectNothingToAnswer(page);
});

test("a resident whose relaunch is refused is ended with the reason on its task, not a prompt", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const { task, session, profile } = await launchManagedResident(daemon);
  await api(daemon, `/api/residents/profiles/${profile.id}`, { expectedRevision: profile.revision }, "DELETE");

  await daemon.crash();
  rmSync(task.repoRoot, { recursive: true, force: true });
  await daemon.restart();

  await expect.poll(async () => (await taskNow(daemon, task.id))?.status, { timeout: 60_000 }).toBe("done");
  expect((await taskNow(daemon, task.id))?.outcome).toMatch(/^Ended without shipping: it could not be relaunched \(.+\)$/);
  await expect.poll(() => episodeOf(daemon, session.id), { timeout: 30_000 }).toEqual({ state: "ended", disposition: "Ended without shipping" });
  expect(openRuns(daemon)).toEqual([]);
  await openBoard(page, daemon);
  await expectNothingToAnswer(page);
  await capture(page, "relaunch-refused-ended");
});

test("a resident that keeps exiting after its reopens is ended with the reason on its task, not a prompt", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const { task, session } = await launchManagedResident(daemon);

  let last: number | undefined;
  for (let exit = 1; exit <= 4; exit += 1) {
    await expect.poll(() => { const pid = agentPid(daemon, session.id); return pid !== undefined && pid !== last; }, { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === session.id)?.state, { timeout: 60_000 }).toBe("idle");
    last = agentPid(daemon, session.id)!;
    process.kill(last, "SIGKILL");
  }

  await expect.poll(async () => (await taskNow(daemon, task.id))?.status, { timeout: 60_000 }).toBe("done");
  expect((await taskNow(daemon, task.id))?.outcome).toBe("Ended without shipping: it kept exiting after 3 reopens in 10 minutes");
  expect(openRuns(daemon)).toEqual([]);
  await openBoard(page, daemon);
  await expectNothingToAnswer(page);
  await capture(page, "kept-exiting-ended");
});

test("a resident an earlier version stranded after a refused resume is ended on upgrade", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const { task, session } = await launchManagedResident(daemon);

  await daemon.shutdown();
  // What the earlier version left: a refused resume, the card waiting, and no unexpected-end mark.
  withDaemonDb(daemon, (db) => {
    db.prepare("UPDATE sdk_sessions SET status = 'failed', ended_unexpectedly_at = NULL WHERE id = ?").run(session.id);
    db.prepare("UPDATE managed_episodes SET state = 'recoverable' WHERE session_id = ?").run(session.id);
  });
  await daemon.restart();

  await expect.poll(async () => (await taskNow(daemon, task.id))?.status, { timeout: 60_000 }).toBe("done");
  expect(openRuns(daemon)).toEqual([]);
  await openBoard(page, daemon);
  await expectNothingToAnswer(page);
});
