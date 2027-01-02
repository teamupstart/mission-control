import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AgentType } from "../src/shared/types.ts";
import { spawnSync, spawn } from "node:child_process";
import { existsSync, writeFileSync, readFileSync, renameSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { directoryIdentity, type DirectoryGrant } from "../src/server/terminal/directory-grant.ts";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { meta, mkSession } from "./helpers/session-fixture.ts";
import { independentLinuxOrphans, type LaunchOrigin } from "../src/server/discovery/process-origins.ts";
import { Registry } from "../src/server/registry.ts";
import { MISSION_SESSION_CLOSURE_RETRY_MS } from "../src/server/tasks.ts";
import { WorkflowManager } from "../src/server/workflows/manager.ts";
import { builtinWorkflowVersionId } from "../src/shared/builtin-workflow.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { reserveSessionTransfer, transferForSource, updateSessionTransfer } from "../src/server/session-transfers/store.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import {
  authorizeEpisodeSubmission, claimEpisodeLaunch, confirmManagedShutdown, confirmPreviousDaemonRuntimeClosures, endManagedEpisode, managedDeparture,
  managedEpisode, observeManagedEpisode, recordManagedLaunch, validateEpisodeResume, witnessManagedLaunch
} from "../src/server/managed-episodes.ts";

function discoveredTerminal(id: string, cwd: string, pid = 123) {
  return {
    syntheticId: id, agent: "claude" as const, name: id, nameSource: "process" as const, cwd,
    gitBranch: null, gitRoot: null, repoRoot: null, pid, tty: null, terminals: [], startedAt: 1234,
    agentSessionId: id + "-conversation"
  };
}
function terminal(id: string) {
  const cwd = tempDir("episode-checkout-");
  const registry = new Registry();
  registry.applyDiscovery([discoveredTerminal(id, cwd)]);
  const session = registry.getSession(id)!;
  assert.ok(session);
  assert.equal(observeManagedEpisode(session, undefined), undefined);
  recordManagedLaunch(cwd);
  witnessManagedLaunch(cwd, session);
  return { registry, session, cwd, id: observeManagedEpisode(session, undefined)!.id };
}

for (const submissionWins of [true, false]) {
  test(`explicit end ${submissionWins ? "retains an authorized" : "cancels an unsubmitted"} launch across reconciliation`, () => {
    applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: true });
    const { session, cwd, id } = terminal("terminal-" + submissionWins);
    writeFileSync(join(cwd, "sentinel"), "local work");
    managedDeparture(session.id);
    applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false });
    assert.equal(observeManagedEpisode({...session, startedAt:session.startedAt! + 1}, undefined), undefined);
    const recovered = managedEpisode(id)!;
    validateEpisodeResume(recovered);
    assert.equal(claimEpisodeLaunch(id, "receipt-" + id), true);
    if (submissionWins) assert.equal(authorizeEpisodeSubmission(id, "receipt-" + id), true);
    endManagedEpisode(id);
    assert.equal(authorizeEpisodeSubmission(id, "receipt-" + id), false);
    assert.equal(claimEpisodeLaunch(id, "a second start"), false);
    confirmManagedShutdown(id, session.id);
    const ended = managedEpisode(id)!;
    assert.equal(ended.receiptPending, submissionWins);
    assert.equal(ended.state, submissionWins ? "ending" : "ended");
    assert.equal(ended.disposition, "Ended without shipping");
    assert.equal(readFileSync(join(cwd, "sentinel"), "utf8"), "local work");
    assert.equal(endManagedEpisode(id), null);
    assert.equal(observeManagedEpisode(mkSession({ ...session }), undefined)?.id, id);
  });
}

import { mkTask, mkTaskSummary } from "./helpers/session-fixture.ts";
import { taskResourceGeneration } from "../src/server/task-resource-generation.ts";
import { markWorkEpisodeMerged, updateWorkEpisodePr, recordManagedPrObservation, recordTaskWorktreeObservation, claimTaskWorktreeCleanup, bindTaskWorkEpisode, getTask, getTaskSessionClosure, openTaskSessionClosure, closeDb, openDb, sessionWorkEpisodeFor, replaceSessionWorkEpisode, upsertTask } from "../src/server/db.ts";
import { TaskManager } from "./helpers/task-manager-fixture.ts";
import { managedResumeRoot } from "../src/server/harness/resume.ts";
import { beginResumeLaunch, claimResumeLease, completeResumeLease, createResumeLease, writeResumeAgentLaunch } from "../src/server/terminal/resume-lease.ts";
import { adoptManagedReceipt, joinEpisodeLauncher, reconcileManagedReceipt, settleAbandonedManagedReceipt } from "../src/server/managed-episodes.ts";

/** A resume guard that is still running: receipt reconciliation checks the claiming PID. */
const LIVE_GUARD = process.pid;
/** A PID whose process has exited and been reaped, as a guard killed with its terminal leaves. */
function exitedPid(): number {
  const exited = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(exited.status, 0);
  return exited.pid;
}

test("verified scout delivery retains its owned generation through restart until explicit history completion", async () => {
  const cwd = tempDir("episode-scout-");
  const session = mkSession({ id: "scout-source", cwd, agentSessionId: "scout-conversation" });
  const task = mkTask({ id: "scout", sessionId: session.id, kind: "scout", status: "running", provider: "git", repoRoot: cwd, worktreePath: cwd });
  const now = Date.now();
  const binding = {
    episodeId: "scout-episode", sessionId: session.id, agentSessionId: session.agentSessionId!,
    branch: null, prUrl: null, prHeadSha: null, mergedAt: null, updatedAt: now
  };
  upsertTask(task);
  replaceSessionWorkEpisode({ ...binding, startedAt: now, promptedAt: null, awaitingAgentRebind: false, rebindFromTranscriptPath: null });
  bindTaskWorkEpisode({ ...binding, taskId: task.id, boundAt: now });
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: true });
  const enrolled = observeManagedEpisode(session, task, {capability: ref => ref.provider === "git" && ref.worktreePath === cwd})!;
  assert.equal(enrolled.refusal, null);
  const registry = new Registry();
  const manager = new TaskManager(registry, {}, undefined, undefined, {
    ensureReady: async id => { assert.equal(id, task.id); return { ok: true }; },
    settleBeforeCleanup: async () => { throw new Error("unexpected cleanup"); },
  });
  managedDeparture(session.id);
  const done = await manager.complete(task.id, "Verified scout report");
  assert.equal(done?.status, "done");
  const replay = await manager.complete(task.id,"duplicate delivery");
  assert.equal(replay?.outcome,"Verified scout report");
  assert.equal(replay?.completedAt,done?.completedAt);
  assert.equal(managedEpisode(enrolled.id)?.disposition, null);
  assert.equal(getTaskSessionClosure(task.id), null);
  const generation = taskResourceGeneration(done!);
  recordTaskWorktreeObservation({taskId:task.id,generation,fingerprint:"unchanged",now,retentionMs:1});
  assert.deepEqual(claimTaskWorktreeCleanup({taskId:task.id,generation,fingerprint:"unchanged",token:"legacy-job",now:now+2}),
    {claimed:false,refusal:"not-a-candidate"});
  assert.equal(openDb().prepare("SELECT * FROM task_worktree_returns WHERE task_id=?").get(task.id), undefined);
  const checkout = () => openDb().prepare("SELECT * FROM managed_episode_checkouts WHERE episode_id=?").get(enrolled.id)!;
  const reservation = checkout();
  assert.equal(reservation.path, cwd);
  assert.ok(reservation.generation);
  await manager.stop();
  closeDb();
  assert.deepEqual(checkout(), reservation);
  assert.equal(managedEpisode(enrolled.id)?.state, "recoverable");
  const receipt = createResumeLease(managedResumeRoot(), "claude:scout-conversation", new Set(), session.id);
  assert.equal(claimEpisodeLaunch(enrolled.id, receipt.id), true);
  assert.equal(authorizeEpisodeSubmission(enrolled.id, receipt.id), true);
  beginResumeLaunch(receipt);
  assert.equal(claimResumeLease(receipt, LIVE_GUARD, 1000), true);
  reconcileManagedReceipt(managedEpisode(enrolled.id)!);
  assert.equal(managedEpisode(enrolled.id)?.receipt, receipt.id);
  joinEpisodeLauncher(enrolled.id, receipt.id);
  const successor = mkSession({ ...session, id: "scout-successor", runtime: "terminal" });
  // The outcome ledger's durable correction signal follows the conversation to its new session.
  applyFeatureFlagIntent({ kind: "flag", id: "outcome-ledger", enabled: true });
  openDb().prepare("INSERT INTO session_retro_corrections (session_id, observed_at) VALUES (?, ?)").run(session.id, 4242);
  const correction = (id: string) => openDb().prepare("SELECT observed_at FROM session_retro_corrections WHERE session_id=?").get(id)?.observed_at;
  assert.equal(adoptManagedReceipt(successor, receipt.home, {pid: LIVE_GUARD, startMs: 1001}), null);
  assert.equal(correction(successor.id), undefined, "a refused adoption carries nothing");
  assert.equal(managedEpisode(enrolled.id)?.sessionId, session.id);
  assert.equal(getTask(task.id)?.sessionId, session.id);
  assert.equal(managedEpisode(enrolled.id)?.receipt, receipt.id);
  const adoption = adoptManagedReceipt(successor, receipt.home, {pid: LIVE_GUARD, startMs: 1000});
  assert.equal(adoption?.changes.at(-1)?.updated.status, "done");
  assert.equal(adoption?.changes.at(-1)?.updated.completedAt, done?.completedAt);
  assert.equal(getTask(task.id)?.sessionId, successor.id);
  assert.equal(correction(successor.id), 4242, "the adoption carried the correction with its observation time");
  applyFeatureFlagIntent({ kind: "flag", id: "outcome-ledger", enabled: false });
  endManagedEpisode(enrolled.id);
  assert.equal(managedEpisode(enrolled.id)?.disposition, "Completed");
  assert.equal(getTask(task.id)?.outcome, "Verified scout report");
  assert.equal(getTask(task.id)?.completedAt, done?.completedAt);
  completeResumeLease(receipt, LIVE_GUARD, 1000);
  reconcileManagedReceipt(managedEpisode(enrolled.id)!);
  assert.equal(managedEpisode(enrolled.id)?.receiptPending, false);
  confirmManagedShutdown(enrolled.id, session.id);
  assert.equal(managedEpisode(enrolled.id)?.state, "ending");
  assert.equal(checkout().shutdown_at, null);
  confirmManagedShutdown(enrolled.id, successor.id);
  closeDb();
  assert.equal(managedEpisode(enrolled.id)?.state, "ended");
  const closed = checkout();
  assert.equal(closed.generation, reservation.generation);
  assert.equal(closed.end_session_id, successor.id);
  assert.equal(closed.shutdown_session_id, successor.id);
  assert.ok(closed.end_requested_at);
  assert.ok(Number(closed.shutdown_at) >= Number(closed.end_requested_at));
  const cleanupRegistry = new Registry();
  cleanupRegistry.publishPersistedTask(getTask(task.id)!, []);
  const cleanup = new TaskManager(cleanupRegistry);
  assert.deepEqual(await cleanup.reclaim(task.id), {ok: false, error: "this task's resources are already being cleaned up"});
  assert.equal(checkout().generation, reservation.generation);
});

test("an access-only task can reclaim its resources once managed shutdown is verified", async () => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {session, cwd, id} = terminal("access-only-reclaim");
  const task = mkTask({id: "access-only-reclaim-task", status: "running", sessionId: session.id, repoRoot: cwd});
  upsertTask(task);
  bindTaskWorkEpisode({...sessionWorkEpisodeFor(session.id)!, taskId: task.id, boundAt: Date.now()});
  assert.equal(observeManagedEpisode(session, task)?.taskId, task.id);
  const registry = new Registry();
  const manager = new TaskManager(registry);
  const ended = endManagedEpisode(id)!;
  registry.publishPersistedTask(ended.updated, ended.displaced);
  assert.equal(ended.updated.status, "done");
  assert.equal(managedEpisode(id)?.state, "ending");
  assert.equal((await manager.reclaim(task.id)).ok, false);
  const sentinel = join(cwd, "operator-file");
  writeFileSync(sentinel, "keep");
  confirmManagedShutdown(id, session.id);
  assert.equal(managedEpisode(id)?.state, "ended");
  assert.deepEqual(await manager.reclaim(task.id), {ok: true});
  assert.equal(registry.getTask(task.id)?.sessionId, null);
  assert.equal(registry.getTask(task.id)?.outcome, "Ended without shipping");
  assert.equal(readFileSync(sentinel, "utf8"), "keep");
});

import { reserveWorktreeCleanup, worktreeUseReserved } from "../src/server/worktrees/use-reservation.ts";
import { launchPreparedResume } from "../src/server/terminal/resume-launch.ts";
import { readResumeLease, resumeLeaseStatus, revokeResumeLease } from "../src/server/terminal/resume-lease.ts";

test("closing during backend submission waits for both the submitter and the one-use guard", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: true });
  const { session, id, cwd } = terminal("paused-submitter");
  managedDeparture(session.id);
  const lease = createResumeLease(managedResumeRoot(), session.agent + ":" + session.agentSessionId, new Set(), session.id);
  assert.ok(claimEpisodeLaunch(id, lease.id));
  let enter!: () => void;
  let finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const finished = new Promise<void>(resolve => { finish = resolve; });
  let submissions = 0;
  const launched = launchPreparedResume({
    mode: "guarded-episode", name: session.name, authorizeSubmission: () => authorizeEpisodeSubmission(id, lease.id),
    prepared: {
      cwd, argv: [], wrappedArgv: [], stateHome: lease.home, lease, requiredTools: [], descriptor: null,
      instrumented: false, workUnitId: null, conversationKey: session.agentSessionId!,
      beginLaunch: () => beginResumeLaunch(lease), dispose: () => revokeResumeLease(lease)
    },
  }, async command => {
    assert.equal(command.cwd, lease.home);
    assert.equal(reserveWorktreeCleanup([cwd]), null);
    submissions++;
    enter();
    await finished;
    return { outcome: "unknown", value: null };
  });
  await entered;
  try {
    endManagedEpisode(id);
    reconcileManagedReceipt(managedEpisode(id)!);
    assert.equal(resumeLeaseStatus(lease).state, "pending");
    assert.equal(managedEpisode(id)?.receiptPending, true);
    confirmManagedShutdown(id, session.id);
    assert.equal(managedEpisode(id)?.state, "ending");
  } finally {
    finish();
    await launched;
  }
  assert.equal(worktreeUseReserved([realpathSync(cwd)]), false);
  joinEpisodeLauncher(id, lease.id);
  reconcileManagedReceipt(managedEpisode(id)!);
  assert.equal(resumeLeaseStatus(lease).state, "revoked");
  assert.equal(claimResumeLease(lease, 123, 456), false);
  assert.equal(submissions, 1);
  assert.equal(managedEpisode(id)?.receiptPending, false);
});

test("a completed guard cannot release a current unjoined submitter", () => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {session, id} = terminal("unjoined-completed");
  managedDeparture(session.id);
  const lease = createResumeLease(managedResumeRoot(), "claude:" + session.agentSessionId, new Set(), session.id);
  beginResumeLaunch(lease);
  assert.ok(claimEpisodeLaunch(id, lease.id));
  assert.ok(authorizeEpisodeSubmission(id, lease.id));
  assert.ok(claimResumeLease(lease, LIVE_GUARD, 1000));
  completeResumeLease(lease, LIVE_GUARD, 1000);
  reconcileManagedReceipt(managedEpisode(id)!);
  assert.equal(managedEpisode(id)?.receipt, lease.id);
  joinEpisodeLauncher(id, lease.id);
  reconcileManagedReceipt(managedEpisode(id)!);
  validateEpisodeResume(managedEpisode(id)!);
});

for (const outcome of ["adopted and completed", "revoked on end", "expired", "unsubmitted", "authorized before guard intent"] as const) {
  test(`restart reconciles a retired launcher receipt: ${outcome}`, async () => {
    applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
    const {session, id} = terminal("lost-submitter-" + outcome);
    managedDeparture(session.id);
    const lease = createResumeLease(managedResumeRoot(), "claude:" + session.agentSessionId, new Set(), session.id);
    const preparing = outcome === "unsubmitted" || outcome === "authorized before guard intent";
    if (!preparing) beginResumeLaunch(lease, outcome === "expired" ? 0 : Date.now());
    closeDb();
    // The child uses this worker's isolated database. Exit in the gap between durable
    // authorization and join, leaving the next owner only the persisted records.
    const launcher = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { claimEpisodeLaunch, authorizeEpisodeSubmission } from "./src/server/managed-episodes.ts";
      const [episode, receipt, state] = process.argv.slice(1);
      if (!claimEpisodeLaunch(episode, receipt)) process.exit(1);
      if (state !== "unsubmitted" && !authorizeEpisodeSubmission(episode, receipt)) process.exit(1);
      process.exit(0);
    `, id, lease.id, outcome], {encoding: "utf8", timeout: 30_000});
    assert.equal(launcher.status, 0, launcher.stderr);
    assert.equal(managedEpisode(id)?.joined, 0);
    if (preparing) {
      assert.equal(resumeLeaseStatus(lease).state, "preparing");
      assert.equal(managedEpisode(id)?.claimState, outcome === "unsubmitted" ? "unsubmitted" : "uncertain");
      const registry = new Registry();
      const tasks = new TaskManager(registry, {});
      registry.applyDiscovery([]);
      if (outcome === "unsubmitted") assert.equal(managedEpisode(id)?.receipt, null);
      else assert.equal(managedEpisode(id)?.receipt, lease.id);
      await tasks.sweepMissionSessionClosures();
      assert.equal(managedEpisode(id)?.receipt, null);
      if (outcome !== "unsubmitted") {
        assert.equal(resumeLeaseStatus(lease).state, "revoked");
        assert.equal(claimResumeLease(lease, LIVE_GUARD, 1000), false);
      }
      validateEpisodeResume(managedEpisode(id)!);
      const fresh = createResumeLease(lease.root, lease.conversation, new Set(), session.id);
      assert.ok(claimEpisodeLaunch(id, fresh.id));
      beginResumeLaunch(fresh);
      assert.ok(authorizeEpisodeSubmission(id, fresh.id));
      joinEpisodeLauncher(id, fresh.id);
      revokeResumeLease(fresh);
      reconcileManagedReceipt(managedEpisode(id)!);
      return;
    }
    reconcileManagedReceipt(managedEpisode(id)!);
    if (outcome === "expired") {
      assert.equal(resumeLeaseStatus(lease).state, "revoked");
      validateEpisodeResume(managedEpisode(id)!);
      return;
    }
    assert.equal(managedEpisode(id)?.receipt, lease.id, "a pending backend may still deliver");
    if (outcome === "adopted and completed") {
      assert.ok(claimResumeLease(lease, LIVE_GUARD, 1000));
      const successor = mkSession({...session, id: session.id + "-successor", runtime: "terminal"});
      assert.ok(adoptManagedReceipt(successor, lease.home, {pid: LIVE_GUARD, startMs: 1000}));
      managedDeparture(successor.id);
      reconcileManagedReceipt(managedEpisode(id)!);
      assert.equal(managedEpisode(id)?.receipt, lease.id, "a claimed guard may still be running");
      completeResumeLease(lease, LIVE_GUARD, 1000);
      reconcileManagedReceipt(managedEpisode(id)!);
      assert.equal(managedEpisode(id)?.sessionId, successor.id);
      validateEpisodeResume(managedEpisode(id)!);
    } else {
      endManagedEpisode(id);
      reconcileManagedReceipt(managedEpisode(id)!);
      assert.equal(resumeLeaseStatus(lease).state, "revoked");
      assert.equal(claimResumeLease(lease, LIVE_GUARD, 1000), false);
      confirmManagedShutdown(id, session.id);
      assert.equal(managedEpisode(id)?.state, "ended");
    }
    assert.equal(managedEpisode(id)?.receiptPending, false);
  });
}

/** A complete inventory holding only the given processes. */
function inventory(...processes: ReturnType<typeof observedProcess>[]) {
  return async () => ({processes, unknownReason: null, cwdScopePids: [], completedCollectorPids: []});
}
/** The resumed agent a guard started: its argv names the conversation's native id. */
function resumedAgent(pid: number, startMs: number, nativeId: string, zombie = false) {
  return {...observedProcess(pid, startMs), command: `claude --resume ${nativeId}`, ...(zombie ? {zombie: true} : {})};
}

test("an ended episode releases a receipt claimed by an exited guard only once no resumed agent remains, and retains the lease", async () => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {session, id} = terminal("abandoned-guard");
  managedDeparture(session.id);
  const lease = createResumeLease(managedResumeRoot(), "claude:" + session.agentSessionId, new Set(), session.id);
  assert.ok(claimEpisodeLaunch(id, lease.id));
  assert.ok(authorizeEpisodeSubmission(id, lease.id));
  beginResumeLaunch(lease);
  const guard = exitedPid();
  assert.ok(claimResumeLease(lease, guard, 1000));
  joinEpisodeLauncher(id, lease.id);
  endManagedEpisode(id);
  const nativeId = session.agentSessionId!;
  const settle = (snapshot: NonNullable<Parameters<typeof settleAbandonedManagedReceipt>[1]>, gone = true) =>
    settleAbandonedManagedReceipt(managedEpisode(id)!, snapshot, () => gone);

  // While the guard answers, the receipt holds and the hold names the guard.
  assert.match(await settle(inventory(), false) ?? "", new RegExp(`terminal guard \\(PID ${guard}\\).*Close the resumed agent`));
  // The guard is gone but the agent it started was never adopted and still runs: the episode
  // still names its earlier runtime, so only the resumed agent's own absence releases it.
  assert.match(await settle(inventory(resumedAgent(4242, lease.createdAt, nativeId))) ?? "",
    new RegExp(`terminal guard \\(PID ${guard}\\).*exited, but its agent \\(PID 4242\\) is still running`));
  assert.match(await settle(async () => ({processes: [], unknownReason: "process listing failed", cwdScopePids: [], completedCollectorPids: []})) ?? "",
    /process list was incomplete/);
  assert.match(await settle(async () => ({processes: [], unknownReason: null, incompleteLifetimes: true, cwdScopePids: [], completedCollectorPids: []})) ?? "",
    /process list was incomplete/);
  assert.equal(managedEpisode(id)?.receipt, lease.id);
  confirmManagedShutdown(id, session.id);
  assert.equal(managedEpisode(id)?.state, "ending");

  // Births are read in UTC, and a process born in the lease's own second (rounded down by ps) still holds.
  const reads: unknown[] = [];
  const recordingInventory = (...processes: ReturnType<typeof observedProcess>[]) =>
    async (_run?: unknown, options?: unknown) => { reads.push(options); return inventory(...processes)(); };
  assert.match(await settle(recordingInventory(resumedAgent(4246, lease.createdAt - 900, nativeId)) as never) ?? "",
    /its agent \(PID 4246\) is still running/);
  assert.deepEqual(reads, [{utcStart: true}]);
  // The guard recorded the agent it spawned. That agent retitled itself, as Pi reports `pi`, and
  // still holds; an older process that merely holds the same PID number does not.
  writeResumeAgentLaunch(lease, 4247, lease.createdAt + 2000);
  assert.match(await settle(inventory({...observedProcess(4247, lease.createdAt + 2000), command: "pi"})) ?? "",
    /its agent \(PID 4247\) is still running/);
  // The record holds the clock read before spawn; ps rounding the agent's birth down still holds.
  assert.match(await settle(inventory({...observedProcess(4247, lease.createdAt + 1100), command: "pi"})) ?? "",
    /its agent \(PID 4247\) is still running/);
  assert.equal(managedEpisode(id)?.receipt, lease.id);

  // A conversation process from before the lease, an exited zombie and an unrelated process do not hold it.
  assert.equal(await settle(inventory(resumedAgent(4243, lease.createdAt - 5000, nativeId),
    resumedAgent(4244, lease.createdAt, nativeId, true), observedProcess(4245, lease.createdAt),
    {...observedProcess(4247, lease.createdAt - 60000), command: "pi"})), null);
  assert.equal(managedEpisode(id)?.receipt, null);
  assert.equal(managedEpisode(id)?.receiptPending, false);
  // Only the receipt is released: the claimed lease and its prepared home are retained.
  assert.equal(resumeLeaseStatus(lease).state, "claimed");
  assert.ok(existsSync(lease.home));
  assert.equal(claimResumeLease(lease, process.pid, 1000), false);
  confirmManagedShutdown(id, session.id);
  assert.equal(managedEpisode(id)?.state, "ended");
});

test("a live episode keeps a receipt claimed by a guard that has exited", async () => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {session, id} = terminal("abandoned-live-guard");
  managedDeparture(session.id);
  const lease = createResumeLease(managedResumeRoot(), "claude:" + session.agentSessionId, new Set(), session.id);
  assert.ok(claimEpisodeLaunch(id, lease.id));
  assert.ok(authorizeEpisodeSubmission(id, lease.id));
  beginResumeLaunch(lease);
  assert.ok(claimResumeLease(lease, exitedPid(), 1000));
  joinEpisodeLauncher(id, lease.id);
  reconcileManagedReceipt(managedEpisode(id)!);
  // Only an ending episode's shutdown settles an abandoned claim; nothing else releases it.
  assert.equal(await settleAbandonedManagedReceipt(managedEpisode(id)!, inventory(), () => true),
    "Waiting for the resume launcher and terminal guard to finish");
  assert.equal(managedEpisode(id)?.receipt, lease.id);
  assert.throws(() => validateEpisodeResume(managedEpisode(id)!), /cannot start another resume/);
  assert.equal(managedEpisode(id)?.state, "recoverable");
});

test("one unsupported attachment refuses both reservations and preserves legacy settlement", () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: true });
  const cwd = tempDir("mixed-episode-");
  const other = tempDir("mixed-extra-");
  const session = mkSession({ id: "mixed-session", cwd, agentSessionId: "mixed-conversation" });
  const task = mkTask({
    id: "mixed-task", sessionId: session.id, status: "running", provider: "git", repoRoot: cwd, worktreePath: cwd,
    extraRepos: [{
      repoRoot: other, worktreePath: other, branch: "test-branch", provider: "treehouse", worktreeLeaseId: null,
      baseSha: null, prUrl: null, prState: null, mergedAt: null
    }]
  });
  const now = Date.now();
  const binding = {
    episodeId: "mixed-episode", sessionId: session.id, agentSessionId: session.agentSessionId!,
    branch: null, prUrl: null, prHeadSha: null, mergedAt: null, updatedAt: now
  };
  upsertTask(task);
  replaceSessionWorkEpisode({ ...binding, startedAt: now, promptedAt: null, awaitingAgentRebind: false, rebindFromTranscriptPath: null });
  bindTaskWorkEpisode({ ...binding, taskId: task.id, boundAt: now });
  const episode = observeManagedEpisode(session, task, {capability: ref => ref.provider === "git"})!;
  assert.equal(episode.refusal, "Guarded checkout recovery unavailable for treehouse.");
  managedDeparture(session.id);
  assert.equal(managedEpisode(episode.id)?.state, "live");
  assert.throws(() => endManagedEpisode(episode.id), /unavailable/);
  assert.deepEqual(openDb().prepare("SELECT * FROM managed_episode_checkouts WHERE episode_id=?").all(episode.id), []);
});

import { buildApp } from "../src/server/routes.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { withOverlayHost } from "./helpers/overlay-host.ts";
import { CompleteModal } from "../src/web/components/CompleteModal.tsx";
import { episodeView } from "../src/server/managed-episodes.ts";

test("history Resume rejects a replaced directory grant before submitting to the backend", async () => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const { session, cwd, id } = terminal("replaced-grant");
  managedDeparture(session.id);
  renameSync(cwd, cwd + "-original");
  mkdirSync(cwd);
  let submissions = 0;
  const registry = new Registry();
  registry.applyDiscovery([]);
  const app = buildApp({registry, tasks: new TaskManager(registry, {}), reviews: {} as never, queues: {} as never,
    launchSessionTerminal: async () => { submissions++; throw new Error("unexpected submission"); }});
  const response = await app.request(`/api/managed-episodes/${id}/resume`, {
    method: "POST", headers: {host: "127.0.0.1:7317", "content-type": "application/json"},
    body: JSON.stringify({backend: "ghostty", payload: "agent"})
  });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /original directory grant is unavailable/);
  assert.equal(submissions, 0);
  assert.equal(managedEpisode(id)?.state, "recoverable");
  assert.equal(managedEpisode(id)?.receipt, null);
});

test("Complete refuses a stale episode after the live terminal binds to a different episode", async () => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {registry, session, id: staleId} = terminal("stale-complete");
  // Keep the prior episode addressable from history when the session is rebound.
  managedDeparture(session.id);
  const current = registry.resetWorkEpisode(session.id)!;
  // Publish a fresh live card after the reset, as the dashboard would receive it.
  registry.renameSession(session.id, "Current conversation");
  assert.notEqual(current.episodeId, staleId);
  assert.equal(registry.getSession(session.id)?.managedEpisode?.id, current.episodeId);
  assert.equal(managedEpisode(staleId)?.state, "recoverable");
  assert.equal(managedEpisode(staleId)?.disposition, null);
  assert.equal(managedEpisode(current.episodeId)?.state, "live");

  const stops: string[] = [];
  const tasks = new TaskManager(registry, {kill: async target => {
    stops.push(target.id);
    return {ok: true};
  }});
  const confirmation = {expectedSessionId: session.id, expectedTaskId: null, expectedDisposition: "Ended without shipping"} as const;
  assert.deepEqual(await tasks.completeManagedEpisode(staleId, confirmation), {
    ok: false, reason: "conflict", error: "The session binding changed or is transferring"
  });
  const app = buildApp({registry, tasks, reviews: {} as never, queues: {} as never});
  const response = await app.request(`/api/managed-episodes/${staleId}/end`, {
    method: "POST", headers: resumeHeaders, body: JSON.stringify({expectedSessionId: session.id, expectedTaskId: null, expectedDisposition: "Ended without shipping"})
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {ok: false, error: "The session binding changed or is transferring"});
  assert.equal(managedEpisode(staleId)?.disposition, null);
  assert.equal(managedEpisode(current.episodeId)?.disposition, null);
  assert.equal(registry.getSession(session.id)?.managedEpisode?.state, "live");
  assert.deepEqual(stops, []);
});

test("Complete refuses an active transfer for the still-current terminal episode", async t => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {registry, session, cwd, id} = terminal("transfer-complete");
  registry.renameSession(session.id, "Current transfer source");
  const transfer = reserveSessionTransfer({sourceSessionId: session.id, noteKey: session.agentSessionId!, taskId: null,
    facts: {agent: session.agent, nativeId: session.agentSessionId!, sourceName: "Current transfer source",
      sourceRuntime: session.runtime, sourceEpisodeId: id, cwd, repoRoot: session.repoRoot,
      taskIdentity: null, taskEpisodeId: null, pinnedBindings: [], leaseRoot: managedResumeRoot(), leaseId: "transfer-complete-lease",
      backend: null, home: null, sourceStopped: false, stopStarted: false,
      sourceProcess: {pid: session.pid, startMs: session.startedAt!}, launchAt: null, launchOutcome: "not_started", canEnd: false}
  });
  t.after(() => { updateSessionTransfer(transfer, {state: "aborted"}); });
  assert.equal(transferForSource(session.id)?.id, transfer.id);
  assert.equal(registry.getSession(session.id)?.managedEpisode?.id, id);
  assert.equal(managedEpisode(id)?.state, "live");

  const stops = t.mock.fn(async () => ({ok: true}));
  const tasks = new TaskManager(registry, {kill: stops});
  const app = buildApp({registry, tasks, reviews: {} as never, queues: {} as never});
  const response = await app.request(`/api/managed-episodes/${id}/end`, {
    method: "POST", headers: resumeHeaders, body: JSON.stringify({expectedSessionId: session.id, expectedTaskId: null, expectedDisposition: "Ended without shipping"})
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {ok: false, error: "The session binding changed or is transferring"});
  assert.equal(managedEpisode(id)?.disposition, null);
  assert.equal(managedEpisode(id)?.state, "live");
  assert.equal(stops.mock.callCount(), 0);
});

test("Complete cancels only the matching workflow and holds shutdown until the session's other workflow releases it", async t => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {registry, session, cwd, id} = terminal("workflow-owned-terminal");
  registry.renameSession(session.id, "Workflow-owned terminal");
  assert.equal(registry.getSession(session.id)?.managedEpisode?.id, id);

  const workflows = new WorkflowManager(registry);
  t.after(() => workflows.stop());
  function bindRun(noteKey: string) {
    const now = Date.now();
    const binding = workflows.store.insertBinding({
      id: `binding-${noteKey}`, workflowVersionId: builtinWorkflowVersionId("local-plan-validation", 1),
      sessionId: session.id, noteKey, sessionAgent: session.agent, sessionName: session.name,
      sessionCwd: cwd, sessionRepoRoot: null, triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 1, now
    });
    const {run} = workflows.store.createInitialSubmission({
      id: `run-${noteKey}`, binding, intent: {...FIXTURE_RUN_INTENT, sourceNoteKey: noteKey},
      triggerSource: "manual", triggerKey: noteKey, now
    }, {id: `submission-${noteKey}`, triggerSource: "manual", triggerKey: noteKey, context: {}, evidence: {}, now});
    registry.upsertWorkflowRun(workflows.store.runSummary(run.id)!);
    return run;
  }
  const matching = bindRun(session.agentSessionId!);
  const other = bindRun("other-workflow-conversation");
  const stops: string[] = [];
  const tasks = new TaskManager(registry, {kill: async target => {
    stops.push(target.id);
    return {ok: true};
  }});
  tasks.stopMissionSessionClosures();
  const app = buildApp({registry, tasks, workflows, reviews: {} as never, queues: {} as never});
  const response = await app.request(`/api/managed-episodes/${id}/end`, {
    method: "POST", headers: resumeHeaders, body: JSON.stringify({expectedSessionId: session.id, expectedTaskId: null, expectedDisposition: "Ended without shipping"})
  });
  assert.equal(response.status, 200, await response.text());
  assert.equal(workflows.store.getRun(matching.id)?.status, "cancelled");
  assert.deepEqual(workflows.store.getRun(other.id), other);
  assert.equal(managedEpisode(id)?.state, "ending");
  assert.equal(managedEpisode(id)?.holdReason, "Workflow still owns this session");
  assert.deepEqual(stops, []);

  assert.equal(workflows.cancel(other.id, "release-other-workflow").ok, true);
  await tasks.sweepMissionSessionClosures();
  assert.deepEqual(stops, [session.id]);
});

test("legacy shutdown, Complete and history Resume proceed while another managed stop remains stalled", async t => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const registry = new Registry();
  const slow = discoveredTerminal("stalled-terminal", tempDir("stalled-terminal-"), 40001);
  const fast = discoveredTerminal("healthy-terminal", tempDir("healthy-terminal-"), 40002);
  const legacy = discoveredTerminal("legacy-terminal", tempDir("legacy-terminal-"), 40003);
  registry.applyDiscovery([slow, fast, legacy]);
  for (const row of [slow, fast]) {
    recordManagedLaunch(row.cwd);
    witnessManagedLaunch(row.cwd, registry.getSession(row.syntheticId)!);
    registry.renameSession(row.syntheticId, row.name + " enrolled");
  }
  const slowEpisode = registry.getSession(slow.syntheticId)!.managedEpisode!.id;
  const fastEpisode = registry.getSession(fast.syntheticId)!.managedEpisode!.id;
  const history = terminal("resume-while-stalled");
  managedDeparture(history.session.id);
  const stopped: string[] = [];
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const tasks = new TaskManager(registry, {kill: async session => {
    stopped.push(session.id);
    if (session.id === slow.syntheticId) await stalled;
    return {ok: true};
  }}, undefined, undefined, undefined, {processSnapshot: async () => ({
    processes: [], unknownReason: null, completedCollectorPids: [], cwdScopePids: []
  })});
  tasks.stopMissionSessionClosures();
  const legacyTask = mkTask({id: "legacy-shutdown", sessionId: legacy.syntheticId, status: "done"});
  upsertTask(legacyTask);
  openTaskSessionClosure(legacyTask.id, legacy.syntheticId, Date.now(), Date.now() + 60000);
  const app = buildApp({registry, tasks, reviews: {} as never, queues: {} as never});
  const complete = async (id: string) => app.request(`/api/managed-episodes/${id}/end`, {method: "POST", headers: resumeHeaders, body: JSON.stringify({expectedSessionId: managedEpisode(id)!.sessionId, expectedTaskId: null, expectedDisposition: "Ended without shipping"})});
  const {resume, submissions} = await historyResumeFixture(t, history.id, registry, tasks);
  const slowRequest = complete(slowEpisode);
  let background: Promise<void> | undefined;
  try {
    await t.waitFor(() => assert.deepEqual(stopped, [slow.syntheticId]));
    // The slow request is still inside its own stop. A fleet sweep here would join it.
    let resumed: Response | undefined;
    const launch = Promise.resolve(resume()).then(response => { resumed = response; });
    await t.waitFor(() => assert.equal(resumed?.status, 200), {timeout: 2500});
    await launch;
    assert.equal(submissions(), 1);
    assert.equal(managedEpisode(history.id)?.joined, 1);
    // A Complete request also proceeds while the fleet sweep is joining the slow stop.
    registry.applyDiscovery([slow, fast, legacy]);
    background = tasks.sweepMissionSessionClosures();
    await t.waitFor(() => assert.ok(stopped.includes(legacy.syntheticId)), {timeout: 2500});
    let result: Response | undefined;
    const healthyRequest = complete(fastEpisode).then(response => { result = response; });
    await t.waitFor(() => assert.equal(result?.status, 200), {timeout: 2500});
    await healthyRequest;
    assert.deepEqual(stopped, [slow.syntheticId, legacy.syntheticId, fast.syntheticId]);
    assert.equal(managedEpisode(fastEpisode)?.disposition, "Ended without shipping");
  } finally {
    release();
    await Promise.all([slowRequest, background]);
    endManagedEpisode(history.id);
    reconcileManagedReceipt(managedEpisode(history.id)!);
  }
});

test("discovery starts and retries legacy shutdown while a pre-discovery managed stop remains pending", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: Date.now()});
  const {session, cwd, episode} = enrollSdk("sdk:pre-discovery-managed", false);
  const registry = new Registry();
  registry.registerSdkSession({id: session.id, cwd, agent: session.agent, name: "Restored SDK session", agentSessionId: session.agentSessionId});
  assert.equal(registry.sessionsObserved(), false);
  const legacy = discoveredTerminal("discovery-retry-legacy", tempDir("legacy-retry-"), 40004);
  const task = mkTask({id: "retry-after-discovery", sessionId: legacy.syntheticId, status: "done"});
  upsertTask(task);
  const now = Date.now();
  openTaskSessionClosure(task.id, legacy.syntheticId, now, now + 60000);
  endManagedEpisode(episode.id);
  const stopped: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.mock.method(supervisor, "handleFor", (id: string) => id === session.id ? {} : null);
  const stopOptions: unknown[] = [];
  t.mock.method(supervisor, "requestStop", (_id: string, options?: unknown) => { stopOptions.push(options); return true; });
  t.mock.method(supervisor, "stop", async (id: string, options?: unknown) => { stopOptions.push(options); stopped.push(id); await held; });
  const tasks = new TaskManager(registry, {kill: async target => {
    stopped.push(target.id);
    return {ok: true};
  }}, supervisor);
  const pass = tasks.sweepMissionSessionClosures();
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    await settle();
    assert.deepEqual(stopped, [session.id]);
    // Closing a settled task's session ends Remote Control with it (D17): both the request and the stop say so.
    assert.deepEqual(stopOptions, [{endRemoteControl: true}, {endRemoteControl: true}]);
    registry.applyDiscovery([legacy]);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(stopped, [session.id, legacy.syntheticId]);
    t.mock.timers.tick(MISSION_SESSION_CLOSURE_RETRY_MS);
    await settle();
    assert.deepEqual(stopped, [session.id, legacy.syntheticId, legacy.syntheticId]);
    assert.equal(getTaskSessionClosure(task.id)?.attempts, 2);
  } finally {
    tasks.stopMissionSessionClosures();
    release();
    await pass;
  }
});

for (const verified of [false, true]) {
  test(`Complete presents and preserves ${verified ? "verified delivery" : "an observed open PR with a waiting dependent"}`, async () => {
    applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
    const cwd = tempDir("episode-confirm-");
    const name = verified ? "verified" : "unmerged";
    const prUrl = "https://github.com/example/demo/pull/1";
    const session = mkSession({id: name, cwd, agentSessionId: name + "-native", prUrl, prState: "open"});
    const task = mkTask({id: name + "-task", sessionId: name, kind: verified ? "scout" : "ship", status: "running",
      provider: null, worktreePath: null, repoRoot: cwd});
    const now = Date.now();
    const binding = {episodeId: name + "-episode", sessionId: name, agentSessionId: session.agentSessionId!,
      branch: null, prUrl, prHeadSha: null, mergedAt: null, updatedAt: now};
    upsertTask(task);
    replaceSessionWorkEpisode({...binding, startedAt: now, promptedAt: null, awaitingAgentRebind: false, rebindFromTranscriptPath: null});
    bindTaskWorkEpisode({...binding, taskId: task.id, boundAt: now});
    const dependent = mkTask({id: name + "-dependent", dependencies: [{
      type: "task", taskId: task.id, title: task.title, sessionId: name, episodeId: binding.episodeId,
      agentSessionId: session.agentSessionId, branch: null, prUrl, selectedAt: now, satisfiedAt: null
    }]});
    upsertTask(dependent);
    const episode = observeManagedEpisode(session, task)!;
    const registry = new Registry();
    const tasks = new TaskManager(registry, {}, undefined, undefined, {
      ensureReady: async () => ({ok: true}), settleBeforeCleanup: async () => assert.fail("unexpected cleanup")
    });
    const done = verified ? await tasks.complete(task.id, "Verified scout report") : null;
    session.managedEpisode = episodeView(managedEpisode(episode.id)!);
    session.task = mkTaskSummary({id: task.id, title: task.title, kind: task.kind, status: done?.status ?? task.status, boundToSession: true});
    const html = renderToStaticMarkup(withOverlayHost(createElement(CompleteModal, {session, tasks: [task, dependent], onClose() {}})));
    if (verified) {
      assert.match(html, /Verified scout report/);
      assert.match(html, />Complete<\/button>/);
      assert.doesNotMatch(html, /End without shipping/);
    } else {
      assert.match(html, / · Pull request open\./);
      assert.match(html, /End without shipping<\/button>/);
      assert.match(html, /1 dependent tasks still waiting/);
    }
    const app = buildApp({registry, tasks, reviews: {} as never, queues: {} as never});
    const response = await app.request(`/api/managed-episodes/${episode.id}/end`, {method: "POST", headers: resumeHeaders, body: JSON.stringify({expectedSessionId: session.id, expectedTaskId: task.id, expectedDisposition: verified ? "Completed" : "Ended without shipping"})});
    assert.equal(response.status, 200, await response.text());
    assert.equal(managedEpisode(episode.id)?.disposition, verified ? "Completed" : "Ended without shipping");
    assert.equal(getTask(task.id)?.outcome, verified ? "Verified scout report" : "Ended without shipping");
    if (verified) assert.equal(getTask(task.id)?.completedAt, done?.completedAt);
    else assert.equal(getTask(dependent.id)?.dependencies[0]?.satisfiedAt, null);
  });
}

import { SdkSupervisor } from "../src/server/sdk/supervisor.ts";
import { getSdkSessionProcess, recordSdkRuntimeClosed, sdkRuntimeClosed, upsertSdkSession } from "../src/server/sdk/store.ts";
import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";

function enrollSdk(id: string, ownedCheckout: boolean, agent: AgentType = "claude") {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const cwd = tempDir("sdk-episode-");
  const session = mkSession({id, agent, runtime: "sdk", cwd, agentSessionId: id + "-conversation"});
  const task = ownedCheckout
    ? mkTask({id: id + "-task", sessionId: id, status: "running", provider: "git", repoRoot: cwd, worktreePath: cwd})
    : undefined;
  const instance = upsertSdkSession({id, agent: session.agent, agentSessionId: session.agentSessionId, cwd,
    taskId: task?.id ?? null, extraDirs: [], model: null, effort: null, permissionMode: null, status: "exited", turnInProgress: false});
  const now = Date.now();
  const binding = {episodeId: id + "-episode", sessionId: id, agentSessionId: session.agentSessionId!,
    branch: null, prUrl: null, prHeadSha: null, mergedAt: null, updatedAt: now};
  replaceSessionWorkEpisode({...binding, startedAt: now, promptedAt: null, awaitingAgentRebind: false, rebindFromTranscriptPath: null});
  if (task) {
    upsertTask(task);
    bindTaskWorkEpisode({...binding, taskId: task.id, boundAt: now});
  }
  const episode = observeManagedEpisode(session, task, {capability: ref => ref.provider === "git" && ref.worktreePath === cwd})!;
  assert.equal(episode.refusal, null);
  return {cwd, session, instance, episode};
}

test("replayed PR creation preserves a polled closed state and refreshes the live SDK card", () => {
  const {cwd, session, episode} = enrollSdk("sdk:created-pr-replay", false);
  const registry = new Registry();
  registry.registerSdkSession({id: session.id, cwd, agent: session.agent, name: "PR author", agentSessionId: session.agentSessionId});
  const url = "https://github.com/example/demo/pull/71";
  const created = {kind: "pr_created" as const, urls: [url]};
  registry.applyDriverEvent(session.id, created);
  assert.equal(registry.getSession(session.id)?.prState, "open");
  assert.ok(recordManagedPrObservation(url, "closed"), "a by-URL poll advances the persisted observation");
  assert.equal(managedEpisode(episode.id)?.observedPrState, "closed");
  assert.equal(registry.getSession(session.id)?.managedEpisode?.observedPrState, "open");

  const published: string[] = [];
  registry.on("event", event => {
    if (event.type === "session_upsert" && event.session.id === session.id) {
      assert.equal(event.session.managedEpisode?.observedPrState, managedEpisode(episode.id)?.observedPrState);
      published.push(event.session.managedEpisode!.observedPrState!);
    }
  });
  registry.applyDriverEvent(session.id, created);
  assert.equal(managedEpisode(episode.id)?.observedPrState, "closed");
  assert.deepEqual(published, ["closed"]);
  registry.applyDriverEvent(session.id, created);
  assert.deepEqual(published, ["closed"], "an identical observation needs no new publication");
});

test("replaying a superseded PR creation preserves the accepted primary before and after its merge", () => {
  const {cwd, session, episode} = enrollSdk("sdk:superseded-pr-replay", false);
  const registry = new Registry();
  registry.registerSdkSession({id: session.id, cwd, agent: session.agent, name: "PR author", agentSessionId: session.agentSessionId});
  const original = "https://github.com/example/demo/pull/72";
  const primary = "https://github.com/example/demo/pull/73";
  const created = (url: string) => registry.applyDriverEvent(session.id, {kind: "pr_created", urls: [url]});
  created(original);
  assert.ok(recordManagedPrObservation(original, "closed"));
  assert.ok(updateWorkEpisodePr(session.id, episode.id, "feature", primary, "primary-head", "open", Date.now()));
  created(primary);
  assert.ok(recordManagedPrObservation(primary, "closed"));
  created(original);
  assert.equal(managedEpisode(episode.id)?.observedPrState, "closed");
  assert.ok(markWorkEpisodeMerged(session.id, episode.id, primary, Date.now()));
  created(original);
  created(primary);
  registry.renameSession(session.id, "Replayed creation");
  assert.equal(registry.getSession(session.id)?.managedEpisode?.observedPrState, "merged");
  assert.equal(managedEpisode(episode.id)?.deliveryOutcome, null);
  assert.deepEqual({...openDb().prepare("SELECT observed_pr_url, observed_pr_state FROM managed_episodes WHERE id=?").get(episode.id)},
    {observed_pr_url: primary, observed_pr_state: "merged"});
});

test("live Complete uses the recorded unshipped disposition when delivery evidence arrives later", () => {
  const {session, episode} = enrollSdk("sdk:confirmed-label", false);
  endManagedEpisode(episode.id);
  const ending = managedEpisode(episode.id)!;
  assert.equal(ending.disposition, "Ended without shipping");
  session.managedEpisode = {...episodeView(ending), deliveryOutcome: "Verified report"};
  const html = renderToStaticMarkup(withOverlayHost(createElement(CompleteModal, {session, tasks: [], onClose() {}})));
  assert.match(html, /Verified report/);
  assert.match(html, />End without shipping<\/button>/);
  assert.doesNotMatch(html, />Complete<\/button>/);
});

test("daemon startup confirms only the former in-process runtime and a replacement starts without that receipt", () => {
  const pi = enrollSdk("old-pi-driver", false, "pi");
  const codex = enrollSdk("old-codex-driver", false, "codex");
  const claude = enrollSdk("old-claude-driver", false);
  closeDb();
  for (const {session} of [pi, codex, claude]) {
    assert.equal(sdkRuntimeClosed(session.id), false);
    assert.equal(getSdkSessionProcess(session.id), null);
  }
  confirmPreviousDaemonRuntimeClosures();
  assert.equal(sdkRuntimeClosed(pi.session.id), true);
  assert.equal(sdkRuntimeClosed(codex.session.id), false);
  assert.equal(sdkRuntimeClosed(claude.session.id), false);
  const successor = upsertSdkSession({id: pi.session.id, agent: pi.session.agent, agentSessionId: pi.session.agentSessionId,
    cwd: pi.cwd, taskId: null, model: null, effort: null, permissionMode: null, status: "starting", turnInProgress: false});
  assert.notEqual(successor, pi.instance);
  recordSdkRuntimeClosed(pi.session.id, pi.instance);
  assert.equal(sdkRuntimeClosed(pi.session.id), false);
});

test("history Resume refuses unconfirmed runtime departure with an intact directory grant", async () => {
  const {session, episode} = enrollSdk("unconfirmed-sdk", false);
  managedDeparture(session.id);
  validateEpisodeResume(managedEpisode(episode.id)!);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const tasks = new TaskManager(registry, {}, supervisor);
  registry.applyDiscovery([]);
  assert.equal(registry.sessionsObserved(), true);
  assert.equal(registry.getSession(session.id), undefined);
  assert.equal(supervisor.handleFor(session.id), null);
  assert.equal(getSdkSessionProcess(session.id), null);
  assert.equal(sdkRuntimeClosed(session.id), false);
  let submissions = 0;
  const app = buildApp({registry, tasks, sdkSessions: supervisor, queues: {} as never, reviews: {} as never,
    launchSessionTerminal: async () => { submissions++; throw new Error("unexpected submission"); }});
  const response = await app.request(`/api/managed-episodes/${episode.id}/resume`, {
    method: "POST", headers: {host: "127.0.0.1:7317", "content-type": "application/json"},
    body: JSON.stringify({backend: "ghostty", payload: "agent"})
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {ok: false, error: "Error: Original runtime departure is unconfirmed"});
  assert.equal(submissions, 0);
  assert.equal(managedEpisode(episode.id)?.state, "recoverable");
  assert.equal(managedEpisode(episode.id)?.receipt, null);
});

test("restarted shutdown sweep holds an occupied checkout until the exact reserved generation is clear", async () => {
  const {session, cwd, instance, episode} = enrollSdk("occupied-at-restart", true);
  managedDeparture(session.id);
  endManagedEpisode(episode.id);
  recordSdkRuntimeClosed(session.id, instance);
  const checkout = () => openDb().prepare("SELECT * FROM managed_episode_checkouts WHERE episode_id=?").get(episode.id)!;
  const reservation = checkout();
  assert.ok(reservation.generation);
  assert.ok(reservation.end_requested_at);
  assert.equal(reservation.end_session_id, session.id);
  assert.equal(reservation.shutdown_session_id, null);
  closeDb();

  const occupant = {pid: 111, ppid: 1, startMs: 1000, startRaw: "fixture", command: "editor", cwd, knownOwner: null};
  let occupied = true;
  const registry = new Registry();
  const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {
    occupancy: async paths => new Map(paths.map(path => [path, {status: "known", occupants: occupied ? [occupant] : []}]))
  });
  registry.applyDiscovery([]);
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(episode.id)?.state, "ending");
  assert.equal(managedEpisode(episode.id)?.holdReason, "a process still uses a checkout");
  assert.deepEqual(checkout(), reservation);
  assert.equal(checkout().shutdown_at, null);
  occupied = false;
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(episode.id)?.state, "ended");
  assert.equal(managedEpisode(episode.id)?.holdReason, null);
  const released = checkout();
  assert.ok(released.shutdown_at);
  assert.deepEqual({...released}, {...reservation, shutdown_at: released.shutdown_at, shutdown_session_id: session.id});
});

test("shutdown sweep refuses a replacement checkout generation at the same path", async () => {
  const {session, cwd, instance, episode} = enrollSdk("replaced-generation", true);
  managedDeparture(session.id);
  endManagedEpisode(episode.id);
  recordSdkRuntimeClosed(session.id, instance);
  const checkout = () => openDb().prepare("SELECT * FROM managed_episode_checkouts WHERE episode_id=?").get(episode.id)!;
  const reservation = checkout();
  const task = getTask(episode.taskId!)!;
  upsertTask({...task, dispatchedAt: (task.dispatchedAt ?? 0) + 1});
  assert.equal(getTask(task.id)?.worktreePath, cwd);
  let checked = false;
  const registry = new Registry();
  const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {
    occupancy: async paths => {
      if (paths.some(path => realpathSync(path) === realpathSync(cwd))) checked = true;
      return new Map(paths.map(path => [path, {status: "known", occupants: []}]));
    }
  });
  registry.applyDiscovery([]);
  await tasks.sweepMissionSessionClosures();
  assert.ok(checked);
  assert.equal(managedEpisode(episode.id)?.state, "ending");
  const shutdown = openDb().prepare("SELECT shutdown_at,shutdown_session_id FROM managed_episodes WHERE id=?").get(episode.id)!;
  assert.equal(shutdown.shutdown_at, null);
  assert.equal(shutdown.shutdown_session_id, null);
  assert.ok(reservation.end_requested_at);
  assert.equal(reservation.shutdown_at, null);
  assert.equal(reservation.shutdown_session_id, null);
  assert.deepEqual(checkout(), reservation);
});

import { harnessFor } from "../src/server/harness/index.ts";
import { installManagedResumeTools } from "./helpers/managed-resume-fixture.ts";
import { recordSdkSessionProcess } from "../src/server/sdk/store.ts";

const resumeHeaders = {host: "127.0.0.1:7317", "content-type": "application/json"};

function observedProcess(pid: number, startMs: number) {
  return {pid, startMs, ppid: 1, tty: null, startRaw: "", command: "fixture", agent: null, agentNative: false};
}

async function historyResumeFixture(t: TestContext, episodeId: string, registry: Registry, tasks: TaskManager) {
  let submissions = 0;
  t.after(await installManagedResumeTools(tempDir("episode-resume-tools-")));
  const prior = process.env.MISSION_CLAUDE_BIN;
  process.env.MISSION_CLAUDE_BIN = process.execPath;
  t.after(() => {
    if (prior === undefined) delete process.env.MISSION_CLAUDE_BIN;
    else process.env.MISSION_CLAUDE_BIN = prior;
  });
  const app = buildApp({registry, tasks, reviews: {} as never, queues: {} as never,
    launchSessionTerminal: async () => { submissions++; return {ok: true, homeName: null, label: "Fixture", status: 200}; }});
  const resume = () => app.request(`/api/managed-episodes/${episodeId}/resume`, {method: "POST",
    headers: resumeHeaders, body: JSON.stringify({backend: "ghostty", payload: "agent"})});
  return {resume, submissions: () => submissions};
}

test("preview rollback still refuses an unsupported checkout attached to an enrolled terminal", () => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {session, cwd, id} = terminal("rollback-unsupported");
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: false});
  const task = mkTask({id: "unsupported-attachment", sessionId: session.id, status: "running",
    repoRoot: cwd, provider: "git", worktreePath: cwd});
  upsertTask(task);
  bindTaskWorkEpisode({...sessionWorkEpisodeFor(session.id)!, taskId: task.id, boundAt: Date.now()});
  const observed = observeManagedEpisode(session, task);
  assert.equal(observed?.id, id);
  assert.equal(observed?.taskId, task.id);
  assert.match(observed?.refusal ?? "", /Guarded checkout recovery unavailable for git/);
  assert.equal(openDb().prepare("SELECT 1 FROM managed_episode_checkouts WHERE episode_id=?").get(id), undefined);
});

test("history Resume uses the last live permission mode and model for the original conversation", async t => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {session, cwd, id} = terminal("updated-launch-settings");
  const grants = managedEpisode(id)!.grants;
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: false});
  observeManagedEpisode({...session, permissionMode: "plan", meta: meta({modelId: "current-model"})}, undefined);
  managedDeparture(session.id);
  closeDb();
  const recovered = managedEpisode(id)!;
  assert.equal(recovered.source.meta?.modelId, "current-model");
  assert.equal(recovered.source.permissionMode, "plan");
  assert.deepEqual(recovered.grants, grants);
  const registry = new Registry();
  const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
    processes: [], unknownReason: null, completedCollectorPids: [], cwdScopePids: []
  })});
  tasks.stopMissionSessionClosures();
  registry.applyDiscovery([]);
  const {resume, submissions} = await historyResumeFixture(t, id, registry, tasks);
  const response = await resume();
  assert.equal(response.status, 200, await response.text());
  assert.equal(submissions(), 1);
  const lease = readResumeLease(managedResumeRoot(), managedEpisode(id)!.receipt!);
  const launch = JSON.parse(readFileSync(join(lease.home, "launch.json"), "utf8"));
  assert.equal(launch.cwd, cwd);
  assert.deepEqual(launch.directoryGrants, grants);
  assert.ok(launch.argv.includes("--permission-mode"));
  assert.equal(launch.argv[launch.argv.indexOf("--permission-mode") + 1], "plan");
  endManagedEpisode(id);
  reconcileManagedReceipt(managedEpisode(id)!);
});

test("the next history Resume uses settings observed on the adopted terminal while its guard was running", async t => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {session, id} = terminal("settings-after-adoption");
  const original = {...session, permissionMode: "acceptEdits" as const, meta: meta({modelId: "original-model"})};
  observeManagedEpisode(original, undefined);
  managedDeparture(session.id);
  const lease = createResumeLease(managedResumeRoot(), "claude:" + session.agentSessionId, new Set(), session.id);
  assert.ok(claimEpisodeLaunch(id, lease.id));
  assert.ok(authorizeEpisodeSubmission(id, lease.id));
  beginResumeLaunch(lease);
  assert.ok(claimResumeLease(lease, LIVE_GUARD, 1000));
  joinEpisodeLauncher(id, lease.id);
  observeManagedEpisode({...original, permissionMode: "default"}, undefined);
  assert.equal(managedEpisode(id)?.source.permissionMode, "acceptEdits");

  const successor = {...session, id: "settings-successor", pid: session.pid + 1};
  assert.ok(adoptManagedReceipt(successor, lease.home, {pid: LIVE_GUARD, startMs: 1000}));
  observeManagedEpisode({...successor, permissionMode: "plan", meta: null}, undefined);
  assert.equal(managedEpisode(id)?.source.meta?.modelId, "original-model");
  observeManagedEpisode({...successor, permissionMode: null, meta: meta({modelId: "successor-model"})}, undefined);
  managedDeparture(successor.id);
  reconcileManagedReceipt(managedEpisode(id)!);
  closeDb();
  const recovered = managedEpisode(id)!;
  assert.equal(recovered.source.meta?.modelId, "successor-model");
  assert.equal(recovered.source.permissionMode, "plan");
  assert.equal(recovered.receipt, lease.id);
  assert.throws(() => validateEpisodeResume(recovered), /cannot start another resume/);
  completeResumeLease(lease, LIVE_GUARD, 1000);
  reconcileManagedReceipt(recovered);

  const registry = new Registry();
  const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
    processes: [], unknownReason: null, completedCollectorPids: [], cwdScopePids: []
  })});
  tasks.stopMissionSessionClosures();
  registry.applyDiscovery([]);
  const {resume} = await historyResumeFixture(t, id, registry, tasks);
  const response = await resume();
  assert.equal(response.status, 200, await response.text());
  const next = readResumeLease(managedResumeRoot(), managedEpisode(id)!.receipt!);
  assert.equal(next.sourceSessionId, successor.id);
  const {argv} = JSON.parse(readFileSync(join(next.home, "launch.json"), "utf8"));
  assert.ok(argv.includes("--permission-mode"));
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "plan");
  endManagedEpisode(id);
  reconcileManagedReceipt(managedEpisode(id)!);
});

test("history Resume rejects grants rebound during preparation and retries with the attached checkout after preview rollback", async t => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {session, cwd, id} = terminal("task-rebind-grants");
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: false});
  const checkout = tempDir("attached-checkout-");
  const task = mkTask({id: "attached-task", sessionId: session.id, kind: "ship", status: "running",
    provider: "git", repoRoot: checkout, worktreePath: checkout});
  managedDeparture(session.id);
  const registry = new Registry();
  const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {
    processSnapshot: async () => ({processes: [], unknownReason: null, completedCollectorPids: [], cwdScopePids: []})
  });
  tasks.stopMissionSessionClosures();
  registry.applyDiscovery([]);
  const {resume, submissions} = await historyResumeFixture(t, id, registry, tasks);
  // During the asynchronous preparation of the standalone launch, the original
  // terminal reappears, gains a task with another checkout, and leaves again.
  const harness = harnessFor(session.agent);
  const render = harness.resumeTools;
  t.mock.method(harness, "resumeTools", async (context: Parameters<typeof render>[0]) => {
    assert.equal(observeManagedEpisode(session, undefined)?.state, "live");
    upsertTask(task);
    bindTaskWorkEpisode({...sessionWorkEpisodeFor(session.id)!, taskId: task.id, boundAt: Date.now()});
    assert.equal(observeManagedEpisode(session, task, {capability: ref => ref.worktreePath === checkout})?.taskId, task.id);
    managedDeparture(session.id);
    return render(context);
  }, {times: 1});
  const stale = await resume();
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /directory grants changed during preparation/);
  assert.equal(submissions(), 0);
  closeDb();
  const rebound = managedEpisode(id)!;
  assert.equal(rebound.state, "recoverable");
  assert.equal(rebound.receipt, null);
  assert.equal(rebound.taskId, task.id);
  assert.deepEqual(rebound.grants.map(g => g.path), [cwd, checkout]);
  const response = await resume();
  assert.equal(response.status, 200, await response.text());
  assert.equal(submissions(), 1);
  const lease = readResumeLease(managedResumeRoot(), managedEpisode(id)!.receipt!);
  const launch = JSON.parse(readFileSync(join(lease.home, "launch.json"), "utf8"));
  assert.equal(launch.cwd, cwd);
  assert.ok(launch.argv.includes("--add-dir"));
  assert.equal(launch.argv[launch.argv.indexOf("--add-dir") + 1], checkout);
  endManagedEpisode(id);
  reconcileManagedReceipt(managedEpisode(id)!);
});

for (const action of ["Resume", "shutdown"] as const) {
  test(`terminal history ${action} accepts the original zombie PID before it is reaped`, async t => {
    applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
    const {session, id} = terminal("zombie-" + action);
    managedDeparture(session.id);
    const registry = new Registry();
    let zombie = false;
    let unknownReason: string | null = null;
    const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
      processes: [{...observedProcess(session.pid, session.startedAt!), zombie}], unknownReason,
      cwdScopePids: [], completedCollectorPids: []
    })});
    registry.applyDiscovery([]);
    if (action === "Resume") {
      const {resume, submissions} = await historyResumeFixture(t, id, registry, tasks);
      assert.equal((await resume()).status, 409);
      zombie = true;
      unknownReason = "process listing failed";
      assert.equal((await resume()).status, 409);
      assert.equal(submissions(), 0);
      assert.equal(managedEpisode(id)?.receipt, null);
      unknownReason = null;
      const accepted = await resume();
      assert.equal(accepted.status, 200, await accepted.text());
      assert.equal(submissions(), 1);
      endManagedEpisode(id);
      reconcileManagedReceipt(managedEpisode(id)!);
    } else {
      endManagedEpisode(id);
      await tasks.sweepMissionSessionClosures();
      assert.equal(managedEpisode(id)?.state, "ending");
      assert.equal(openDb().prepare("SELECT shutdown_at FROM managed_episodes WHERE id=?").get(id)?.shutdown_at, null);
      zombie = true;
      await tasks.sweepMissionSessionClosures();
      assert.equal(managedEpisode(id)?.state, "ended");
      assert.equal(openDb().prepare("SELECT shutdown_session_id FROM managed_episodes WHERE id=?").get(id)?.shutdown_session_id, session.id);
    }
  });
}

test("verified reboot releases a tracked birthless SDK child whose PID remains occupied", async () => {
  const {session, episode, instance} = enrollSdk("birthless-reboot", false);
  openDb().prepare(`INSERT INTO sdk_child_lifetimes(session_id, driver_instance, daemon_instance, pid, birth)
    VALUES(?, ?, 'retired-daemon', ?, NULL)`).run(session.id, instance, process.pid);
  managedDeparture(session.id);
  endManagedEpisode(episode.id);
  const registry = new Registry();
  const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
    processes: [observedProcess(process.pid, 1000)], unknownReason: null, cwdScopePids: [], completedCollectorPids: []
  })});
  tasks.stopMissionSessionClosures();
  registry.applyDiscovery([]);
  confirmPreviousDaemonRuntimeClosures(() => "boot-A/100");
  confirmPreviousDaemonRuntimeClosures(() => "boot-A/200");
  await tasks.sweepMissionSessionClosures();
  assert.equal(sdkRuntimeClosed(session.id), false);
  assert.equal(managedEpisode(episode.id)?.state, "ending");
  assert.equal(managedEpisode(episode.id)?.holdReason, "Runtime departure has not been verified");

  closeDb();
  confirmPreviousDaemonRuntimeClosures(() => "boot-B/300");
  process.kill(process.pid, 0);
  await tasks.sweepMissionSessionClosures();
  assert.equal(sdkRuntimeClosed(session.id), true);
  assert.equal(managedEpisode(episode.id)?.state, "ended");
  assert.equal(openDb().prepare("SELECT shutdown_session_id FROM managed_episodes WHERE id=?").get(episode.id)?.shutdown_session_id, session.id);
});

for (const action of ["Resume", "shutdown"] as const) {
  test(`retired SDK history ${action} waits for every tracked birthless PID to be verified as a zombie`, async t => {
    const {session, episode, instance} = enrollSdk("tracked-zombies-" + action, false);
    // Both PIDs answer signal 0. The discovery boundary supplies their reported states.
    const pids = [process.pid, process.ppid];
    const record = openDb().prepare("INSERT INTO sdk_child_lifetimes(session_id,driver_instance,daemon_instance,pid,birth) VALUES(?,?,'retired',?,NULL)");
    for (const pid of pids) record.run(session.id, instance, pid);
    managedDeparture(session.id);
    let bothExited = false;
    let unknownReason: string | null = null;
    const registry = new Registry();
    const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
      processes: pids.map((pid, i) => ({...observedProcess(pid, 1000), zombie: i === 0 || bothExited})),
      unknownReason, cwdScopePids: [], completedCollectorPids: []
    })});
    tasks.stopMissionSessionClosures();
    registry.applyDiscovery([]);
    const {resume, submissions} = await historyResumeFixture(t, episode.id, registry, tasks);
    const shutdown = () => openDb().prepare("SELECT shutdown_session_id FROM managed_episodes WHERE id=?").get(episode.id)?.shutdown_session_id;
    if (action === "shutdown") endManagedEpisode(episode.id);
    const checkHeld = async () => {
      if (action === "Resume") {
        assert.equal((await resume()).status, 409);
        assert.equal(submissions(), 0);
        assert.equal(managedEpisode(episode.id)?.receipt, null);
      } else {
        await tasks.sweepMissionSessionClosures();
        assert.equal(managedEpisode(episode.id)?.state, "ending");
        assert.equal(shutdown(), null);
      }
    };
    await checkHeld();
    bothExited = true;
    unknownReason = "failed process inventory";
    await checkHeld();
    unknownReason = null;
    if (action === "Resume") {
      assert.equal((await resume()).status, 200);
      assert.equal(submissions(), 1);
      endManagedEpisode(episode.id);
      reconcileManagedReceipt(managedEpisode(episode.id)!);
    } else {
      await tasks.sweepMissionSessionClosures();
      assert.equal(managedEpisode(episode.id)?.state, "ended");
      assert.equal(shutdown(), session.id);
    }
  });
}

test("a real unreaped SDK child without a saved birth permits shutdown after daemon retirement", async t => {
  const {cwd, session, episode, instance} = enrollSdk("unreaped-sdk-child", false);
  const pidFile = join(cwd, "child.pid");
  // Stop this fixture parent before terminating its child, so libuv cannot reap
  // the child until after the sweep has queried the real process table.
  const parent = spawn(process.execPath, ["-e", `
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    child.once("spawn", () => {
      const fs = require("node:fs");
      fs.writeFileSync(process.argv[1] + ".tmp", String(child.pid));
      fs.renameSync(process.argv[1] + ".tmp", process.argv[1]);
    });
  `, pidFile], {stdio: "ignore"});
  const parentExited = new Promise(resolve => parent.once("exit", resolve));
  t.after(async () => {
    parent.kill("SIGCONT");
    await parentExited;
  });
  await t.waitFor(() => assert.ok(existsSync(pidFile)));
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  openDb().prepare("INSERT INTO sdk_child_lifetimes(session_id,driver_instance,daemon_instance,pid,birth) VALUES(?,?,'retired',?,NULL)")
    .run(session.id, instance, pid);
  managedDeparture(session.id);
  endManagedEpisode(episode.id);
  const registry = new Registry();
  const tasks = new TaskManager(registry, {});
  tasks.stopMissionSessionClosures();
  registry.applyDiscovery([]);
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(episode.id)?.state, "ending");
  parent.kill("SIGSTOP");
  const state = (target: number) => spawnSync("ps", ["-p", String(target), "-o", "state="], {encoding: "utf8"}).stdout.trim();
  await t.waitFor(() => assert.match(state(parent.pid!), /^T/));
  process.kill(pid, "SIGTERM");
  await t.waitFor(() => assert.match(state(pid), /^Z/));
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(episode.id)?.state, "ended");
  assert.match(state(pid), /^Z/);
  assert.equal(openDb().prepare("SELECT shutdown_session_id FROM managed_episodes WHERE id=?").get(episode.id)?.shutdown_session_id, session.id);
});

for (const action of ["Resume", "shutdown"] as const) {
  test(`task-bound terminal history ${action} verifies PID absence without a saved birth`, async t => {
    const id = "birthless-terminal-" + action;
    const cwd = tempDir(id);
    const session = mkSession({id, runtime: "terminal", pid: 41003, startedAt: 0, cwd, agentSessionId: id + "-conversation"});
    const task = mkTask({id: id + "-task", sessionId: id, repoRoot: cwd, status: "running"});
    const now = Date.now();
    const binding = {episodeId: id + "-episode", sessionId: id, agentSessionId: session.agentSessionId!,
      branch: null, prUrl: null, prHeadSha: null, mergedAt: null, updatedAt: now};
    upsertTask(task);
    replaceSessionWorkEpisode({...binding, startedAt: now, promptedAt: null, awaitingAgentRebind: false, rebindFromTranscriptPath: null});
    bindTaskWorkEpisode({...binding, taskId: task.id, boundAt: now});
    applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
    assert.equal(observeManagedEpisode({...session, pid: 0}, task), undefined);
    const episode = observeManagedEpisode(session, task)!;
    assert.equal(episode.refusal, null);
    managedDeparture(id);
    assert.equal(managedEpisode(episode.id)?.state, "recoverable");
    let present = true;
    let incompleteLifetimes = false;
    const registry = new Registry();
    const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
      processes: present ? [observedProcess(session.pid, now)] : [], unknownReason: null, incompleteLifetimes,
      cwdScopePids: [], completedCollectorPids: []
    })});
    tasks.stopMissionSessionClosures();
    registry.applyDiscovery([]);
    const {resume, submissions} = await historyResumeFixture(t, episode.id, registry, tasks);
    if (action === "shutdown") endManagedEpisode(episode.id);
    const assertHeld = async () => {
      if (action === "Resume") {
        assert.equal((await resume()).status, 409);
        assert.equal(submissions(), 0);
        assert.equal(managedEpisode(episode.id)?.receipt, null);
      } else {
        await tasks.sweepMissionSessionClosures();
        assert.equal(managedEpisode(episode.id)?.state, "ending");
        assert.equal(openDb().prepare("SELECT shutdown_at FROM managed_episodes WHERE id=?").get(episode.id)?.shutdown_at, null);
      }
    };
    await assertHeld();
    present = false;
    incompleteLifetimes = true;
    await assertHeld();
    incompleteLifetimes = false;
    if (action === "Resume") {
      const accepted = await resume();
      assert.equal(accepted.status, 200, await accepted.text());
      assert.equal(submissions(), 1);
      endManagedEpisode(episode.id);
      reconcileManagedReceipt(managedEpisode(episode.id)!);
    } else {
      await tasks.sweepMissionSessionClosures();
      assert.equal(managedEpisode(episode.id)?.state, "ended");
      assert.equal(openDb().prepare("SELECT shutdown_session_id FROM managed_episodes WHERE id=?").get(episode.id)?.shutdown_session_id, id);
    }
  });
}

for (const proof of ["a different birth", "absence from a complete inventory"] as const) {
  test("history Resume with a recorded PID requires " + proof, async (t) => {
    const {session, episode} = enrollSdk("original-process-" + (proof === "a different birth" ? "reuse" : "absent"), false);
    managedDeparture(session.id);
    const recorded = {pid: 41001, startMs: 1000};
    recordSdkSessionProcess(session.id, recorded);
    let resolved = false;
    const absent = proof === "absence from a complete inventory";
    const registry = new Registry();
    const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {
      processSnapshot: async () => ({processes: absent ? [] : [observedProcess(recorded.pid, recorded.startMs + Number(resolved))],
        incompleteLifetimes: absent && !resolved, unknownReason: null,
        cwdScopePids: [], completedCollectorPids: []})
    });
    registry.applyDiscovery([]);
    const { resume, submissions } = await historyResumeFixture(t, episode.id, registry, tasks);
    const held = await resume();
    assert.equal(held.status, 409);
    assert.match((await held.json()).error, /Original runtime departure is unconfirmed/);
    assert.equal(submissions(), 0);
    assert.equal(managedEpisode(episode.id)?.receipt, null);
    assert.equal(managedEpisode(episode.id)?.state, "recoverable");
    resolved = true;
    const accepted = await resume();
    assert.equal(accepted.status, 200, await accepted.text());
    assert.equal(submissions(), 1);
    assert.deepEqual(getSdkSessionProcess(session.id), recorded);
    endManagedEpisode(episode.id);
    reconcileManagedReceipt(managedEpisode(episode.id)!);
  });
}

test("history Resume verifies a service rollover without a child or launcher record", async t => {
  const takeover = Math.floor(Date.now() / 1000) * 1000;
  let now = takeover - 5000;
  t.mock.method(Date, "now", () => now);
  const {session, episode} = enrollSdk("recordless-history-rollover", false);
  managedDeparture(session.id);
  now = takeover;
  confirmPreviousDaemonRuntimeClosures(() => "same-boot/123", {previousOwnerStartedAt: now - 10_000, lockCreatedAt: null});
  closeDb();
  now += 3000;
  const oldService = observedProcess(41001, takeover - 3000);
  // The new service is already up while the old service drains.
  const replacement = observedProcess(41002, takeover + 2000);
  let services = [oldService, replacement];
  let incompleteLifetimes = false;
  const registry = new Registry();
  const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
    processes: [observedProcess(1, 1), observedProcess(process.pid, takeover), ...services],
    incompleteLifetimes, unknownReason: null, cwdScopePids: [], completedCollectorPids: []
  })});
  registry.applyDiscovery([]);
  const {resume, submissions} = await historyResumeFixture(t, episode.id, registry, tasks);
  const held = await resume();
  assert.equal(held.status, 409);
  assert.match((await held.json()).error, /PID 41001.*start a replacement and retire the old process/);
  services = [replacement];
  incompleteLifetimes = true;
  assert.equal((await resume()).status, 409);
  assert.equal(submissions(), 0);
  assert.equal(managedEpisode(episode.id)?.receipt, null);
  incompleteLifetimes = false;
  const accepted = await resume();
  assert.equal(accepted.status, 200, await accepted.text());
  assert.equal(submissions(), 1);
  assert.equal(sdkRuntimeClosed(session.id), true);
  endManagedEpisode(episode.id);
  reconcileManagedReceipt(managedEpisode(episode.id)!);
});

test("Complete before discovery adopts the claimed successor and holds shutdown for guard and process", async () => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {id, cwd, session} = terminal("late-adoption-source");
  managedDeparture(session.id);
  const lease = createResumeLease(managedResumeRoot(), "claude:" + session.agentSessionId, new Set(), session.id);
  assert.ok(claimEpisodeLaunch(id, lease.id));
  beginResumeLaunch(lease);
  assert.ok(authorizeEpisodeSubmission(id, lease.id));
  const owner = {pid: LIVE_GUARD, startMs: 1000};
  assert.ok(claimResumeLease(lease, owner.pid, owner.startMs));
  joinEpisodeLauncher(id, lease.id);

  const successor = "late-adoption-successor";
  const stops: string[] = [];
  const registry = new Registry();
  let live = true;
  const tasks = new TaskManager(registry, {kill: async s => { stops.push(s.id); return {ok: true}; }},
    undefined, undefined, undefined, {processSnapshot: async () => ({
      processes: live ? [observedProcess(456, 2000)] : [], unknownReason: null, cwdScopePids: [], completedCollectorPids: []
    })});
  registry.applyDiscovery([]);
  const app = buildApp({registry, tasks, reviews: {} as never, queues: {} as never});
  const complete = await app.request(`/api/managed-episodes/${id}/end`, {method: "POST", headers: resumeHeaders, body: JSON.stringify({expectedSessionId: session.id, expectedTaskId: null, expectedDisposition: "Ended without shipping"})});
  assert.equal(complete.status, 200, await complete.text());
  assert.equal(managedEpisode(id)?.receipt, lease.id);
  assert.equal(managedEpisode(id)?.state, "ending");
  registry.applyDiscovery([{syntheticId: successor, agent: "claude", name: successor, nameSource: "process",
    cwd, gitBranch: null, gitRoot: null, repoRoot: null, pid: 456, startedAt: 2000, terminals: [], tty: null,
    agentSessionId: session.agentSessionId!, missionLaunchHome: lease.home, missionLaunchOwner: owner}]);
  assert.equal(managedEpisode(id)?.sessionId, successor);
  assert.equal(managedEpisode(id)?.state, "ending");
  await tasks.sweepMissionSessionClosures();
  assert.ok(stops.length);
  assert.deepEqual([...new Set(stops)], [successor]);
  registry.applyDiscovery([]);
  await registry.waitForPendingEviction(successor);
  assert.equal(registry.getSession(successor), undefined);
  const shutdown = () => openDb().prepare("SELECT shutdown_session_id,shutdown_at FROM managed_episodes WHERE id=?").get(id)!;
  await tasks.sweepMissionSessionClosures();
  assert.match(managedEpisode(id)?.holdReason ?? "", new RegExp(`terminal guard \\(PID ${owner.pid}\\)`));
  assert.equal(managedEpisode(id)?.receipt, lease.id);
  assert.equal(shutdown().shutdown_at, null);
  completeResumeLease(lease, owner.pid, owner.startMs);
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(id)?.receipt, null);
  assert.equal(managedEpisode(id)?.state, "ending");
  assert.equal(shutdown().shutdown_at, null);
  live = false;
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(id)?.state, "ended");
  assert.equal(shutdown().shutdown_session_id, successor);
  assert.ok(shutdown().shutdown_at);
});

test("Retry shutdown confirms an ended episode once its claiming resume guard has exited without completing", async () => {
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  const {id, session} = terminal("closed-terminal-guard");
  managedDeparture(session.id);
  const lease = createResumeLease(managedResumeRoot(), "claude:" + session.agentSessionId, new Set(), session.id);
  assert.ok(claimEpisodeLaunch(id, lease.id));
  beginResumeLaunch(lease);
  assert.ok(authorizeEpisodeSubmission(id, lease.id));
  const guard = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio: "ignore"});
  try {
    assert.ok(guard.pid);
    assert.ok(claimResumeLease(lease, guard.pid!, 1000));
    joinEpisodeLauncher(id, lease.id);
    const registry = new Registry();
    // The guard's agent was never adopted: the episode is standalone and still names its earlier runtime.
    let processes: ReturnType<typeof observedProcess>[] = [];
    const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
      processes, unknownReason: null, cwdScopePids: [], completedCollectorPids: []
    })});
    tasks.stopMissionSessionClosures();
    registry.applyDiscovery([]);
    const app = buildApp({registry, tasks, reviews: {} as never, queues: {} as never});
    const end = () => app.request(`/api/managed-episodes/${id}/end`, {method: "POST", headers: resumeHeaders,
      body: JSON.stringify({expectedSessionId: session.id, expectedTaskId: null, expectedDisposition: "Ended without shipping"})});
    assert.equal((await end()).status, 200);
    assert.equal(managedEpisode(id)?.state, "ending");
    assert.equal(managedEpisode(id)?.receipt, lease.id);
    assert.match(managedEpisode(id)?.holdReason ?? "", new RegExp(`terminal guard \\(PID ${guard.pid}\\)`));

    // The terminal closes: the guard dies without writing its completion record.
    const exited = new Promise(resolve => guard.once("exit", resolve));
    guard.kill("SIGKILL");
    await exited;
    assert.equal(resumeLeaseStatus(lease).state, "claimed");
    // Its agent outlived it, so Retry still holds and names that agent.
    processes = [resumedAgent(5151, lease.createdAt + 1000, session.agentSessionId!)];
    assert.equal((await end()).status, 200);
    assert.equal(managedEpisode(id)?.state, "ending");
    assert.equal(managedEpisode(id)?.receipt, lease.id);
    assert.match(managedEpisode(id)?.holdReason ?? "", /its agent \(PID 5151\) is still running/);
    processes = [];
    assert.equal((await end()).status, 200);
    assert.equal(managedEpisode(id)?.receipt, null);
    assert.equal(managedEpisode(id)?.state, "ended");
    assert.equal(resumeLeaseStatus(lease).state, "claimed", "the lease is retained for inspection");
  } finally {
    if (guard.exitCode === null && guard.signalCode === null) guard.kill("SIGKILL");
  }
});

test("a verified host reboot remains independent proof for an older identityless child driver", () => {
  const {session} = enrollSdk("pre-upgrade-driver", false, "codex");
  confirmPreviousDaemonRuntimeClosures(() => "boot-A/1000");
  confirmPreviousDaemonRuntimeClosures(() => "boot-A/2000");
  assert.equal(sdkRuntimeClosed(session.id), false);
  confirmPreviousDaemonRuntimeClosures(() => "boot-B/1000");
  assert.equal(sdkRuntimeClosed(session.id), true);
});

test("a daemon crash before the child record commits cannot start the SDK executable", async t => {
  const cwd = tempDir("sdk-gate-");
  const owner = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { writeFileSync } from "node:fs";
    import { spawnSdkChild } from "./src/server/sdk/spawn-child.ts";
    const cwd = process.argv[1];
    spawnSdkChild(process.execPath, ["-e", 'require("node:fs").writeFileSync("ran", "yes")'], {cwd}, {
      driverInstance: "fixture",
      record(pid) {
        writeFileSync(cwd + "/pid", String(pid));
        process.kill(process.pid, "SIGKILL");
      }
    });
  `, cwd], {encoding: "utf8", timeout: 10_000});
  assert.equal(owner.signal, "SIGKILL", owner.stderr);
  const pid = Number(readFileSync(join(cwd, "pid"), "utf8"));
  assert.ok(pid > 0);
  const {processGone} = await import("../src/server/util/process-birth.ts");
  // The gated child is a whole Node process that must start before it sees its closed gate and
  // exits; the 1 s default timed out under load. What is asserted is that it never ran.
  await t.waitFor(() => assert.ok(processGone(pid)), {timeout: 10_000});
  assert.equal(existsSync(join(cwd, "ran")), false);
});

test("an older SDK episode completes on the same boot only after a complete inventory rules out its former children", async () => {
  const {session, episode} = enrollSdk("legacy-same-boot", false);
  managedDeparture(session.id);
  endManagedEpisode(episode.id);
  closeDb();
  const db = openDb();
  const earliest = Date.now() - 30_000;
  confirmPreviousDaemonRuntimeClosures(() => "same-boot/100", {previousOwnerStartedAt: earliest, lockCreatedAt: earliest - 10_000});
  const readFence = () => db.prepare("SELECT retired_child_earliest,retired_child_latest FROM sdk_sessions WHERE id=?").get(session.id)!;
  const fence = readFence();
  confirmPreviousDaemonRuntimeClosures(() => "same-boot/200", {previousOwnerStartedAt: Date.now(), lockCreatedAt: null});
  assert.deepEqual(readFence(), fence);
  assert.equal(fence.retired_child_earliest, earliest);
  assert.equal(getSdkSessionProcess(session.id), null);
  assert.equal(sdkRuntimeClosed(session.id), false);
  assert.equal(db.prepare("SELECT 1 FROM sdk_child_lifetimes WHERE session_id=?").get(session.id), undefined);

  let uncertain = true;
  let candidate = false;
  const registry = new Registry();
  const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
    unknownReason: uncertain ? "process inventory incomplete" : null, cwdScopePids: [], completedCollectorPids: [],
    processes: [observedProcess(1, earliest - 60_000), observedProcess(process.pid, earliest), observedProcess(28, earliest - 2000),
      observedProcess(29, Number(fence.retired_child_latest) + 2000),
      {...observedProcess(31, earliest + 5000), zombie: true},
      // Linux ps can report the preceding second for a child born after lock acquisition.
      ...(candidate ? [observedProcess(30, Math.floor(earliest / 1000) * 1000 - (process.platform === "linux" ? 1000 : 0))] : [])]
  })});
  registry.applyDiscovery([]);
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(episode.id)?.state, "ending");
  uncertain = false;
  candidate = true;
  await tasks.sweepMissionSessionClosures();
  assert.equal(sdkRuntimeClosed(session.id), false);
  assert.equal(managedEpisode(episode.id)?.state, "ending");
  candidate = false;
  await tasks.sweepMissionSessionClosures();
  assert.equal(sdkRuntimeClosed(session.id), true);
  assert.equal(managedEpisode(episode.id)?.state, "ended");
  assert.equal(db.prepare("SELECT shutdown_session_id FROM managed_episodes WHERE id=?").get(episode.id)?.shutdown_session_id, session.id);
});

test("a legacy fence without owner metadata holds an orphan and permits a positively identified service to keep running", async () => {
  const {session, episode} = enrollSdk("old-ownerless-service", false);
  managedDeparture(session.id);
  endManagedEpisode(episode.id);
  confirmPreviousDaemonRuntimeClosures(() => "same-boot/100");
  const takeover = Number(openDb().prepare("SELECT retired_child_latest FROM sdk_sessions WHERE id=?").get(session.id)?.retired_child_latest);
  const registry = new Registry();
  let childAlive = true;
  const service = observedProcess(48, takeover - 1000);
  const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
    processes: [observedProcess(1, 1), observedProcess(process.pid, takeover), service,
      ...(childAlive ? [observedProcess(49, takeover - 1000)] : [])],
    unknownReason: null, cwdScopePids: [], completedCollectorPids: []
  }), processLaunchOrigins: async () => new Map([[service.pid, "service-manager" as const]])});
  registry.applyDiscovery([]);
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(episode.id)?.state, "ending");
  assert.equal(sdkRuntimeClosed(session.id), false);
  childAlive = false;
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(episode.id)?.state, "ended");
  assert.equal(sdkRuntimeClosed(session.id), true);
});

for (const proof of ["distinct POSIX session", "concurrent kernel audit observation", "verified same-session fork record"] as const) {
  test("legacy Linux shutdown with two PPID 1 orphans uses a " + proof, async t => {
    const base = Math.floor(Date.now() / 1000) * 1000 - 30_000;
    let now = base + 10_000;
    t.mock.method(Date, "now", () => now);
    const {session, episode} = enrollSdk("linux-orphan-" + proof.replaceAll(" ", "-"), false);
    managedDeparture(session.id);
    endManagedEpisode(episode.id);
    const boot = "00aaa000-0000-4000-8000-000000000001";
    const ns = {boot, namespace: "pid:[4026531836]"};
    const ownerSession = {...ns, sid: 125};
    const owner = {pid: 130, acquiredBy: base + 1000,
      linuxSession: proof === "concurrent kernel audit observation" ? undefined : ownerSession};
    now += 5000;
    confirmPreviousDaemonRuntimeClosures(() => boot + "/100", {previousOwner: owner, previousOwnerStartedAt: base, lockCreatedAt: base});
    if (proof === "concurrent kernel audit observation") {
      // Reopen a prior-format fence: it has neither a SID nor the new liveness field.
      openDb().prepare("UPDATE sdk_sessions SET retired_owner_json=? WHERE id=?").run(JSON.stringify(owner), session.id);
    }
    closeDb();
    const service = observedProcess(141, base + 3000);
    const child = observedProcess(142, base + 4000);
    let childAlive = true;
    let evidenceAvailable = false;
    const event = {_BOOT_ID: boot.replaceAll("-", ""), _TRANSPORT: "audit", _AUDIT_TYPE: "1300",
      _PPID: "1", _PID: String(service.pid), _SOURCE_REALTIME_TIMESTAMP: String((base + 6000) * 1000),
      __REALTIME_TIMESTAMP: String((base + 6100) * 1000)};
    const registry = new Registry();
    const manager = new TaskManager(registry, {}, undefined, undefined, undefined, {
      processSnapshot: async () => ({
        processes: [observedProcess(1, 1), observedProcess(process.pid, now), service, ...(childAlive ? [child] : [])],
        unknownReason: null, cwdScopePids: [], completedCollectorPids: []
      }),
      processLaunchOrigins: async (candidates, retiredOwner) => {
        const origin = retiredOwner ? await independentLinuxOrphans(candidates, retiredOwner, pid => {
          // The possible SDK child called setsid() and now leads its own session.
          if (pid === child.pid) return {...ns, sid: child.pid};
          return {...ns, sid: pid === service.pid && proof === "distinct POSIX session" && evidenceAvailable ? 140 : ownerSession.sid};
        }, async (_bin, args) => {
            if (proof === "concurrent kernel audit observation") assert.ok(args.includes("_PID=" + service.pid));
            return {code: 0, outcomeUnknown: false, overflowed: false, stderr: "",
              stdout: proof === "concurrent kernel audit observation" ? JSON.stringify({...event, _BOOT_ID: evidenceAvailable ? event._BOOT_ID : "0".repeat(32)}) : ""};
          }, p => proof === "verified same-session fork record" && evidenceAvailable && p.pid === service.pid) : new Set<number>();
        return new Map<number, LaunchOrigin>(Array.from(origin, pid => [pid, "independent-of-owner"]));
      }
    });
    registry.applyDiscovery([]);
    const sweep = () => manager.sweepMissionSessionClosures();
    evidenceAvailable = true;
    await sweep();
    assert.equal(managedEpisode(episode.id)?.state, "ending");
    assert.equal(sdkRuntimeClosed(session.id), false);
    assert.equal(openDb().prepare("SELECT shutdown_at FROM managed_episodes WHERE id=?").get(episode.id)?.shutdown_at, null);
    childAlive = false;
    evidenceAvailable = false;
    await sweep();
    assert.equal(sdkRuntimeClosed(session.id), false);
    assert.equal(managedEpisode(episode.id)?.state, "ending");
    evidenceAvailable = true;
    await sweep();
    if (proof === "distinct POSIX session") {
      assert.equal(managedEpisode(episode.id)?.state, "ending");
      assert.equal(sdkRuntimeClosed(session.id), false);
      return;
    }
    assert.equal(managedEpisode(episode.id)?.state, "ended");
    assert.equal(sdkRuntimeClosed(session.id), true);
    assert.equal(openDb().prepare("SELECT shutdown_session_id FROM managed_episodes WHERE id=?").get(episode.id)?.shutdown_session_id, session.id);
  });
}

for (const firstExit of ["SDK child", "service"] as const) {
  test("legacy shutdown with no launch evidence verifies both old lifetimes when the " + firstExit + " exits first", async t => {
    const base = Math.floor(Date.now() / 1000) * 1000 - 30_000;
    let now = base + 5000;
    t.mock.method(Date, "now", () => now);
    const {session, episode} = enrollSdk("recordless-" + firstExit, false);
    managedDeparture(session.id);
    endManagedEpisode(episode.id);
    now += 5000;
    confirmPreviousDaemonRuntimeClosures(() => "same-boot/123", {previousOwnerStartedAt: base, lockCreatedAt: base});
    closeDb();
    const child = observedProcess(141, base + 2000);
    const service = observedProcess(142, base + 2000);
    const replacement = observedProcess(143, now + 2000);
    now += 3000;
    let live = [child, service, replacement];
    const registry = new Registry();
    const manager = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
      processes: [observedProcess(1, 1), observedProcess(process.pid, now), ...live],
      cwdScopePids: [], completedCollectorPids: [], unknownReason: null
    })});
    registry.applyDiscovery([]);
    const shutdown = () => openDb().prepare("SELECT shutdown_at,shutdown_session_id FROM managed_episodes WHERE id=?").get(episode.id)!;
    const survivor = firstExit === "SDK child" ? service : child;
    for (const remaining of [live, [survivor, replacement]]) {
      live = remaining;
      await manager.sweepMissionSessionClosures();
      assert.equal(managedEpisode(episode.id)?.state, "ending");
      assert.ok(managedEpisode(episode.id)?.holdReason?.includes(`PID ${remaining[0]!.pid} (started ${new Date(child.startMs).toISOString()})`));
      assert.equal(sdkRuntimeClosed(session.id), false);
      assert.equal(shutdown().shutdown_at, null);
    }
    live = [replacement];
    await manager.sweepMissionSessionClosures();
    assert.equal(managedEpisode(episode.id)?.state, "ended");
    assert.equal(sdkRuntimeClosed(session.id), true);
    assert.equal(shutdown().shutdown_session_id, session.id);
  });
}

for (const boundary of ["incomplete lifetime inventory", "last possible child birth second"] as const) {
  test(`legacy SDK shutdown waits for the ${boundary} to clear`, async t => {
    let now = Math.floor(Date.now() / 1000) * 1000;
    t.mock.method(Date, "now", () => now);
    const takeover = now;
    const {session, episode} = enrollSdk("legacy-" + boundary.replaceAll(" ", "-"), false);
    managedDeparture(session.id);
    endManagedEpisode(episode.id);
    confirmPreviousDaemonRuntimeClosures(() => "same-boot/100", {previousOwnerStartedAt: now - 10_000, lockCreatedAt: null});
    now += 5000;
    const registry = new Registry();
    let retry = false;
    const tasks = new TaskManager(registry, {}, undefined, undefined, undefined, {processSnapshot: async () => ({
      processes: [observedProcess(1, 1), observedProcess(process.pid, now),
        ...(boundary === "last possible child birth second" ? [observedProcess(30, takeover + (retry ? 1000 : 0))] : [])],
      unknownReason: null, incompleteLifetimes: boundary === "incomplete lifetime inventory" && !retry,
      completedCollectorPids: [], cwdScopePids: []
    })});
    registry.applyDiscovery([]);
    const shutdown = () => openDb().prepare("SELECT shutdown_at, shutdown_session_id FROM managed_episodes WHERE id=?").get(episode.id)!;
    await tasks.sweepMissionSessionClosures();
    assert.equal(managedEpisode(episode.id)?.state, "ending");
    assert.equal(sdkRuntimeClosed(session.id), false);
    assert.equal(shutdown().shutdown_at, null);
    assert.equal(shutdown().shutdown_session_id, null);
    retry = true;
    await tasks.sweepMissionSessionClosures();
    assert.equal(managedEpisode(episode.id)?.state, "ended");
    assert.equal(sdkRuntimeClosed(session.id), true);
    assert.ok(shutdown().shutdown_at);
    assert.equal(shutdown().shutdown_session_id, session.id);
  });
}

test("a retired SDK driver with two recorded children holds shutdown until the older surviving child exits", async t => {
  const {session, episode, cwd} = enrollSdk("overlapping-sdk-children", false);
  writeFileSync(join(cwd, "sdk-worker.cjs"), `
    const fs = require("node:fs");
    const id = process.argv[2];
    fs.writeFileSync("ready-" + id, String(process.pid));
    setInterval(() => { if (fs.existsSync("release-" + id)) process.exit(0); }, 25);
    setTimeout(() => process.exit(1), 30_000);
  `);
  const release = (i: number) => writeFileSync(join(cwd, "release-" + i), "");
  t.after(() => { release(0); release(1); });
  closeDb();
  // This separate owner cannot deliver close callbacks after SIGKILL. Both real
  // SDK child launches use one driver instance and share this worker's private DB.
  const parent = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { createSdkChildOwner } from "./src/server/sdk/child-lifetime.ts";
    import { spawnSdkChild } from "./src/server/sdk/spawn-child.ts";
    import { upsertSdkSession } from "./src/server/sdk/store.ts";
    const [id, cwd] = process.argv.slice(1);
    const owner = createSdkChildOwner(id);
    upsertSdkSession({id, agent: "claude", agentSessionId: id + "-conversation", cwd, taskId: null,
      model: null, effort: null, permissionMode: null, status: "running", turnInProgress: false, driverInstance: owner.driverInstance});
    for (const i of [0, 1]) {
      spawnSdkChild(process.execPath, ["sdk-worker.cjs", String(i)], {cwd}, owner);
    }
  `, session.id, cwd], {stdio: "ignore"});
  const ownerExited = new Promise(resolve => parent.once("exit", resolve));
  t.after(() => { parent.kill(); });
  await t.waitFor(() => assert.ok(existsSync(join(cwd, "ready-0")) && existsSync(join(cwd, "ready-1"))), {timeout: 15_000});
  parent.kill("SIGKILL");
  await ownerExited;
  managedDeparture(session.id);
  endManagedEpisode(episode.id);
  const pids = [0, 1].map(i => Number(readFileSync(join(cwd, "ready-" + i), "utf8")));
  assert.deepEqual(openDb().prepare("SELECT pid FROM sdk_child_lifetimes WHERE session_id=? AND closed=0 ORDER BY id")
    .all(session.id).map(row => row.pid), pids);
  const {processGone} = await import("../src/server/util/process-birth.ts");
  const registry = new Registry();
  const tasks = new TaskManager(registry, {});
  tasks.stopMissionSessionClosures(); // Drive each sweep after the corresponding child exits.
  registry.applyDiscovery([]);
  release(1);
  await t.waitFor(() => assert.ok(processGone(pids[1]!)));
  assert.equal(processGone(pids[0]!), false);
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(episode.id)?.state, "ending");
  assert.equal(managedEpisode(episode.id)?.holdReason, "Runtime departure has not been verified");
  release(0);
  await t.waitFor(() => assert.ok(processGone(pids[0]!)));
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(episode.id)?.state, "ended");
  assert.equal(sdkRuntimeClosed(session.id), true);
  assert.equal(openDb().prepare("SELECT 1 FROM sdk_child_lifetimes WHERE session_id=?").get(session.id), undefined);
});

test("a child-record write failure closes the launch gate and reports the original error", async t => {
  const {spawnSdkChild} = await import("../src/server/sdk/spawn-child.ts");
  const {processGone} = await import("../src/server/util/process-birth.ts");
  const cwd = tempDir("refused-sdk-child-");
  const failure = new Error("fixture could not commit child identity");
  let pid = 0;
  assert.throws(() => spawnSdkChild(process.execPath, ["-e", 'require("node:fs").writeFileSync("ran", "yes")'], {cwd}, {
    driverInstance: "write-failure",
    record(childPid) { pid = childPid; throw failure; }
  }), error => error === failure);
  assert.ok(pid > 0);
  // The gated child is a whole Node process that must start before it sees its closed gate and
  // exits; the 1 s default timed out under load. What is asserted is that it never ran.
  await t.waitFor(() => assert.ok(processGone(pid)), {timeout: 10_000});
  assert.equal(existsSync(join(cwd, "ran")), false);
});

test("a same-boot inventory for a retired driver cannot confirm its replacement", async () => {
  const {session, episode, cwd} = enrollSdk("legacy-stale-inventory", false);
  managedDeparture(session.id);
  confirmPreviousDaemonRuntimeClosures(() => "same-boot/100");
  const {runtimeDeparted} = await import("../src/server/managed-episodes.ts");
  const departed = await runtimeDeparted(managedEpisode(episode.id)!, async () => {
    upsertSdkSession({id: session.id, agent: session.agent, agentSessionId: session.agentSessionId, cwd,
      taskId: null, model: null, effort: null, permissionMode: null, status: "starting", turnInProgress: false});
    return {processes: [observedProcess(1, 1), observedProcess(process.pid, 2)], unknownReason: null,
      cwdScopePids: [], completedCollectorPids: []};
  });
  assert.equal(departed, false);
  assert.equal(sdkRuntimeClosed(session.id), false);
});

// A restart can renumber the disk under an episode's grants. Resume still takes them, and still
// refuses another directory at the path, or another disk mounted there. `/dev` is a real mount.
test("an episode resumes over grants recorded before the disk was renumbered, and over nothing else", () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: true });
  const { session, cwd, id } = terminal("renumbered-grant");
  managedDeparture(session.id);
  const episode = managedEpisode(id)!;
  const earlier = ({ path, identity }: DirectoryGrant): DirectoryGrant => {
    const [real, device, inode] = JSON.parse(identity!) as string[];
    return { path, identity: JSON.stringify([real, String(BigInt(device!) + 5n), inode]) };
  };
  const renumbered = { ...episode, grants: episode.grants.map(earlier) };
  assert.doesNotThrow(() => validateEpisodeResume(renumbered));
  assert.notEqual(statSync("/dev").dev, statSync("/").dev, "the fixture needs /dev to be its own filesystem");
  const mounted = earlier({ path: "/dev", identity: directoryIdentity("/dev") });
  assert.throws(() => validateEpisodeResume({ ...renumbered, grants: [...renumbered.grants, mounted] }),
    /original directory grant is unavailable/);
  renameSync(cwd, cwd + "-original");
  mkdirSync(cwd);
  assert.throws(() => validateEpisodeResume(renumbered), /original directory grant is unavailable/);
});
