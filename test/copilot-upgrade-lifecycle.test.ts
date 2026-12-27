import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { mkTask } from "./helpers/session-fixture.ts";

const home = tempDir("mission-copilot-upgrade-lifecycle-");
process.env.MISSION_HOME = home;

const { openDb, getTaskSessionClosure } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
const { endResidentRun, reconcileBuiltinResidentProfiles } = await import("../src/server/residents/store.ts");
const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
const { COPILOT_PROFILE_ID, CopilotSupervisor } = await import("../src/server/copilot/supervisor.ts");
const { getSdkSession, upsertSdkSession } = await import("../src/server/sdk/store.ts");
const {
  RECENT_CLOSED_EPISODE_LIMIT,
  episodeForTask,
  episodeHistory,
  managedDeparture,
  managedEpisode,
  retireEndedSystemResidentEpisodes,
} = await import("../src/server/managed-episodes.ts");

let clock = 2_000_000;
const taskManagers: InstanceType<typeof TaskManager>[] = [];

function setManagedFlag(enabled: boolean): void {
  assert.equal(
    applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled }).ok,
    true,
  );
}

function seedRunRow(options: {
  profileId: string;
  taskId: string;
  endedAt: number | null;
}): void {
  const id = seedResidentRun(options.taskId, options.profileId, clock);
  if (options.endedAt !== null) endResidentRun(id, options.endedAt);
}

beforeEach(() => {
  openDb().exec(`
    DELETE FROM managed_episode_checkouts;
    DELETE FROM managed_episodes;
    DELETE FROM task_work_episode_bindings;
    DELETE FROM session_work_episodes;
    DELETE FROM task_session_closures;
    DELETE FROM resident_runs;
    DELETE FROM resident_profile_revisions;
    DELETE FROM resident_profiles;
    DELETE FROM sdk_sessions;
    DELETE FROM tasks;
  `);
  clock = 2_000_000;
  reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, clock);
  setManagedFlag(true);
});

afterEach(async () => {
  for (const tm of taskManagers.splice(0)) await tm.stop();
});

test("completeSystemResident ends a live managed Copilot episode and stops its SDK session", async () => {
  const registry = new Registry();
  const stopped: string[] = [];
  const tasks = new TaskManager(registry, undefined, {
    handleFor: (id: string) => ({ id }),
    requestStop: () => {},
    stop: async (id: string) => {
      stopped.push(id);
      return true;
    },
    reopening: () => false,
    taskLiveness: () => true,
    liveSessionForTask: () => null,
  } as never);
  taskManagers.push(tasks);

  const taskId = "task-copilot-live";
  const sessionId = "sdk:copilot-live";
  seedRunRow({ profileId: COPILOT_PROFILE_ID, taskId, endedAt: null });
  upsertSdkSession({
    id: sessionId, agent: "claude", agentSessionId: "native-copilot-live", cwd: home,
    taskId, extraDirs: [], model: "claude-sonnet-5-5", effort: "medium", permissionMode: null,
    status: "running", turnInProgress: false,
  });
  registry.upsertTask(mkTask({ id: taskId, kind: "resident", status: "running", sessionId, repoRoot: home }));
  registry.registerSdkSession({
    id: sessionId, taskId, name: "Copilot", agent: "claude", cwd: home,
    agentSessionId: "native-copilot-live", initialState: "idle",
  });

  const before = episodeForTask(registry.getTask(taskId)!);
  assert.ok(before, "Copilot's SDK session is enrolled as a managed episode");
  assert.equal(before.state, "live");
  assert.equal(before.disposition, null);

  const completed = await tasks.completeSystemResident(taskId, "Restarted on Copilot's new settings or knowledge.");
  assert.equal(completed?.status, "done");
  assert.equal(completed?.outcome, "Restarted on Copilot's new settings or knowledge.");

  const after = managedEpisode(before.id);
  assert.equal(after?.state, "ending");
  assert.equal(after?.disposition, "Completed");
  assert.equal(after?.deliveryOutcome, "Restarted on Copilot's new settings or knowledge.");

  // Even if departure fires right after completion, an ending episode never flips back to recoverable.
  managedDeparture(sessionId);
  assert.equal(managedEpisode(before.id)?.state, "ending");

  // Allow the zero-delay closure sweep to request the SDK stop.
  for (let i = 0; i < 10 && stopped.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(stopped, [sessionId]);
  assert.deepEqual(episodeHistory(), [], "system resident episodes never appear in Session history");
});

test("completeSystemResident also closes a recoverable Copilot episode (e.g. crash + upgrade)", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  taskManagers.push(tasks);

  const taskId = "task-copilot-crashed";
  const sessionId = "sdk:copilot-crashed";
  seedRunRow({ profileId: COPILOT_PROFILE_ID, taskId, endedAt: null });
  upsertSdkSession({
    id: sessionId, agent: "claude", agentSessionId: "native-copilot-crashed", cwd: home,
    taskId, extraDirs: [], model: "claude-sonnet-5-5", effort: "medium", permissionMode: null,
    status: "running", turnInProgress: false,
  });
  registry.upsertTask(mkTask({ id: taskId, kind: "resident", status: "running", sessionId, repoRoot: home }));
  registry.registerSdkSession({
    id: sessionId, taskId, name: "Copilot", agent: "claude", cwd: home,
    agentSessionId: "native-copilot-crashed", initialState: "idle",
  });
  const episode = episodeForTask(registry.getTask(taskId)!)!;
  managedDeparture(sessionId);
  assert.equal(managedEpisode(episode.id)?.state, "recoverable");

  const completed = await tasks.completeSystemResident(taskId, "Restarted on Copilot's new settings or knowledge.");
  assert.equal(completed?.status, "done");
  const after = managedEpisode(episode.id);
  assert.equal(after?.state, "ending");
  assert.equal(after?.disposition, "Completed");
  assert.equal(after?.deliveryOutcome, "Restarted on Copilot's new settings or knowledge.");
});

test("completeSystemResident records durable session closure even with managed-session-completion off", async () => {
  setManagedFlag(false);
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  taskManagers.push(tasks);

  const taskId = "task-copilot-legacy";
  const sessionId = "sdk:copilot-legacy";
  seedRunRow({ profileId: COPILOT_PROFILE_ID, taskId, endedAt: null });
  registry.upsertTask(mkTask({ id: taskId, kind: "resident", status: "running", sessionId, repoRoot: home }));

  const completed = await tasks.completeSystemResident(taskId, "Restarted on Copilot's new settings or knowledge.");
  assert.equal(completed?.status, "done");
  assert.equal(getTaskSessionClosure(taskId)?.sessionId, sessionId);
});

test("retireEndedSystemResidentEpisodes cleans stranded pre-fix Copilot episodes and leaked SDK rows without touching active or operator episodes", () => {
  const db = openDb();
  const seedDirect = (opts: {
    episodeId?: string;
    sessionId: string;
    taskId: string;
    profileId?: string;
    runEndedAt?: number | null;
    taskStatus: "running" | "done" | "failed";
    episodeState?: "live" | "recoverable" | "ended";
    deliveryOutcome?: string | null;
    receipt?: string | null;
    claimState?: string | null;
    sdkStatus?: "running" | "suspended" | "exited";
    turnInProgress?: boolean;
  }) => {
    if (opts.profileId) {
      seedRunRow({
        profileId: opts.profileId,
        taskId: opts.taskId,
        endedAt: opts.runEndedAt ?? null,
      });
    }
    db.prepare(`INSERT INTO tasks(id, repo_root, intent, title, kind, agent, status, session_id, created_at, updated_at)
      VALUES (?, ?, 'intent', 'title', ?, 'claude', ?, ?, ?, ?)`).run(
      opts.taskId, home, opts.profileId ? "resident" : "ship", opts.taskStatus, opts.sessionId, clock, clock,
    );
    upsertSdkSession({
      id: opts.sessionId, agent: "claude", agentSessionId: `native-${opts.sessionId}`, cwd: home,
      taskId: opts.taskId, extraDirs: [], model: null, effort: null, permissionMode: null,
      status: opts.sdkStatus ?? "exited", turnInProgress: opts.turnInProgress ?? false,
    });
    if (opts.episodeId && opts.episodeState) {
      db.prepare(`INSERT INTO managed_episodes(id, session_id, task_id, source, name, grants, attachments, provenance, state, delivery_outcome, receipt, claim_state)
        VALUES (?, ?, ?, ?, ?, '[]', '[]', 'task', ?, ?, ?, ?)`).run(
        opts.episodeId, opts.sessionId, opts.taskId,
        JSON.stringify({ id: opts.sessionId, agent: "claude", agentSessionId: `native-${opts.sessionId}`, cwd: home, runtime: "sdk" }),
        opts.episodeId, opts.episodeState, opts.deliveryOutcome ?? null, opts.receipt ?? null, opts.claimState ?? null,
      );
    }
  };

  // 1. Stranded recoverable Copilot episode (exact state from pre-fix upgrades) with an attached checkout and unsubmitted claim.
  seedDirect({
    episodeId: "ep-copilot-stranded",
    sessionId: "sdk:copilot-stranded",
    taskId: "task-copilot-stranded",
    profileId: COPILOT_PROFILE_ID,
    runEndedAt: clock,
    taskStatus: "done",
    episodeState: "recoverable",
    deliveryOutcome: "Restarted on Copilot's new settings or knowledge.",
    receipt: "lease-unsubmitted",
    claimState: "unsubmitted",
    sdkStatus: "exited",
  });
  db.prepare("INSERT INTO managed_episode_checkouts(episode_id, repo_root, path, generation) VALUES (?, ?, ?, ?)")
    .run("ep-copilot-stranded", home, `${home}/wt-copilot-stranded`, "gen-copilot-stranded");
  // 2. Leaked live Copilot episode whose run already ended on a prior upgrade.
  seedDirect({
    episodeId: "ep-copilot-leaked-live",
    sessionId: "sdk:copilot-leaked-live",
    taskId: "task-copilot-leaked-live",
    profileId: COPILOT_PROFILE_ID,
    runEndedAt: clock,
    taskStatus: "done",
    episodeState: "live",
    deliveryOutcome: "Restarted on Copilot's new settings or knowledge.",
    sdkStatus: "suspended",
  });
  // 3. Run-ended-only Copilot episode (task still running, no delivery outcome, persisted uncertain claim, suspended SDK row with turn in progress).
  seedDirect({
    episodeId: "ep-copilot-run-ended-only",
    sessionId: "sdk:copilot-run-ended-only",
    taskId: "task-copilot-run-ended-only",
    profileId: COPILOT_PROFILE_ID,
    runEndedAt: clock,
    taskStatus: "running",
    episodeState: "recoverable",
    deliveryOutcome: null,
    receipt: "lease-uncertain",
    claimState: "uncertain",
    sdkStatus: "suspended",
    turnInProgress: true,
  });
  // 4. Terminal-task-only Copilot episode (run ended_at is NULL, task is terminal).
  seedDirect({
    episodeId: "ep-copilot-task-done-only",
    sessionId: "sdk:copilot-task-done-only",
    taskId: "task-copilot-task-done-only",
    profileId: COPILOT_PROFILE_ID,
    runEndedAt: null,
    taskStatus: "done",
    episodeState: "recoverable",
    deliveryOutcome: "Restarted on Copilot's new settings or knowledge.",
    sdkStatus: "exited",
  });
  db.prepare("UPDATE resident_runs SET system_live_slot = NULL WHERE task_id = ?").run("task-copilot-task-done-only");
  // 5. Terminal-task-only Copilot SDK row with no managed episode and an in-progress turn.
  //    Seed its run ended_at = NULL while holding no live slot so only `t.status IN (...)` fires.
  seedDirect({
    sessionId: "sdk:copilot-terminal-only",
    taskId: "task-copilot-terminal-only",
    profileId: COPILOT_PROFILE_ID,
    runEndedAt: null,
    taskStatus: "failed",
    sdkStatus: "running",
    turnInProgress: true,
  });
  db.prepare("UPDATE resident_runs SET system_live_slot = NULL WHERE task_id = ?").run("task-copilot-terminal-only");
  // 6. Active live Copilot run (must stay live so restore/supervisor owns it).
  seedDirect({
    episodeId: "ep-copilot-active",
    sessionId: "sdk:copilot-active",
    taskId: "task-copilot-active",
    profileId: COPILOT_PROFILE_ID,
    runEndedAt: null,
    taskStatus: "running",
    episodeState: "live",
    sdkStatus: "suspended",
  });
  // 7. Ordinary recoverable ship episode (must stay recoverable and visible in Session history).
  seedDirect({
    episodeId: "ep-ship-recoverable",
    sessionId: "sdk:ship-recoverable",
    taskId: "task-ship-recoverable",
    taskStatus: "running",
    episodeState: "recoverable",
    sdkStatus: "exited",
  });
  // 8. Ordinary resident (Sidekick) recoverable episode with suspended SDK row (must stay untouched; the daemon owns residents, so it is not listed).
  seedDirect({
    episodeId: "ep-sidekick-recoverable",
    sessionId: "sdk:sidekick-recoverable",
    taskId: "task-sidekick-recoverable",
    profileId: "builtin:agent-shepherd",
    runEndedAt: clock,
    taskStatus: "done",
    episodeState: "recoverable",
    sdkStatus: "suspended",
    turnInProgress: true,
  });

  // Before retirement, episodeHistory already hides Copilot episodes while showing operator ones.
  assert.deepEqual(
    episodeHistory().map((e) => e.id).sort(),
    ["ep-ship-recoverable"],
  );

  const retired = retireEndedSystemResidentEpisodes();
  assert.equal(retired, 4);

  const stranded = managedEpisode("ep-copilot-stranded");
  assert.equal(stranded?.state, "ending");
  assert.equal(stranded?.disposition, "Completed");
  assert.equal(stranded?.receipt, null, "unsubmitted receipt is cleared on retirement");
  assert.equal(stranded?.claimState, null, "unsubmitted claim_state is cleared on retirement");
  const strandedCheckout = db.prepare(
    "SELECT end_requested_at, end_session_id FROM managed_episode_checkouts WHERE episode_id = ?",
  ).get("ep-copilot-stranded") as { end_requested_at: number | null; end_session_id: string | null } | undefined;
  assert.ok(typeof strandedCheckout?.end_requested_at === "number" && strandedCheckout.end_requested_at > 0, "checkout end_requested_at is recorded");
  assert.equal(strandedCheckout?.end_session_id, "sdk:copilot-stranded", "checkout end_session_id matches the episode's session");

  const leaked = managedEpisode("ep-copilot-leaked-live");
  assert.equal(leaked?.state, "ending");
  assert.equal(leaked?.disposition, "Completed");
  assert.equal(getSdkSession("sdk:copilot-leaked-live")?.status, "exited", "leaked SDK row is not restored");

  const runEndedOnly = managedEpisode("ep-copilot-run-ended-only");
  assert.equal(runEndedOnly?.state, "ending");
  assert.equal(runEndedOnly?.disposition, "Ended without shipping");
  assert.equal(runEndedOnly?.receipt, "lease-uncertain", "non-unsubmitted receipt is preserved on retirement");
  assert.equal(runEndedOnly?.claimState, "uncertain", "non-unsubmitted claim_state is preserved on retirement");
  const runEndedOnlySdk = getSdkSession("sdk:copilot-run-ended-only");
  assert.equal(runEndedOnlySdk?.status, "exited", "run-ended-only Copilot SDK row is marked exited");
  assert.equal(runEndedOnlySdk?.turnInProgress, false, "run-ended-only Copilot turn flag is cleared");

  const taskDoneOnly = managedEpisode("ep-copilot-task-done-only");
  assert.equal(taskDoneOnly?.state, "ending");
  assert.equal(taskDoneOnly?.disposition, "Completed");

  const terminalOnlySdk = getSdkSession("sdk:copilot-terminal-only");
  assert.equal(terminalOnlySdk?.status, "exited", "terminal-task-only SDK row with no episode is retired");
  assert.equal(terminalOnlySdk?.turnInProgress, false, "in-progress turn flag is cleared");

  assert.equal(managedEpisode("ep-copilot-active")?.state, "live", "active Copilot run is preserved");
  assert.equal(getSdkSession("sdk:copilot-active")?.status, "suspended");

  assert.equal(managedEpisode("ep-ship-recoverable")?.state, "recoverable");
  assert.equal(managedEpisode("ep-sidekick-recoverable")?.state, "recoverable");
  const sidekickSdk = getSdkSession("sdk:sidekick-recoverable");
  assert.equal(sidekickSdk?.status, "suspended", "ordinary resident SDK status survives Copilot retirement");
  assert.equal(sidekickSdk?.turnInProgress, true, "ordinary resident SDK turn flag survives Copilot retirement");

  // Idempotent on a second call.
  assert.equal(retireEndedSystemResidentEpisodes(), 0);
});

test("retireEndedSystemResidentEpisodes preserves flag-off and reassigned Copilot sessions", () => {
  const db = openDb();
  // 1. Flag-off ended Copilot run: #2399 intentionally keeps idle flag-off sessions open.
  seedRunRow({ profileId: COPILOT_PROFILE_ID, taskId: "task-copilot-flag-off", endedAt: clock });
  db.prepare(`INSERT INTO tasks(id, repo_root, intent, title, kind, agent, status, outcome, session_id, created_at, updated_at)
    VALUES ('task-copilot-flag-off', ?, 'Copilot', 'Copilot', 'resident', 'claude', 'done', 'Copilot was turned off.', 'sdk:copilot-flag-off', ?, ?)`)
    .run(home, clock, clock);
  upsertSdkSession({
    id: "sdk:copilot-flag-off", agent: "claude", agentSessionId: "native-flag-off", cwd: home,
    taskId: "task-copilot-flag-off", extraDirs: [], model: null, effort: null, permissionMode: null,
    status: "suspended", turnInProgress: false,
  });
  db.prepare(`INSERT INTO managed_episodes(id, session_id, task_id, source, name, grants, attachments, provenance, state, delivery_outcome)
    VALUES ('ep-copilot-flag-off', 'sdk:copilot-flag-off', 'task-copilot-flag-off', ?, 'Copilot', '[]', '[]', 'task', 'live', 'Copilot was turned off.')`)
    .run(JSON.stringify({ id: "sdk:copilot-flag-off", agent: "claude", agentSessionId: "native-flag-off", cwd: home, runtime: "sdk" }));

  // 2. Ended Copilot run whose session was reassigned to another task.
  seedRunRow({ profileId: COPILOT_PROFILE_ID, taskId: "task-copilot-reassigned", endedAt: clock });
  db.prepare(`INSERT INTO tasks(id, repo_root, intent, title, kind, agent, status, outcome, session_id, created_at, updated_at)
    VALUES ('task-copilot-reassigned', ?, 'Copilot', 'Copilot', 'resident', 'claude', 'done', 'Restarted by Mission Control.', NULL, ?, ?)`)
    .run(home, clock, clock);
  db.prepare(`INSERT INTO tasks(id, repo_root, intent, title, kind, agent, status, session_id, created_at, updated_at)
    VALUES ('task-new-owner', ?, 'User work', 'User work', 'ship', 'claude', 'running', 'sdk:copilot-reassigned', ?, ?)`)
    .run(home, clock, clock);
  upsertSdkSession({
    id: "sdk:copilot-reassigned", agent: "claude", agentSessionId: "native-reassigned", cwd: home,
    taskId: "task-copilot-reassigned", extraDirs: [], model: null, effort: null, permissionMode: null,
    status: "suspended", turnInProgress: false,
  });
  db.prepare(`INSERT INTO managed_episodes(id, session_id, task_id, source, name, grants, attachments, provenance, state, delivery_outcome)
    VALUES ('ep-copilot-reassigned', 'sdk:copilot-reassigned', 'task-copilot-reassigned', ?, 'Copilot', '[]', '[]', 'task', 'live', 'Restarted by Mission Control.')`)
    .run(JSON.stringify({ id: "sdk:copilot-reassigned", agent: "claude", agentSessionId: "native-reassigned", cwd: home, runtime: "sdk" }));

  assert.equal(retireEndedSystemResidentEpisodes(), 0);
  assert.equal(managedEpisode("ep-copilot-flag-off")?.state, "live");
  assert.equal(getSdkSession("sdk:copilot-flag-off")?.status, "suspended");
  assert.equal(managedEpisode("ep-copilot-reassigned")?.state, "live");
  assert.equal(getSdkSession("sdk:copilot-reassigned")?.status, "suspended");
});

// `exited`: the runtime went away or its daemon died. `failed`: a restart could not resume it.
for (const ended of ["exited", "failed"] as const) test(`restartSystemResident with sessionDeparted replaces a run whose session ${ended} and refuses one that has not ended`, async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  taskManagers.push(tasks);

  const taskId = `task-copilot-departed-${ended}`;
  const sessionId = `sdk:copilot-departed-${ended}`;
  const runId = seedResidentRun(taskId, COPILOT_PROFILE_ID, clock);
  upsertSdkSession({
    id: sessionId, agent: "claude", agentSessionId: "native-departed", cwd: home,
    taskId, extraDirs: [], model: "claude-sonnet-5-5", effort: "medium", permissionMode: null,
    status: "running", turnInProgress: false,
  });
  registry.upsertTask(mkTask({ id: taskId, kind: "resident", status: "running", sessionId, repoRoot: home }));

  let launched = 0;
  let outstanding = false;
  const supervisor = new CopilotSupervisor({
    registry,
    residents: {
      launch: async () => {
        launched += 1;
        const nextTaskId = `task-copilot-fresh-${ended}-${launched}`;
        const nextRunId = seedResidentRun(nextTaskId, COPILOT_PROFILE_ID, clock + 1);
        return { ok: true as const, result: { run: { id: nextRunId } } } as never;
      },
      resetState: async () => {},
      endRun: (id: string) => { endResidentRun(id, clock + 1); },
    },
    loop: { pause: () => {} },
    completeTask: (id, outcome, closure) => closure
      ? tasks.completeReplacedResident(id, outcome, closure.sessionId, closure, closure.onClosureCommitted)
      : tasks.complete(id, outcome),
    hasOutstandingTurn: () => outstanding,
    requestStop: () => true,
    runtimeStopped: async () => true,
    enabled: () => true,
    onFlagsChanged: () => () => {},
  });
  // Simulate ResidentManager ending the run when the task completes.
  registry.subscribe((event) => {
    if (event.type === "task_upsert" && event.task.id === taskId && event.task.status === "done") {
      endResidentRun(runId, clock + 1);
    }
  });
  supervisor.start();

  // While the SDK row is still `running`, even sessionDeparted refuses replacement.
  const whileRunning = await supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart", { runId, sessionDeparted: true });
  assert.equal(whileRunning.ok, false);
  assert.equal(launched, 0);

  // Mark the SDK row ended, but hold an outstanding turn -> still refused.
  openDb().prepare("UPDATE sdk_sessions SET status = ? WHERE id = ?").run(ended, sessionId);
  outstanding = true;
  const whileOutstanding = await supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart", { runId, sessionDeparted: true });
  assert.equal(whileOutstanding.ok, false);
  assert.equal(launched, 0);

  // Without sessionDeparted, an absent ended session is still refused on the normal operator path.
  outstanding = false;
  const withoutFlag = await supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart", { runId });
  assert.equal(withoutFlag.ok, false);
  assert.equal(launched, 0);

  // With sessionDeparted and an ended SDK row with no outstanding turn, replacement completes and relaunches.
  const replaced = await supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart", { runId, sessionDeparted: true });
  assert.deepEqual(replaced, { ok: true });
  assert.equal(launched, 1);
  assert.equal(registry.getTask(taskId)?.status, "done");
  await supervisor.stop();
});

test("closed Copilot episodes do not crowd operator episodes out of the recent history window", () => {
  const db = openDb();
  // One older closed operator episode.
  const opTaskId = "task-op-closed";
  const opSessionId = "sdk:op-closed";
  db.prepare(`INSERT INTO tasks(id, repo_root, intent, title, kind, agent, status, session_id, created_at, updated_at)
    VALUES (?, ?, 'ship fix', 'Ship fix', 'ship', 'claude', 'done', ?, ?, ?)`).run(
    opTaskId, home, opSessionId, clock, clock,
  );
  db.prepare(`INSERT INTO managed_episodes(id, session_id, task_id, source, name, grants, attachments, provenance, state, disposition, shutdown_at)
    VALUES (?, ?, ?, ?, 'Ship fix', '[]', '[]', 'task', 'ended', 'Completed', ?)`).run(
    "ep-operator-older", opSessionId, opTaskId,
    JSON.stringify({ id: opSessionId, agent: "claude", agentSessionId: "native-op", cwd: home, runtime: "sdk" }),
    clock,
  );

  // Fill more than the entire recent closed window with newer closed Copilot episodes.
  for (let i = 0; i < RECENT_CLOSED_EPISODE_LIMIT + 5; i += 1) {
    const taskId = `task-copilot-closed-${i}`;
    const sessionId = `sdk:copilot-closed-${i}`;
    const runId = seedResidentRun(taskId, COPILOT_PROFILE_ID, clock + i + 1);
    endResidentRun(runId, clock + i + 2);
    db.prepare(`INSERT INTO tasks(id, repo_root, intent, title, kind, agent, status, session_id, created_at, updated_at)
      VALUES (?, ?, 'Copilot', 'Copilot', 'resident', 'claude', 'done', ?, ?, ?)`).run(
      taskId, home, sessionId, clock + i + 1, clock + i + 2,
    );
    db.prepare(`INSERT INTO managed_episodes(id, session_id, task_id, source, name, grants, attachments, provenance, state, disposition, shutdown_at)
      VALUES (?, ?, ?, ?, 'Copilot', '[]', '[]', 'task', 'ended', 'Completed', ?)`).run(
      `ep-copilot-closed-${i}`, sessionId, taskId,
      JSON.stringify({ id: sessionId, agent: "claude", agentSessionId: `native-copilot-${i}`, cwd: home, runtime: "sdk" }),
      clock + 10_000 + i,
    );
  }

  // Taskless operator episodes (both pending/recoverable and ended) must also stay visible.
  db.prepare(`INSERT INTO managed_episodes(id, session_id, task_id, source, name, grants, attachments, provenance, state)
    VALUES (?, ?, NULL, ?, 'Standalone recoverable', '[]', '[]', 'sdk', 'recoverable')`).run(
    "ep-taskless-recoverable", "sdk:taskless-rec",
    JSON.stringify({ id: "sdk:taskless-rec", agent: "claude", agentSessionId: "native-taskless-rec", cwd: home, runtime: "sdk" }),
  );
  db.prepare(`INSERT INTO managed_episodes(id, session_id, task_id, source, name, grants, attachments, provenance, state, disposition, shutdown_at)
    VALUES (?, ?, NULL, ?, 'Standalone ended', '[]', '[]', 'sdk', 'ended', 'Completed', ?)`).run(
    "ep-taskless-ended", "sdk:taskless-ended",
    JSON.stringify({ id: "sdk:taskless-ended", agent: "claude", agentSessionId: "native-taskless-ended", cwd: home, runtime: "sdk" }),
    clock + 1,
  );

  assert.deepEqual(
    episodeHistory().map((e) => e.id),
    ["ep-taskless-recoverable", "ep-taskless-ended", "ep-operator-older"],
    "taskless and operator episodes are retained while newer closed Copilot episodes are excluded before the limit",
  );
});

test("completeSystemResident refuses ordinary residents and leaves their task, episode, and session untouched", async () => {
  const registry = new Registry();
  const stopped: string[] = [];
  const tasks = new TaskManager(registry, undefined, {
    handleFor: (id: string) => ({ id }),
    requestStop: () => {},
    stop: async (id: string) => {
      stopped.push(id);
      return true;
    },
    reopening: () => false,
    taskLiveness: () => true,
    liveSessionForTask: () => null,
  } as never);
  taskManagers.push(tasks);

  const taskId = "task-sidekick-ordinary";
  const sessionId = "sdk:sidekick-ordinary";
  seedRunRow({ profileId: "builtin:agent-shepherd", taskId, endedAt: null });
  upsertSdkSession({
    id: sessionId, agent: "claude", agentSessionId: "native-sidekick-ordinary", cwd: home,
    taskId, extraDirs: [], model: "claude-sonnet-5-5", effort: "medium", permissionMode: null,
    status: "running", turnInProgress: false,
  });
  registry.upsertTask(mkTask({ id: taskId, kind: "resident", status: "running", sessionId, repoRoot: home }));
  registry.registerSdkSession({
    id: sessionId, taskId, name: "Sidekick", agent: "claude", cwd: home,
    agentSessionId: "native-sidekick-ordinary", initialState: "idle",
  });
  const before = episodeForTask(registry.getTask(taskId)!);
  assert.ok(before);

  const result = await tasks.completeSystemResident(taskId, "should not complete ordinary resident");
  assert.equal(result, null);
  assert.equal(registry.getTask(taskId)?.status, "running");
  assert.equal(managedEpisode(before.id)?.state, "live");
  assert.equal(managedEpisode(before.id)?.disposition, null);
  assert.equal(getTaskSessionClosure(taskId), null);
  assert.deepEqual(stopped, []);
});
