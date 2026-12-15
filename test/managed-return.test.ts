import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { getTask, managedRemovalPendingAt, openDb, upsertTask } from "../src/server/db.ts";
import type { ManagedCleanupMode } from "../src/server/managed-cleanup-mode.ts";
import { REPORT_ONLY_RETURN_HOLD } from "../src/server/managed-cleanup-mode.ts";
import { FILTER_DRIVER_HOLD, fencedGitRemove, heldCheckoutNextSteps, ManagedReturnCoordinator, originalRegistrationGone, processGroupAlive,
  registrationBirthKnown, registrationIdentity, type ReturnStep } from "../src/server/recovery/return.ts";
import { intentBindsEvidence } from "../src/server/recovery/return-intents.ts";
import { SAFE_GIT_CONFIG } from "../src/server/recovery/git.ts";

/** The production adapter's ordinary-storage hold as Session history shows it for this kind of evidence. */
const ordinaryHold = (kind: "saved" | "clean") => refusedHold(ORDINARY_FILESYSTEM_HOLD, kind);
/** A provider's refusal of write exclusion as the coordinator records it, with the matching next steps. */
const refusedHold = (reason: string, kind: "saved" | "clean" = "clean") =>
  `${reason} ${heldCheckoutNextSteps({ kind: kind === "saved" ? "published" : "empty" })}`;
import { recoveryEvidence, recoveryViews, RecoveryDiffWorker, type HeldRecoveryEvidence } from "../src/server/recovery/worker.ts";
import { NativeWorktreeGit } from "../src/server/worktrees/git.ts";
import { run } from "../src/server/util/exec.ts";
import { WorktreeManager } from "../src/server/worktrees/manager.ts";
import { ORDINARY_FILESYSTEM_HOLD, type AcquireWriteExclusion } from "../src/server/worktrees/write-exclusion.ts";
import { supportsGuardedEpisodeReturn } from "../src/server/worktrees/episode-admission.ts";
import { provisionWorktree, worktreeSlotPath } from "../src/server/dispatcher.ts";
import { locateExecutable } from "../src/server/executables/locator.ts";
import { buildApp } from "../src/server/routes.ts";
import type { Registry } from "../src/server/registry.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { TaskManager } from "../src/server/tasks.ts";
import type { QueueManager } from "../src/server/queue.ts";
import { episodeHistory, ownedCheckoutCurrent, RECENT_CLOSED_EPISODE_LIMIT } from "../src/server/managed-episodes.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { POOLED_SWEEP_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { ignoredSweepMode } from "../src/server/worktrees/native-lease-return.ts";
import { dirtyEverything, endedEpisode, git, isolatedReader, recoveryRepo, snapshot } from "./helpers/recovery-fixture.ts";

// The sweep and legacy paths these tests cover run on native slots only while
// `lease-owned-slot-state` is off. The flag is default-on, so that is an explicit off here;
// lease-owned slots are covered by worktree-lease-owned-slots.test.ts.
beforeEach(() => {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: "lease-owned-slot-state", enabled: false }).ok, true);
});

/**
 * Phase 3 guarded return. The coordinator logic is exercised with a test exclusion adapter that
 * stands in for a provider able to fence writers; that is a test of the coordinator, not proof
 * of any provider capability. The production adapter is tested separately: on ordinary storage
 * it refuses, and the checkout, including a late write through an already open handle, survives.
 */

function isolate() {
  openDb().exec(`DELETE FROM managed_release_receipts; DELETE FROM managed_return_intents; DELETE FROM managed_recovery_restores;
    DELETE FROM managed_recovery_captures; DELETE FROM managed_episode_checkouts`);
}

/** Simulated exclusion for coordinator tests: valid until revoked. */
function testExclusion() {
  let revoked = false;
  const calls: string[] = [];
  const acquire: AcquireWriteExclusion = async target => {
    calls.push(target.path);
    return { ok: true, exclusion: { valid: () => !revoked, release: () => {} } };
  };
  return { acquire, calls, revoke: () => { revoked = true; } };
}

/**
 * Whether this host's temp filesystem reports a trusted directory birth time. Replay tells a
 * replacement registered at the original's path apart from the original only by one, because the
 * filesystem may give the replacement the original's freed inode. Tests whose outcome rests on
 * that proof run only where it exists; the untrusted case has its own deterministic test.
 */
const BIRTH_TIME_UNTRUSTED = (() => {
  const admin = join(tempDir("birth-time-probe-"), "admin");
  mkdirSync(admin);
  writeFileSync(join(admin, "gitdir"), "probe\n");
  return registrationBirthKnown(`${admin}\0${registrationIdentity(admin)}`)
    ? undefined : "this filesystem reports no trusted directory birth time";
})();

/** Run capture so Phase 2 evidence exists for the episode, and return the worker that holds it. */
async function captured(repoRoot: string, checkout: string, episode: { episodeId: string; generation: string }) {
  const reader = isolatedReader({ volume: checkout, generation: episode.generation, repo: repoRoot });
  const worker = new RecoveryDiffWorker({ root: tempDir("return-recovery-root-"), readAccess: reader.access, mode: () => "configured" });
  await worker.tick();
  const view = recoveryViews(episode.episodeId)[0]!;
  assert.ok(view.state === "saved" || view.state === "no-changes", JSON.stringify(view));
  return worker;
}

function coordinator(evidence: RecoveryDiffWorker, options: Partial<ConstructorParameters<typeof ManagedReturnCoordinator>[0]> = {}) {
  const steps: ReturnStep[] = [];
  const c = new ManagedReturnCoordinator({ evidence, occupancy: async () => null, onStep: step => steps.push(step), ...options });
  return { c, steps };
}

function obligation(episodeId: string) {
  return openDb().prepare("SELECT * FROM managed_episode_checkouts WHERE episode_id=?").get(episodeId)!;
}

function intents(episodeId: string) {
  return openDb().prepare("SELECT * FROM managed_return_intents WHERE episode_id=? ORDER BY created_at").all(episodeId);
}

/** Every kind of Git-visible local work, without the ignored file a disposable removal refuses. */
function dirtyRecoverable(checkout: string) {
  dirtyEverything(checkout);
  rmSync(join(checkout, "ignored.log"));
}

const realGit = (await locateExecutable("git"))!.path;

/**
 * The real fenced removal, run through a wrapper at the Git command boundary that records the
 * exact argv Git receives and then execs Git. `forces` says, per Git invocation, whether it got
 * `--force`; a removal that never reached Git records nothing.
 */
function observedRemoval({ refuse, hang, succeed, timeoutMs }: { refuse?: string; hang?: boolean; succeed?: "keep" | "delete-files" | "move"; timeoutMs?: number } = {}) {
  const dir = tempDir("git-boundary-");
  const log = join(dir, "argv.log");
  const wrapper = join(dir, "git");
  const pids = join(dir, "pids");
  // `refuse` stands in for Git declining the removal: same boundary, same exit status, no change.
  // `hang` stands in for a Git that started and never finishes: it and a child it spawned stay
  // alive in the worker's process group, and their pids are recorded for the test to check.
  // `succeed` stands in for a Git that reports success without finishing: exit 0 with the checkout
  // untouched ("keep"), or with its directory deleted and its registration left behind
  // ("delete-files"; the path is the last argument).
  const tail = refuse ? `printf '%s\\n' '${refuse}' >&2\nexit 128\n`
    : succeed === "keep" ? "exit 0\n"
    : succeed === "delete-files" ? `for last in "$@"; do :; done\nrm -rf -- "$last"\nexit 0\n`
    // "move": the checkout is relocated with its registration (argv is [-c ...] -C <repo> worktree remove ... -- <path>).
    : succeed === "move" ? `repo=; prev=; for last in "$@"; do [ "$prev" = -C ] && repo=$last; prev=$last; done\n'${realGit}' -C "$repo" worktree move "$last" "$last-moved" || exit 1\nexit 0\n`
    : hang ? `echo $$ > '${pids}'\nsleep 600 &\necho $! >> '${pids}'\nwait\n`
    : `exec '${realGit}' "$@"\n`;
  writeFileSync(wrapper, `#!/bin/sh\nfor arg in "$@"; do printf '%s\\t' "$arg" >> '${log}'; done\nprintf '\\n' >> '${log}'\n${tail}`, { mode: 0o755 });
  const removeWorktree: typeof fencedGitRemove = (repoRoot, path, force, record, started) =>
    fencedGitRemove(repoRoot, path, force, record, started, wrapper, timeoutMs);
  const calls = () => existsSync(log)
    ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => line.split("\t").slice(0, -1)) : [];
  const workerPids = () => existsSync(pids) ? readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number) : [];
  return { removeWorktree, calls, workerPids, wrapper, get forces() { return calls().map(argv => argv.filter(arg => arg === "--force" || arg === "-f").length > 0); } };
}

const captureCount = (episodeId: string) => Number(openDb().prepare(
  "SELECT COUNT(*) AS n FROM managed_recovery_captures WHERE episode_id=?").get(episodeId)!.n);

const registeredPaths = (repo: string) => git(repo, "worktree", "list", "--porcelain").split("\n")
  .filter(line => line.startsWith("worktree ")).map(line => line.slice(9));

test("production admission stays closed: no provider has a passing write-exclusion probe", () => {
  for (const provider of ["mission", "git", "treehouse"] as const) {
    assert.equal(supportsGuardedEpisodeReturn({ provider, repoRoot: "/r", worktreePath: "/r/w" } as never), false);
  }
});

test("ordinary storage: the production adapter holds a dirty disposable checkout and a late write through an open handle survives", async () => {
  isolate();
  const repo = recoveryRepo("ordinary-git");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  // Opened before return is attempted, as a guest or editor might have left it.
  const handle = openSync(join(repo.checkout, "tracked.txt"), "r+");
  const { c, steps } = coordinator(worker);
  await c.tick();
  writeSync(handle, "late bytes\n", 0);
  closeSync(handle);
  assert.deepEqual(steps, ["exclusion"]);
  const [view] = recoveryViews(episode.episodeId);
  assert.deepEqual([view!.returnState, view!.returnReason], ["held", ordinaryHold("saved")]);
  assert.equal(readFileSync(join(repo.checkout, "tracked.txt"), "utf8"), "late bytes\n");
  assert.ok(registeredPaths(repo.repo).length === 2);
  assert.deepEqual(intents(episode.episodeId), []);
  assert.equal(getTask(episode.taskId)!.worktreePath, repo.checkout);
  // Retry rechecks every guard and holds with the same reason.
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "exclusion"]);
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnState, "held");
});

test("a clean disposable checkout with only an empty proof is removed without force, once, and its branch survives", async () => {
  isolate();
  const repo = recoveryRepo("empty-git");
  const branch = git(repo.checkout, "branch", "--show-current");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  assert.equal(recoveryViews(episode.episodeId)[0]!.state, "no-changes");
  const exclusion = testExclusion();
  const removal = observedRemoval();
  const events: string[][] = [];
  const { c, steps } = coordinator(worker, { exclusion: exclusion.acquire, mode: () => "configured", removeWorktree: removal.removeWorktree,
    storageUnitSink: {touched: (path, reason) => events.push([path, reason])},
  });
  await c.tick();
  assert.deepEqual(events, [[repo.checkout, "removed"]]);
  assert.deepEqual(steps, ["exclusion", "intent", "remove", "settle"]);
  assert.deepEqual(removal.forces, [false], "an empty proof reaches Git without --force");
  assert.deepEqual(removal.calls(), [[...SAFE_GIT_CONFIG, "-C", repo.repo, "worktree", "remove", "--", repo.checkout]]);
  assert.equal(existsSync(repo.checkout), false);
  assert.ok(!registeredPaths(repo.repo).includes(repo.checkout));
  assert.equal(git(repo.repo, "rev-parse", "--verify", `refs/heads/${branch}`).length, 40, "the branch is preserved");
  const row = obligation(episode.episodeId);
  assert.equal(row.return_state, "returned");
  assert.equal(row.released_path, repo.checkout);
  assert.notEqual(row.path, repo.checkout, "the settled obligation gives up the path");
  assert.equal(getTask(episode.taskId)!.worktreePath, null);
  assert.deepEqual(recoveryViews(episode.episodeId).map(v => [v.returnState, v.path]), [["returned", repo.checkout]]);
  await c.tick();
  assert.deepEqual(steps, ["exclusion", "intent", "remove", "settle"], "a settled obligation is never replayed");
});

test("a checkout dirtied after its empty proof is held without force", async () => {
  isolate();
  const repo = recoveryRepo("empty-then-dirty");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  writeFileSync(join(repo.checkout, "late.txt"), "written after the proof\n");
  const removal = observedRemoval();
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, removeWorktree: removal.removeWorktree });
  await c.tick();
  assert.deepEqual(steps, ["exclusion"]);
  assert.deepEqual(removal.forces, [], "Git never runs, with or without --force");
  assert.match(recoveryViews(episode.episodeId)[0]!.returnReason!, /changed after its recovery diff was saved/);
  assert.equal(readFileSync(join(repo.checkout, "late.txt"), "utf8"), "written after the proof\n");
  assert.deepEqual(intents(episode.episodeId), []);
});

test("a dirty disposable checkout with a saved item is removed under exclusion, and its link restores all three states", async () => {
  isolate();
  const repo = recoveryRepo("dirty-git");
  dirtyRecoverable(repo.checkout);
  const before = snapshot(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const removal = observedRemoval();
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
  await c.tick();
  assert.deepEqual(steps, ["exclusion", "intent", "remove", "settle"]);
  assert.deepEqual(removal.forces, [true], "only a saved item, under exclusion, passes --force");
  assert.deepEqual(removal.calls(), [[...SAFE_GIT_CONFIG, "-C", repo.repo, "worktree", "remove", "--force", "--", repo.checkout]]);
  assert.equal(existsSync(repo.checkout), false);
  const view = recoveryViews(episode.episodeId)[0]!;
  assert.deepEqual([view.returnState, view.state], ["returned", "saved"]);
  const destination = join(tempDir("return-restore-"), "restored");
  const restored = await worker.restore(view.itemId!, destination);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  const after = snapshot(destination);
  assert.deepEqual([after.files, after.headTree, after.index, after.status], [before.files, before.headTree, before.index, before.status]);
});

test("an ignored file or an occupant appearing after capture is refused before removal", async () => {
  for (const late of ["ignored", "occupant"] as const) {
    isolate();
    const repo = recoveryRepo(`late-${late}`);
    dirtyRecoverable(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    if (late === "ignored") writeFileSync(join(repo.checkout, "ignored.log"), "never captured\n");
    const before = snapshot(repo.checkout);
    const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire,
      occupancy: async () => late === "occupant" ? "Processes are still using the checkout (PID 1 editor). It is kept in place." : null });
    await c.tick();
    assert.deepEqual(steps, ["exclusion"], late);
    assert.match(recoveryViews(episode.episodeId)[0]!.returnReason!, late === "ignored" ? /ignored files/ : /PID 1 editor/);
    assert.deepEqual(snapshot(repo.checkout), before);
    if (late === "ignored") assert.equal(readFileSync(join(repo.checkout, "ignored.log"), "utf8"), "never captured\n");
    assert.deepEqual(intents(episode.episodeId), []);
  }
});

test("the production occupancy check holds an occupied or unobservable checkout before removal; a known-empty one is removed", { timeout: 120000 }, async () => {
  for (const kind of ["occupied", "unknown", "empty"] as const) {
    isolate();
    const repo = recoveryRepo(`occupancy-${kind}`);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    const before = snapshot(repo.checkout);
    const removal = observedRemoval();
    // A real process whose working directory is the checkout, as an editor's shell would be.
    const occupant = kind === "occupied" ? spawn("sleep", ["600"], { cwd: repo.checkout, stdio: "ignore" }) : null;
    // An observation that cannot complete: the process listing itself fails.
    const failingPs = join(tempDir("failing-ps-"), "ps");
    writeFileSync(failingPs, "#!/bin/sh\necho 'ps: refused by the test' >&2\nexit 1\n", { mode: 0o755 });
    const previousPs = process.env.MISSION_PS_BIN;
    if (kind === "unknown") process.env.MISSION_PS_BIN = failingPs;
    try {
      // No occupancy seam: the coordinator runs the production check.
      const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, removeWorktree: removal.removeWorktree, occupancy: undefined });
      await c.tick();
      const view = recoveryViews(episode.episodeId)[0]!;
      if (kind === "empty") {
        assert.deepEqual(steps, ["exclusion", "intent", "remove", "settle"], "control: a known-empty checkout is removed");
        assert.equal(removal.calls().length, 1);
        assert.equal(existsSync(repo.checkout), false);
        assert.equal(view.returnState, "returned");
        continue;
      }
      assert.deepEqual(steps, ["exclusion"], kind);
      assert.deepEqual(removal.calls(), [], `${kind}: no Git removal command`);
      assert.deepEqual(intents(episode.episodeId), [], kind);
      assert.equal(existsSync(repo.checkout), true);
      assert.deepEqual(snapshot(repo.checkout), before, kind);
      assert.ok(registeredPaths(repo.repo).some(path => path.endsWith("/slot")), `${kind}: the registration is intact`);
      assert.equal(view.returnState, "held");
      if (kind === "occupied") {
        assert.match(view.returnReason!, new RegExp(`^Processes are still using the checkout \\(.*PID ${occupant!.pid}.*\\)\\. It is kept in place\\.$`));
      } else {
        assert.equal(view.returnReason, "Processes using the checkout could not be ruled out. It is kept in place.");
      }
    } finally {
      occupant?.kill("SIGKILL");
      if (previousPs === undefined) delete process.env.MISSION_PS_BIN; else process.env.MISSION_PS_BIN = previousPs;
    }
  }
});

test("report-only performs no removal or settlement; a permitting mode then proceeds", async () => {
  isolate();
  const repo = recoveryRepo("report-only-git");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  let mode: ManagedCleanupMode = "report-only";
  const exclusion = testExclusion();
  const { c, steps } = coordinator(worker, { exclusion: exclusion.acquire, mode: () => mode });
  await c.tick();
  assert.deepEqual(steps, []);
  assert.equal(exclusion.calls.length, 0);
  assert.deepEqual(recoveryViews(episode.episodeId).map(v => [v.returnState, v.returnReason]), [["held", REPORT_ONLY_RETURN_HOLD]]);
  assert.equal(existsSync(repo.checkout), true);
  mode = "configured";
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "intent", "remove", "settle"]);
});

test("a dangling symlink left at the checkout path is not a vacant path: neither the post-removal check nor replay settles", async () => {
  // Right after Git: the removal succeeds, then a dangling symlink appears at the path.
  isolate();
  const repo = recoveryRepo("dangling-after-git");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const dir = tempDir("dangling-git-");
  const wrapper = join(dir, "git");
  writeFileSync(wrapper, `#!/bin/sh\n'${realGit}' "$@" || exit $?\nfor last in "$@"; do :; done\nln -s '${join(dir, "missing-target")}' "$last"\n`, { mode: 0o755 });
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce",
    removeWorktree: (repoRoot, path, force, record, started) => fencedGitRemove(repoRoot, path, force, record, started, wrapper) });
  await c.tick();
  assert.equal(existsSync(repo.checkout), false, "existsSync alone would call the path vacant");
  assert.ok(lstatSync(repo.checkout).isSymbolicLink());
  assert.deepEqual(steps, ["exclusion", "intent", "remove"], "never settled");
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized");
  assert.equal(obligation(episode.episodeId).return_state, null);
  assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnState, "held");

  // On replay: Git removed the checkout before an interruption; a dangling symlink is left at the path.
  isolate();
  const replayRepo = recoveryRepo("dangling-on-replay");
  const replayEpisode = endedEpisode(replayRepo.repo, replayRepo.checkout);
  const replayWorker = await captured(replayRepo.repo, replayRepo.checkout, replayEpisode);
  const first = coordinator(replayWorker, { exclusion: testExclusion().acquire,
    checkpoint: name => { if (name === "git:removed") throw new Error("daemon stopped"); } });
  await first.c.tick();
  assert.equal(existsSync(replayRepo.checkout), false);
  symlinkSync(join(tempDir("dangling-replay-"), "missing-target"), replayRepo.checkout);
  const restarted = coordinator(replayWorker, { exclusion: testExclusion().acquire, mode: () => "enforce" });
  await restarted.c.tick();
  await restarted.c.retry(replayEpisode.episodeId);
  assert.ok(lstatSync(replayRepo.checkout).isSymbolicLink(), "the entry is kept");
  assert.ok(!restarted.steps.includes("settle"), "never settled");
  assert.equal(intents(replayEpisode.episodeId)[0]!.state, "authorized");
  assert.equal(managedRemovalPendingAt(replayRepo.checkout), true, "the path stays reserved");
  assert.equal(recoveryViews(replayEpisode.episodeId)[0]!.returnState, "held");
});

test("an interrupted removal settles once after restart, never removes again, and leaves a replacement untouched", { skip: BIRTH_TIME_UNTRUSTED }, async () => {
  for (const after of ["absent", "replacement", "unidentified"] as const) {
    isolate();
    const repo = recoveryRepo(`interrupted-${after}`);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    const first = coordinator(worker, { exclusion: testExclusion().acquire,
      checkpoint: name => { if (name === "git:removed") throw new Error("daemon stopped"); } });
    await first.c.tick();
    assert.deepEqual(first.steps, ["exclusion", "intent", "remove"]);
    assert.equal(existsSync(repo.checkout), false, after);
    assert.equal(managedRemovalPendingAt(repo.checkout), true, "same-path allocation stays blocked");
    if (after === "replacement") git(repo.repo, "worktree", "add", "-q", "--detach", repo.checkout, "main");
    if (after === "unidentified") { mkdirSync(repo.checkout); writeFileSync(join(repo.checkout, "sentinel"), "operator bytes"); }
    const replacement = after === "replacement" ? snapshot(repo.checkout) : null;

    // Restart in report-only: diagnostics only.
    let mode: ManagedCleanupMode = "report-only";
    const restarted = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => mode });
    await restarted.c.tick();
    assert.deepEqual(restarted.steps, [], after);
    assert.equal(intents(episode.episodeId)[0]!.state, "authorized");
    assert.equal(managedRemovalPendingAt(repo.checkout), true);

    mode = "configured";
    await restarted.c.retry(episode.episodeId);
    await restarted.c.retry(episode.episodeId);
    if (after === "unidentified") {
      assert.deepEqual(restarted.steps, [], "unidentified files are never removed");
      assert.equal(readFileSync(join(repo.checkout, "sentinel"), "utf8"), "operator bytes");
      assert.match(recoveryViews(episode.episodeId)[0]!.returnReason!, /files remain at its path/);
      assert.equal(managedRemovalPendingAt(repo.checkout), true);
      continue;
    }
    assert.deepEqual(restarted.steps, ["settle"], `${after}: one settlement, zero second removals`);
    assert.equal(obligation(episode.episodeId).return_state, "returned");
    assert.equal(managedRemovalPendingAt(repo.checkout), false);
    if (replacement) {
      assert.deepEqual(snapshot(repo.checkout), replacement, "the replacement is untouched");
      assert.ok(registeredPaths(repo.repo).some(path => path.endsWith("/slot")));
    }
  }
});

test("replay holds when a replacement is registered at the path while the original registration survives elsewhere", async () => {
  isolate();
  const repo = recoveryRepo("replacement-original-survives");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const first = coordinator(worker, { exclusion: testExclusion().acquire,
    checkpoint: name => { if (name === "git:authorized") throw new Error("daemon stopped"); } });
  await first.c.tick();
  assert.deepEqual(first.steps, ["exclusion", "intent"]);
  const intent = intents(episode.episodeId)[0]!;
  const admin = String(intent.registration).split("\0")[0]!;

  // The original moves away with its administrative registration intact; a different worktree is
  // then registered at the recorded path.
  const moved = join(repo.root, "moved-original");
  git(repo.repo, "worktree", "move", repo.checkout, moved);
  git(repo.repo, "worktree", "add", "-q", "--detach", repo.checkout, "main");
  assert.equal(existsSync(admin), true, "the original administrative registration survives");
  assert.equal(git(moved, "rev-parse", "--absolute-git-dir"), admin, "the moved original still uses it");
  assert.notEqual(git(repo.checkout, "rev-parse", "--absolute-git-dir"), admin, "the replacement has its own registration");
  writeFileSync(join(repo.checkout, "replacement-work.txt"), "the replacement's own work\n");
  const original = snapshot(moved);
  const replacement = snapshot(repo.checkout);
  const registered = registeredPaths(repo.repo);

  const removal = observedRemoval();
  const restarted = coordinator(worker, { exclusion: testExclusion().acquire, removeWorktree: removal.removeWorktree });
  await restarted.c.tick();
  await restarted.c.retry(episode.episodeId);
  assert.deepEqual(restarted.steps, [], "no exclusion, removal or settlement");
  assert.deepEqual(removal.calls(), [], "no Git removal");
  assert.deepEqual(snapshot(moved), original, "the original checkout is intact");
  assert.deepEqual(snapshot(repo.checkout), replacement, "the replacement is intact");
  assert.deepEqual(registeredPaths(repo.repo), registered, "both registrations survive");
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized", "the intent stays pending");
  assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
  assert.equal(obligation(episode.episodeId).return_state, null);
  const view = recoveryViews(episode.episodeId)[0]!;
  assert.equal(view.returnState, "held");
  assert.equal(view.returnReason, "A different checkout now occupies this path and cannot be told apart from the original. It is kept.");
});

test("replay holds when Git cannot list the worktree registrations, then proceeds once they can be read", { skip: BIRTH_TIME_UNTRUSTED }, async () => {
  // "removed": the worker ran Git and exited, so the path is absent and a replay that skipped the
  // listing would settle. "authorized": the worker never ran, so such a replay would remove.
  for (const stop of ["removed", "authorized"] as const) {
    isolate();
    const repo = recoveryRepo(`unreadable-registrations-${stop}`);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    const first = coordinator(worker, { exclusion: testExclusion().acquire,
      checkpoint: name => { if (name === `git:${stop}`) throw new Error("daemon stopped"); } });
    await first.c.tick();
    assert.deepEqual(first.steps, stop === "removed" ? ["exclusion", "intent", "remove"] : ["exclusion", "intent"], stop);
    const intent = intents(episode.episodeId)[0]!;
    assert.equal(intent.state, "authorized");
    if (intent.worker_pid) assert.equal(processGroupAlive(Number(intent.worker_pid)), false, `${stop}: the worker has exited`);
    assert.equal(existsSync(repo.checkout), stop === "authorized", stop);
    const before = stop === "authorized" ? snapshot(repo.checkout) : null;

    // The repository's Git directory is unreadable to Git: `git worktree list` fails.
    const gitDir = join(repo.repo, ".git");
    const aside = join(repo.root, "git-dir-aside");
    renameSync(gitDir, aside);
    try {
      assert.throws(() => git(repo.repo, "worktree", "list", "--porcelain"), `${stop}: the listing fails`);
      const removal = observedRemoval();
      const restarted = coordinator(worker, { exclusion: testExclusion().acquire, removeWorktree: removal.removeWorktree });
      await restarted.c.tick();
      await restarted.c.retry(episode.episodeId);
      assert.deepEqual(restarted.steps, [], `${stop}: no exclusion, removal or settlement`);
      assert.deepEqual(removal.calls(), [], `${stop}: no Git removal command`);
      assert.equal(intents(episode.episodeId).length, 1);
      assert.equal(intents(episode.episodeId)[0]!.state, "authorized", `${stop}: the intent stays pending`);
      assert.equal(obligation(episode.episodeId).return_state, null, `${stop}: the obligation stays pending`);
      assert.equal(managedRemovalPendingAt(repo.checkout), true, `${stop}: the path stays reserved`);
      assert.equal(existsSync(repo.checkout), stop === "authorized", stop);
      const view = recoveryViews(episode.episodeId)[0]!;
      assert.equal(view.returnState, "held");
      assert.equal(view.returnReason, "The repository's worktree registrations could not be read. The removal stays pending.");
    } finally {
      if (existsSync(aside)) renameSync(aside, gitDir);
    }
    // Compared once Git can read the repository again: the held checkout kept every byte.
    if (before) assert.deepEqual(snapshot(repo.checkout), before, `${stop}: the checkout is untouched`);

    // Control: once the registrations can be read, the same intent proceeds exactly once.
    const removal = observedRemoval();
    const recovered = coordinator(worker, { exclusion: testExclusion().acquire, removeWorktree: removal.removeWorktree });
    await recovered.c.retry(episode.episodeId);
    assert.deepEqual(recovered.steps, stop === "removed" ? ["settle"] : ["exclusion", "remove", "settle"], stop);
    assert.equal(removal.calls().length, stop === "removed" ? 0 : 1, stop);
    assert.equal(obligation(episode.episodeId).return_state, "returned");
    assert.equal(managedRemovalPendingAt(repo.checkout), false);
    assert.equal(existsSync(repo.checkout), false);
  }
});

test("replay holds when the original checkout was moved away and its former path is vacant", async () => {
  isolate();
  const repo = recoveryRepo("moved-path-vacant");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const first = coordinator(worker, { exclusion: testExclusion().acquire,
    checkpoint: name => { if (name === "git:authorized") throw new Error("daemon stopped"); } });
  await first.c.tick();
  assert.deepEqual(first.steps, ["exclusion", "intent"]);
  const admin = String(intents(episode.episodeId)[0]!.registration).split("\0")[0]!;

  // The original moves away with its administrative registration intact; nothing takes its place.
  const moved = join(repo.root, "moved-original");
  git(repo.repo, "worktree", "move", repo.checkout, moved);
  assert.equal(existsSync(repo.checkout), false, "the former path is vacant");
  assert.equal(git(moved, "rev-parse", "--absolute-git-dir"), admin, "the moved original keeps its registration");
  writeFileSync(join(moved, "work-after-move.txt"), "work in the moved original\n");
  const original = snapshot(moved);
  const registered = registeredPaths(repo.repo);

  const removal = observedRemoval();
  const restarted = coordinator(worker, { exclusion: testExclusion().acquire, removeWorktree: removal.removeWorktree });
  await restarted.c.tick();
  await restarted.c.retry(episode.episodeId);
  assert.deepEqual(restarted.steps, [], "no exclusion, removal or settlement");
  assert.deepEqual(removal.calls(), [], "no Git removal");
  assert.deepEqual(snapshot(moved), original, "the moved original keeps every byte");
  assert.deepEqual(registeredPaths(repo.repo), registered, "its registration survives");
  assert.equal(existsSync(repo.checkout), false);
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized", "the intent stays pending");
  assert.equal(obligation(episode.episodeId).return_state, null, "the obligation stays pending");
  assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
  const view = recoveryViews(episode.episodeId)[0]!;
  assert.equal(view.returnState, "held");
  assert.equal(view.returnReason, "The checkout was moved away from its recorded path and Git still registers it elsewhere. It is kept, and the removal stays pending.");
});

test("a successful removal whose registrations cannot be read right after it holds, then settles once without a second removal", async () => {
  isolate();
  const repo = recoveryRepo("post-removal-unreadable");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const gitDir = join(repo.repo, ".git");
  const aside = join(repo.root, "git-dir-aside");
  const removal = observedRemoval();
  // Git removes the checkout and exits zero; before the coordinator's confirming listing, the
  // repository's Git directory becomes unreadable to Git.
  const first = coordinator(worker, { exclusion: testExclusion().acquire, removeWorktree: removal.removeWorktree,
    checkpoint: name => { if (name === "git:removed") renameSync(gitDir, aside); } });
  try {
    await first.c.tick();
    assert.deepEqual(first.steps, ["exclusion", "intent", "remove"], "Git ran and nothing settled");
    assert.equal(removal.calls().length, 1);
    assert.equal(existsSync(repo.checkout), false, "Git removed the directory");
    assert.equal(intents(episode.episodeId)[0]!.state, "authorized", "the intent stays pending");
    assert.equal(obligation(episode.episodeId).return_state, null, "the obligation stays pending");
    assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
    const view = recoveryViews(episode.episodeId)[0]!;
    assert.equal(view.returnState, "held");
    assert.equal(view.returnReason, "Git reported removal, but the repository's worktree registrations could not be read to confirm it. The removal stays pending.");
  } finally {
    if (existsSync(aside)) renameSync(aside, gitDir);
  }

  // Once the registrations can be read again, the retry confirms the removal and settles once.
  await first.c.retry(episode.episodeId);
  await first.c.retry(episode.episodeId);
  assert.deepEqual(first.steps, ["exclusion", "intent", "remove", "settle"], "one settlement, no second removal");
  assert.equal(removal.calls().length, 1, "Git ran once in total");
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(obligation(episode.episodeId).return_state, "returned");
  assert.equal(managedRemovalPendingAt(repo.checkout), false);
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnState, "returned");
});

test("Retry during an active attempt waits for it, then reaches the provider again for the selected episode only", async () => {
  isolate();
  const a = recoveryRepo("retry-active-a");
  const b = recoveryRepo("retry-active-b");
  const episodeA = endedEpisode(a.repo, a.checkout);
  const episodeB = endedEpisode(b.repo, b.checkout);
  const workerA = await captured(a.repo, a.checkout, episodeA);
  await captured(b.repo, b.checkout, episodeB);
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve; });
  const calls: { path: string; at: string }[] = [];
  let retryResolved = false;
  const acquire: AcquireWriteExclusion = async target => {
    const attempt = calls.filter(call => call.path === target.path).length + 1;
    calls.push({ path: target.path, at: retryResolved ? "after-retry" : "before-retry-resolved" });
    if (target.path === a.checkout && attempt === 1) {
      await firstHeld;
      return { ok: false, reason: "The provider refused the scheduled attempt." };
    }
    return { ok: false, reason: target.path === a.checkout ? "The provider refused the operator's retry." : "The unrelated provider refused." };
  };
  const { c } = coordinator(workerA, { exclusion: acquire, mode: () => "enforce" });
  const scheduled = c.tick();
  await until(() => calls.some(call => call.path === a.checkout), "the scheduled attempt to reach the provider");
  // The operator clicks Retry while the scheduled attempt is still waiting on its provider.
  const retried = c.retry(episodeA.episodeId).then(() => { retryResolved = true; });
  await new Promise(resolve => setTimeout(resolve, 50));
  releaseFirst();
  await scheduled;
  await retried;
  const forA = calls.filter(call => call.path === a.checkout);
  assert.equal(forA.length, 2, "Retry reached the provider again after the scheduled attempt recorded its hold");
  assert.ok(forA.every(call => call.at === "before-retry-resolved"), "Retry resolved only after its own attempt");
  assert.equal(recoveryViews(episodeA.episodeId)[0]!.returnReason, refusedHold("The provider refused the operator's retry."));
  assert.equal(calls.filter(call => call.path === b.checkout).length, 1, "Retry attempted only the selected episode");
  assert.equal(recoveryViews(episodeB.episodeId)[0]!.returnReason, refusedHold("The unrelated provider refused."));

  // An unrelated checkout whose provider never answers cannot hold the selected episode's Retry.
  const hang: AcquireWriteExclusion = async target => target.path === b.checkout ? new Promise(() => {})
    : { ok: false, reason: "The provider refused the second retry." };
  const scoped = coordinator(workerA, { exclusion: hang, mode: () => "enforce" });
  const outcome = await Promise.race([scoped.c.retry(episodeA.episodeId).then(() => "resolved"),
    new Promise(resolve => setTimeout(() => resolve("stuck"), 5000))]);
  assert.equal(outcome, "resolved");
  assert.equal(recoveryViews(episodeA.episodeId)[0]!.returnReason, refusedHold("The provider refused the second retry."));
});

test("Git removal that relocates the checkout is held by the same proof rule right after Git exits and on replay", async () => {
  isolate();
  const repo = recoveryRepo("moved-during-removal");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const removal = observedRemoval({ succeed: "move" });
  const moved = `${repo.checkout}-moved`;
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
  await c.tick();
  const reason = "The checkout was moved away from its recorded path and Git still registers it elsewhere. It is kept, and the removal stays pending.";
  assert.deepEqual(steps, ["exclusion", "intent", "remove"], "nothing settled right after Git exited");
  assert.equal(existsSync(repo.checkout), false, "the recorded path is vacant");
  assert.equal(existsSync(moved), true, "the checkout survives where it was moved");
  assert.ok(registeredPaths(repo.repo).some(path => path.endsWith("/slot-moved")), "and Git still registers it");
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnReason, reason);
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized");
  assert.equal(managedRemovalPendingAt(repo.checkout), true);
  // Replay applies the identical rule.
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnReason, reason);
  assert.equal(obligation(episode.episodeId).return_state, null);
  assert.equal(removal.calls().length, 1);
});

test("settlement keeps a replacement checkout's task binding at the same path", { skip: BIRTH_TIME_UNTRUSTED }, async () => {
  isolate();
  const repo = recoveryRepo("replacement-binding");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const first = coordinator(worker, { exclusion: testExclusion().acquire,
    checkpoint: name => { if (name === "git:removed") throw new Error("daemon stopped"); } });
  await first.c.tick();
  assert.equal(existsSync(repo.checkout), false);
  // A later dispatch provisions a replacement at the same path and the task now binds it: same
  // repository and path, a different generation.
  git(repo.repo, "worktree", "add", "-q", "--detach", repo.checkout, "main");
  const task = getTask(episode.taskId)!;
  upsertTask({ ...task, dispatchedAt: (task.dispatchedAt ?? 0) + 1 });
  const replacement = snapshot(repo.checkout);

  const restarted = coordinator(worker, { exclusion: testExclusion().acquire });
  await restarted.c.retry(episode.episodeId);
  assert.deepEqual(restarted.steps, ["settle"], "the old obligation settles once");
  assert.equal(obligation(episode.episodeId).return_state, "returned");
  assert.equal(getTask(episode.taskId)!.worktreePath, repo.checkout, "the replacement keeps its task binding");
  assert.deepEqual(snapshot(repo.checkout), replacement, "the replacement is untouched");
});

test("a paused removal worker blocks replay, settlement and same-path allocation until its process group exits", { skip: BIRTH_TIME_UNTRUSTED }, async () => {
  isolate();
  const repo = recoveryRepo("paused-worker");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  // The worker's group is recorded and waiting for `go`; the daemon "stops" before sending it.
  const first = coordinator(worker, { exclusion: testExclusion().acquire,
    checkpoint: name => { if (name === "git:started") throw new Error("daemon stopped"); } });
  await first.c.tick();
  const pid = Number(intents(episode.episodeId)[0]!.worker_pid);
  assert.ok(pid > 0 && processGroupAlive(pid));
  try {
    const removal = observedRemoval();
    const restarted = coordinator(worker, { exclusion: testExclusion().acquire, removeWorktree: removal.removeWorktree });
    await restarted.c.tick();
    assert.deepEqual(restarted.steps, []);
    assert.deepEqual(removal.forces, []);
    assert.match(recoveryViews(episode.episodeId)[0]!.returnReason!, /earlier removal worker may still be running/);
    assert.equal(managedRemovalPendingAt(repo.checkout), true);
    assert.equal(existsSync(repo.checkout), true);
    // The prior worker dies without ever starting Git.
    process.kill(-pid, "SIGKILL");
    while (processGroupAlive(pid)) await new Promise(resolve => setTimeout(resolve, 20));
    await restarted.c.retry(episode.episodeId);
    assert.deepEqual(restarted.steps, ["exclusion", "remove", "settle"], "resumes the same intent");
    assert.deepEqual(removal.forces, [true], "the unchanged saved-item checkout resumes under its original evidence");
    assert.equal(intents(episode.episodeId).length, 1);
    assert.equal(existsSync(repo.checkout), false);
  } finally {
    // A failed assertion must not leave the paused worker blocked on its gate past the test.
    try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
    const deadline = Date.now() + 5000;
    while (processGroupAlive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  }
});

test("a failed write of the worker's process group closes the Git start gate: the worker exits on its own and Git never starts", async () => {
  isolate();
  const repo = recoveryRepo("worker-record-failure");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const before = snapshot(repo.checkout);
  const registered = registeredPaths(repo.repo);
  // The intent is authorized and the gate shell has spawned; the durable record of its process
  // group then fails while the daemon stays alive.
  openDb().exec(`CREATE TRIGGER fail_worker_record BEFORE UPDATE OF worker_pid ON managed_return_intents
    BEGIN SELECT RAISE(ABORT, 'injected worker record failure'); END;`);
  const removal = observedRemoval();
  let gate = 0;
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire,
    removeWorktree: (repoRoot, path, force, record, started) =>
      removal.removeWorktree(repoRoot, path, force, pid => { gate = pid; return record(pid); }, started) });
  try {
    await c.tick();
    assert.ok(gate > 0, "the gate shell spawned");
    assert.equal(processGroupAlive(gate), false, "the waiting worker exited without external intervention");
    assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
    assert.deepEqual(removal.calls(), [], "Git never started");
    assert.equal(existsSync(repo.checkout), true);
    assert.deepEqual(snapshot(repo.checkout), before, "every byte is kept");
    assert.deepEqual(registeredPaths(repo.repo), registered, "the registration is unchanged");
    const intent = intents(episode.episodeId)[0]!;
    assert.equal(intents(episode.episodeId).length, 1);
    assert.equal(intent.state, "authorized", "the intent stays pending");
    assert.equal(intent.worker_pid, null, "no worker was recorded");
    assert.equal(obligation(episode.episodeId).return_state, null);
    assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
    const view = recoveryViews(episode.episodeId)[0]!;
    assert.equal(view.returnState, "held");
    assert.equal(view.returnReason, "Checkout return failed unexpectedly: injected worker record failure");
  } finally {
    if (gate > 0 && processGroupAlive(gate)) process.kill(-gate, "SIGKILL");
    openDb().exec("DROP TRIGGER IF EXISTS fail_worker_record");
  }

  // Control: once the record can be written, the same intent resumes under its original evidence.
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "intent", "remove", "exclusion", "remove", "settle"]);
  assert.deepEqual(removal.forces, [true], "Git ran once, for the saved item");
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(obligation(episode.episodeId).return_state, "returned");
  assert.equal(existsSync(repo.checkout), false);
});

for (const [at, recorded] of [["git:authorized", false], ["git:started", true]] as const) {
test(`recovery evidence that expires at ${at} stops the worker at the Git start gate`, async () => {
  isolate();
  const repo = recoveryRepo(`expiry-at-${at.replace(":", "-")}`);
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const saved = recoveryViews(episode.episodeId)[0]!;
  assert.equal(saved.state, "saved");
  const expiresAt = saved.expiresAt!;
  const before = snapshot(repo.checkout);
  let clock = Date.now();
  assert.ok(clock < expiresAt);
  const base = testExclusion();
  let held: { valid(): boolean } | null = null;
  const acquire: AcquireWriteExclusion = async target => {
    const acquired = await base.acquire(target);
    if (acquired.ok) held = acquired.exclusion;
    return acquired;
  };
  const removal = observedRemoval();
  const gate: { exclusionValid: boolean; authorized: boolean }[] = [];
  const removeWorktree: typeof fencedGitRemove = (repoRoot, path, force, record, started) =>
    removal.removeWorktree(repoRoot, path, force, pid => {
      const authorized = record(pid);
      gate.push({ exclusionValid: held!.valid(), authorized });
      return authorized;
    }, started);
  const { c, steps } = coordinator(worker, { exclusion: acquire, mode: () => "enforce", now: () => clock, removeWorktree,
    // The saved item reaches its expiry after the intent is written, or after the worker's group is
    // recorded but before the gate opens: either way Git must not start on expired evidence.
    checkpoint: name => { if (name === at) clock = expiresAt; } });
  await c.tick();
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.deepEqual(gate, [{ exclusionValid: true, authorized: recorded }], "exclusion stayed valid; expiry alone closed the gate");
  assert.deepEqual(removal.calls(), [], "Git never started");
  assert.deepEqual(snapshot(repo.checkout), before, "the checkout's contents are unchanged");
  assert.ok(registeredPaths(repo.repo).some(path => path.endsWith("/slot")), "the registration is intact");
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized");
  assert.equal(obligation(episode.episodeId).return_state, null, "the obligation stays pending");
  const view = recoveryViews(episode.episodeId, clock)[0]!;
  assert.equal(view.returnState, "held");
  assert.equal(view.returnReason, "Git kept the checkout: the removal was not authorized to start");
});
}

test("a checkout ownership change after authorization closes the Git start gate while evidence and exclusion stay valid", async () => {
  isolate();
  const repo = recoveryRepo("ownership-at-gate");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const before = snapshot(repo.checkout);
  const registered = registeredPaths(repo.repo);
  const base = testExclusion();
  let held: { valid(): boolean } | null = null;
  const acquire: AcquireWriteExclusion = async target => {
    const acquired = await base.acquire(target);
    if (acquired.ok) held = acquired.exclusion;
    return acquired;
  };
  const removal = observedRemoval();
  const gate: { exclusionValid: boolean; evidenceValid: boolean; authorized: boolean }[] = [];
  const removeWorktree: typeof fencedGitRemove = (repoRoot, path, force, record, started) =>
    removal.removeWorktree(repoRoot, path, force, pid => {
      const authorized = record(pid);
      const evidence = recoveryEvidence(episode.episodeId, repo.repo, episode.generation, Date.now());
      gate.push({ exclusionValid: held!.valid(), evidenceValid: !!evidence && evidence.kind === "published", authorized });
      return authorized;
    }, started);
  const original = getTask(episode.taskId)!;
  const elsewhere = join(repo.root, "rebound-elsewhere");
  let rebound = false;
  const { c, steps } = coordinator(worker, { exclusion: acquire, mode: () => "enforce", removeWorktree,
    // The intent is written; then the durable task binding moves to another checkout path.
    checkpoint: name => {
      if (name !== "git:authorized" || rebound) return;
      rebound = true;
      upsertTask({ ...getTask(episode.taskId)!, worktreePath: elsewhere });
    } });
  await c.tick();
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.deepEqual(gate, [{ exclusionValid: true, evidenceValid: true, authorized: false }],
    "exclusion and recovery evidence stayed valid; the ownership change alone closed the gate");
  assert.deepEqual(removal.calls(), [], "Git received no removal command");
  assert.equal(existsSync(repo.checkout), true);
  assert.deepEqual(snapshot(repo.checkout), before, "the checkout's contents are unchanged");
  assert.deepEqual(registeredPaths(repo.repo), registered, "the registration is intact");
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized", "the intent stays pending");
  assert.equal(obligation(episode.episodeId).return_state, null, "the obligation stays pending");
  assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
  const view = recoveryViews(episode.episodeId)[0]!;
  assert.equal(view.returnState, "held");
  assert.equal(view.returnReason, "Git kept the checkout: the removal was not authorized to start");

  // Control: with the original binding restored, the same intent resumes and settles once.
  upsertTask({ ...getTask(episode.taskId)!, worktreePath: original.worktreePath });
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "intent", "remove", "exclusion", "remove", "settle"]);
  assert.deepEqual(gate.map(g => g.authorized), [false, true]);
  assert.deepEqual(removal.forces, [true], "Git ran once, for the saved item");
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(obligation(episode.episodeId).return_state, "returned");
});

test("a switch to report-only after authorization closes the Git start gate while ownership, evidence and exclusion stay valid", async () => {
  isolate();
  const repo = recoveryRepo("report-only-at-gate");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const before = snapshot(repo.checkout);
  const registered = registeredPaths(repo.repo);
  const base = testExclusion();
  let held: { valid(): boolean } | null = null;
  const acquire: AcquireWriteExclusion = async target => {
    const acquired = await base.acquire(target);
    if (acquired.ok) held = acquired.exclusion;
    return acquired;
  };
  const removal = observedRemoval();
  const gate: { exclusionValid: boolean; evidenceValid: boolean; owned: boolean; authorized: boolean }[] = [];
  const removeWorktree: typeof fencedGitRemove = (repoRoot, path, force, record, started) =>
    removal.removeWorktree(repoRoot, path, force, pid => {
      const authorized = record(pid);
      const evidence = recoveryEvidence(episode.episodeId, repo.repo, episode.generation, Date.now());
      gate.push({ exclusionValid: held!.valid(), evidenceValid: !!evidence && evidence.kind === "published",
        owned: ownedCheckoutCurrent(episode.episodeId, repo.repo, repo.checkout, episode.generation), authorized });
      return authorized;
    }, started);
  let mode: ManagedCleanupMode = "enforce";
  let switched = false;
  const { c, steps } = coordinator(worker, { exclusion: acquire, mode: () => mode, removeWorktree,
    // The intent is written under enforce; the operator switches to report-only before Git may start.
    checkpoint: name => { if (name === "git:authorized" && !switched) { switched = true; mode = "report-only"; } } });
  await c.tick();
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.deepEqual(gate, [{ exclusionValid: true, evidenceValid: true, owned: true, authorized: false }],
    "ownership, recovery evidence and exclusion stayed valid; the mode change alone closed the gate");
  assert.deepEqual(removal.calls(), [], "Git received no removal command");
  assert.equal(existsSync(repo.checkout), true);
  assert.deepEqual(snapshot(repo.checkout), before, "the checkout's contents are unchanged");
  assert.deepEqual(registeredPaths(repo.repo), registered, "the registration is intact");
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized", "the intent stays pending");
  assert.equal(obligation(episode.episodeId).return_state, null, "the obligation stays pending");
  assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
  const view = recoveryViews(episode.episodeId)[0]!;
  assert.equal(view.returnState, "held");
  assert.equal(view.returnReason, "Git kept the checkout: the removal was not authorized to start");

  // Still report-only: a retry holds before any exclusion or removal.
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnReason, REPORT_ONLY_RETURN_HOLD);
  assert.deepEqual(removal.calls(), []);

  // Control: a permitting mode resumes the same intent and settles once.
  mode = "enforce";
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "intent", "remove", "exclusion", "remove", "settle"]);
  assert.deepEqual(gate.map(g => g.authorized), [false, true]);
  assert.deepEqual(removal.forces, [true], "Git ran once, for the saved item");
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(obligation(episode.episodeId).return_state, "returned");
});

test("a superseded return intent cannot start Git, while ownership, evidence, mode and exclusion stay valid", async () => {
  isolate();
  const repo = recoveryRepo("superseded-at-gate");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const before = snapshot(repo.checkout);
  const registered = registeredPaths(repo.repo);
  const base = testExclusion();
  let held: { valid(): boolean } | null = null;
  const acquire: AcquireWriteExclusion = async target => {
    const acquired = await base.acquire(target);
    if (acquired.ok) held = acquired.exclusion;
    return acquired;
  };
  const removal = observedRemoval();
  const gate: { exclusionValid: boolean; evidenceValid: boolean; owned: boolean; authorized: boolean }[] = [];
  const removeWorktree: typeof fencedGitRemove = (repoRoot, path, force, record, started) =>
    removal.removeWorktree(repoRoot, path, force, pid => {
      const authorized = record(pid);
      const evidence = recoveryEvidence(episode.episodeId, repo.repo, episode.generation, Date.now());
      gate.push({ exclusionValid: held!.valid(), evidenceValid: !!evidence && evidence.kind === "published",
        owned: ownedCheckoutCurrent(episode.episodeId, repo.repo, repo.checkout, episode.generation), authorized });
      return authorized;
    }, started);
  let superseded = false;
  const { c, steps } = coordinator(worker, { exclusion: acquire, mode: () => "enforce", removeWorktree,
    // The intent is written; another daemon incarnation then takes it over before Git may start.
    checkpoint: (name, id) => {
      if (name !== "git:authorized" || superseded) return;
      superseded = true;
      openDb().prepare("UPDATE managed_return_intents SET writer='another-daemon' WHERE id=?").run(id);
    } });
  await c.tick();
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.deepEqual(gate, [{ exclusionValid: true, evidenceValid: true, owned: true, authorized: false }],
    "ownership, recovery evidence, mode and exclusion stayed valid; the superseded intent alone closed the gate");
  assert.deepEqual(removal.calls(), [], "Git received no removal command");
  assert.equal(existsSync(repo.checkout), true);
  assert.deepEqual(snapshot(repo.checkout), before, "the checkout's contents are unchanged");
  assert.deepEqual(registeredPaths(repo.repo), registered, "the registration is intact");
  const intent = intents(episode.episodeId)[0]!;
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(intent.state, "authorized", "the intent stays pending");
  assert.equal(intent.writer, "another-daemon", "the superseding writer keeps it");
  assert.equal(intent.worker_pid, null, "this attempt recorded no worker under another writer's intent");
  assert.equal(obligation(episode.episodeId).return_state, null, "the obligation stays pending");
  assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
  const view = recoveryViews(episode.episodeId)[0]!;
  assert.equal(view.returnState, "held");
  assert.equal(view.returnReason, "Git kept the checkout: the removal was not authorized to start");

  // Control: a later replay adopts the same intent as its writer, resumes it and settles once.
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "intent", "remove", "exclusion", "remove", "settle"]);
  assert.deepEqual(gate.map(g => g.authorized), [false, true]);
  assert.deepEqual(removal.forces, [true], "Git ran once, for the saved item");
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(obligation(episode.episodeId).return_state, "returned");
});

test("report-only taking effect after Git removed the checkout holds settlement; a permitting mode settles once with no second removal", async () => {
  isolate();
  const repo = recoveryRepo("report-only-after-removal");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  let mode: ManagedCleanupMode = "enforce";
  const removal = observedRemoval();
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => mode, removeWorktree: removal.removeWorktree,
    // Git has removed the checkout and exited; the operator switches to report-only before settlement.
    checkpoint: name => { if (name === "git:removed") mode = "report-only"; } });
  await c.tick();
  assert.deepEqual(steps, ["exclusion", "intent", "remove"], "nothing settled");
  assert.equal(removal.calls().length, 1, "Git ran once");
  assert.equal(existsSync(repo.checkout), false, "Git removed the checkout");
  assert.ok(!registeredPaths(repo.repo).some(path => path.endsWith("/slot")), "and its registration");
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized", "the intent stays pending");
  assert.equal(obligation(episode.episodeId).return_state, null, "the obligation stays pending");
  assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
  assert.equal(getTask(episode.taskId)!.worktreePath, repo.checkout, "the task keeps its checkout reference");
  const view = recoveryViews(episode.episodeId)[0]!;
  assert.equal(view.returnState, "held");
  assert.equal(view.returnReason, REPORT_ONLY_RETURN_HOLD);

  // Still report-only: a retry changes nothing.
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized");

  mode = "enforce";
  await c.retry(episode.episodeId);
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "intent", "remove", "settle"], "one settlement");
  assert.equal(removal.calls().length, 1, "no second Git removal");
  assert.equal(intents(episode.episodeId).length, 1);
  assert.equal(obligation(episode.episodeId).return_state, "returned");
  assert.equal(managedRemovalPendingAt(repo.checkout), false);
  assert.equal(getTask(episode.taskId)!.worktreePath, null, "the task's checkout reference is released");
});

test("a removal worker whose daemon dies before sending go exits on its own without starting Git", { timeout: 60000 }, async () => {
  const repo = recoveryRepo("daemon-dies-at-gate");
  const before = snapshot(repo.checkout);
  const removal = observedRemoval();
  const dir = tempDir("gate-daemon-");
  const report = join(dir, "report.json");
  const script = join(dir, "daemon.mts");
  // A stand-in daemon: the production fenced removal records the worker's group, then the daemon is
  // SIGKILLed before it can send `go`, so the gate's stdin reaches end of input with no handoff.
  writeFileSync(script, `
import { writeFileSync } from "node:fs";
import { fencedGitRemove } from ${JSON.stringify(join(process.cwd(), "src/server/recovery/return.ts"))};
let pgid = 0;
await fencedGitRemove(${JSON.stringify(repo.repo)}, ${JSON.stringify(repo.checkout)}, false, pid => {
  pgid = pid;
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pgid: pid, aliveAtRecord: alive }));
  return true;
}, async () => { process.kill(process.pid, "SIGKILL"); }, ${JSON.stringify(removal.wrapper)});
writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pgid, unexpected: "the daemon survived to send go" }));
`);
  const daemon = spawnSync(process.execPath, ["--import", "tsx", script], { cwd: process.cwd(), encoding: "utf8", timeout: 30000 });
  assert.equal(daemon.signal, "SIGKILL", `the stand-in daemon died at the gate: ${daemon.stderr}`);
  const recorded = JSON.parse(readFileSync(report, "utf8")) as { pgid: number; aliveAtRecord?: boolean; unexpected?: string };
  assert.equal(recorded.unexpected, undefined);
  assert.equal(recorded.aliveAtRecord, true, "the worker was waiting at the gate when its group was recorded");
  await until(() => !processGroupAlive(recorded.pgid), "the orphaned worker to exit on its own");
  assert.deepEqual(removal.calls(), [], "Git was never started");
  assert.equal(existsSync(repo.checkout), true);
  assert.deepEqual(snapshot(repo.checkout), before, "the checkout is intact");
  assert.ok(registeredPaths(repo.repo).some(path => path.endsWith("/slot")), "its registration is intact");
});

test("a registration marker tells a directory that reused the original's inode apart only by a trusted birth time", () => {
  const root = tempDir("registration-identity-");
  const admin = join(root, "slot");
  mkdirSync(admin);
  // Git writes its files into a new registration, which moves the directory's change time past its birth.
  writeFileSync(join(admin, "gitdir"), "pointer\n");
  const identity = registrationIdentity(admin);
  const [dev, ino, birth] = identity.split(":");
  const recorded = `${admin}\0${identity}`;
  assert.equal(originalRegistrationGone(recorded), false, "the same directory is not gone");

  // Every filesystem: an untrusted birth time never proves a same-inode directory is a different one.
  assert.equal(registrationBirthKnown(`${admin}\0${dev}:${ino}:0`), false);
  assert.equal(originalRegistrationGone(`${admin}\0${dev}:${ino}:0`), false, "no recorded birth time: not proof");
  assert.equal(originalRegistrationGone(`${admin}\0${dev}:${BigInt(ino!) + 1n}:0`), true, "a different inode is a different directory");
  assert.equal(originalRegistrationGone(`${admin}\0${BigInt(dev!) + 1n}:${ino}:0`), true, "a different device is a different directory");

  // A replacement on the original's device and inode (as ext4 hands out at once) with its own birth
  // time is a different directory only where this filesystem reports a trusted birth time.
  assert.equal(registrationBirthKnown(recorded), birth !== "0");
  assert.equal(originalRegistrationGone(`${admin}\0${dev}:${ino}:12345`), birth !== "0",
    birth !== "0" ? "two trusted birth times that differ are different directories" : "no current birth time: not proof");

  rmSync(admin, { recursive: true });
  assert.equal(originalRegistrationGone(recorded), true, "an absent directory is gone");
});

test("replay holds an interrupted removal whose recorded registration has no trusted birth time, instead of resuming it", async () => {
  isolate();
  const repo = recoveryRepo("untrusted-birth");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const first = coordinator(worker, { exclusion: testExclusion().acquire,
    checkpoint: name => { if (name === "git:authorized") throw new Error("daemon stopped"); } });
  await first.c.tick();
  assert.deepEqual(first.steps, ["exclusion", "intent"]);
  // The marker a filesystem without birth times records: the same directory, birth time 0. A
  // replacement that reused the original's inode would carry exactly this marker too.
  const intent = intents(episode.episodeId)[0]!;
  const [admin, identity] = String(intent.registration).split("\0");
  const [dev, ino] = identity!.split(":");
  const untrusted = `${admin}\0${dev}:${ino}:0`;
  openDb().prepare("UPDATE managed_return_intents SET registration=? WHERE id=?").run(untrusted, String(intent.id));
  const before = snapshot(repo.checkout);
  const removal = observedRemoval();
  const restarted = coordinator(worker, { exclusion: testExclusion().acquire, removeWorktree: removal.removeWorktree });
  await restarted.c.retry(episode.episodeId);
  assert.deepEqual(restarted.steps, [], "no exclusion, removal or settlement");
  assert.deepEqual(removal.calls(), [], "Git never ran");
  assert.deepEqual(snapshot(repo.checkout), before, "the checkout kept every byte");
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized", "the intent stays pending");
  assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
  // On a host without birth times the current marker equals the zero-birth record; here it
  // carries a trusted birth the record lacks. Either way the same-inode directory is not proof.
  assert.match(recoveryViews(episode.episodeId)[0]!.returnReason!, /cannot be told apart from the original/);
});

test("an entry that appears at the path while Git lists the registrations after removal keeps the path reserved", async () => {
  isolate();
  const repo = recoveryRepo("entry-during-listing");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  // Git as the daemon locates it: the first registration listing that finds the checkout's path
  // gone (the one right after removal) puts an unidentified file there while it lists.
  const dir = tempDir("git-listing-entry-");
  const done = join(dir, "done");
  const wrapper = join(dir, "git");
  writeFileSync(wrapper, `#!/bin/sh
case " $* " in
  *" worktree list "*) if [ ! -e '${repo.checkout}' ] && [ ! -e '${done}' ]; then mkdir -p '${repo.checkout}'; echo 'operator bytes' > '${join(repo.checkout, "sentinel")}'; : > '${done}'; fi ;;
esac
exec '${realGit}' "$@"
`, { mode: 0o755 });
  const removal = observedRemoval();
  const previous = process.env.MISSION_GIT_BIN;
  process.env.MISSION_GIT_BIN = wrapper;
  try {
    const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
    await c.tick();
    assert.ok(existsSync(done), "the entry appeared during the post-removal listing");
    assert.deepEqual(steps, ["exclusion", "intent", "remove"], "never settled");
  } finally {
    if (previous === undefined) delete process.env.MISSION_GIT_BIN; else process.env.MISSION_GIT_BIN = previous;
  }
  assert.equal(readFileSync(join(repo.checkout, "sentinel"), "utf8"), "operator bytes\n", "the entry is kept");
  assert.equal(obligation(episode.episodeId).return_state, null, "the obligation stays pending");
  assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnReason,
    "An entry appeared at the checkout's path after removal, or the path could not be read. The path stays reserved for inspection.");
});

test("a final removal check that throws closes the Git start gate: the worker exits and Git never starts", async () => {
  isolate();
  const repo = recoveryRepo("throwing-final-check");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const before = snapshot(repo.checkout);
  let failing = false;
  const acquire: AcquireWriteExclusion = async () => ({ ok: true, exclusion: {
    valid: () => { if (failing) throw new Error("revalidation failed"); return true; }, release: () => {} } });
  const removal = observedRemoval();
  const { c, steps } = coordinator(worker, { exclusion: acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree,
    // The group is recorded under a passing check; the check made just before the gate opens throws.
    checkpoint: name => { if (name === "git:started") failing = true; } });
  await c.tick();
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.deepEqual(removal.calls(), [], "Git never started");
  const pid = Number(intents(episode.episodeId)[0]!.worker_pid);
  assert.ok(pid > 0, "the worker's group was recorded");
  assert.equal(processGroupAlive(pid), false, "the worker exited instead of waiting on its gate");
  assert.deepEqual(snapshot(repo.checkout), before);
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnReason, "Git kept the checkout: the removal was not authorized to start");
});

test("native observation reads never start the repository's fsmonitor hook", async () => {
  isolate();
  const repo = recoveryRepo("observation-fsmonitor");
  const dir = tempDir("observation-fsmonitor-");
  const marker = join(dir, "ran.log");
  const hook = join(dir, "fsmonitor-hook");
  writeFileSync(hook, `#!/bin/sh\necho "$*" >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  git(repo.repo, "config", "core.fsmonitor", hook);
  const envs: NodeJS.ProcessEnv[] = [];
  try {
    const observer = new NativeWorktreeGit(async (bin, args, options) => { envs.push(options?.env ?? {}); return run(bin, args, options); });
    const inspected = await observer.inspect(repo.checkout);
    assert.ok(inspected.ok, inspected.ok ? "" : inspected.reason);
    assert.equal(existsSync(marker), false, "the hook never ran");
    assert.ok(envs.length > 0);
    for (const env of envs) {
      const count = Number(env.GIT_CONFIG_COUNT);
      const overrides = Array.from({ length: count }, (_, i) => `${env[`GIT_CONFIG_KEY_${i}`]}=${env[`GIT_CONFIG_VALUE_${i}`]}`);
      assert.ok(overrides.includes("core.fsmonitor=false"), JSON.stringify(overrides));
    }
    // Control: the same status read without the override does run the hook.
    spawnSync(realGit, ["-C", repo.checkout, "status", "--porcelain"], { env: { ...process.env, GIT_CONFIG_COUNT: "0" } });
    assert.equal(existsSync(marker), true, "the hook runs when nothing turns it off");
  } finally {
    git(repo.repo, "config", "--unset", "core.fsmonitor");
  }
});

test("a revoked exclusion before Git starts keeps the checkout and the intent", async () => {
  isolate();
  const repo = recoveryRepo("revoked");
  dirtyRecoverable(repo.checkout);
  const before = snapshot(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const exclusion = testExclusion();
  const { c, steps } = coordinator(worker, { exclusion: exclusion.acquire,
    checkpoint: name => { if (name === "git:authorized") exclusion.revoke(); } });
  await c.tick();
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.deepEqual(snapshot(repo.checkout), before);
  assert.match(recoveryViews(episode.episodeId)[0]!.returnReason!, /Git kept the checkout: the removal was not authorized to start/);
});

test("a removal worker that started Git and outlives its timeout has its whole process group stopped; the intent and path stay pending", { timeout: 60000 }, async () => {
  isolate();
  const repo = recoveryRepo("worker-timeout");
  dirtyRecoverable(repo.checkout);
  const before = snapshot(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const removal = observedRemoval({ hang: true, timeoutMs: 1500 });
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
  const started = Date.now();
  await c.tick();
  assert.ok(Date.now() - started >= 1500, "the attempt waited for the production timeout");
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.equal(removal.calls().length, 1, "Git started");
  const [leader, child] = removal.workerPids();
  assert.ok(leader && child, "the started worker and its child recorded their pids");
  const intent = intents(episode.episodeId)[0]!;
  assert.equal(Number(intent.worker_pid), leader, "the recorded process group is the worker that started Git");
  // A killed child orphaned by its killed parent stays a zombie until init reaps it, and a
  // zombie still answers signal 0 on Linux: allow the reaping a bounded moment.
  const deadline = Date.now() + 5000;
  while ((processGroupAlive(leader!) || [leader!, child!].some(pid => { try { process.kill(pid, 0); return true; } catch { return false; } })) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(processGroupAlive(leader!), false, "the timeout stopped the whole process group");
  for (const pid of [leader!, child!]) assert.throws(() => process.kill(pid, 0), /ESRCH/, `pid ${pid} is gone`);
  assert.equal(intent.state, "authorized", "the intent stays pending");
  assert.equal(managedRemovalPendingAt(repo.checkout), true, "the path stays reserved");
  assert.equal(obligation(episode.episodeId).return_state, null);
  assert.deepEqual(snapshot(repo.checkout), before);
  const view = recoveryViews(episode.episodeId)[0]!;
  assert.equal(view.returnState, "held");
  assert.equal(view.returnReason, "Git kept the checkout: Git did not finish within 2 seconds and its process group was stopped. The removal stays pending.");
});

test("loss of write exclusion at native authorization stops the release before any reset", async () => {
  isolate();
  const n = await nativeEpisode("native-revoked", { dirty: true });
  const before = snapshot(n.lease.path);
  const exclusion = testExclusion();
  const { c, steps } = coordinator(n.worker, { worktrees: n.manager, exclusion: exclusion.acquire,
    checkpoint: name => { if (name === "native:authorized") exclusion.revoke(); } });
  await c.tick();
  assert.deepEqual(steps, ["exclusion", "intent", "release"]);
  assert.equal(exclusion.calls.length, 1, "exclusion had been granted");
  assert.equal(n.gitDeps.resets, 0, "no reset");
  assert.deepEqual(snapshot(n.lease.path), before, "the checkout's contents are unchanged");
  const slot = slotRow(n.lease.slotId);
  assert.notEqual(slot.state, "available", "the slot stays unavailable");
  assert.equal(slot.active_lease_id, n.lease.leaseId, "the slot still holds this lease");
  assert.notEqual(slot.last_released_lease_id, n.lease.leaseId);
  assert.deepEqual(receipts(n.episode.episodeId), []);
  assert.equal(obligation(n.episode.episodeId).return_state, null);
  assert.equal(intents(n.episode.episodeId)[0]!.state, "authorized");
  const view = recoveryViews(n.episode.episodeId)[0]!;
  assert.equal(view.returnState, "held");
  assert.equal(view.returnReason, "The pool kept this checkout: The provider no longer guarantees exclusive maintenance access to this checkout. It is kept in place.");
});

test("verified shutdown gates return: absent or mismatched proof leaves everything intact, matching proof proceeds", async () => {
  isolate();
  const repo = recoveryRepo("shutdown-gate");
  dirtyRecoverable(repo.checkout);
  const before = snapshot(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  assert.equal(recoveryViews(episode.episodeId)[0]!.state, "saved");
  const proof = openDb().prepare("SELECT shutdown_at, shutdown_session_id FROM managed_episode_checkouts WHERE episode_id=?").get(episode.episodeId)!;
  const setProof = (at: unknown, session: unknown) => openDb().prepare(
    "UPDATE managed_episode_checkouts SET shutdown_at=?, shutdown_session_id=? WHERE episode_id=?").run(at as number, session as string, episode.episodeId);
  const exclusion = testExclusion();
  const removal = observedRemoval();
  const { c, steps } = coordinator(worker, { exclusion: exclusion.acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
  for (const [label, at, session] of [["absent", null, null], ["another session", proof.shutdown_at, "another-session"]] as const) {
    setProof(at, session);
    await c.retry(episode.episodeId);
    assert.deepEqual(steps, [], `${label}: no exclusion, intent, removal or settlement`);
    assert.equal(exclusion.calls.length, 0, label);
    assert.deepEqual(removal.forces, [], label);
    assert.deepEqual(intents(episode.episodeId), [], label);
    assert.equal(obligation(episode.episodeId).return_state, null, label);
    assert.deepEqual(snapshot(repo.checkout), before, label);
  }
  setProof(proof.shutdown_at, proof.shutdown_session_id);
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "intent", "remove", "settle"], "the same obligation proceeds once the proof matches");
  assert.equal(obligation(episode.episodeId).return_state, "returned");
});

test("a replay whose checkout changed after authorization keeps every remaining file, for an empty proof and a saved item through expiry", async () => {
  for (const kind of ["empty", "saved"] as const) {
    isolate();
    const repo = recoveryRepo(`partial-${kind}`);
    if (kind === "saved") dirtyRecoverable(repo.checkout);
    const original = snapshot(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    const captures = captureCount(episode.episodeId);
    // The removal is authorized and the daemon stops before Git starts.
    const first = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "configured",
      checkpoint: name => { if (name === "git:authorized") throw new Error("daemon stopped"); } });
    await first.c.tick();
    assert.deepEqual(first.steps, ["exclusion", "intent"], kind);
    // A partial removal deletes a tracked file; Git still registers the original checkout.
    rmSync(join(repo.checkout, "gone.txt"), { force: true });
    rmSync(join(repo.checkout, "tool.sh"));
    assert.ok(registeredPaths(repo.repo).some(path => path.endsWith("/slot")));
    const remaining = snapshot(repo.checkout);

    const removal = observedRemoval();
    const restarted = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
    await restarted.c.tick();
    await restarted.c.retry(episode.episodeId);
    assert.deepEqual(restarted.steps, ["exclusion", "exclusion"], `${kind}: rechecked, never removed`);
    assert.deepEqual(removal.forces, [], kind);
    assert.deepEqual(snapshot(repo.checkout), remaining, `${kind}: every remaining file is kept`);
    assert.equal(intents(episode.episodeId)[0]!.state, "authorized", `${kind}: the intent stays unsettled`);
    assert.equal(obligation(episode.episodeId).return_state, null);
    assert.equal(managedRemovalPendingAt(repo.checkout), true, `${kind}: same-path allocation stays blocked`);
    assert.equal(captureCount(episode.episodeId), captures, `${kind}: nothing is recaptured from the changed checkout`);
    const view = recoveryViews(episode.episodeId)[0]!;
    assert.equal(view.returnState, "held");
    if (kind === "empty") {
      assert.match(view.returnReason!, /changed after its recovery diff was saved/);
      continue;
    }
    assert.match(view.returnReason!, /recovery diff only covers what it held before/);
    // While valid, the original link restores the original state, not the changed checkout.
    const destination = join(tempDir("partial-restore-"), "restored");
    const restored = await worker.restore(view.itemId!, destination);
    assert.equal(restored.ok, true, JSON.stringify(restored));
    const after = snapshot(destination);
    assert.deepEqual([after.files, after.headTree, after.index, after.status], [original.files, original.headTree, original.index, original.status]);
    // At expiry the hold remains, with no removal or settlement.
    openDb().prepare("UPDATE managed_recovery_captures SET expires_at=? WHERE episode_id=?").run(Date.now() - 1000, episode.episodeId);
    await worker.tick();
    await restarted.c.retry(episode.episodeId);
    assert.deepEqual(removal.forces, [], "no removal at expiry");
    assert.deepEqual(snapshot(repo.checkout), remaining);
    assert.equal(intents(episode.episodeId)[0]!.state, "authorized");
    assert.equal(obligation(episode.episodeId).return_state, null);
    assert.equal(recoveryViews(episode.episodeId)[0]!.returnState, "held");
    assert.equal(captureCount(episode.episodeId), captures);
  }
});

test("a Git refusal keeps the checkout and its pending intent, shows the reason, and is never escalated to force", async () => {
  for (const kind of ["empty", "saved"] as const) {
    isolate();
    const repo = recoveryRepo(`git-refusal-${kind}`);
    if (kind === "saved") dirtyRecoverable(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    const before = snapshot(repo.checkout);
    const removal = observedRemoval({ refuse: "fatal: cannot remove the working tree: refused by the test boundary" });
    const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
    await c.tick();
    await c.retry(episode.episodeId);
    assert.deepEqual(steps, ["exclusion", "intent", "remove", "exclusion", "remove"], kind);
    const calls = removal.calls();
    assert.equal(calls.length, 2, `${kind}: Git ran once per attempt`);
    for (const argv of calls) {
      assert.equal(argv.filter(arg => arg === "--force" || arg === "-f").length, kind === "saved" ? 1 : 0,
        `${kind}: ${JSON.stringify(argv)} is never escalated`);
    }
    assert.equal(existsSync(repo.checkout), true);
    assert.deepEqual(snapshot(repo.checkout), before, kind);
    assert.ok(registeredPaths(repo.repo).some(path => path.endsWith("/slot")));
    assert.equal(intents(episode.episodeId).length, 1);
    assert.equal(intents(episode.episodeId)[0]!.state, "authorized", `${kind}: the intent stays pending`);
    assert.equal(obligation(episode.episodeId).return_state, null);
    assert.equal(managedRemovalPendingAt(repo.checkout), true);
    const view = recoveryViews(episode.episodeId)[0]!;
    assert.equal(view.returnState, "held");
    assert.equal(view.returnReason, "Git kept the checkout: fatal: cannot remove the working tree: refused by the test boundary", kind);
  }
});

test("a Git removal that exits zero is held and never settles while Git still registers the checkout", async () => {
  const reasons = {
    keep: "Git reported removal but the checkout is still present. It is held for inspection.",
    "delete-files": "Git reported removal and the checkout's files are gone, but Git still registers it. The path stays reserved for inspection.",
  };
  // "keep": the directory and registration both survive. "delete-files": the directory is gone
  // and only the registration survives, so directory absence alone must not settle.
  for (const outcome of ["keep", "delete-files"] as const) for (const kind of ["empty", "saved"] as const) {
    const label = `${outcome}/${kind}`;
    isolate();
    const repo = recoveryRepo(`git-false-success-${outcome}-${kind}`);
    if (kind === "saved") dirtyRecoverable(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    const before = snapshot(repo.checkout);
    const registered = registeredPaths(repo.repo);
    const removal = observedRemoval({ succeed: outcome });
    const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
    await c.tick();
    assert.deepEqual(steps, ["exclusion", "intent", "remove"], `${label}: Git ran and nothing settled`);
    const calls = removal.calls();
    assert.equal(calls.length, 1, `${label}: Git was invoked once`);
    assert.ok(calls[0]!.includes("worktree") && calls[0]!.includes("remove"), `${label}: ${JSON.stringify(calls[0])} is a worktree removal`);
    assert.deepEqual(removal.forces, [kind === "saved"], `${label}: force only for a saved item`);
    if (outcome === "keep") {
      assert.equal(existsSync(repo.checkout), true, `${label}: the checkout survives`);
      assert.deepEqual(snapshot(repo.checkout), before, `${label}: every byte is kept`);
    } else {
      assert.equal(existsSync(repo.checkout), false, `${label}: the directory is gone`);
    }
    assert.deepEqual(registeredPaths(repo.repo), registered, `${label}: Git still lists the registration`);
    assert.equal(intents(episode.episodeId).length, 1);
    assert.equal(intents(episode.episodeId)[0]!.state, "authorized", `${label}: the intent stays pending`);
    assert.equal(obligation(episode.episodeId).return_state, null, `${label}: the obligation stays pending`);
    assert.equal(managedRemovalPendingAt(repo.checkout), true, `${label}: the path stays reserved`);
    const view = recoveryViews(episode.episodeId)[0]!;
    assert.equal(view.returnState, "held", label);
    assert.equal(view.returnReason, reasons[outcome], label);
    assert.equal(view.path, repo.checkout);
    if (outcome === "delete-files") {
      // Replay after the worker exited sees the same surviving registration and still never settles.
      const replayed = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
      await replayed.c.retry(episode.episodeId);
      assert.deepEqual(replayed.steps, [], `${label}: replay neither removes nor settles`);
      assert.equal(removal.calls().length, 1, `${label}: no second Git removal`);
      assert.equal(intents(episode.episodeId)[0]!.state, "authorized", `${label}: the intent stays pending after replay`);
      assert.equal(managedRemovalPendingAt(repo.checkout), true, `${label}: the path stays reserved after replay`);
      assert.deepEqual(registeredPaths(repo.repo), registered, `${label}: the registration still survives`);
      assert.equal(recoveryViews(episode.episodeId)[0]!.returnState, "held", label);
    }
  }
});

test("a Git status failure in the removal preflight holds with its own reason, before any intent or removal", async () => {
  for (const kind of ["empty", "saved"] as const) {
    isolate();
    const repo = recoveryRepo(`status-failure-${kind}`);
    if (kind === "saved") dirtyRecoverable(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    const before = snapshot(repo.checkout);
    const registered = registeredPaths(repo.repo);
    // Git as the daemon locates it: every command runs for real except the preflight's status
    // read (the only one asking for ignored files), which fails. The fingerprint check's status,
    // the registration listing and the registration identity all still succeed.
    const dir = tempDir("git-status-failure-");
    const log = join(dir, "status.log");
    const wrapper = join(dir, "git");
    writeFileSync(wrapper, `#!/bin/sh
case " $* " in
  *" status "*"--ignored=matching"*) printf '%s\\n' "$*" >> '${log}'; echo 'fatal: status refused by the test' >&2; exit 128 ;;
esac
exec '${realGit}' "$@"
`, { mode: 0o755 });
    const removal = observedRemoval();
    const previous = process.env.MISSION_GIT_BIN;
    process.env.MISSION_GIT_BIN = wrapper;
    let c: ManagedReturnCoordinator;
    let steps: ReturnStep[];
    try {
      ({ c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree }));
      await c.tick();
      assert.ok(existsSync(log) && readFileSync(log, "utf8").split("\n").filter(Boolean).length >= 1, `${kind}: the preflight status ran and failed`);
      assert.deepEqual(steps, ["exclusion"], `${kind}: held after exclusion, before any intent`);
      assert.deepEqual(removal.calls(), [], `${kind}: no Git removal command`);
      assert.deepEqual(intents(episode.episodeId), [], `${kind}: no authorized intent`);
      assert.equal(managedRemovalPendingAt(repo.checkout), false);
      assert.equal(obligation(episode.episodeId).return_state, null);
      const view = recoveryViews(episode.episodeId)[0]!;
      assert.equal(view.returnState, "held");
      assert.equal(view.returnReason, "The checkout's Git status could not be read. It is kept.", kind);
    } finally {
      if (previous === undefined) delete process.env.MISSION_GIT_BIN; else process.env.MISSION_GIT_BIN = previous;
    }
    assert.deepEqual(snapshot(repo.checkout), before, `${kind}: every byte is kept`);
    assert.deepEqual(registeredPaths(repo.repo), registered, `${kind}: the registration is unchanged`);

    // Control: with status readable again, the same checkout returns.
    await c.retry(episode.episodeId);
    assert.deepEqual(steps, ["exclusion", "exclusion", "intent", "remove", "settle"], kind);
    assert.equal(removal.calls().length, 1);
    assert.equal(obligation(episode.episodeId).return_state, "returned");
  }
});

test("the removal preflight's index check holds a gitlink or a failed index read, before any intent or removal", async () => {
  const cases = {
    // The index lists a gitlink: Git's real listing plus one mode-160000 entry.
    gitlink: { reason: "The checkout holds a submodule or nested repository. It is kept in place.",
      script: `'${realGit}' "$@" || exit $?\nprintf '160000 %s 0\\tvendor/nested\\n' 0123456789abcdef0123456789abcdef01234567\n` },
    // The index cannot be read at all.
    unreadable: { reason: "The checkout's Git index could not be read. It is kept.",
      script: "echo 'fatal: index file corrupt (refused by the test)' >&2\nexit 128\n" },
  };
  for (const [name, { reason, script }] of Object.entries(cases)) for (const kind of ["empty", "saved"] as const) {
    const label = `${name}/${kind}`;
    isolate();
    const repo = recoveryRepo(`index-preflight-${name}-${kind}`);
    if (kind === "saved") dirtyRecoverable(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    const before = snapshot(repo.checkout);
    const registered = registeredPaths(repo.repo);
    // Git as the daemon locates it: every command runs for real except the preflight's index
    // listing (`ls-files -s`, used nowhere else on this path). It is the first read of the
    // checkout, before fingerprinting, so a gitlink is refused before anything runs inside it.
    const dir = tempDir("git-index-preflight-");
    const log = join(dir, "ls-files.log");
    const wrapper = join(dir, "git");
    writeFileSync(wrapper, `#!/bin/sh
case " $* " in
  *" ls-files -s "*) printf '%s\\n' "$*" >> '${log}'
${script};;
esac
exec '${realGit}' "$@"
`, { mode: 0o755 });
    const removal = observedRemoval();
    const previous = process.env.MISSION_GIT_BIN;
    process.env.MISSION_GIT_BIN = wrapper;
    let c: ManagedReturnCoordinator;
    let steps: ReturnStep[];
    try {
      ({ c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree }));
      await c.tick();
      assert.equal(existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0, 1, `${label}: the index check ran once`);
      assert.deepEqual(steps, ["exclusion"], `${label}: held after exclusion, before any intent`);
      assert.deepEqual(removal.calls(), [], `${label}: no Git removal command`);
      assert.deepEqual(intents(episode.episodeId), [], `${label}: no authorized intent`);
      assert.equal(managedRemovalPendingAt(repo.checkout), false);
      assert.equal(obligation(episode.episodeId).return_state, null);
      const view = recoveryViews(episode.episodeId)[0]!;
      assert.equal(view.returnState, "held", label);
      assert.equal(view.returnReason, reason, label);
    } finally {
      if (previous === undefined) delete process.env.MISSION_GIT_BIN; else process.env.MISSION_GIT_BIN = previous;
    }
    assert.equal(existsSync(repo.checkout), true, `${label}: the checkout survives`);
    assert.deepEqual(snapshot(repo.checkout), before, `${label}: every byte is kept`);
    assert.deepEqual(registeredPaths(repo.repo), registered, `${label}: the registration is unchanged`);

    // Control: with Git's real index listing, the same checkout returns.
    await c.retry(episode.episodeId);
    assert.deepEqual(steps, ["exclusion", "exclusion", "intent", "remove", "settle"], label);
    assert.equal(removal.calls().length, 1);
    assert.equal(obligation(episode.episodeId).return_state, "returned");
  }
});

test("an empty proof whose fingerprint matches but whose preflight status shows a change is held as no longer clean", async () => {
  // "reported": the preflight status lists a non-ignored change that the fingerprint read did not
  // see. "late-write": a real file lands in the checkout after the fingerprint read and before
  // the preflight status, which then reports it.
  for (const variant of ["reported", "late-write"] as const) {
    isolate();
    const repo = recoveryRepo(`empty-not-clean-${variant}`);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    assert.equal(recoveryViews(episode.episodeId)[0]!.state, "no-changes", "the proof is empty");
    const before = snapshot(repo.checkout);
    const registered = registeredPaths(repo.repo);
    const late = join(repo.checkout, "late-write.txt");
    const dir = tempDir("git-empty-not-clean-");
    const log = join(dir, "status.log");
    const wrapper = join(dir, "git");
    // Only the preflight status asks for ignored files; every other command runs Git unchanged.
    const action = variant === "reported" ? "printf '?? phantom-change.txt\\000'\nexit 0\n" : `printf 'late write\\n' > '${late}'\n`;
    writeFileSync(wrapper, `#!/bin/sh
case " $* " in
  *" status "*"--ignored=matching"*) printf '%s\\n' "$*" >> '${log}'
${action};;
esac
exec '${realGit}' "$@"
`, { mode: 0o755 });
    const removal = observedRemoval();
    const previous = process.env.MISSION_GIT_BIN;
    process.env.MISSION_GIT_BIN = wrapper;
    let c: ManagedReturnCoordinator;
    let steps: ReturnStep[];
    try {
      ({ c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree }));
      await c.tick();
      assert.equal(existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0, 1, `${variant}: the preflight status ran once`);
      assert.deepEqual(steps, ["exclusion"], `${variant}: held after exclusion, before any intent`);
      assert.deepEqual(removal.calls(), [], `${variant}: no Git removal command`);
      assert.deepEqual(intents(episode.episodeId), [], `${variant}: no removal intent`);
      assert.equal(managedRemovalPendingAt(repo.checkout), false);
      assert.equal(obligation(episode.episodeId).return_state, null);
      const view = recoveryViews(episode.episodeId)[0]!;
      assert.equal(view.returnState, "held", variant);
      assert.equal(view.returnReason, "The checkout is no longer clean. It is kept in place for fresh observation.", variant);
    } finally {
      if (previous === undefined) delete process.env.MISSION_GIT_BIN; else process.env.MISSION_GIT_BIN = previous;
    }
    assert.deepEqual(registeredPaths(repo.repo), registered, `${variant}: the registration is unchanged`);
    if (variant === "reported") {
      assert.deepEqual(snapshot(repo.checkout), before, "reported: every byte is unchanged");
      // Control: once status is clean again, the same checkout returns.
      await c.retry(episode.episodeId);
      assert.deepEqual(steps, ["exclusion", "exclusion", "intent", "remove", "settle"]);
      assert.equal(removal.calls().length, 1);
      assert.equal(obligation(episode.episodeId).return_state, "returned");
    } else {
      assert.equal(readFileSync(late, "utf8"), "late write\n", "late-write: the late file is kept");
      assert.notDeepEqual(snapshot(repo.checkout), before, "late-write: only the late file was added");
      // A retry now sees the write in the fingerprint and still holds; nothing is removed.
      await c.retry(episode.episodeId);
      assert.deepEqual(steps, ["exclusion", "exclusion"]);
      assert.deepEqual(removal.calls(), []);
      assert.equal(existsSync(late), true);
      assert.match(recoveryViews(episode.episodeId)[0]!.returnReason!, /changed after its recovery diff was saved/);
    }
  }
});

test("a locked registration or an in-progress Git operation holds before removal with its own reason", async () => {
  const cases = [
    { name: "locked", reason: "The worktree is locked. Unlock it or remove it yourself.",
      apply: (repo: ReturnType<typeof recoveryRepo>) => git(repo.repo, "worktree", "lock", "--reason", "operator lock", repo.checkout) },
    ...["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"].map(marker => ({
      name: marker, reason: "A Git operation is in progress in this checkout. It is kept in place.",
      apply: (repo: ReturnType<typeof recoveryRepo>) => {
        // The operation's marker lives in the checkout's administrative directory, not its files.
        const admin = git(repo.checkout, "rev-parse", "--absolute-git-dir");
        if (marker.startsWith("rebase-")) mkdirSync(join(admin, marker));
        else writeFileSync(join(admin, marker), `${git(repo.checkout, "rev-parse", "HEAD")}\n`);
      } })),
  ];
  for (const { name, reason, apply } of cases) {
    isolate();
    const repo = recoveryRepo(`preflight-${name.toLowerCase()}`);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    const before = snapshot(repo.checkout);
    apply(repo);
    assert.deepEqual(snapshot(repo.checkout), before, `${name}: the captured file state is unchanged`);
    const removal = observedRemoval();
    const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, removeWorktree: removal.removeWorktree });
    await c.tick();
    assert.deepEqual(steps, ["exclusion"], name);
    assert.deepEqual(removal.calls(), [], `${name}: Git is never invoked`);
    assert.deepEqual(intents(episode.episodeId), [], `${name}: no intent is authorized`);
    assert.equal(existsSync(repo.checkout), true);
    assert.deepEqual(snapshot(repo.checkout), before, name);
    assert.ok(registeredPaths(repo.repo).some(path => path.endsWith("/slot")), `${name}: the registration is intact`);
    assert.equal(obligation(episode.episodeId).return_state, null);
    const view = recoveryViews(episode.episodeId)[0]!;
    assert.equal(view.returnState, "held");
    assert.equal(view.returnReason, reason, name);
  }
});

test("the recovery owner answers return with held evidence or one typed refusal, and the coordinator only maps it to a hold", async () => {
  isolate();
  // Saved item: pending before capture, held after, integrity once its bytes are damaged, expired past expiry.
  const repo = recoveryRepo("typed-refusals-saved");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const fresh = new RecoveryDiffWorker({ root: tempDir("return-recovery-root-"), mode: () => "configured",
    readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  assert.deepEqual(fresh.evidenceForReturn(episode.episodeId, repo.repo, episode.generation), { ok: false, refusal: "pending" });
  await fresh.tick();
  const held = fresh.evidenceForReturn(episode.episodeId, repo.repo, episode.generation);
  assert.ok(held.ok && held.evidence.kind === "published");
  if (held.ok) held.release();
  const item = String(openDb().prepare("SELECT item_path FROM managed_recovery_captures WHERE episode_id=? AND state='published'")
    .get(episode.episodeId)!.item_path);
  const damaged = readdirSync(item, { recursive: true, withFileTypes: true }).find(entry => entry.isFile())!;
  appendFileSync(join(damaged.parentPath, damaged.name), "tampered");
  assert.deepEqual(fresh.evidenceForReturn(episode.episodeId, repo.repo, episode.generation), { ok: false, refusal: "integrity" });
  const { c } = coordinator(fresh);
  await c.tick();
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnReason, "The saved recovery diff failed its integrity check. The checkout is kept in place.");
  openDb().prepare("UPDATE managed_recovery_captures SET expires_at=? WHERE episode_id=?").run(Date.now() - 1000, episode.episodeId);
  assert.deepEqual(fresh.evidenceForReturn(episode.episodeId, repo.repo, episode.generation), { ok: false, refusal: "expired" });
  await c.retry(episode.episodeId);
  assert.match(recoveryViews(episode.episodeId)[0]!.returnReason!, /^The recovery diff expired before the checkout could be returned/);

  // Clean proof: a HEAD beyond the published base is refused as unpublished commits.
  isolate();
  const clean = recoveryRepo("typed-refusals-clean");
  const cleanEpisode = endedEpisode(clean.repo, clean.checkout);
  const cleanWorker = await captured(clean.repo, clean.checkout, cleanEpisode);
  openDb().prepare("UPDATE managed_recovery_captures SET head_oid='0000000000000000000000000000000000000001' WHERE episode_id=?").run(cleanEpisode.episodeId);
  assert.deepEqual(cleanWorker.evidenceForReturn(cleanEpisode.episodeId, clean.repo, cleanEpisode.generation), { ok: false, refusal: "unpublished-commits" });
  await coordinator(cleanWorker).c.tick();
  assert.equal(recoveryViews(cleanEpisode.episodeId)[0]!.returnReason, "The checkout has commits that are not on its published branch. It is kept in place.");
});

test("the return intent binds exactly the evidence the recovery worker verified, digest included, without rereading the capture", async () => {
  isolate();
  const repo = recoveryRepo("evidence-binding");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const stored = openDb().prepare("SELECT digest FROM managed_recovery_captures WHERE episode_id=? AND state='published'")
    .get(episode.episodeId)!.digest as string;
  const held = worker.evidenceForReturn(episode.episodeId, repo.repo, episode.generation);
  assert.ok(held.ok);
  if (held.ok) { assert.equal(held.evidence.digest, stored, "the held evidence carries the digest its bytes were verified against"); held.release(); }
  // Whatever the worker verified is what the intent records: a digest that differs from the
  // capture row proves the coordinator persists the worker's binding rather than querying again.
  const granted = "digest-the-worker-verified";
  const evidence = {
    evidenceForReturn: (...args: Parameters<RecoveryDiffWorker["evidenceForReturn"]>) => {
      const result = worker.evidenceForReturn(...args);
      return result.ok ? { ...result, evidence: { ...result.evidence, digest: granted } } : result;
    },
    // The fake owns identity for what it granted; the real worker refuses that digest (below).
    revalidateEvidence: (held: HeldRecoveryEvidence, now?: number) => held.digest === granted && worker.revalidateEvidence({ ...held, digest: stored }, now),
  } as unknown as RecoveryDiffWorker;
  const removal = observedRemoval({ refuse: "fatal: test stops before removal" });
  const { c } = coordinator(evidence, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
  await c.tick();
  const [intent] = intents(episode.episodeId);
  assert.equal(intent!.evidence_digest, granted);
  // The final provider guard asks the worker, whose identity includes the digest.
  const real = worker.evidenceForReturn(episode.episodeId, repo.repo, episode.generation);
  assert.ok(real.ok);
  if (real.ok) {
    assert.equal(worker.revalidateEvidence(real.evidence), true);
    assert.equal(worker.revalidateEvidence({ ...real.evidence, digest: granted }), false, "a different digest is not the same evidence");
    real.release();
  }

  // A clean proof has no saved item, so it binds no digest.
  isolate();
  const clean = recoveryRepo("evidence-binding-clean");
  const cleanEpisode = endedEpisode(clean.repo, clean.checkout);
  const cleanWorker = await captured(clean.repo, clean.checkout, cleanEpisode);
  const cleanHeld = cleanWorker.evidenceForReturn(cleanEpisode.episodeId, clean.repo, cleanEpisode.generation);
  assert.ok(cleanHeld.ok && cleanHeld.evidence.kind === "empty" && cleanHeld.evidence.digest === null);
  if (cleanHeld.ok) cleanHeld.release();
});

test("the final provider guard asks the recovery worker: a digest change after authorization closes the Git start gate", async () => {
  isolate();
  const repo = recoveryRepo("guard-digest");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const before = snapshot(repo.checkout);
  const removal = observedRemoval();
  // Capture, kind and fingerprint stay the same; only the verified digest the item is bound to changes.
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree,
    checkpoint: name => {
      if (name === "git:authorized") openDb().prepare("UPDATE managed_recovery_captures SET digest='changed-after-authorization' WHERE episode_id=? AND state='published'").run(episode.episodeId);
    } });
  await c.tick();
  assert.deepEqual(removal.calls(), [], "Git never starts");
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.deepEqual(snapshot(repo.checkout), before);
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized");
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnReason, "Git kept the checkout: the removal was not authorized to start");
});

test("a saved item that fails its integrity check holds before exclusion, with no intent and the checkout untouched", async () => {
  isolate();
  const repo = recoveryRepo("integrity");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const view = recoveryViews(episode.episodeId)[0]!;
  assert.equal(view.state, "saved");
  assert.ok(view.expiresAt! > Date.now(), "the item is unexpired");
  // Damage the saved bytes; the item's recorded digest no longer matches.
  const item = String(openDb().prepare("SELECT item_path FROM managed_recovery_captures WHERE episode_id=? AND state='published'")
    .get(episode.episodeId)!.item_path);
  const files = (readdirSync(item, { recursive: true }) as string[]).map(entry => join(item, entry)).filter(path => statSync(path).isFile());
  assert.ok(files.length > 0);
  appendFileSync(files[0]!, "damaged\n");
  const before = snapshot(repo.checkout);
  const exclusion = testExclusion();
  const removal = observedRemoval();
  const { c, steps } = coordinator(worker, { exclusion: exclusion.acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
  await c.tick();
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, [], "no exclusion, intent, removal or settlement");
  assert.equal(exclusion.calls.length, 0);
  assert.deepEqual(removal.calls(), []);
  assert.deepEqual(intents(episode.episodeId), []);
  assert.equal(obligation(episode.episodeId).return_state, null);
  assert.deepEqual(snapshot(repo.checkout), before, "the checkout's contents are unchanged");
  assert.ok(registeredPaths(repo.repo).some(path => path.endsWith("/slot")));
  const held = recoveryViews(episode.episodeId)[0]!;
  assert.equal(held.returnState, "held");
  assert.equal(held.returnReason, "The saved recovery diff failed its integrity check. The checkout is kept in place.");
});

test("a task write that fails inside settlement rolls the whole settlement back; retry settles once with no second removal", async () => {
  isolate();
  const repo = recoveryRepo("settle-rollback");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const published: string[] = [];
  const removal = observedRemoval();
  const options = { exclusion: testExclusion().acquire, mode: () => "configured" as const, removeWorktree: removal.removeWorktree,
    publishTask: (task: { id: string }) => { published.push(task.id); } };
  openDb().exec(`CREATE TRIGGER fail_task_update BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'injected task write failure'); END;
    CREATE TRIGGER fail_task_insert BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'injected task write failure'); END;`);
  const { c, steps } = coordinator(worker, options);
  try {
    await c.tick();
    assert.deepEqual(steps, ["exclusion", "intent", "remove"], "settlement never completed");
    assert.equal(removal.calls().length, 1);
    assert.equal(existsSync(repo.checkout), false, "Git removed the checkout before settlement");
    assert.equal(obligation(episode.episodeId).return_state, null, "the obligation stays pending");
    assert.equal(intents(episode.episodeId)[0]!.state, "authorized", "the intent stays authorized");
    assert.equal(getTask(episode.taskId)!.worktreePath, repo.checkout, "the task keeps its checkout");
    assert.deepEqual(published, [], "nothing is published to the registry");
    assert.equal(managedRemovalPendingAt(repo.checkout), true);
    const view = recoveryViews(episode.episodeId)[0]!;
    assert.equal(view.returnState, "held");
    assert.match(view.returnReason!, /injected task write failure/);
  } finally {
    openDb().exec("DROP TRIGGER IF EXISTS fail_task_update; DROP TRIGGER IF EXISTS fail_task_insert;");
  }
  await c.retry(episode.episodeId);
  await c.retry(episode.episodeId);
  assert.deepEqual(steps, ["exclusion", "intent", "remove", "settle"], "one settlement, no second removal");
  assert.equal(removal.calls().length, 1);
  assert.equal(obligation(episode.episodeId).return_state, "returned");
  assert.equal(intents(episode.episodeId)[0]!.state, "settled");
  assert.equal(getTask(episode.taskId)!.worktreePath, null);
  assert.deepEqual(published, [episode.taskId]);
  assert.equal(managedRemovalPendingAt(repo.checkout), false);
});

test("the ordinary-storage hold gives next steps that match the checkout's recovery evidence", async () => {
  for (const kind of ["saved", "clean"] as const) {
    isolate();
    const repo = recoveryRepo(`ordinary-next-steps-${kind}`);
    if (kind === "saved") dirtyRecoverable(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    const before = snapshot(repo.checkout);
    const { c, steps } = coordinator(worker);  // the production adapter
    await c.tick();
    assert.deepEqual(steps, ["exclusion"]);
    const view = recoveryViews(episode.episodeId)[0]!;
    assert.equal(view.state, kind === "saved" ? "saved" : "no-changes");
    assert.equal(view.returnState, "held");
    assert.equal(view.returnReason, ordinaryHold(kind));
    assert.ok(view.returnReason!.startsWith(ORDINARY_FILESYSTEM_HOLD), `${kind}: the reason for the hold is kept`);
    // Changes written after capture exist only in the checkout: keep them before removing it.
    assert.match(view.returnReason!, /anything written since then exists only in this checkout/);
    assert.match(view.returnReason!, /Stop anything still writing to it, then inspect the checkout and keep any later changes before you remove it yourself/);
    if (kind === "saved") assert.match(view.returnReason!, /recovery diff is a snapshot from when the session ended/);
    else {
      assert.doesNotMatch(view.returnReason!, /restore/i, "clean: no restore is offered, because there is no diff");
      assert.match(view.returnReason!, /no recovery diff/);
    }
    assert.doesNotMatch(view.returnReason!, /moving the pool|other storage|retry/i, `${kind}: no step the build cannot honor`);
    assert.deepEqual(snapshot(repo.checkout), before);
    assert.deepEqual(intents(episode.episodeId), []);
  }
});

test("the removal preflight never runs the repository's fsmonitor, so it cannot write after verification", async () => {
  isolate();
  const repo = recoveryRepo("preflight-fsmonitor");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  // A repository-configured fsmonitor that writes into the checkout whenever Git consults it.
  const dir = tempDir("fsmonitor-hook-");
  const marker = join(dir, "ran.log");
  const hook = join(dir, "fsmonitor-hook");
  writeFileSync(hook, `#!/bin/sh\necho "$*" >> '${marker}'\necho 'written by the fsmonitor hook' > '${join(repo.checkout, "hook-write.txt")}'\nexit 1\n`, { mode: 0o755 });
  git(repo.repo, "config", "core.fsmonitor", hook);
  const statuses: string[] = [];
  const removal = observedRemoval();
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce",
    removeWorktree: (repoRoot, path, force, record, started) => {
      // The point of interest: everything before the Git removal ran without the hook.
      statuses.push(existsSync(marker) ? readFileSync(marker, "utf8") : "");
      return removal.removeWorktree(repoRoot, path, force, record, started);
    } });
  try {
    await c.tick();
    assert.deepEqual(statuses, [""], "verification and the preflight never ran the fsmonitor hook");
    assert.deepEqual(steps, ["exclusion", "intent", "remove", "settle"]);
    assert.equal(removal.calls().length, 1);
  } finally {
    if (existsSync(repo.repo)) git(repo.repo, "config", "--unset", "core.fsmonitor");
  }

  // The real worker on an empty proof: a non-forced `git worktree remove` runs its own
  // cleanliness status after the coordinator's checks, and must run it without the hook too.
  isolate();
  const clean = recoveryRepo("removal-fsmonitor");
  const cleanEpisode = endedEpisode(clean.repo, clean.checkout);
  const cleanWorker = await captured(clean.repo, clean.checkout, cleanEpisode);
  assert.equal(recoveryViews(cleanEpisode.episodeId)[0]!.state, "no-changes");
  const cleanDir = tempDir("fsmonitor-removal-hook-");
  const cleanMarker = join(cleanDir, "ran.log");
  const cleanHook = join(cleanDir, "fsmonitor-hook");
  writeFileSync(cleanHook, `#!/bin/sh\necho "$*" >> '${cleanMarker}'\necho 'written by the fsmonitor hook' > '${join(clean.checkout, "hook-write.txt")}'\nexit 1\n`, { mode: 0o755 });
  git(clean.repo, "config", "core.fsmonitor", cleanHook);
  const real = coordinator(cleanWorker, { exclusion: testExclusion().acquire, mode: () => "enforce" });
  try {
    await real.c.tick();
    assert.equal(existsSync(cleanMarker), false, "the non-forced removal never ran the fsmonitor hook");
    assert.deepEqual(real.steps, ["exclusion", "intent", "remove", "settle"]);
    assert.equal(existsSync(clean.checkout), false, "the clean checkout was removed by the real worker without force");
    assert.equal(obligation(cleanEpisode.episodeId).return_state, "returned");
  } finally {
    if (existsSync(clean.repo)) git(clean.repo, "config", "--unset", "core.fsmonitor");
  }
});

test("a removal worker that closes its gate after its process group is recorded fails the return; the daemon survives and Git never starts", async () => {
  isolate();
  const repo = recoveryRepo("closed-gate");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const removal = observedRemoval();
  let gatePid = 0;
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce",
    removeWorktree: (repoRoot, path, force, record, started) => removal.removeWorktree(repoRoot, path, force,
      pid => { gatePid = pid; return record(pid); },
      async () => {
        await started?.();
        // The worker dies after its group was recorded and before `go`: its read end is closed,
        // so the authorization write fails with EPIPE. Wait synchronously until the shell is a
        // zombie, so the daemon has not yet observed the exit when it writes, as in production.
        process.kill(-gatePid, "SIGKILL");
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && !/Z/.test(spawnSync("/bin/ps", ["-o", "stat=", "-p", String(gatePid)], { encoding: "utf8" }).stdout)) { /* poll */ }
      }) });
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => { uncaught.push(error); };
  process.on("uncaughtException", onUncaught);
  try {
    await c.tick();
    await new Promise(resolveWait => setTimeout(resolveWait, 50));
  } finally { process.off("uncaughtException", onUncaught); }
  assert.deepEqual(uncaught, [], "the closed pipe never reaches the daemon as an unhandled error");
  assert.ok(gatePid > 0);
  assert.deepEqual(removal.calls(), [], "Git never started");
  assert.deepEqual(steps, ["exclusion", "intent", "remove"], "the attempt failed at the gate and never settled");
  assert.equal(existsSync(repo.checkout), true);
  const intent = openDb().prepare("SELECT state FROM managed_return_intents WHERE episode_id=?").get(episode.episodeId) as { state: string };
  assert.equal(intent.state, "authorized", "the intent stays pending");
  const [view] = recoveryViews(episode.episodeId);
  assert.equal(view!.returnState, "held");
  assert.match(view!.returnReason!, /closed its gate before Git could start/);
});

test("a repository-configured clean filter never runs on the return path, and a saved-item checkout keeps every byte its diff does not cover", async () => {
  // A plain command, and one whose value starts with a newline: Git still runs it through the
  // shell, and a line-oriented reading of the configuration would see no value at all.
  for (const form of ["plain", "multiline"] as const) {
    isolate();
    const repo = recoveryRepo(`clean-filter-${form}`);
    dirtyRecoverable(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    // Taken before the filter exists: the snapshot's own `git status` would run it.
    const before = snapshot(repo.checkout);
    // Configured after capture, outside the checkout's files so its fingerprint is unchanged: a
    // clean filter that, whenever Git runs it, writes bytes the saved item never captured.
    const dir = tempDir("clean-filter-");
    const marker = join(dir, "ran.log");
    const filter = join(dir, "clean");
    writeFileSync(filter, `#!/bin/sh\necho ran >> '${marker}'\necho 'written by the clean filter' >> '${join(repo.checkout, "tracked.txt")}'\ncat\n`, { mode: 0o755 });
    git(repo.repo, "config", "filter.writer.clean", form === "plain" ? filter : `\n${filter}`);
    const attributes = join(git(repo.checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "attributes");
    mkdirSync(dirname(attributes), { recursive: true });
    writeFileSync(attributes, "* filter=writer\n");
    const removal = observedRemoval();
    const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
    try {
      await c.tick();
      assert.equal(existsSync(marker), false, `${form}: the filter never ran`);
      assert.deepEqual(steps, ["exclusion"], `${form}: held at the first read, before any intent or removal`);
      assert.deepEqual(removal.calls(), [], form);
      assert.deepEqual(intents(episode.episodeId), [], form);
      const [view] = recoveryViews(episode.episodeId);
      assert.deepEqual([view!.returnState, view!.returnReason], ["held", FILTER_DRIVER_HOLD], form);
    } finally {
      if (existsSync(repo.repo)) git(repo.repo, "config", "--unset", "filter.writer.clean");
      rmSync(attributes, { force: true });
    }
    assert.equal(existsSync(marker), false, `${form}: the filter never ran`);
    assert.deepEqual(snapshot(repo.checkout), before, `${form}: every byte, captured or not, stays in place`);
  }
});

test("a filter driver that no path selects does not hold a return; one an attribute selects for a single untracked file does", async () => {
  for (const selected of [false, true]) {
    const label = selected ? "selected" : "unused";
    isolate();
    const repo = recoveryRepo(`filter-${label}`);
    if (selected) writeFileSync(join(repo.checkout, "notes.lfs"), "untracked notes\n");
    const episode = endedEpisode(repo.repo, repo.checkout);
    const worker = await captured(repo.repo, repo.checkout, episode);
    // Configured as a global Git LFS install configures it (CI runners do): the driver exists for
    // every repository, but only paths whose attributes name it ever run it.
    const dir = tempDir(`filter-${label}-`);
    const marker = join(dir, "ran.log");
    const filter = join(dir, "clean");
    writeFileSync(filter, `#!/bin/sh\necho ran >> '${marker}'\ncat\n`, { mode: 0o755 });
    git(repo.repo, "config", "filter.lfs.clean", filter);
    git(repo.repo, "config", "filter.lfs.process", `${filter} --process`);
    const attributes = join(git(repo.checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "attributes");
    mkdirSync(dirname(attributes), { recursive: true });
    if (selected) writeFileSync(attributes, "*.lfs filter=lfs\n");
    const removal = observedRemoval();
    const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
    try {
      await c.tick();
      assert.equal(existsSync(marker), false, `${label}: the filter never ran`);
      if (selected) {
        assert.deepEqual(steps, ["exclusion"], `${label}: held before any intent`);
        assert.equal(recoveryViews(episode.episodeId)[0]!.returnReason, FILTER_DRIVER_HOLD);
        assert.equal(existsSync(repo.checkout), true);
      } else {
        assert.deepEqual(steps, ["exclusion", "intent", "remove", "settle"], `${label}: an unused driver does not hold`);
        assert.equal(existsSync(repo.checkout), false);
      }
    } finally {
      if (existsSync(repo.repo)) {
        git(repo.repo, "config", "--unset", "filter.lfs.clean");
        git(repo.repo, "config", "--unset", "filter.lfs.process");
      }
      rmSync(attributes, { force: true });
    }
  }
});

test("a filter configured only inside an initialized submodule never runs: the gitlink is refused before fingerprinting", async () => {
  isolate();
  const repo = recoveryRepo("submodule-filter");
  // A published checkout that carries an initialized, clean submodule.
  const subSource = join(tempDir("submodule-source-"), "sub");
  mkdirSync(subSource);
  git(subSource, "init", "-q", "-b", "main");
  writeFileSync(join(subSource, "inner.txt"), "inner\n");
  git(subSource, "add", "-A");
  git(subSource, "commit", "-qm", "inner");
  git(repo.checkout, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "vendor/sub");
  git(repo.checkout, "commit", "-qm", "add submodule");
  git(repo.checkout, "push", "-q");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const sub = join(repo.checkout, "vendor", "sub");
  const before = readFileSync(join(sub, "inner.txt"), "utf8");
  // Configured only in the submodule's own repository, after capture: the parent's configuration
  // names no filter. Its file's timestamp changes, so a status inside it must rehash the file.
  const dir = tempDir("submodule-filter-");
  const marker = join(dir, "ran.log");
  const filter = join(dir, "clean");
  writeFileSync(filter, `#!/bin/sh\necho ran >> '${marker}'\necho 'written by the submodule filter' >> '${join(sub, "inner.txt")}'\ncat\n`, { mode: 0o755 });
  git(sub, "config", "filter.writer.clean", filter);
  const subAttributes = join(git(sub, "rev-parse", "--path-format=absolute", "--git-dir"), "info", "attributes");
  mkdirSync(dirname(subAttributes), { recursive: true });
  writeFileSync(subAttributes, "* filter=writer\n");
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(sub, "inner.txt"), later, later);
  const removal = observedRemoval();
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
  await c.tick();
  assert.equal(existsSync(marker), false, "the submodule's filter never ran");
  assert.equal(readFileSync(join(sub, "inner.txt"), "utf8"), before);
  assert.deepEqual(steps, ["exclusion"]);
  assert.deepEqual(removal.calls(), []);
  assert.deepEqual(intents(episode.episodeId), []);
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnReason, "The checkout holds a submodule or nested repository. It is kept in place.");
});

test("both replay paths ask one binding question: an intent whose recorded evidence differs from the held evidence is held", async () => {
  // The rule itself: capture, fingerprint and verified digest must all match.
  const binding = { evidence_id: "c1", evidence_kind: "published", fingerprint: "f1", evidence_digest: "d1" };
  const same = { captureId: "c1", kind: "published" as const, fingerprint: "f1", digest: "d1" };
  assert.equal(intentBindsEvidence(binding, same), true);
  for (const changed of [{ captureId: "c2" }, { kind: "empty" as const }, { fingerprint: "f2" }, { digest: "d2" }, { digest: null }])
    assert.equal(intentBindsEvidence(binding, { ...same, ...changed }), false, JSON.stringify(changed));

  // Git replay: an authorized removal whose recorded digest no longer matches is never resumed.
  isolate();
  const repo = recoveryRepo("binding-git");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const first = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "configured",
    checkpoint: name => { if (name === "git:authorized") throw new Error("daemon stopped"); } });
  await first.c.tick();
  openDb().prepare("UPDATE managed_return_intents SET evidence_digest='not-the-verified-digest' WHERE episode_id=?").run(episode.episodeId);
  const removal = observedRemoval();
  const restarted = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
  await restarted.c.tick();
  assert.deepEqual(removal.calls(), [], "Git never starts");
  assert.equal(existsSync(repo.checkout), true);
  assert.match(recoveryViews(episode.episodeId)[0]!.returnReason!, /can no longer be matched to its original, unexpired recovery evidence/);

  // Native replay: the same mismatch keeps the interrupted slot quarantined, with no reset or receipt.
  isolate();
  const n = await nativeEpisode("binding-native");
  let mode: ManagedCleanupMode = "configured";
  const nativeFirst = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode,
    checkpoint: name => { if (name === "native:verified") mode = "report-only"; } });
  await nativeFirst.c.tick();
  assert.equal(slotRow(n.lease.slotId).state, "returning");
  openDb().prepare("UPDATE managed_return_intents SET evidence_digest='not-the-verified-digest' WHERE episode_id=?").run(n.episode.episodeId);
  mode = "enforce";
  const nativeRestarted = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode });
  await nativeRestarted.c.retry(n.episode.episodeId);
  assert.equal(n.gitDeps.resets, 1, "no further reset");
  assert.equal(slotRow(n.lease.slotId).state, "returning", "the slot stays unavailable");
  assert.deepEqual(receipts(n.episode.episodeId), []);
  assert.match(recoveryViews(n.episode.episodeId)[0]!.returnReason!, /cannot be matched to its original recovery evidence/);
});

test("a sibling checkout still returns after settlement kept a replacement's binding at the other checkout's path", { skip: BIRTH_TIME_UNTRUSTED }, async () => {
  isolate();
  const a = recoveryRepo("sibling-replacement-a");
  const b = recoveryRepo("sibling-replacement-b");
  const branchB = git(b.checkout, "branch", "--show-current");
  const episode = endedEpisode(a.repo, a.checkout, { task: { extraRepos: [{ repoRoot: b.repo, worktreePath: b.checkout, branch: branchB,
    provider: "git", worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null }] } });
  const rows = openDb().prepare("SELECT repo_root, path, generation FROM managed_episode_checkouts WHERE episode_id=? ORDER BY rowid")
    .all(episode.episodeId) as { repo_root: string; path: string; generation: string }[];
  const readers = new Map(rows.map(r => [r.path, isolatedReader({ volume: r.path, generation: r.generation, repo: r.repo_root })]));
  const worker = new RecoveryDiffWorker({ root: tempDir("return-recovery-root-"), mode: () => "configured",
    readAccess: request => readers.get(request.volume)!.access(request) });
  await worker.tick();
  // First pass: A's removal is interrupted after Git removed it; B is refused by its provider.
  const REFUSAL = "This test provider cannot fence writes to the sibling checkout yet.";
  const base = testExclusion();
  let interrupted = false;
  const first = coordinator(worker, { exclusion: async target => target.repoRoot === b.repo ? { ok: false, reason: REFUSAL } : base.acquire(target),
    checkpoint: name => { if (name === "git:removed" && !interrupted) { interrupted = true; throw new Error("daemon stopped"); } } });
  await first.c.tick();
  assert.equal(existsSync(a.checkout), false);
  assert.equal(recoveryViews(episode.episodeId)[1]!.returnReason, refusedHold(REFUSAL));

  // A replacement is provisioned at A's path on another branch and the task binds it there.
  git(a.repo, "worktree", "add", "-q", "-b", "replacement-branch", a.checkout, "main");
  upsertTask({ ...getTask(episode.taskId)!, branch: "replacement-branch" });
  const replacement = snapshot(a.checkout);

  const removal = observedRemoval();
  const restarted = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree });
  await restarted.c.retry(episode.episodeId);
  assert.deepEqual(restarted.steps, ["settle", "exclusion", "intent", "remove", "settle"], "A settles; B returns on its own ownership");
  const views = recoveryViews(episode.episodeId);
  assert.deepEqual(views.map(v => v.returnState), ["returned", "returned"]);
  const task = getTask(episode.taskId)!;
  assert.equal(task.worktreePath, a.checkout, "A's replacement keeps its binding");
  assert.equal(task.extraRepos[0]!.worktreePath, null, "B's reference is released");
  assert.deepEqual(snapshot(a.checkout), replacement, "the replacement is untouched");
  assert.equal(removal.calls().length, 1);
  assert.equal(removal.calls()[0]!.at(-1), b.checkout);
  assert.equal(existsSync(b.checkout), false);
});

test("in a two-repository episode one checkout returns while its sibling stays held with the provider's reason", async () => {
  isolate();
  const a = recoveryRepo("multi-returned");
  const b = recoveryRepo("multi-held");
  const branchB = git(b.checkout, "branch", "--show-current");
  const episode = endedEpisode(a.repo, a.checkout, { task: { extraRepos: [{ repoRoot: b.repo, worktreePath: b.checkout, branch: branchB,
    provider: "git", worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null }] } });
  const rows = openDb().prepare("SELECT repo_root, path, generation FROM managed_episode_checkouts WHERE episode_id=? ORDER BY rowid")
    .all(episode.episodeId) as { repo_root: string; path: string; generation: string }[];
  assert.deepEqual(rows.map(r => r.path), [a.checkout, b.checkout], "both checkouts are enrolled in the one episode");
  // Capture both, each through its own isolated reader.
  const readers = new Map(rows.map(r => [r.path, isolatedReader({ volume: r.path, generation: r.generation, repo: r.repo_root })]));
  const worker = new RecoveryDiffWorker({ root: tempDir("return-recovery-root-"), mode: () => "configured",
    readAccess: request => readers.get(request.volume)!.access(request) });
  await worker.tick();
  assert.deepEqual(recoveryViews(episode.episodeId).map(v => v.state), ["no-changes", "no-changes"]);
  const beforeB = snapshot(b.checkout);

  const REFUSAL = "This test provider cannot fence writes to the sibling checkout.";
  const base = testExclusion();
  const acquire: AcquireWriteExclusion = async target =>
    target.repoRoot === b.repo ? { ok: false, reason: REFUSAL } : base.acquire(target);
  const removal = observedRemoval();
  const published: { id: string; worktreePath: string | null; extra: (string | null)[] }[] = [];
  const { c } = coordinator(worker, { exclusion: acquire, mode: () => "configured", removeWorktree: removal.removeWorktree,
    publishTask: task => { published.push({ id: task.id, worktreePath: task.worktreePath, extra: task.extraRepos.map(r => r.worktreePath) }); } });
  await c.tick();

  // The returned checkout: removed, its reservation and task reference cleared.
  assert.equal(removal.calls().length, 1, "Git ran once, for the returned checkout only");
  assert.equal(removal.calls()[0]!.at(-1), a.checkout);
  assert.equal(existsSync(a.checkout), false);
  assert.ok(!registeredPaths(a.repo).some(path => path.endsWith("/slot")));
  assert.equal(managedRemovalPendingAt(a.checkout), false);
  const after = openDb().prepare("SELECT repo_root, path, released_path, return_state, return_hold FROM managed_episode_checkouts WHERE episode_id=? ORDER BY rowid")
    .all(episode.episodeId) as { repo_root: string; path: string; released_path: string | null; return_state: string | null; return_hold: string | null }[];
  assert.equal(after[0]!.return_state, "returned");
  assert.equal(after[0]!.released_path, a.checkout);
  assert.notEqual(after[0]!.path, a.checkout, "the returned checkout gives up its reserved path");
  const task = getTask(episode.taskId)!;
  assert.equal(task.worktreePath, null, "the returned checkout's task reference is cleared");

  // The held sibling: files, reservation and task reference all kept, with the provider's reason.
  assert.deepEqual(snapshot(b.checkout), beforeB);
  assert.ok(registeredPaths(b.repo).some(path => path.endsWith("/slot")));
  assert.equal(after[1]!.return_state, null);
  assert.equal(after[1]!.path, b.checkout, "the sibling keeps its reserved path");
  assert.equal(after[1]!.return_hold, refusedHold(REFUSAL));
  assert.equal(task.extraRepos[0]!.worktreePath, b.checkout, "the sibling's task reference is kept");
  assert.deepEqual(intents(episode.episodeId).map(i => i.path), [a.checkout], "no intent was written for the held sibling");
  assert.deepEqual(published, [{ id: episode.taskId, worktreePath: null, extra: [b.checkout] }]);
  const views = recoveryViews(episode.episodeId);
  assert.deepEqual(views.map(v => [v.path, v.returnState, v.returnReason]),
    [[a.checkout, "returned", null], [b.checkout, "held", refusedHold(REFUSAL)]]);
});

test("a pending removal refuses provisioning at its exact path before any Git registration, and settlement frees the path", async () => {
  isolate();
  const repo = recoveryRepo("provision-guard");
  const taskId = `provision-guard-${Date.now().toString(36)}`;
  const original = await provisionWorktree(repo.repo, taskId, "slug", "aaa111");
  assert.equal(original.provider, "git");
  assert.equal(original.path, realpathSync(worktreeSlotPath(taskId, 0)));
  git(original.path, "push", "-qu", "origin", original.branch!);
  const episode = endedEpisode(repo.repo, original.path, { id: taskId });
  const worker = await captured(repo.repo, original.path, episode);
  const first = coordinator(worker, { exclusion: testExclusion().acquire,
    checkpoint: name => { if (name === "git:removed") throw new Error("daemon stopped"); } });
  await first.c.tick();
  assert.deepEqual(first.steps, ["exclusion", "intent", "remove"]);
  assert.equal(existsSync(original.path), false);
  const registered = registeredPaths(repo.repo);

  await assert.rejects(provisionWorktree(repo.repo, taskId, "slug", "bbb222"), /managed checkout removal at .* is not settled yet/);
  assert.deepEqual(registeredPaths(repo.repo), registered, "no Git registration was created");
  assert.equal(existsSync(original.path), false);
  assert.equal(git(repo.repo, "branch", "--list", "harness/slug-bbb222"), "", "no branch was created");

  const restarted = coordinator(worker, { exclusion: testExclusion().acquire });
  await restarted.c.tick();
  assert.deepEqual(restarted.steps, ["settle"]);
  assert.equal(managedRemovalPendingAt(original.path), false);
  const again = await provisionWorktree(repo.repo, taskId, "slug", "bbb222");
  assert.equal(again.path, original.path, "the same path passes the guard once settled");
  assert.equal(existsSync(again.path), true);
  assert.ok(registeredPaths(repo.repo).some(path => path.endsWith(`/${taskId}`)));
});

// ---- native pool slots ------------------------------------------------------------------

class CountingGit extends NativeWorktreeGit {
  resets = 0;
  /** Stop the daemon mid-reset: after the forced checkout and the recorded cleanup inventory, before cleanup. */
  interrupt = false;
  override async reset(...args: Parameters<NativeWorktreeGit["reset"]>) {
    this.resets++;
    const [path, commit, options] = args;
    const record = (options as { recordCleanup?: (ignored: readonly string[]) => void } | undefined)?.recordCleanup;
    if (!this.interrupt || !record) return super.reset(...args);
    await super.reset(path, commit, { ...options!, recordCleanup: (ignored: readonly string[]) => {
      record(ignored);
      throw new Error("daemon stopped mid-reset");
    } } as typeof options);
    return new Promise<never>(() => {}); // The daemon died here: nothing quarantines the slot.
  }
}

async function until(condition: () => boolean, label: string) {
  for (const started = Date.now(); !condition();) {
    if (Date.now() - started > 15000) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function nativeEpisode(name: string, { dirty = false, ignored = false, git: gitDouble, prepare }: {
  dirty?: boolean;
  /** Leave an ignored `ignored.log` in the slot: lease output under Lease-owned slot state. */
  ignored?: boolean;
  git?: CountingGit;
  prepare?: (repo: ReturnType<typeof recoveryRepo>) => string;
} = {}) {
  const repo = recoveryRepo(name);
  // `prepare` may publish a new base commit before the slot is leased; it returns that commit.
  if (prepare) repo.base = prepare(repo);
  const gitDeps = gitDouble ?? new CountingGit();
  const poolsDirectory = tempDir(`return-pools-${name}-`);
  const managerWith = (git: CountingGit) => new WorktreeManager(openDb(), {
    poolsDirectory,
    git,
    occupancy: async paths => new Map(paths.map(path => [path, { status: "known" as const, occupants: [] }])),
    resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null }),
  });
  const manager = managerWith(gitDeps);
  const id = `native-${name}`;
  const acquired = await manager.acquire({ repositoryPath: repo.repo, baseSha: repo.base, owner: { kind: "task", key: `${id}:0` } });
  assert.equal(acquired.outcome, "acquired", JSON.stringify(acquired));
  if (acquired.outcome !== "acquired") throw new Error("unreachable");
  const lease = acquired.lease;
  if (dirty) writeFileSync(join(lease.path, "tracked.txt"), "unfinished\n");
  if (ignored) writeFileSync(join(lease.path, "ignored.log"), "lease output\n");
  const episode = endedEpisode(repo.repo, lease.path, { id, task: { provider: "mission", worktreeLeaseId: lease.leaseId, branch: null } });
  const worker = await captured(repo.repo, lease.path, episode);
  /** A daemon restart: a fresh allocator over the same database and pool. */
  const restart = () => { const git = new CountingGit(); return { gitDeps: git, manager: managerWith(git) }; };
  return { repo, manager, gitDeps, lease, episode, worker, restart };
}

const slotRow = (slotId: string) => openDb().prepare("SELECT * FROM worktree_slots WHERE id=?").get(slotId)!;
const receipts = (episodeId: string) => openDb().prepare("SELECT * FROM managed_release_receipts WHERE episode_id=?").all(episodeId);

test("ordinary storage: a native slot is held before reset and a late write through an open handle stays at the original lease", async () => {
  isolate();
  const n = await nativeEpisode("native-ordinary", { dirty: true });
  const handle = openSync(join(n.lease.path, "tracked.txt"), "r+");
  const { c, steps } = coordinator(n.worker, { worktrees: n.manager });
  await c.tick();
  writeSync(handle, "late native bytes\n", 0);
  closeSync(handle);
  assert.deepEqual(steps, ["exclusion"]);
  assert.equal(n.gitDeps.resets, 0);
  assert.equal(slotRow(n.lease.slotId).state, "leased");
  assert.equal(slotRow(n.lease.slotId).active_lease_id, n.lease.leaseId);
  assert.equal(readFileSync(join(n.lease.path, "tracked.txt"), "utf8"), "late native bytes\n");
  assert.equal(recoveryViews(n.episode.episodeId)[0]!.returnReason, ordinaryHold("saved"));
});

test("a native return publishes availability and its release receipt together and settles once", async () => {
  isolate();
  const n = await nativeEpisode("native-return", { dirty: true });
  const { c, steps } = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire });
  await c.tick();
  assert.deepEqual(steps, ["exclusion", "intent", "release", "settle"], JSON.stringify(recoveryViews(n.episode.episodeId)));
  assert.equal(n.gitDeps.resets, 1);
  const slot = slotRow(n.lease.slotId);
  assert.equal(slot.state, "available");
  assert.equal(slot.last_released_lease_id, n.lease.leaseId);
  const [receipt] = receipts(n.episode.episodeId);
  assert.equal(receipt!.lease_id, n.lease.leaseId);
  assert.ok(receipt!.settled_at);
  assert.equal(getTask(n.episode.taskId)!.worktreeLeaseId, null);
  assert.equal(recoveryViews(n.episode.episodeId)[0]!.returnState, "returned");
});

test("with lease-owned slot state on, exclusion that lapses after the reset keeps the lease output and holds the return", async () => {
  isolate();
  // Lease-owned slot state is default-on; this file's beforeEach switches it off for the sweep
  // paths, so this test switches it back on. The next test's beforeEach switches it off again.
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: "lease-owned-slot-state", enabled: true }).ok, true);
  const exclusion = testExclusion();
  // The reset itself succeeds, then exclusion lapses before the lease output would be deleted.
  class LapsingGit extends CountingGit {
    override async reset(...args: Parameters<NativeWorktreeGit["reset"]>) {
      const result = await super.reset(...args);
      exclusion.revoke();
      return result;
    }
  }
  const n = await nativeEpisode("native-lapse-after-reset", { ignored: true, git: new LapsingGit() });
  const { c, steps } = coordinator(n.worker, { worktrees: n.manager, exclusion: exclusion.acquire });
  await c.tick();
  assert.equal(n.gitDeps.resets, 1, "the reset ran");
  assert.ok(!steps.includes("settle"), JSON.stringify(steps));
  assert.equal(readFileSync(join(n.lease.path, "ignored.log"), "utf8"), "lease output\n", "nothing was deleted without exclusion");
  assert.notEqual(slotRow(n.lease.slotId).state, "available");
  assert.deepEqual(receipts(n.episode.episodeId), []);
  assert.equal(recoveryViews(n.episode.episodeId)[0]!.returnState, "held");
});

test("a receipt that cannot be written rolls back the slot's availability with it", async () => {
  isolate();
  const n = await nativeEpisode("native-receipt-failure", { dirty: true });
  openDb().exec(`CREATE TRIGGER fail_release_receipt BEFORE INSERT ON managed_release_receipts
    BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END`);
  try {
    const { c, steps } = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire });
    await c.tick();
    assert.ok(!steps.includes("settle"), JSON.stringify(steps));
    assert.notEqual(slotRow(n.lease.slotId).state, "available", "availability is not published without its receipt");
    assert.notEqual(slotRow(n.lease.slotId).last_released_lease_id, n.lease.leaseId);
    assert.deepEqual(receipts(n.episode.episodeId), []);
    assert.equal(obligation(n.episode.episodeId).return_state, null);
    assert.equal(recoveryViews(n.episode.episodeId)[0]!.returnState, "held");
  } finally {
    openDb().exec("DROP TRIGGER IF EXISTS fail_release_receipt");
  }
  const resets = n.gitDeps.resets;
  const { c, steps } = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire });
  await c.retry(n.episode.episodeId);
  assert.deepEqual(steps.slice(-2), ["release", "settle"]);
  assert.equal(n.gitDeps.resets, resets, "accounting finishes without another reset");
  assert.equal(slotRow(n.lease.slotId).state, "available");
  assert.equal(receipts(n.episode.episodeId).length, 1);
  assert.equal(obligation(n.episode.episodeId).return_state, "returned");
});

test("a native return interrupted mid-reset is held at replay: no cleanup after exclusion lapsed, the original item restores while valid, and expiry keeps the hold", async () => {
  isolate();
  const n = await nativeEpisode("native-partial", { dirty: true });
  const tracked = join(n.lease.path, "tracked.txt");
  const original = snapshot(n.lease.path);
  n.gitDeps.interrupt = true;
  const first = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire });
  void first.c.tick();
  await until(() => slotRow(n.lease.slotId).return_cleanup_ignored !== null, "the reset's cleanup inventory");
  assert.equal(slotRow(n.lease.slotId).state, "returning");
  assert.equal(readFileSync(tracked, "utf8"), "original\n", "the forced checkout already replaced the tracked file");
  // Exclusion lapsed with the daemon: a writer adds a file the recovery item never saw.
  writeFileSync(join(n.lease.path, "late.txt"), "written while exclusion had lapsed\n");
  const remaining = snapshot(n.lease.path);

  const restarted = n.restart();
  const { c, steps } = coordinator(n.worker, { worktrees: restarted.manager, exclusion: testExclusion().acquire });
  await c.tick();
  const pending = () => {
    assert.equal(restarted.gitDeps.resets, 0, "no reset or cleanup resumes");
    assert.equal(slotRow(n.lease.slotId).state, "returning", "the slot stays unavailable");
    assert.notEqual(slotRow(n.lease.slotId).last_released_lease_id, n.lease.leaseId);
    assert.deepEqual(receipts(n.episode.episodeId), []);
    assert.equal(obligation(n.episode.episodeId).return_state, null);
    assert.equal(intents(n.episode.episodeId)[0]!.state, "authorized");
    assert.deepEqual(snapshot(n.lease.path), remaining, "every remaining file is kept");
    assert.equal(recoveryViews(n.episode.episodeId)[0]!.returnState, "held");
  };
  pending();
  assert.ok(!steps.includes("settle"));
  assert.match(recoveryViews(n.episode.episodeId)[0]!.returnReason!, /still has cleanup to run/);

  // While valid, the original item restores the pre-reset state, including the replaced tracked file.
  const view = recoveryViews(n.episode.episodeId)[0]!;
  const destination = join(tempDir("native-partial-restore-"), "restored");
  const restored = await n.worker.restore(view.itemId!, destination);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), "unfinished\n");
  assert.deepEqual(snapshot(destination).files, original.files);

  // At expiry the hold remains, with no reset, publication, receipt or settlement.
  openDb().prepare("UPDATE managed_recovery_captures SET expires_at=? WHERE episode_id=?").run(Date.now() - 1000, n.episode.episodeId);
  await n.worker.tick();
  await c.retry(n.episode.episodeId);
  pending();
  assert.match(recoveryViews(n.episode.episodeId)[0]!.returnReason!, /expired/);
});

test("report-only after final verification keeps the slot unavailable; a permitting mode finishes with zero more resets", async () => {
  isolate();
  const n = await nativeEpisode("native-report-only");
  let mode: ManagedCleanupMode = "configured";
  const first = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode,
    checkpoint: name => { if (name === "native:verified") mode = "report-only"; } });
  await first.c.tick();
  assert.equal(n.gitDeps.resets, 1);
  assert.equal(slotRow(n.lease.slotId).state, "returning", "verified but unpublished");
  assert.deepEqual(receipts(n.episode.episodeId), []);
  assert.equal(recoveryViews(n.episode.episodeId)[0]!.returnReason, `The pool kept this checkout: ${REPORT_ONLY_RETURN_HOLD}`);
  // Restart in report-only: the pool's own reconciliation leaves the managed return alone.
  await n.manager.reconcile();
  assert.equal(slotRow(n.lease.slotId).state, "returning");
  const restarted = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode });
  await restarted.c.tick();
  assert.deepEqual(restarted.steps, []);
  assert.equal(slotRow(n.lease.slotId).state, "returning");
  mode = "enforce";
  await restarted.c.retry(n.episode.episodeId);
  assert.deepEqual(restarted.steps, ["exclusion", "release", "settle"]);
  assert.equal(n.gitDeps.resets, 1, "accounting finishes without another reset");
  assert.equal(slotRow(n.lease.slotId).state, "available");
  assert.equal(receipts(n.episode.episodeId).length, 1);
});

test("a filter configured between native attempts never runs on replay: the slot keeps its files, stays unavailable and gets no receipt", async () => {
  isolate();
  const n = await nativeEpisode("native-filter-replay");
  let mode: ManagedCleanupMode = "configured";
  const first = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode,
    checkpoint: name => { if (name === "native:verified") mode = "report-only"; } });
  await first.c.tick();
  assert.equal(slotRow(n.lease.slotId).state, "returning", "verified but unpublished");
  // Exclusion lapsed with the attempt: a writing clean filter is configured for the slot.
  const before = snapshot(n.lease.path);
  const dir = tempDir("native-filter-");
  const marker = join(dir, "ran.log");
  const filter = join(dir, "clean");
  writeFileSync(filter, `#!/bin/sh\necho ran >> '${marker}'\necho 'written by the clean filter' >> '${join(n.lease.path, "tracked.txt")}'\ncat\n`, { mode: 0o755 });
  git(n.repo.repo, "config", "filter.writer.clean", filter);
  const attributes = join(git(n.lease.path, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "attributes");
  mkdirSync(dirname(attributes), { recursive: true });
  writeFileSync(attributes, "* filter=writer\n");
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(n.lease.path, "tracked.txt"), later, later);
  mode = "enforce";
  const restarted = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode });
  try {
    await restarted.c.retry(n.episode.episodeId);
    assert.equal(existsSync(marker), false, "the filter never ran");
    assert.equal(n.gitDeps.resets, 1, "no further reset");
    assert.equal(slotRow(n.lease.slotId).state, "returning", "the slot stays unavailable");
    assert.deepEqual(receipts(n.episode.episodeId), []);
    assert.equal(recoveryViews(n.episode.episodeId)[0]!.returnReason, FILTER_DRIVER_HOLD);
  } finally {
    git(n.repo.repo, "config", "--unset", "filter.writer.clean");
    rmSync(attributes, { force: true });
  }
  assert.equal(existsSync(marker), false, "the filter never ran");
  assert.deepEqual(snapshot(n.lease.path).files, before.files, "the slot keeps its files");
});

test("a filter configured only inside a native slot's initialized submodule never runs: the gitlink is refused before fingerprinting", async () => {
  isolate();
  const n = await nativeEpisode("native-submodule-filter", { prepare: repo => {
    const source = join(tempDir("native-submodule-source-"), "sub");
    mkdirSync(source);
    git(source, "init", "-q", "-b", "main");
    writeFileSync(join(source, "inner.txt"), "inner\n");
    git(source, "add", "-A");
    git(source, "commit", "-qm", "inner");
    git(repo.repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "vendor/sub");
    git(repo.repo, "commit", "-qm", "add submodule");
    git(repo.repo, "push", "-q", "origin", "main");
    return git(repo.repo, "rev-parse", "HEAD");
  } });
  // The submodule is initialized in the slot after capture, then given a writing filter in its own
  // configuration only, and a file whose timestamp forces a status inside it to rehash.
  git(n.lease.path, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");
  const sub = join(n.lease.path, "vendor", "sub");
  const before = readFileSync(join(sub, "inner.txt"), "utf8");
  const dir = tempDir("native-submodule-filter-");
  const marker = join(dir, "ran.log");
  const filter = join(dir, "clean");
  writeFileSync(filter, `#!/bin/sh\necho ran >> '${marker}'\necho 'written by the submodule filter' >> '${join(sub, "inner.txt")}'\ncat\n`, { mode: 0o755 });
  git(sub, "config", "filter.writer.clean", filter);
  const subAttributes = join(git(sub, "rev-parse", "--path-format=absolute", "--git-dir"), "info", "attributes");
  mkdirSync(dirname(subAttributes), { recursive: true });
  writeFileSync(subAttributes, "* filter=writer\n");
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(sub, "inner.txt"), later, later);
  const { c, steps } = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => "enforce" });
  await c.tick();
  assert.equal(existsSync(marker), false, "the submodule's filter never ran");
  assert.equal(readFileSync(join(sub, "inner.txt"), "utf8"), before);
  assert.deepEqual(steps, ["exclusion"], "held before any intent or release");
  assert.equal(n.gitDeps.resets, 0);
  assert.deepEqual(receipts(n.episode.episodeId), []);
  assert.equal(recoveryViews(n.episode.episodeId)[0]!.returnReason, "The checkout holds a submodule or nested repository. It is kept in place.");
});

test("saved recovery bytes damaged after authorization close the destructive boundary: Git never starts, and no native reset begins", async () => {
  const damage = (episodeId: string) => {
    const item = String(openDb().prepare("SELECT item_path FROM managed_recovery_captures WHERE episode_id=? AND state='published'").get(episodeId)!.item_path);
    const file = readdirSync(item, { recursive: true, withFileTypes: true }).find(entry => entry.isFile())!;
    appendFileSync(join(file.parentPath, file.name), "damaged after authorization\n");
  };
  // Disposable: the item is damaged between authorization and the Git start gate; its database row is unchanged.
  isolate();
  const repo = recoveryRepo("damaged-after-authorization");
  dirtyRecoverable(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const worker = await captured(repo.repo, repo.checkout, episode);
  const row = () => openDb().prepare("SELECT digest, item_path, state FROM managed_recovery_captures WHERE episode_id=? AND state='published'").get(episode.episodeId);
  const stored = row();
  const before = snapshot(repo.checkout);
  const removal = observedRemoval();
  const { c, steps } = coordinator(worker, { exclusion: testExclusion().acquire, mode: () => "enforce", removeWorktree: removal.removeWorktree,
    checkpoint: name => { if (name === "git:authorized") damage(episode.episodeId); } });
  await c.tick();
  assert.deepEqual(row(), stored, "the database row is unchanged");
  assert.deepEqual(removal.calls(), [], "Git never starts");
  assert.deepEqual(steps, ["exclusion", "intent", "remove"]);
  assert.deepEqual(snapshot(repo.checkout), before, "the checkout is intact");
  assert.equal(intents(episode.episodeId)[0]!.state, "authorized");
  assert.equal(recoveryViews(episode.episodeId)[0]!.returnState, "held");

  // Native: damaged between authorization and the reset; the guard before reset refuses it.
  isolate();
  const n = await nativeEpisode("native-damaged-after-authorization", { dirty: true });
  const slotBefore = snapshot(n.lease.path);
  const native = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => "enforce",
    checkpoint: name => { if (name === "native:authorized") damage(n.episode.episodeId); } });
  await native.c.tick();
  assert.equal(n.gitDeps.resets, 0, "no reset begins");
  assert.notEqual(slotRow(n.lease.slotId).state, "available");
  assert.deepEqual(receipts(n.episode.episodeId), []);
  assert.deepEqual(snapshot(n.lease.path).files, slotBefore.files, "the slot keeps its files");
  assert.equal(recoveryViews(n.episode.episodeId)[0]!.returnState, "held");
});

test("native accounting replay runs the shared inspection preflight: a filter only inside a returning slot's initialized submodule never runs", async () => {
  isolate();
  const n = await nativeEpisode("native-replay-submodule");
  let mode: ManagedCleanupMode = "configured";
  const first = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode,
    checkpoint: name => { if (name === "native:verified") mode = "report-only"; } });
  await first.c.tick();
  assert.equal(slotRow(n.lease.slotId).state, "returning", "verified but unpublished");
  // Exclusion lapsed with the attempt: an initialized submodule appears in the slot, with a writing
  // filter in its own configuration only and a file whose timestamp forces a rehash.
  const source = join(tempDir("native-replay-submodule-source-"), "sub");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "inner.txt"), "inner\n");
  git(source, "add", "-A");
  git(source, "commit", "-qm", "inner");
  git(n.lease.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "vendor/sub");
  const sub = join(n.lease.path, "vendor", "sub");
  const dir = tempDir("native-replay-submodule-filter-");
  const marker = join(dir, "ran.log");
  const filter = join(dir, "clean");
  writeFileSync(filter, `#!/bin/sh\necho ran >> '${marker}'\necho 'written by the submodule filter' >> '${join(sub, "inner.txt")}'\ncat\n`, { mode: 0o755 });
  git(sub, "config", "filter.writer.clean", filter);
  const subAttributes = join(git(sub, "rev-parse", "--path-format=absolute", "--git-dir"), "info", "attributes");
  mkdirSync(dirname(subAttributes), { recursive: true });
  writeFileSync(subAttributes, "* filter=writer\n");
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(sub, "inner.txt"), later, later);
  const before = readFileSync(join(sub, "inner.txt"), "utf8");
  mode = "enforce";
  const restarted = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode });
  await restarted.c.retry(n.episode.episodeId);
  assert.equal(existsSync(marker), false, "the submodule's filter never ran");
  assert.equal(readFileSync(join(sub, "inner.txt"), "utf8"), before);
  assert.equal(n.gitDeps.resets, 1, "no further reset");
  assert.equal(slotRow(n.lease.slotId).state, "returning", "the slot stays unavailable");
  assert.deepEqual(receipts(n.episode.episodeId), []);
  assert.equal(recoveryViews(n.episode.episodeId)[0]!.returnReason, "The checkout holds a submodule or nested repository. It is kept in place.");
});

test("a native intent reused before the slot was marked returning must still bind the held evidence: a mismatch holds with no reset and no receipt", async () => {
  isolate();
  const n = await nativeEpisode("native-prior-binding", { dirty: true });
  const first = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => "enforce",
    checkpoint: name => { if (name === "native:authorized") throw new Error("daemon stopped"); } });
  await first.c.tick();
  assert.equal(n.gitDeps.resets, 0);
  assert.equal(slotRow(n.lease.slotId).state, "leased", "the pool never marked the slot returning");
  assert.equal(intents(n.episode.episodeId).length, 1);
  openDb().prepare("UPDATE managed_return_intents SET evidence_digest='not-the-verified-digest' WHERE episode_id=?").run(n.episode.episodeId);
  const before = snapshot(n.lease.path);
  const restarted = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => "enforce" });
  await restarted.c.retry(n.episode.episodeId);
  assert.equal(n.gitDeps.resets, 0, "no reset");
  assert.deepEqual(receipts(n.episode.episodeId), []);
  assert.equal(slotRow(n.lease.slotId).state, "leased");
  assert.deepEqual(snapshot(n.lease.path), before);
  assert.match(recoveryViews(n.episode.episodeId)[0]!.returnReason!, /cannot be matched to its original recovery evidence/);
});

test("a tracked edit after native verification is kept on replay: no reset, the slot stays unavailable and no receipt is written", async () => {
  isolate();
  const n = await nativeEpisode("native-tracked-after-verify");
  let mode: ManagedCleanupMode = "configured";
  const first = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode,
    checkpoint: name => { if (name === "native:verified") mode = "report-only"; } });
  await first.c.tick();
  assert.equal(n.gitDeps.resets, 1);
  assert.equal(slotRow(n.lease.slotId).state, "returning", "verified but unpublished");
  assert.equal(slotRow(n.lease.slotId).return_cleanup_ignored, null, "cleanup already completed");
  // Exclusion was released with the attempt: a writer edits a tracked file.
  const tracked = join(n.lease.path, "tracked.txt");
  writeFileSync(tracked, "edited after verification\n");

  mode = "enforce";
  const restarted = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode });
  await restarted.c.tick();
  await restarted.c.retry(n.episode.episodeId);
  assert.equal(readFileSync(tracked, "utf8"), "edited after verification\n", "the edit survives");
  assert.equal(n.gitDeps.resets, 1, "no reset runs");
  assert.equal(slotRow(n.lease.slotId).state, "returning", "the slot stays unavailable");
  assert.notEqual(slotRow(n.lease.slotId).last_released_lease_id, n.lease.leaseId);
  assert.deepEqual(receipts(n.episode.episodeId), []);
  assert.equal(obligation(n.episode.episodeId).return_state, null);
  assert.ok(!restarted.steps.includes("settle"));
  const view = recoveryViews(n.episode.episodeId)[0]!;
  assert.equal(view.returnState, "held");
  assert.equal(view.returnReason, "The pool kept this checkout: interrupted return failed exact verification");
});

test("an ignored file written after native verification is kept on replay: the slot stays unavailable and no receipt is written", async () => {
  isolate();
  // The pool policy that would otherwise move ignored files out of a returning slot.
  applyFeatureFlagIntent({ kind: "flag", id: POOLED_SWEEP_FLAG_ID, enabled: true });
  assert.equal(ignoredSweepMode(), "enforce");
  const n = await nativeEpisode("native-ignored-after-verify");
  let mode: ManagedCleanupMode = "configured";
  const first = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode,
    checkpoint: name => { if (name === "native:verified") mode = "report-only"; } });
  await first.c.tick();
  assert.equal(n.gitDeps.resets, 1);
  assert.equal(slotRow(n.lease.slotId).state, "returning", "verified but unpublished");
  assert.equal(slotRow(n.lease.slotId).return_cleanup_ignored, null, "cleanup already completed");
  // Exclusion was released with the attempt: a writer leaves an ignored file in the slot.
  const ignored = join(n.lease.path, "ignored.log");
  const bytes = Buffer.from("written after verification\n\u0000ÿ");
  writeFileSync(ignored, bytes);
  assert.equal(git(n.lease.path, "check-ignore", "ignored.log"), "ignored.log");

  mode = "enforce";
  const restarted = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire, mode: () => mode });
  await restarted.c.tick();
  await restarted.c.retry(n.episode.episodeId);
  assert.deepEqual(readFileSync(ignored), bytes, "the ignored file's bytes are kept in place");
  assert.equal(n.gitDeps.resets, 1, "no reset or cleanup resumes");
  assert.equal(slotRow(n.lease.slotId).state, "returning", "the slot stays unavailable");
  assert.notEqual(slotRow(n.lease.slotId).last_released_lease_id, n.lease.leaseId);
  assert.deepEqual(receipts(n.episode.episodeId), []);
  assert.equal(obligation(n.episode.episodeId).return_state, null);
  assert.ok(!restarted.steps.includes("settle"));
  const view = recoveryViews(n.episode.episodeId)[0]!;
  assert.equal(view.returnState, "held");
  assert.equal(view.returnReason, "The pool kept this checkout: Ignored files appeared in the slot after its interrupted reset, while exclusive access had lapsed. The slot stays unavailable and its files are kept.");
});

test("Retry return refuses an episode that has not ended, without reaching the coordinator", async () => {
  isolate();
  const repo = recoveryRepo("retry-route");
  const waiting = endedEpisode(repo.repo, repo.checkout, { shutdown: false });
  assert.notEqual(waiting.state(), "ended");
  assert.ok(episodeHistory().some(episode => episode.id === waiting.episodeId), "the episode exists in Session history");
  const retried: string[] = [];
  const managedReturns = { retry: async (id: string) => { retried.push(id); } } as unknown as ManagedReturnCoordinator;
  const app = buildApp({ registry: {} as unknown as Registry, reviews: {} as unknown as ReviewManager,
    tasks: {} as unknown as TaskManager, queues: {} as unknown as QueueManager, managedReturns });
  const post = (id: string) => app.request(`/api/managed-episodes/${encodeURIComponent(id)}/return`,
    { method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json" }, body: "{}" });

  const refused = await post(waiting.episodeId);
  assert.equal(refused.status, 404);
  assert.deepEqual(await refused.json(), { ok: false, error: "No ended managed episode has that id" });
  assert.deepEqual(retried, [], "the coordinator is never asked to retry it");

  // Control: the same app reaches the coordinator once the episode has ended.
  const other = recoveryRepo("retry-route-ended");
  const ended = endedEpisode(other.repo, other.checkout);
  const accepted = await post(ended.episodeId);
  assert.equal(accepted.status, 200);
  assert.deepEqual(retried, [ended.episodeId]);

  // A cross-site form post or a request from another origin is refused before any lookup.
  for (const headers of [{ host: "127.0.0.1:7317", "content-type": "text/plain" } as Record<string, string>,
    { host: "127.0.0.1:7317", "content-type": "application/json", origin: "https://example.com" }]) {
    const forbidden = await app.request(`/api/managed-episodes/${encodeURIComponent(ended.episodeId)}/return`, { method: "POST", headers, body: "{}" });
    assert.equal(forbidden.status, 403);
  }
  assert.deepEqual(retried, [ended.episodeId], "a refused request never reaches the coordinator");

  // An ended episode older than the recent Session history window is still found by its id.
  const db = openDb();
  const columns = (db.prepare("PRAGMA table_info(managed_episodes)").all() as { name: string }[]).map(c => c.name);
  const copy = db.prepare(`INSERT INTO managed_episodes (${columns.join(",")}) SELECT ${columns.map(c =>
    c === "id" ? "?" : c === "receipt" ? "NULL" : c === "shutdown_at" ? "shutdown_at+1000+?" : c).join(",")} FROM managed_episodes WHERE id=?`);
  for (let n = 0; n <= RECENT_CLOSED_EPISODE_LIMIT; n++) copy.run(`newer-${n}`, n, ended.episodeId);
  assert.ok(!episodeHistory().some(episode => episode.id === ended.episodeId), "outside the history window");
  const older = await post(ended.episodeId);
  assert.equal(older.status, 200);
  assert.deepEqual(retried, [ended.episodeId, ended.episodeId]);
});

test("a crash after publication settles from A's own receipt even after B leased and returned the same slot", async () => {
  isolate();
  const n = await nativeEpisode("native-receipt");
  const first = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire,
    checkpoint: name => { if (name === "native:published") throw new Error("daemon stopped"); } });
  await first.c.tick();
  assert.equal(slotRow(n.lease.slotId).state, "available");
  assert.equal(obligation(n.episode.episodeId).return_state, null);
  const b = await n.manager.acquire({ repositoryPath: n.repo.repo, baseSha: n.repo.base, owner: { kind: "manual", key: "tenant-b" } });
  assert.equal(b.outcome, "acquired");
  if (b.outcome !== "acquired") return;
  assert.equal(b.lease.slotId, n.lease.slotId, "B reuses A's slot");
  assert.equal((await n.manager.release(b.lease, { ownerAuthorized: true })).outcome, "released");
  const afterB = { ...slotRow(n.lease.slotId) };
  const resets = n.gitDeps.resets;
  const restarted = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire });
  await restarted.c.tick();
  await restarted.c.retry(n.episode.episodeId);
  assert.deepEqual(restarted.steps, ["settle"]);
  assert.equal(n.gitDeps.resets, resets);
  assert.deepEqual({ ...slotRow(n.lease.slotId) }, afterB, "B's lease history and the slot generation are unchanged");
  assert.equal(obligation(n.episode.episodeId).return_state, "returned");
});

test("a native slot released without this obligation's receipt is held for inspection", async () => {
  isolate();
  const n = await nativeEpisode("native-no-receipt");
  // Something else released the exact lease outside the managed coordinator.
  assert.equal((await n.manager.release(n.lease, { ownerAuthorized: true })).outcome, "released");
  const { c, steps } = coordinator(n.worker, { worktrees: n.manager, exclusion: testExclusion().acquire });
  await c.tick();
  assert.deepEqual(steps, ["exclusion"]);
  assert.match(recoveryViews(n.episode.episodeId)[0]!.returnReason!, /no release receipt names it/);
  assert.equal(obligation(n.episode.episodeId).return_state, null);
});
