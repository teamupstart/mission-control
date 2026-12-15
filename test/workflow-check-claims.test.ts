import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, before, test, type TestContext } from "node:test";
import { WorktreeClaimSchema, type WorktreeClaim } from "../src/shared/protocol.ts";
import type {
  PersonaExecutionView,
  PublishedWorkflowGraph,
  WorkflowCheckSlot,
  WorkflowCommandView,
  WorkflowContextSnapshot,
} from "../src/shared/workflow.ts";
import { emptyWorkflowCommandView } from "../src/shared/workflow.ts";
import type { LlmRunner, LlmRunnerId } from "../src/shared/llm.ts";
import { LEASE_OWNED_SLOT_STATE_FLAG_ID, POOLED_SWEEP_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { openDb } from "../src/server/db.ts";
import { CHECK_WORKTREES_DIR } from "../src/server/config.ts";
import { verifyPinnedBase } from "../src/server/dispatcher.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { Registry } from "../src/server/registry.ts";
import {
  CheckDependencyClaimError,
  CheckLeaseManager,
  CheckLeaseStore,
  type CheckClaimFailure,
} from "../src/server/workflows/check-lease.ts";
import {
  CheckRuntime,
  claimInputsChangedSinceMergeBase,
  type CheckAttemptRef,
  type ClaimInputsChanged,
} from "../src/server/workflows/check-runtime.ts";
import type { CheckSpawnOutcome } from "../src/server/workflows/check-supervisor.ts";
import {
  createCheckScheduler,
  runCheck,
  type CheckExecutionRequest,
  type CheckSlot,
} from "../src/server/workflows/checks.ts";
import { WorkflowEngine } from "../src/server/workflows/engine.ts";
import { WorkflowManager } from "../src/server/workflows/manager.ts";
import { WorkflowStore, workflowJson } from "../src/server/workflows/store.ts";
import {
  buildClaimEnvironment,
  changedFingerprintInputs,
  type ClaimStepRequest,
  type ClaimStepResult,
} from "../src/server/worktrees/claim.ts";
import { WorktreeManager, type WorktreeManagerDeps } from "../src/server/worktrees/manager.ts";
import { NativeWorktreeGit } from "../src/server/worktrees/git.ts";
import { isolatedGit } from "../src/server/worktrees/orphaned-task-checkout.ts";
import { inspectPooledCheckInputs } from "../src/server/worktrees/check-inputs.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import { deferred } from "./helpers/deferred.ts";
import { overrideFeatureFlag } from "./helpers/feature-flag-override.ts";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { stallCheckWalk, stalledCheckWalkUrl } from "./helpers/stalled-check-walk.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";

// Check attempts and the pool's dependency claim: a check lease runs the claim, the cold
// fallback runs it against its disposable tree, a failed claim never runs the Command, who owns
// the failure is decided against the merge base, the attempt gives up its check slot while it
// claims, and a run cancel stops the claim. Claim steps are fakes here: `worktree-claims.test.ts`
// already proves the real step runner, and these cases are about what a check does with it.

const db = openDb();
const leaseRows = new CheckLeaseStore(db);

// Keep the pre-promotion claim, sweep and legacy Go scan fixtures on their original path.
before(() => {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: LEASE_OWNED_SLOT_STATE_FLAG_ID, enabled: false }).ok, true);
});

afterEach(() => {
  db.exec(
    "DELETE FROM worktree_slots; DELETE FROM worktree_pools; DELETE FROM workflow_check_leases;",
  );
});

function claimOf(input: unknown): WorktreeClaim {
  return WorktreeClaimSchema.parse(input);
}

function emptyOccupancy(paths: readonly string[]): Promise<Map<string, WorktreeOccupancy>> {
  return Promise.resolve(new Map(paths.map((path) => [path, { status: "known", occupants: [] }])));
}

/** A repository whose `deps/` is ignored, with a lockfile the claim fingerprints. */
function repository(prefix: string): { origin: string; clone: string; sha: string } {
  const { origin, clone } = mkOriginAndClone(prefix);
  writeFileSync(join(origin, ".gitignore"), "deps/\n");
  writeFileSync(join(origin, "lock.txt"), "v1\n");
  gitIn(origin, "add", "-A");
  gitIn(origin, "commit", "-qm", "lockfile");
  gitIn(clone, "fetch", "-q", "origin");
  gitIn(clone, "reset", "-q", "--hard", "origin/main");
  return { origin, clone, sha: gitIn(clone, "rev-parse", "HEAD") };
}

/** A fake step runner: records where each step ran and answers with `answer`. */
function steps(answer: (request: ClaimStepRequest) => Promise<ClaimStepResult> | ClaimStepResult) {
  const ran: ClaimStepRequest[] = [];
  return {
    ran,
    runClaimStep: async (request: ClaimStepRequest) => {
      ran.push(request);
      return await answer(request);
    },
  };
}

const ok: ClaimStepResult = { outcome: "exited", code: 0, signal: null, tail: "", truncatedBytes: 0 };
const registryRefused: ClaimStepResult = {
  outcome: "exited",
  code: 1,
  signal: null,
  tail: "YN0035: 401 Unauthorized from the registry\n",
  truncatedBytes: 0,
};

/** A step that runs until it is stopped, and reports the stop. */
function untilStopped(started: () => void) {
  return (request: ClaimStepRequest) =>
    new Promise<ClaimStepResult>((resolve) => {
      started();
      const stop = () => resolve({ outcome: "stopped", tail: "stopped mid-install\n", truncatedBytes: 0 });
      if (request.signal.aborted) stop();
      else request.signal.addEventListener("abort", stop, { once: true });
    });
}

function worktrees(
  claim: WorktreeClaim | null,
  runClaimStep: WorktreeManagerDeps["runClaimStep"],
  enabled = true,
  extra: Partial<WorktreeManagerDeps> = {},
): WorktreeManager {
  return new WorktreeManager(db, {
    occupancy: emptyOccupancy,
    resolvePolicy: () => ({ enabled, maxSlots: 1, setupArgv: null, claim }),
    claimEnvironment: async (names) =>
      buildClaimEnvironment({ names, daemonEnv: process.env, daemonToken: "daemon-token", loginShell: {} }),
    runClaimStep,
    ...extra,
  });
}

function checkLeases(manager: WorktreeManager): CheckLeaseManager {
  return new CheckLeaseManager(db, { manager, verifyBase: verifyPinnedBase });
}

let seq = 0;
function attempt(): { attemptId: string; submissionId: string; nodeId: string } {
  seq += 1;
  return { attemptId: `claim-check-${seq}`, submissionId: `claim-sub-${seq}`, nodeId: "gate" };
}

const LOCK_CLAIM = claimOf({ steps: [{ argv: ["yarn", "install"] }], fingerprintPaths: ["lock.txt"] });

// ---- check leases run the claim ----------------------------------------------------------

test("a check lease runs the pool's claim in its slot, and a matching fingerprint skips it", async () => {
  const { clone, sha } = repository("mission-check-claim-runs-");
  const fake = steps(({ cwd }) => {
    mkdirSync(join(cwd, "deps"));
    writeFileSync(join(cwd, "deps/cache"), "warm");
    return ok;
  });
  const leases = checkLeases(worktrees(LOCK_CLAIM, fake.runClaimStep, true, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM, preservePaths: ["deps"] }),
  }));
  let starts = 0;

  const first = attempt();
  const path = await leases.acquireForAttempt({
    ...first,
    repoRoot: clone,
    headSha: sha,
    onClaimStart: () => { starts += 1; },
  });
  assert.equal(fake.ran.length, 1, "the check lease did not run the claim");
  assert.equal(fake.ran[0]!.cwd, path, "the claim ran somewhere other than the leased slot");
  assert.equal(starts, 1, "the attempt was not told its claim was starting");
  assert.equal(leaseRows.get(first.attemptId)?.provider, "mission");
  assert.deepEqual(await leases.releaseForAttempt(first.attemptId), { outcome: "returned" });

  const second = attempt();
  assert.equal(
    await leases.acquireForAttempt({
      ...second,
      repoRoot: clone,
      headSha: sha,
      onClaimStart: () => { starts += 1; },
    }),
    path,
  );
  assert.equal(readFileSync(join(path, "deps/cache"), "utf8"), "warm");
  assert.equal(fake.ran.length, 1, "a matching fingerprint must skip the steps");
  assert.equal(starts, 1, "a skipped claim must not release the attempt's check slot");
  assert.deepEqual(await leases.releaseForAttempt(second.attemptId), { outcome: "returned" });
});

test("a failed claim in a check lease hands the slot back and never yields a path", async () => {
  const { clone, sha } = repository("mission-check-claim-fails-");
  const fake = steps(() => registryRefused);
  const wm = worktrees(LOCK_CLAIM, fake.runClaimStep);
  const leases = checkLeases(wm);
  const ref = attempt();

  const error = await leases.acquireForAttempt({ ...ref, repoRoot: clone, headSha: sha }).then(
    () => assert.fail("a failed claim returned a path to run the Command in"),
    (err: unknown) => err,
  );
  assert.ok(error instanceof CheckDependencyClaimError, String(error));
  assert.equal(error.failure.warning.tail, registryRefused.tail);
  assert.match(error.failure.warning.reason, /exited with code 1/);
  assert.deepEqual(error.failure.fingerprintPaths, ["lock.txt"]);
  // Cleanup precedes classification: the row is gone and the slot is back in the pool, with
  // its fingerprint cleared so the next lease runs the claim again.
  assert.equal(leaseRows.get(ref.attemptId), null);
  assert.deepEqual(leases.pinnedPaths(), []);
  const [slot] = wm.store.slots();
  assert.equal(slot?.state, "available");
  assert.equal(slot?.depsState, "failed");
  assert.equal(slot?.depsFingerprint, null);
});

test("the cold check fallback runs the claim against its disposable tree", async () => {
  const { clone, sha } = repository("mission-check-claim-cold-");
  const fake = steps(() => ok);
  const leases = checkLeases(worktrees(LOCK_CLAIM, fake.runClaimStep, false));
  const ref = attempt();
  let starts = 0;

  const path = await leases.acquireForAttempt({
    ...ref,
    repoRoot: clone,
    headSha: sha,
    onClaimStart: () => { starts += 1; },
  });
  assert.equal(leaseRows.get(ref.attemptId)?.provider, "git");
  assert.ok(path.startsWith(realpathSync(CHECK_WORKTREES_DIR)), path);
  assert.equal(fake.ran.length, 1, "the cold fallback did not run the claim");
  assert.equal(fake.ran[0]!.cwd, path);
  assert.equal(starts, 1);
  assert.deepEqual(await leases.releaseForAttempt(ref.attemptId), { outcome: "returned" });
  assert.equal(existsSync(path), false);
});

test("a failed claim in the cold fallback removes its tree before reporting the failure", async () => {
  const { clone, sha } = repository("mission-check-claim-cold-fails-");
  const fake = steps(() => registryRefused);
  const leases = checkLeases(worktrees(LOCK_CLAIM, fake.runClaimStep, false));
  const ref = attempt();

  await assert.rejects(
    () => leases.acquireForAttempt({ ...ref, repoRoot: clone, headSha: sha }),
    (err: unknown) => err instanceof CheckDependencyClaimError && err.failure.warning.tail === registryRefused.tail,
  );
  assert.equal(fake.ran.length, 1);
  assert.equal(existsSync(fake.ran[0]!.cwd), false, "the disposable tree outlived its failed claim");
  assert.equal(leaseRows.get(ref.attemptId), null);
});

test("a claim that rewrites a tracked file in the cold fallback is never handed to the Command", async () => {
  const { clone, sha } = repository("mission-check-claim-cold-dirty-");
  const fake = steps((request) => {
    writeFileSync(join(request.cwd, "lock.txt"), "rewritten\n");
    return ok;
  });
  const leases = checkLeases(worktrees(LOCK_CLAIM, fake.runClaimStep, false));
  const ref = attempt();
  await assert.rejects(
    () => leases.acquireForAttempt({ ...ref, repoRoot: clone, headSha: sha }),
    (err: unknown) => !(err instanceof CheckDependencyClaimError) && /cleanliness/.test(String(err)),
  );
  assert.equal(existsSync(fake.ran[0]!.cwd), false);
  assert.equal(leaseRows.get(ref.attemptId), null);
});

test("a failed claim that also dirties the cold fallback's tree is still a dependency failure", async () => {
  const { clone, sha } = repository("mission-check-claim-cold-dirty-fails-");
  const fake = steps((request) => {
    writeFileSync(join(request.cwd, "lock.txt"), "half rewritten\n");
    return registryRefused;
  });
  const leases = checkLeases(worktrees(LOCK_CLAIM, fake.runClaimStep, false));
  const ref = attempt();
  await assert.rejects(
    () => leases.acquireForAttempt({ ...ref, repoRoot: clone, headSha: sha }),
    (err: unknown) => err instanceof CheckDependencyClaimError && err.failure.warning.tail === registryRefused.tail,
  );
  assert.equal(existsSync(fake.ran[0]!.cwd), false, "the dirty disposable tree outlived its failed claim");
  assert.equal(leaseRows.get(ref.attemptId), null);
});

test("the cold fallback fails closed when the repository's claim policy cannot be read", async () => {
  const { clone, sha } = repository("mission-check-claim-cold-policy-");
  const fake = steps(() => ok);
  const wm = new WorktreeManager(db, {
    occupancy: emptyOccupancy,
    // Native acquisition reads it first and refuses; the fallback's own lookup then fails too.
    resolvePolicy: () => {
      throw new Error("worktrees config is unreadable");
    },
    runClaimStep: fake.runClaimStep,
  });
  const leases = checkLeases(wm);
  const ref = attempt();
  await assert.rejects(
    () => leases.acquireForAttempt({ ...ref, repoRoot: clone, headSha: sha }),
    (err: unknown) => !(err instanceof CheckDependencyClaimError)
      && /dependency claim could not be looked up: Error: worktrees config is unreadable/.test(String(err)),
  );
  assert.deepEqual(fake.ran, [], "a claim ran without a policy");
  assert.equal(existsSync(join(realpathSync(CHECK_WORKTREES_DIR), ref.attemptId)), false, "the unproven tree was kept");
  assert.equal(leaseRows.get(ref.attemptId), null);
});

test("a repository the pool cannot identify still runs its claim in the cold fallback", async () => {
  // Relocated metadata: the clone's `.git` is a file naming a separate directory. The pool
  // refuses it, and the fallback finds the repository's claim through Git's common directory.
  const { origin } = repository("mission-check-claim-cold-relocated-");
  const root = realpathSync(join(origin, ".."));
  const metadata = join(root, "relocated-metadata");
  const relocated = join(root, "relocated-clone");
  gitIn(root, "clone", "-q", "--separate-git-dir", metadata, origin, relocated);
  const sha = gitIn(relocated, "rev-parse", "HEAD");
  const fake = steps(() => ok);
  const asked: string[] = [];
  const wm = new WorktreeManager(db, {
    occupancy: emptyOccupancy,
    resolvePolicy: (commonDirectory) => {
      asked.push(commonDirectory);
      return { enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM };
    },
    claimEnvironment: async (names) =>
      buildClaimEnvironment({ names, daemonEnv: process.env, daemonToken: "daemon-token", loginShell: {} }),
    runClaimStep: fake.runClaimStep,
  });
  const leases = checkLeases(wm);
  const ref = attempt();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: relocated, headSha: sha });
  assert.equal(leaseRows.get(ref.attemptId)?.provider, "git");
  assert.deepEqual(asked, [realpathSync(metadata)]);
  assert.equal(fake.ran.length, 1, "the relocated repository's claim did not run");
  assert.equal(fake.ran[0]!.cwd, path);
  assert.deepEqual(await leases.releaseForAttempt(ref.attemptId), { outcome: "returned" });
});

for (const pooled of [true, false]) {
  test(`expiry during lease preparation defers the claim and returns the tree (${pooled ? "pool slot" : "cold fallback"})`, async (t) => {
    const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
    const { clone, sha } = repository(`mission-check-claim-drain-${pooled}-`);
    let admitting = true;
    let expireDuringPreparation = true;
    let slotReleases = 0;
    let spawns = 0;
    let disposablePath: string | undefined;
    t.mock.method(liveRun, "allowsStart", () => admitting);
    const fake = steps(() => ok);
    const manager = worktrees(LOCK_CLAIM, fake.runClaimStep, pooled, {
      treeBlobs: async () => {
        if (expireDuringPreparation) admitting = false;
        return { ok: true, value: [] };
      },
    });
    const claimDisposableTree = manager.claimDisposableTree.bind(manager);
    t.mock.method(manager, "claimDisposableTree", async (input: Parameters<typeof claimDisposableTree>[0]) => {
      assert.equal(leaseRows.get(input.owner.key)?.provider, "git", "the fallback has pinned its checkout");
      disposablePath = input.path;
      if (expireDuringPreparation) admitting = false;
      return claimDisposableTree(input);
    });
    const leases = checkLeases(manager);
    const runtime = new CheckRuntime(leases, {
      platform: () => ({ supported: true, note: "" }),
      leaseStore: leaseRows,
      supervise: async () => { spawns += 1; throw new Error("unexpected Command"); },
    });
    const ref = { ...attempt(), checkSlot: {
      release: () => { slotReleases += 1; }, reacquire: async () => {},
    } };
    await assert.rejects(runtime.executorFor(ref)({ ...REQUEST, repoRoot: clone, headSha: sha }), LiveRunDraining);
    assert.equal(spawns, 0);
    assert.equal(fake.ran.length, 0, "the dependency setup never starts after expiry");
    assert.equal(slotReleases, 0, "a deferred claim never borrows the check slot");
    assert.equal(leaseRows.get(ref.attemptId), null, "a confirmed return frees the attempt id for retry");
    if (!pooled) assert.ok(disposablePath && !existsSync(disposablePath));
    assert.deepEqual(leases.pinnedPaths(), []);
    assert.ok(manager.store.slots().every(slot => slot.state === "available"));

    expireDuringPreparation = false;
    admitting = true;
    const retryPath = await leases.acquireForAttempt({ ...ref, repoRoot: clone, headSha: sha });
    assert.equal(fake.ran.length, 1, "the same attempt can run its claim in the next window");
    assert.equal(fake.ran[0]!.cwd, retryPath);
    assert.deepEqual(await leases.releaseForAttempt(ref.attemptId), { outcome: "returned" });
  });

  test(`an attempt that asks for no claim runs none (${pooled ? "pool slot" : "cold fallback"})`, async () => {
    const { clone, sha } = repository(`mission-check-claim-none-${pooled}-`);
    const fake = steps(() => ok);
    const leases = checkLeases(worktrees(LOCK_CLAIM, fake.runClaimStep, pooled));
    const ref = attempt();
    let starts = 0;
    await leases.acquireForAttempt({
      ...ref,
      repoRoot: clone,
      headSha: sha,
      runClaim: false,
      onClaimStart: () => { starts += 1; },
    });
    assert.equal(leaseRows.get(ref.attemptId)?.provider, pooled ? "mission" : "git");
    assert.deepEqual(fake.ran, [], "a claim ran for an attempt that asked for none");
    assert.equal(starts, 0, "an attempt that runs no claim must keep its check slot");
    assert.deepEqual(await leases.releaseForAttempt(ref.attemptId), { outcome: "returned" });
  });
}

// ---- run cancel stops the claim ------------------------------------------------------------

for (const pooled of [true, false]) {
  const where = pooled ? "pool slot" : "cold fallback";

  test(`aborting an attempt's signal stops its running claim (${where})`, async () => {
    const { clone, sha } = repository(`mission-check-claim-stop-${pooled}-`);
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const fake = steps(untilStopped(() => markStarted()));
    const leases = checkLeases(worktrees(LOCK_CLAIM, fake.runClaimStep, pooled));
    const ref = attempt();
    const cancel = new AbortController();
    const pending = leases.acquireForAttempt({ ...ref, repoRoot: clone, headSha: sha, signal: cancel.signal });
    await started;
    cancel.abort("cancelled");
    await assert.rejects(
      () => pending,
      (err: unknown) => err instanceof CheckDependencyClaimError && /stopped/.test(err.failure.warning.reason),
    );
    assert.equal(leaseRows.get(ref.attemptId), null);
  });

  test(`a cancel that lands before the claim registers still stops it (${where})`, async () => {
    // The window the cancel used to miss: the attempt is running, but its claim is not in the
    // registry yet because the lease is still resolving its commit. The abort lands there.
    const { clone, sha } = repository(`mission-check-claim-early-stop-${pooled}-`);
    const fake = steps(() => ok);
    const cancel = new AbortController();
    const leases = new CheckLeaseManager(db, {
      manager: worktrees(LOCK_CLAIM, fake.runClaimStep, pooled),
      verifyBase: async (repoRoot, headSha) => {
        const resolved = await verifyPinnedBase(repoRoot, headSha);
        cancel.abort("cancelled");
        return resolved;
      },
    });
    const ref = attempt();
    await assert.rejects(
      () => leases.acquireForAttempt({ ...ref, repoRoot: clone, headSha: sha, signal: cancel.signal }),
      (err: unknown) => err instanceof CheckDependencyClaimError
        && /stopped before it started/.test(err.failure.warning.reason),
    );
    assert.deepEqual(fake.ran, [], "a claim step ran for an attempt already cancelled");
    assert.equal(leaseRows.get(ref.attemptId), null);
  });
}

test("an attempt cancelled before it reaches its lease takes no worktree", async () => {
  const { clone, sha } = repository("mission-check-claim-cancelled-first-");
  const fake = steps(() => ok);
  const wm = worktrees(LOCK_CLAIM, fake.runClaimStep);
  const leases = checkLeases(wm);
  const ref = attempt();
  const cancel = new AbortController();
  cancel.abort("cancelled");
  await assert.rejects(
    () => leases.acquireForAttempt({ ...ref, repoRoot: clone, headSha: sha, signal: cancel.signal }),
    /was cancelled before it took a worktree/,
  );
  assert.deepEqual(fake.ran, []);
  assert.deepEqual(wm.store.slots(), [], "a slot was reserved for a cancelled attempt");
  assert.equal(leaseRows.get(ref.attemptId), null);
});

// ---- who owns a failed claim ---------------------------------------------------------------

test("fingerprint inputs are compared blob by blob, including added and removed paths", () => {
  const head = [
    { path: "yarn.lock", object: "b" },
    { path: "apps/web/package.json", object: "x" },
    { path: "src/index.ts", object: "changed" },
  ];
  const base = [
    { path: "yarn.lock", object: "a" },
    { path: "packages/ui/package.json", object: "y" },
    { path: "src/index.ts", object: "original" },
  ];
  const globs = ["yarn.lock", "apps/*/package.json", "packages/*/package.json"];
  assert.deepEqual(changedFingerprintInputs(globs, head, base), [
    "apps/web/package.json",
    "packages/ui/package.json",
    "yarn.lock",
  ]);
  assert.deepEqual(changedFingerprintInputs(globs, base, base), []);
  assert.deepEqual(changedFingerprintInputs([], head, base), []);
});

test("a change's fingerprint inputs are read against its merge base, not the base branch's tip", async () => {
  const { origin, clone } = repository("mission-check-claim-merge-base-");
  gitIn(clone, "checkout", "-qb", "feature");
  writeFileSync(join(clone, "src.txt"), "work\n");
  gitIn(clone, "add", "-A");
  gitIn(clone, "commit", "-qm", "work");
  const untouched = gitIn(clone, "rev-parse", "HEAD");
  // The base branch moves its lockfile after the branch was cut. That is not this change's.
  writeFileSync(join(origin, "lock.txt"), "v2 on main\n");
  gitIn(origin, "commit", "-qam", "main bumps the lockfile");
  gitIn(clone, "fetch", "-q", "origin");
  const read = (headSha: string, fingerprintPaths = ["lock.txt"]) =>
    claimInputsChangedSinceMergeBase({ repoRoot: clone, headSha, fingerprintPaths });

  assert.deepEqual(await read(untouched), { ok: true, changed: [] });
  writeFileSync(join(clone, "lock.txt"), "v1 plus a broken entry\n");
  gitIn(clone, "commit", "-qam", "break the lockfile");
  assert.deepEqual(await read(gitIn(clone, "rev-parse", "HEAD")), { ok: true, changed: ["lock.txt"] });
  const missing = await claimInputsChangedSinceMergeBase({
    repoRoot: clone,
    headSha: "0".repeat(40),
    fingerprintPaths: ["lock.txt"],
  });
  assert.equal(missing.ok, false);
});

const HEAD = "a".repeat(40);

function failure(fingerprintPaths: string[]): CheckClaimFailure {
  return {
    warning: {
      step: 1,
      stepCount: 2,
      argv: ["yarn", "install", "--immutable"],
      reason: "exited with code 1",
      tail: "YN0028: The lockfile would have been modified by this install\n",
      truncatedBytes: 7,
    },
    fingerprintPaths,
  };
}

/** A lease manager whose acquisition always ends in this failed claim. */
function failingLeases(claimFailure: CheckClaimFailure, onAcquire: () => void = () => {}): CheckLeaseManager {
  return {
    acquireForAttempt: async (input: { onClaimStart?: () => void }) => {
      onAcquire();
      input.onClaimStart?.();
      throw new CheckDependencyClaimError(claimFailure);
    },
    releaseForAttempt: async () => ({ outcome: "returned" }),
    handOffForReclaim: () => {},
    unresolvedLeaseForNode: () => false,
    processes: { record: () => {}, clear: () => {} },
  } as unknown as CheckLeaseManager;
}

function runtimeWith(
  leases: CheckLeaseManager,
  changed: ClaimInputsChanged | Error,
  asked: Array<{ fingerprintPaths: readonly string[] }> = [],
  supervised: string[][] = [],
): CheckRuntime {
  return new CheckRuntime(leases, {
    platform: () => ({ supported: true, note: "" }),
    resolveCommit: async () => HEAD,
    leaseStore: leaseRows,
    supervise: async (request) => {
      supervised.push([...request.command]);
      return {
        result: { kind: "exited", exitCode: 0, output: "", truncatedBytes: 0 },
        emptiness: "empty",
      } as CheckSpawnOutcome;
    },
    claimInputsChanged: async (input) => {
      asked.push({ fingerprintPaths: input.fingerprintPaths });
      if (changed instanceof Error) throw changed;
      return changed;
    },
  });
}

const REQUEST: CheckExecutionRequest = {
  slot: "test",
  command: ["npm", "test"],
  repoRoot: "/repo",
  workingSubpath: "",
  headSha: "abc",
};

/** The check through the ladder, with the run budget's reserve and release observed. */
async function throughLadder(runtime: CheckRuntime) {
  const budget = { reserved: 0, released: 0 };
  const result = await runCheck({
    slot: "test",
    command: { ...emptyWorkflowCommandView("test"), overrides: [{ repoRoot: "/repo", command: ["npm", "test"] }] },
    policy: { checksEnabled: true, repoAllowlist: ["/repo"] },
    reserveRun: () => {
      budget.reserved += 1;
      return { granted: true, spent: 0, release: () => { budget.released += 1; } };
    },
    cwd: "/repo",
    repoRoot: "/repo",
    headSha: "abc",
  }, { checkoutSubpath: async () => null, execute: runtime.executorFor({ attemptId: "a", submissionId: "s", nodeId: "gate" }) });
  return { result, budget };
}

test("a failed claim whose fingerprint inputs the change modified fails the check with the tail", async () => {
  const asked: Array<{ fingerprintPaths: readonly string[] }> = [];
  const supervised: string[][] = [];
  const runtime = runtimeWith(failingLeases(failure(["yarn.lock"])), { ok: true, changed: ["yarn.lock"] }, asked, supervised);
  const { result, budget } = await throughLadder(runtime);

  assert.equal(result.kind, "outcome");
  assert.ok(result.kind === "outcome");
  assert.equal(result.outcome.status, "failed");
  assert.equal(result.outcome.exitCode, null, "no Command ran, so no exit code is reported");
  assert.equal(result.outcome.output, failure([]).warning.tail);
  assert.match(result.outcome.note, /dependency claim failed at step 1 of 2 \(yarn install --immutable\)/);
  assert.match(result.outcome.note, /modified its inputs \(yarn\.lock\)/);
  assert.match(result.outcome.note, /test Command did not run/);
  assert.deepEqual(supervised, [], "the Command ran after a failed claim");
  assert.deepEqual(asked, [{ fingerprintPaths: ["yarn.lock"] }]);
  assert.deepEqual(budget, { reserved: 1, released: 1 });
});

const INFRASTRUCTURE_CASES: Array<[string, CheckClaimFailure, ClaimInputsChanged | Error, RegExp]> = [
  ["no fingerprint input changed", failure(["yarn.lock"]), { ok: true, changed: [] }, /none of its fingerprint inputs changed/],
  ["the pool has no fingerprint paths", failure([]), { ok: true, changed: ["never asked"] }, /lists no fingerprint paths/],
  ["the merge base cannot be read", failure(["yarn.lock"]), { ok: false, reason: "no shared history" }, /could not be read \(no shared history\)/],
  ["reading the merge base throws", failure(["yarn.lock"]), new Error("git exploded"), /could not be read \(git exploded\)/],
];
for (const [label, claimFailure, changed, why] of INFRASTRUCTURE_CASES) {
  test(`a failed claim is infrastructure with the budget handed back when ${label}`, async () => {
    const asked: Array<{ fingerprintPaths: readonly string[] }> = [];
    const supervised: string[][] = [];
    const runtime = runtimeWith(failingLeases(claimFailure), changed, asked, supervised);
    const { result, budget } = await throughLadder(runtime);

    assert.equal(result.kind, "infrastructure");
    assert.ok(result.kind === "infrastructure");
    assert.match(result.reason, why);
    assert.match(result.reason, /dependency claim failed at step 1 of 2/);
    assert.ok(result.reason.endsWith(`Claim output:\n${claimFailure.warning.tail}`), result.reason);
    assert.deepEqual(supervised, []);
    assert.deepEqual(budget, { reserved: 1, released: 1 });
    assert.equal(asked.length, claimFailure.fingerprintPaths.length === 0 ? 0 : 1);
  });
}

// ---- the check slot while claiming ---------------------------------------------------------

test("the scheduler lets a third check run while two hold released slots, and takes them back", async () => {
  const schedule = createCheckScheduler(2);
  const order: string[] = [];
  const gates: Array<() => void> = [];
  const claimer = (name: string) => schedule(async (slot?: CheckSlot) => {
    order.push(`${name}:start`);
    slot!.release();
    slot!.release(); // twice is a no-op, never a second slot handed out
    await new Promise<void>((resolve) => gates.push(resolve));
    await slot!.reacquire();
    order.push(`${name}:spawn`);
  });
  const a = claimer("a");
  const b = claimer("b");
  await new Promise((resolve) => setImmediate(resolve));
  let thirdRan = false;
  const c = schedule(async () => {
    thirdRan = true;
    order.push("c:ran");
  });
  await c;
  assert.equal(thirdRan, true, "a third check waited behind two claims");

  // With both slots occupied, a claimer taking its slot back waits for one to free.
  let held!: () => void;
  const holders = [0, 1].map(() => schedule(() => new Promise<void>((resolve) => {
    const prior = held;
    held = () => { prior?.(); resolve(); };
  })));
  await new Promise((resolve) => setImmediate(resolve));
  gates.shift()!();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(order.includes("a:spawn"), false, "a claimer spawned without a free slot");
  held();
  await Promise.all(holders);
  gates.shift()!();
  await Promise.all([a, b]);
  assert.deepEqual(order.filter((step) => step.endsWith(":spawn")).sort(), ["a:spawn", "b:spawn"]);
});

test("a check attempt gives up its slot while claiming and takes one back before spawn", async () => {
  const { clone, sha } = repository("mission-check-claim-slot-");
  const events: string[] = [];
  const fake = steps(async () => {
    events.push("claim");
    return ok;
  });
  const leases = checkLeases(worktrees(LOCK_CLAIM, fake.runClaimStep));
  const slot: CheckSlot = {
    release: () => { events.push("release"); },
    reacquire: async () => { events.push("reacquire"); },
  };
  const runtime = new CheckRuntime(leases, {
    platform: () => ({ supported: true, note: "" }),
    resolveCommit: async () => sha,
    leaseStore: leaseRows,
    supervise: async () => {
      events.push("spawn");
      return {
        result: { kind: "exited", exitCode: 0, output: "", truncatedBytes: 0 },
        emptiness: "empty",
      } as CheckSpawnOutcome;
    },
  });
  const ref: CheckAttemptRef = { ...attempt(), checkSlot: slot };
  const result = await runtime.executorFor(ref)({ ...REQUEST, repoRoot: clone, headSha: sha });
  assert.equal(result.kind, "exited");
  assert.deepEqual(events, ["release", "claim", "reacquire", "spawn"]);

  // A skipped claim never gives the slot up.
  events.length = 0;
  await runtime.executorFor({ ...attempt(), checkSlot: slot })({ ...REQUEST, repoRoot: clone, headSha: sha });
  assert.deepEqual(events, ["spawn"]);
});

test("a run cancelled while the attempt waits to take its slot back spawns nothing and returns the tree", async () => {
  const { clone, sha } = repository("mission-check-claim-reacquire-cancel-");
  const leases = checkLeases(worktrees(LOCK_CLAIM, steps(() => ok).runClaimStep));
  const cancel = new AbortController();
  let spawned = false;
  const runtime = new CheckRuntime(leases, {
    platform: () => ({ supported: true, note: "" }),
    resolveCommit: async () => sha,
    leaseStore: leaseRows,
    supervise: async () => {
      spawned = true;
      return {
        result: { kind: "exited", exitCode: 0, output: "", truncatedBytes: 0 },
        emptiness: "empty",
      } as CheckSpawnOutcome;
    },
  });
  const ref: CheckAttemptRef = {
    ...attempt(),
    signal: cancel.signal,
    checkSlot: { release: () => {}, reacquire: async () => { cancel.abort("cancelled"); } },
  };
  const result = await runtime.executorFor(ref)({ ...REQUEST, repoRoot: clone, headSha: sha });
  assert.equal(spawned, false, "the Command spawned for a cancelled run");
  assert.equal(result.kind, "infrastructure");
  assert.ok(result.kind === "infrastructure");
  assert.equal(result.ranNothing, true);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned", "the leased tree was kept");
  assert.deepEqual(leases.pinnedPaths(), []);
});

test("a slow claim ends as a dependency failure, and claim time never counts against the Command", async () => {
  const { clone, sha } = repository("mission-check-claim-slow-");
  const CLAIM_MS = 300;
  const COMMAND_TIMEOUT_MS = 100;
  let succeed = true;
  const fake = steps(async () => {
    await new Promise((resolve) => setTimeout(resolve, CLAIM_MS));
    // The claim's own limit ended it: the step runner reports a timeout, as `runClaimStep` does.
    return succeed ? ok : { outcome: "timedOut", tail: "still resolving packages\n", truncatedBytes: 0 };
  });
  const leases = checkLeases(worktrees(claimOf({ steps: [{ argv: ["yarn", "install"] }] }), fake.runClaimStep));
  const supervised: number[] = [];
  const runtime = new CheckRuntime(leases, {
    platform: () => ({ supported: true, note: "" }),
    resolveCommit: async () => sha,
    leaseStore: leaseRows,
    timeoutMs: COMMAND_TIMEOUT_MS,
    supervise: async (request) => {
      supervised.push(request.timeoutMs ?? -1);
      return {
        result: { kind: "exited", exitCode: 0, output: "", truncatedBytes: 0 },
        emptiness: "empty",
      } as CheckSpawnOutcome;
    },
  });

  const started = Date.now();
  const passed = await runtime.executorFor(attempt())({ ...REQUEST, repoRoot: clone, headSha: sha });
  assert.ok(Date.now() - started >= CLAIM_MS, "the claim did not run before the Command");
  assert.equal(passed.kind, "exited", "a claim longer than the Command's timeout timed the Command out");
  // The whole timeout reaches the spawn: the supervisor starts it there, after the claim.
  assert.deepEqual(supervised, [COMMAND_TIMEOUT_MS]);

  succeed = false;
  const slow = await runtime.executorFor(attempt())({ ...REQUEST, repoRoot: clone, headSha: sha });
  assert.equal(slow.kind, "infrastructure");
  assert.ok(slow.kind === "infrastructure");
  assert.match(slow.reason, /dependency claim failed at step 1 of 1 \(yarn install\) timed out at the claim's 10-minute limit/);
  assert.doesNotMatch(slow.reason, /check timed out/i);
  assert.deepEqual(supervised, [COMMAND_TIMEOUT_MS], "the Command spawned after a failed claim");
});

// ---- the engine and run cancel -------------------------------------------------------------

const context: WorkflowContextSnapshot = {
  primaryGoal: { rawPrompt: "CLAIM", refined: null, sourceNoteKey: "note-1" },
  humanDecisions: [],
  constraints: [],
  acceptanceCriteria: [],
  priorPersonaFeedback: [],
  session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
  evidence: {
    headSha: "abc",
    diffFingerprint: "diff",
    diff: "patch",
    diffTruncated: false,
    workingTreeDirty: false,
    workingTreeStatus: [],
    workingTreeStatusTruncated: false,
    transcript: [],
    transcriptAnchor: null,
    transcriptTruncated: false,
    standards: [],
    standardsTruncated: false,
  },
  compaction: { status: "fallback", runner: null, model: null, error: null },
};

/** Session → one Check gate per Command → Join → End. */
const gatesGraph = (gates: readonly WorkflowCheckSlot[]): PublishedWorkflowGraph => ({
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    ...gates.map((slot, index) => ({ id: slot, kind: "check" as const, slot, position: { x: 200, y: index * 100 } })),
    { id: "join", kind: "all_pass", position: { x: 450, y: 100 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 700, y: 0 } },
  ],
  edges: [
    ...gates.flatMap((slot): PublishedWorkflowGraph["edges"] => [
      { id: `s-${slot}`, source: "session", sourcePort: "submitted", target: slot, targetPort: "activate" },
      { id: `${slot}-pass`, source: slot, sourcePort: "pass", target: "join", targetPort: "result" },
      { id: `${slot}-fail`, source: slot, sourcePort: "fail", target: "join", targetPort: "result" },
    ]),
    { id: "join-pass", source: "join", sourcePort: "pass", target: "end", targetPort: "terminal" },
    { id: "join-fail", source: "join", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
});

function seedRun(
  id: string,
  gates: readonly WorkflowCheckSlot[] = ["lint", "typecheck", "test"],
): InstanceType<typeof WorkflowStore> {
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, '', '{"nodes":[],"edges":[]}', '{"kind":"none"}', ?, 1, ?, NULL, 1, 1)`,
  ).run(`workflow-${id}`, `Claims ${id}`, `claims-${id}`, defaults, `version-${id}`);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(`version-${id}`, `workflow-${id}`, JSON.stringify(gatesGraph(gates)), defaults);
  const store = new WorkflowStore();
  const binding = store.insertBinding({
    id: `binding-${id}`,
    workflowVersionId: `version-${id}`,
    noteKey: `note-${id}`,
    sessionId: `session-${id}`,
    sessionAgent: "claude",
    sessionName: id,
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
    now: 1,
  });
  store.createInitialSubmission(
    { id: `run-${id}`, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: `manual:${id}`, now: 2 },
    { id: `submission-${id}`, triggerSource: "manual", triggerKey: `manual:${id}`, context: {}, evidence: {}, now: 2 },
  );
  store.updateSubmissionCapture(`submission-${id}`, {
    context: workflowJson(context),
    evidence: workflowJson(context.evidence),
    fingerprint: `fingerprint-${id}`,
    status: "running",
  }, 3);
  return store;
}

const noRunner = (id: LlmRunnerId): LlmRunner => ({
  id,
  label: id,
  runInThread: null,
  structuredOutput: null,
  sandbox: null,
  price: () => null,
  litter: null,
  killLiveRuns() {},
  async run() {
    throw new Error("no Persona in this graph");
  },
});

const passingExecution = (snapshot: { runner: LlmRunnerId | null; model: string | null }): PersonaExecutionView => ({
  runner: { id: snapshot.runner ?? "claude", source: "config", unknown: null },
  model: { id: snapshot.model ?? "fake-model", source: "config" },
});

const policy = () => ({
  liveEnabled: false,
  repoAllowlist: ["/repo"],
  defaultWorkflowId: null,
  kindWorkflowDefaults: {},
  retention: { rawEvidenceDays: 30, completedRunDays: 180, maxCompletedRuns: 1_000 },
  checksEnabled: true,
  skipPassedJudges: true,
  autoTrustRepos: false,
});

const catalog = (slot: WorkflowCheckSlot): WorkflowCommandView => ({
  ...emptyWorkflowCommandView(slot),
  overrides: [{ repoRoot: "/repo", command: ["npm", "run", slot] }],
});

async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("the engine hands each check attempt its slot, so a third check runs while two claim", async () => {
  const store = seedRun("third-check");
  const claiming = new Set<string>();
  const ran: string[] = [];
  const finishClaims: Array<() => void> = [];
  const engine = new WorkflowEngine(store, () => {}, {
    retryBaseMs: 1,
    runnerFor: noRunner,
    resolveExecution: passingExecution,
    workflowPolicy: policy,
    workflowCommand: catalog,
    checkSchedule: createCheckScheduler(2),
    checkDeps: (ref) => ({
      checkoutSubpath: async () => null,
      execute: async (request) => {
        // Two gates claim: they give their slot up and wait. The third never claims.
        if (request.slot !== "test") {
          assert.ok(ref.checkSlot, "the engine did not hand the attempt its check slot");
          ref.checkSlot.release();
          claiming.add(request.slot);
          await new Promise<void>((resolve) => finishClaims.push(resolve));
          await ref.checkSlot.reacquire();
        }
        ran.push(request.slot);
        return { kind: "exited", exitCode: 0, output: "", truncatedBytes: 0 };
      },
    }),
  });
  engine.start();
  try {
    engine.activateSubmission("submission-third-check");
    await waitFor(() => ran.includes("test"), "the third check to run while two claim");
    assert.deepEqual([...claiming].sort(), ["lint", "typecheck"]);
    assert.deepEqual(ran, ["test"]);
    for (const finish of finishClaims) finish();
    await waitFor(() => store.getRun("run-third-check")?.status === "completed", "the run to complete");
    assert.deepEqual([...ran].sort(), ["lint", "test", "typecheck"]);
  } finally {
    for (const finish of finishClaims) finish();
    await engine.stop();
  }
});

test("cancelling a run aborts its check attempts, including one whose claim has not started", async () => {
  // Two gates are mid-claim and wait on their signal. The third has not reached its claim yet:
  // it looks at its signal only after the cancel, as a claim that registers late would.
  const store = seedRun("cancel-claims");
  const outcomes = new Map<string, string>();
  const midClaim = new Set<string>();
  let reachClaim!: () => void;
  const lateClaimReached = new Promise<void>((resolve) => { reachClaim = resolve; });
  const manager = new WorkflowManager(new Registry(), store, {
    engine: {
      retryBaseMs: 1,
      runnerFor: noRunner,
      resolveExecution: passingExecution,
      workflowPolicy: policy,
      workflowCommand: catalog,
    },
    checkScheduler: createCheckScheduler(3),
    checkDeps: (ref) => ({
      checkoutSubpath: async () => null,
      execute: async (request) => {
        assert.ok(ref.signal, "the engine did not hand the attempt its cancel signal");
        const signal = ref.signal;
        if (request.slot === "test") {
          await lateClaimReached;
          outcomes.set(request.slot, signal.aborted ? "stopped before it started" : "ran");
        } else {
          midClaim.add(request.slot);
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          outcomes.set(request.slot, "stopped while running");
        }
        return { kind: "infrastructure", reason: "the dependency claim was stopped", ranNothing: true };
      },
    }),
  });
  const engine = manager.engine;
  engine.start();
  try {
    engine.activateSubmission("submission-cancel-claims");
    await waitFor(
      () => midClaim.size === 2
        && store.listAttempts("submission-cancel-claims").filter((item) => item.state === "running").length === 3,
      "two gates to be claiming and all three to be running",
    );
    const running = store.listAttempts("submission-cancel-claims")
      .filter((item) => item.state === "running")
      .map((item) => item.id);
    assert.equal(engine.stopCheckAttempts(["not-an-attempt"]), 0);
    assert.equal(manager.cancel("run-cancel-claims", "cancel-request").ok, true);
    reachClaim();
    await waitFor(() => outcomes.size === 3, "every gate to see the cancel");
    assert.deepEqual(Object.fromEntries([...outcomes].sort()), {
      lint: "stopped while running",
      test: "stopped before it started",
      typecheck: "stopped while running",
    });
    await waitFor(
      () => store.listAttempts("submission-cancel-claims")
        .filter((item) => running.includes(item.id))
        .every((item) => item.state === "cancelled"),
      "every gate to settle as cancelled",
    );
    assert.equal(store.getRun("run-cancel-claims")?.status, "cancelled");
    // Settled attempts leave nothing behind to abort.
    assert.equal(engine.stopCheckAttempts(running), 0);
  } finally {
    reachClaim();
    await engine.stop();
    await manager.stop();
  }
});

test("archiving a binding stops the claims of the run it cancels", async () => {
  const store = seedRun("archive-claims", ["lint"]);
  let stopped = false;
  let claiming = false;
  const manager = new WorkflowManager(new Registry(), store, {
    engine: {
      retryBaseMs: 1,
      runnerFor: noRunner,
      resolveExecution: passingExecution,
      workflowPolicy: policy,
      workflowCommand: catalog,
    },
    checkScheduler: createCheckScheduler(1),
    checkDeps: (ref) => ({
      checkoutSubpath: async () => null,
      execute: async () => {
        const signal = ref.signal!;
        claiming = true;
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        stopped = true;
        return { kind: "infrastructure", reason: "the dependency claim was stopped", ranNothing: true };
      },
    }),
  });
  const engine = manager.engine;
  engine.start();
  try {
    engine.activateSubmission("submission-archive-claims");
    await waitFor(() => claiming, "the gate to be claiming");
    assert.equal(manager.archiveBinding("binding-archive-claims").ok, true);
    await waitFor(() => stopped, "the claim to see the archive's cancel");
    assert.equal(store.getRun("run-archive-claims")?.status, "cancelled");
  } finally {
    await engine.stop();
    await manager.stop();
  }
});

// Issue #1567: Git-clean does not mean filesystem discovery sees only this task's source.
for (const observation of ["occupied", "unknown"] as const) {
  test(`a check slot becoming ${observation} during its scan is refused before reset`, async () => {
    const { clone, sha } = repository("mission-check-scan-occupancy-");
    const fake = steps(() => ok);
    let reservedObservations = 0;
    let target: string | null = null;
    const edits = "tracked edits made during the scan\n";
    const manager = new WorktreeManager(db, {
      resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM }),
      runClaimStep: fake.runClaimStep,
      occupancy: async (paths) => {
        if (target && paths.includes(target)
          && db.prepare("SELECT state FROM worktree_slots WHERE path = ?").get(target)?.state === "provisioning") {
          reservedObservations++;
          if (reservedObservations === 1) {
            // The first empty observation becomes stale while the scan runs. Tracked
            // edits do not affect its ignored-source listing, but reset would erase them.
            writeFileSync(join(target, "lock.txt"), edits);
          } else {
            const state: WorktreeOccupancy = observation === "unknown"
              ? { status: "unknown", reason: "process listing unavailable after scan" }
              : { status: "known", occupants: [{ pid: 91, ppid: 1, startRaw: "now", startMs: 1,
                command: "editor", cwd: target, knownOwner: null }] };
            return new Map([[target, state]]);
          }
        }
        return emptyOccupancy(paths);
      },
    });
    const prior = await manager.acquire({ repositoryPath: clone, baseSha: sha,
      owner: { kind: "task", key: `prior-scan-${observation}` } });
    assert.equal(prior.outcome, "acquired");
    if (prior.outcome !== "acquired") return;
    assert.equal((await manager.release(prior.lease)).outcome, "released");
    target = prior.lease.path;
    const leases = checkLeases(manager);
    await assert.rejects(leases.acquireForAttempt({ ...attempt(), repoRoot: clone, headSha: sha }),
      observation === "occupied" ? /process entered.*before reset/ : /process listing unavailable after scan/);
    assert.equal(reservedObservations, 2, "occupancy must be checked again after scanning");
    assert.equal(readFileSync(join(target, "lock.txt"), "utf8"), edits);
    assert.equal(fake.ran.length, 0, "no dependency claim may start");
    const slot = manager.store.slots().find((entry) => entry.path === target);
    assert.equal(slot?.state, observation === "occupied" ? "quarantined" : "available");
    assert.equal(slot?.activeLeaseId, null);
    assert.deepEqual(leaseRows.listLive(), []);
  });
}

test("a failed contamination scan blocks the check lease and preserves the slot", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  const { clone, sha } = repository("mission-check-scan-failure-");
  const fake = steps(() => ok);
  let failScanFor: string | null = null;
  let interrupted = false;
  const manager = new WorktreeManager(db, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM }),
    runClaimStep: fake.runClaimStep,
    occupancy: async (paths) => {
      // Let idle screening succeed, then make Git metadata unreadable at the reserved
      // slot's occupancy recheck. The real preflight's git ls-files must now fail.
      if (failScanFor && paths.includes(failScanFor)
        && db.prepare("SELECT state FROM worktree_slots WHERE path = ?").get(failScanFor)?.state === "provisioning") {
        writeFileSync(join(failScanFor, ".git"), "gitdir: missing-git-directory\n");
        interrupted = true;
      }
      return emptyOccupancy(paths);
    },
  });
  const prior = await manager.acquire({ repositoryPath: clone, baseSha: sha,
    owner: { kind: "task", key: "prior-scan-failure-task" } });
  assert.equal(prior.outcome, "acquired");
  if (prior.outcome !== "acquired") return;
  const path = prior.lease.path;
  const artifact = join(path, "deps/diagnostic.go");
  const bytes = Buffer.from("package diagnostic\n// prior task's artifact\n");
  mkdirSync(join(path, "deps"), { recursive: true });
  writeFileSync(artifact, bytes);
  assert.equal((await manager.release(prior.lease)).outcome, "released");
  const gitPointer = readFileSync(join(path, ".git"));
  const trackedBytes = readFileSync(join(path, "lock.txt"));
  const marker = join(clone, "check-command-ran");
  const leases = checkLeases(manager);
  const runtime = new CheckRuntime(leases, { leaseStore: leaseRows, timeoutMs: 30_000 });
  failScanFor = path;
  try {
    const result = await runtime.executorFor(attempt())({
      slot: "lint", repoRoot: clone, headSha: sha, workingSubpath: "",
      command: [process.execPath, "-e",
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
    });
    assert.equal(interrupted, true, "the failure must occur after idle screening and reservation");
    assert.equal(result.kind, "infrastructure", JSON.stringify(result));
    if (result.kind !== "infrastructure") return;
    assert.equal(result.started, false);
    assert.match(result.reason, /Pool contamination inspection could not complete/);
    assert.match(result.reason, /git ls-files/);
    assert.ok(result.reason.includes(path));
    assert.equal(fake.ran.length, 0, "the dependency claim must not start after an incomplete scan");
    assert.equal(existsSync(marker), false, "the check command must not run");
    const slot = manager.store.slots().find((entry) => entry.path === path);
    assert.equal(slot?.state, "quarantined");
    assert.equal(slot?.quarantineCategory, "observation");
    assert.match(slot?.quarantineReason ?? "", /inspection could not complete/);
    assert.equal(slot?.activeLeaseId, null, "the ungranted reservation must be cancelled");
    assert.deepEqual(leaseRows.listLive(), []);
    assert.deepEqual(readFileSync(artifact), bytes);
    assert.deepEqual(readFileSync(join(path, "lock.txt")), trackedBytes);
  } finally {
    // Undo only the test's injected metadata fault, never a production cleanup step.
    writeFileSync(join(path, ".git"), gitPointer);
  }
});

test("reused check slots keep Go that installed Node packages ship, and quarantine Go edited or added beside it", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  ensureNativeStateLockAddon();
  const { clone, origin } = repository("mission-check-node-go-");
  writeFileSync(join(origin, ".gitignore"), "node_modules/\n");
  writeFileSync(join(origin, "main.go"), "package main\nfunc main() {}\n");
  gitIn(origin, "add", "-A");
  gitIn(origin, "commit", "-qm", "Node package Go fixture");
  gitIn(clone, "fetch", "-q", "origin");
  gitIn(clone, "reset", "-q", "--hard", "origin/main");
  const sha = gitIn(clone, "rev-parse", "HEAD");
  // The installed files a clean slot held when two reviews quarantined it (issue #1837), with
  // stand-in tarball bytes pinned the way the built-in list pins the real ones.
  const packages = [
    { name: "aws-cdk", version: "2.1149.0", files: [
      "lib/init-templates/app/go/%name%.template.go", "lib/init-templates/sample-app/go/%name%_test.template.go"] },
    { name: "flatted", version: "3.4.4", files: ["golang/pkg/flatted/flatted.go"] },
  ];
  const bytesOf = (inner: string) => `package shipped // ${inner}\n`;
  const shippedDependencyGo = packages.map(({ name, version, files }) => ({ name, version,
    files: Object.fromEntries(files.map((inner) => [inner, createHash("sha256").update(bytesOf(inner)).digest("hex")])) }));
  const shipped = packages.flatMap(({ name, files }) => files.map((inner) => ({ relative: `node_modules/${name}/${inner}`, inner })));
  const fake = steps(() => ok);
  const manager = worktrees(LOCK_CLAIM, fake.runClaimStep, true, { shippedDependencyGo });
  const first = await manager.acquire({ repositoryPath: clone, baseSha: sha,
    owner: { kind: "task", key: "prior-task" } });
  assert.equal(first.outcome, "acquired");
  if (first.outcome !== "acquired") return;
  const path = first.lease.path;
  for (const { name, version } of packages) {
    mkdirSync(join(path, "node_modules", name), { recursive: true });
    writeFileSync(join(path, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
  }
  for (const { relative, inner } of shipped) {
    mkdirSync(join(path, relative, ".."), { recursive: true });
    writeFileSync(join(path, relative), bytesOf(inner));
  }
  assert.equal((await manager.release(first.lease)).outcome, "released");
  assert.equal(gitIn(path, "status", "--porcelain"), "");

  const leases = checkLeases(manager);
  const runtime = new CheckRuntime(leases, { leaseStore: leaseRows, timeoutMs: 30_000 });
  const command = [process.execPath, "-e", "console.log(process.cwd())"];
  const request = { slot: "lint" as const, repoRoot: clone, headSha: sha, workingSubpath: "", command };
  // Repeated attempts reuse the same healthy slot instead of quarantining one each time.
  for (let round = 0; round < 2; round++) {
    const result = await runtime.executorFor(attempt())(request);
    assert.equal(result.kind, "exited", JSON.stringify(result));
    if (result.kind !== "exited") return;
    assert.equal(result.exitCode, 0);
    assert.equal(realpathSync(result.output.trim()), realpathSync(path), "the check ran in the reused slot");
    assert.notEqual(db.prepare("SELECT state FROM worktree_slots WHERE path = ?").get(path)?.state, "quarantined");
  }
  assert.equal(manager.store.slots().filter((slot) => slot.state === "quarantined").length, 0);
  for (const { relative, inner } of shipped) assert.equal(readFileSync(join(path, relative), "utf8"), bytesOf(inner));

  // A task overwrites a dependency's own shipped source and leaves a diagnostic beside it.
  // node_modules is ignored, so Git stays clean; neither file is what the package ships.
  const edited = "node_modules/flatted/golang/pkg/flatted/flatted.go";
  const stray = "node_modules/flatted/golang/pkg/flatted/diagnostic.go";
  writeFileSync(join(path, edited), "package flatted\n// leftover edit\n");
  writeFileSync(join(path, stray), "package broken\n");
  assert.equal(gitIn(path, "status", "--porcelain"), "");
  const contaminated = await runtime.executorFor(attempt())(request);
  assert.equal(contaminated.kind, "infrastructure", JSON.stringify(contaminated));
  if (contaminated.kind !== "infrastructure") return;
  assert.equal(contaminated.started, false);
  assert.match(contaminated.reason, /2 ignored Go source file\(s\)/);
  assert.ok(contaminated.reason.includes(JSON.stringify(edited)), contaminated.reason);
  assert.ok(contaminated.reason.includes(JSON.stringify(stray)), contaminated.reason);
  assert.match(contaminated.reason, /2 more shipped by installed Node packages were not counted/);
  assert.equal(db.prepare("SELECT state FROM worktree_slots WHERE path = ?").get(path)?.state, "quarantined");
  assert.equal(readFileSync(join(path, edited), "utf8"), "package flatted\n// leftover edit\n");
  assert.equal(readFileSync(join(path, stray), "utf8"), "package broken\n");
  for (const { relative, inner } of shipped.filter((file) => file.relative !== edited)) {
    assert.equal(readFileSync(join(path, relative), "utf8"), bytesOf(inner));
  }
});

test("reused check slots reject ignored Go source before claims or commands and preserve it", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  const { clone, origin } = repository("mission-check-contamination-");
  writeFileSync(join(origin, ".gitignore"), "deps/\n.local/\n.pipeline/\n");
  writeFileSync(join(origin, "main.go"), "package main\nfunc main() {}\n");
  gitIn(origin, "add", "-A");
  gitIn(origin, "commit", "-qm", "Go discovery fixture");
  gitIn(clone, "fetch", "-q", "origin");
  gitIn(clone, "reset", "-q", "--hard", "origin/main");
  const sha = gitIn(clone, "rev-parse", "HEAD");
  const fake = steps(() => ok);
  const manager = worktrees(LOCK_CLAIM, fake.runClaimStep);
  const first = await manager.acquire({ repositoryPath: clone, baseSha: sha,
    owner: { kind: "task", key: "prior-task" } });
  assert.equal(first.outcome, "acquired");
  if (first.outcome !== "acquired") return;
  const path = first.lease.path;
  const residue = [".local/diagnostic.go", ".pipeline/review-repair-1/before/old.go", ".local/line\nbreak.go"];
  const bytes = "package broken\nthis is not valid Go\n";
  for (const relative of residue) {
    mkdirSync(join(path, relative, ".."), { recursive: true });
    writeFileSync(join(path, relative), bytes);
  }
  mkdirSync(join(path, "deps"), { recursive: true });
  writeFileSync(join(path, "deps/cache"), "warm dependency bytes");
  assert.equal((await manager.release(first.lease)).outcome, "released");
  assert.equal(gitIn(path, "status", "--porcelain"), "", "Git reports the contaminated tree clean");

  const leases = checkLeases(manager);
  const runtime = new CheckRuntime(leases, { leaseStore: leaseRows, timeoutMs: 30_000 });
  const command = [process.execPath, "-e",
    "const fs = require('node:fs'); const paths = fs.readdirSync('.', {recursive: true}).filter(p => p.endsWith('.go')).sort(); console.log(JSON.stringify(paths)); process.exit(paths.length === 1 && paths[0] === 'main.go' ? 0 : 1)"];
  const request = { slot: "lint" as const, repoRoot: clone, headSha: sha, workingSubpath: "", command };
  const contaminated = await runtime.executorFor(attempt())(request);
  assert.equal(contaminated.kind, "infrastructure", JSON.stringify(contaminated));
  if (contaminated.kind !== "infrastructure") return;
  assert.equal(contaminated.started, false);
  assert.match(contaminated.reason, /pool contamination/i);
  assert.ok(contaminated.reason.includes(path));
  assert.ok(contaminated.reason.includes(".pipeline/review-repair-1/before/old.go"));
  assert.equal(fake.ran.length, 0, "not even a dependency claim runs against the contaminated slot");
  assert.equal(db.prepare("SELECT state FROM worktree_slots WHERE path = ?").get(path)?.state, "quarantined");
  for (const relative of residue) assert.equal(readFileSync(join(path, relative), "utf8"), bytes);
  assert.equal(readFileSync(join(path, "deps/cache"), "utf8"), "warm dependency bytes");
  assert.equal(leaseRows.listLive().length, 0);
  assert.equal(manager.store.slots().find((slot) => slot.path === path)?.activeLeaseId, null,
    "quarantine cancels the ungranted reservation rather than leaking a check lease");
  await manager.reconcile();
  assert.equal(manager.store.slots().find((slot) => slot.path === path)?.state, "quarantined",
    "ordinary reconciliation cannot silently recover known contamination");

  // The quarantined slot cannot be reused. A fresh checkout at the SAME commit passes.
  const fresh = await runtime.executorFor(attempt())(request);
  assert.equal(fresh.kind, "exited", JSON.stringify(fresh));
  if (fresh.kind === "exited") {
    assert.equal(fresh.exitCode, 0);
    assert.equal(fresh.output.trim(), '["main.go"]');
  }
  for (const relative of residue) assert.equal(readFileSync(join(path, relative), "utf8"), bytes);
});

test("duplicate check contamination quarantines only the first slot within the breaker window", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  const { clone, sha } = repository("mission-check-contamination-duplicate-");
  const fake = steps(() => ok);
  let now = Date.now();
  const windowStart = now;
  const manager = worktrees(LOCK_CLAIM, fake.runClaimStep, true, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null, claim: LOCK_CLAIM }),
    now: () => now,
  });
  const held = [];
  for (const key of ["prior-one", "prior-two"]) {
    const result = await manager.acquire({ repositoryPath: clone, baseSha: sha, owner: { kind: "task", key } });
    assert.equal(result.outcome, "acquired");
    held.push(result.lease);
    const deps = join(result.lease.path, "deps");
    mkdirSync(deps);
    writeFileSync(join(deps, "scratch.go"), `package ${key}\n`);
  }
  for (const lease of held) assert.equal((await manager.release(lease)).outcome, "released");

  const runtime = new CheckRuntime(checkLeases(manager), {
    leaseStore: leaseRows, timeoutMs: 30_000, platform: () => ({ supported: true, note: "" }),
  });
  const request = { slot: "lint" as const, repoRoot: clone, headSha: sha, workingSubpath: "",
    command: [process.execPath, "-e", "process.exit(0)"] };
  const first = await runtime.executorFor(attempt())(request);
  assert.equal(first.kind, "infrastructure");
  const quarantined = manager.store.slots().find((slot) => slot.state === "quarantined");
  assert.ok(quarantined);
  assert.equal(quarantined.quarantinedAt, windowStart);

  now += 1_000;
  const retry = await runtime.executorFor(attempt())(request);
  assert.equal(retry.kind, "infrastructure");
  assert.equal(retry.started, false);
  assert.ok(retry.reason.includes(`slot ${quarantined.ordinal}`));
  assert.ok(retry.reason.includes(quarantined.path));
  assert.match(retry.reason, /Inspect and preserve/);
  assert.match(retry.reason, /use Recover/);
  assert.match(retry.reason, /1 ignored Go source file\(s\): "deps\/scratch\.go"/);
  const slots = manager.store.slots();
  assert.equal(slots.filter((slot) => slot.state === "quarantined").length, 1);
  assert.equal(slots.filter((slot) => slot.state === "available").length, 1);
  assert.ok(slots.every((slot) => slot.activeLeaseId === null));
  for (const [index, lease] of held.entries()) {
    assert.equal(readFileSync(join(lease.path, "deps/scratch.go"), "utf8"),
      `package prior-${index === 0 ? "one" : "two"}\n`);
  }
  assert.equal(fake.ran.length, 0);
  assert.equal(leaseRows.listLive().length, 0);

  // Occupy the second slot briefly so a task can take the first immediately after recovery.
  const reserve = (key: string) => manager.acquire({ repositoryPath: clone, baseSha: sha, owner: { kind: "task", key } });
  const secondHeld = await reserve("hold-second");
  assert.equal(secondHeld.outcome, "acquired");
  unlinkSync(join(quarantined.path, "deps/scratch.go"));
  await manager.recoverQuarantineForOperator(quarantined.id, quarantined.version);
  const firstHeld = await reserve("hold-recovered-first");
  assert.equal(firstHeld.outcome, "acquired");
  assert.equal(firstHeld.lease.slotId, quarantined.id);
  assert.equal((await manager.release(secondHeld.lease)).outcome, "released");

  now = windowStart + 5 * 60_000 - 1;
  const afterRecovery = await runtime.executorFor(attempt())(request);
  assert.equal(afterRecovery.kind, "infrastructure");
  assert.equal(afterRecovery.started, false);
  assert.ok(afterRecovery.reason.includes(`slot ${quarantined.ordinal}`));
  assert.ok(afterRecovery.reason.includes(secondHeld.lease.path));
  assert.match(afterRecovery.reason, /earlier quarantine has cleared/);
  assert.match(afterRecovery.reason, /clear the residue.*"deps\/scratch\.go"/);
  assert.doesNotMatch(afterRecovery.reason, /use Recover/);
  assert.equal(manager.store.slot(secondHeld.lease.slotId)?.state, "available");

  now = windowStart + 5 * 60_000;
  const expired = await runtime.executorFor(attempt())(request);
  assert.equal(expired.kind, "infrastructure");
  assert.match(expired.reason, /Slot quarantined/);
  assert.equal(manager.store.slot(secondHeld.lease.slotId)?.state, "quarantined");
  assert.equal((await manager.release(firstHeld.lease)).outcome, "released");
});

async function releaseGoFixtures(
  manager: WorktreeManager,
  repo: Pick<ReturnType<typeof repository>, "clone" | "sha">,
  pathSets: readonly (readonly string[])[],
) {
  const leases = [];
  for (const [index, paths] of pathSets.entries()) {
    const result = await manager.acquire({
      repositoryPath: repo.clone, baseSha: repo.sha, owner: { kind: "task", key: `prior-${index}` },
    });
    assert.equal(result.outcome, "acquired");
    leases.push(result.lease);
    for (const path of paths) {
      const file = join(result.lease.path, path);
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, `package residue\n// slot ${index}\n`);
    }
  }
  for (const lease of leases) assert.equal((await manager.release(lease)).outcome, "released");
  return leases;
}

test("simultaneous matching findings quarantine only one slot in a pool", { timeout: 30_000 }, async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  const repo = repository("mission-check-contamination-concurrent-");
  const fake = steps(() => ok);
  const bothInspected = deferred();
  const finish = deferred();
  const inspected = new Set<string>();
  const manager = worktrees(LOCK_CLAIM, fake.runClaimStep, true, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null, claim: LOCK_CLAIM }),
    inspectCheckInputs: async (path, shipped) => {
      const finding = await inspectPooledCheckInputs(path, shipped);
      inspected.add(path);
      if (inspected.size === 2) bothInspected.resolve();
      await finish.promise;
      return finding;
    },
  });
  const file = "deps/residue.go";
  const previous = await releaseGoFixtures(manager, repo, [[file], [file]]);
  const runtime = new CheckRuntime(checkLeases(manager), {
    leaseStore: leaseRows, timeoutMs: 30_000, platform: () => ({ supported: true, note: "" }),
  });
  const request = { slot: "lint" as const, repoRoot: repo.clone, headSha: repo.sha, workingSubpath: "",
    command: [process.execPath, "-e", "process.exit(0)"] };
  const checks = previous.map(() => runtime.executorFor(attempt())(request));
  try {
    await Promise.race([bothInspected.promise, ...checks.map(async (check) => {
      await check;
      assert.fail("a check finished before both inspections returned a finding");
    })]);
    assert.deepEqual(inspected, new Set(previous.map((lease) => lease.path)));
    assert.ok(manager.store.slots().every((slot) => slot.state === "provisioning" && slot.activeLeaseId));
  } finally {
    finish.resolve();
  }
  const results = await Promise.all(checks);
  const slots = manager.store.slots();
  const quarantined = slots.filter((slot) => slot.state === "quarantined");
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0]?.quarantineCategory, "state");
  assert.equal(slots.filter((slot) => slot.state === "available").length, 1);
  assert.ok(slots.every((slot) => slot.activeLeaseId === null));
  const reasons = results.map((result) => {
    assert.equal(result.kind, "infrastructure");
    assert.equal(result.started, false);
    return result.reason;
  });
  const duplicates = reasons.filter((reason) => reason.includes("matches the finding"));
  assert.equal(duplicates.length, 1);
  assert.ok(duplicates[0]?.includes(`slot ${quarantined[0]!.ordinal} (${quarantined[0]!.path})`));
  for (const [index, lease] of previous.entries()) {
    assert.equal(readFileSync(join(lease.path, file), "utf8"), `package residue\n// slot ${index}\n`);
  }
  assert.equal(fake.ran.length, 0);
  assert.equal(leaseRows.listLive().length, 0);
});

test("the contamination breaker matches the full path set within one pool", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  const firstRepo = repository("mission-check-path-set-first-");
  const secondRepo = repository("mission-check-path-set-second-");
  const fake = steps(() => ok);
  const manager = worktrees(LOCK_CLAIM, fake.runClaimStep, true, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 3, setupArgv: null, claim: LOCK_CLAIM }),
  });
  const sample = Array.from({ length: 8 }, (_, index) => `deps/0${index}.go`);
  const firstSet = [...sample, "deps/hidden-a.go"];
  const differentSet = [...sample, "deps/hidden-b.go"];
  const [first, different, duplicate] = await releaseGoFixtures(manager, firstRepo,
    [firstSet, differentSet, firstSet.toReversed()]);
  const [otherPool] = await releaseGoFixtures(manager, secondRepo, [firstSet]);
  assert.ok(first && different && duplicate && otherPool);

  const check = (repo: typeof firstRepo, key: string) => manager.acquire({
    repositoryPath: repo.clone, baseSha: repo.sha, owner: { kind: "check", key }, runClaim: true,
  });
  for (const [repo, lease, key] of [
    [firstRepo, first, "first-match"],
    [secondRepo, otherPool, "other-pool"],
    [firstRepo, different, "same-sample-different-set"],
  ] as const) {
    const rejected = await check(repo, key);
    assert.equal(rejected.outcome, "outcomeUnknown");
    assert.match(rejected.reason, /9 ignored Go source file\(s\)/);
    assert.doesNotMatch(rejected.reason, /hidden-[ab]\.go/);
    assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined");
  }

  const matched = await check(firstRepo, "same-set");
  assert.equal(matched.outcome, "outcomeUnknown");
  assert.ok(matched.reason.includes(first.path));
  assert.match(matched.reason, /matches the finding/);
  const retained = manager.store.slot(duplicate.slotId);
  assert.equal(retained?.state, "available");
  assert.equal(retained?.activeLeaseId, null);
  assert.match(readFileSync(join(duplicate.path, "deps/hidden-a.go"), "utf8"), /slot 2/);
  assert.equal(fake.ran.length, 0);
});

test("a failed duplicate cancellation reports the unconfirmed reservation without quarantining it", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  const repo = repository("mission-check-contamination-cancel-");
  const fake = steps(() => ok);
  const manager = worktrees(LOCK_CLAIM, fake.runClaimStep, true, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null, claim: LOCK_CLAIM }),
  });
  const file = "deps/residue.go";
  const [first, second] = await releaseGoFixtures(manager, repo, [[file], [file]]);
  assert.ok(first && second);
  const check = (key: string) => manager.acquire({
    repositoryPath: repo.clone, baseSha: repo.sha, owner: { kind: "check", key }, runClaim: true,
  });
  const quarantined = await check("first");
  assert.equal(quarantined.outcome, "outcomeUnknown");
  assert.equal(manager.store.slot(first.slotId)?.state, "quarantined");

  const cancel = t.mock.method(manager.store, "cancelReservation", () => null);
  const failed = await check("cancel-refused");
  assert.equal(failed.outcome, "outcomeUnknown");
  assert.match(failed.reason, /matches the finding.*reservation could not be confirmed cancelled/);
  const pending = manager.store.slot(second.slotId);
  assert.equal(pending?.state, "provisioning");
  assert.equal(pending.quarantineCategory, null);
  assert.ok(pending.activeLeaseId);
  assert.equal(leaseRows.listLive().length, 0);
  assert.equal(fake.ran.length, 0);
  assert.match(readFileSync(join(second.path, file), "utf8"), /slot 1/);

  cancel.mock.restore();
  assert.ok(manager.store.cancelReservation(pending.id, pending.version, pending.activeLeaseId, Date.now()));
});

test("a check waiting behind a stalled nested walk returns its untouched slot to available", { timeout: 15_000 }, async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  ensureNativeStateLockAddon();
  const { clone, sha } = repository("mission-check-contamination-capacity-");
  const fake = steps(() => ok);
  const stalls: ReturnType<typeof stallCheckWalk>[] = [];
  const manager = worktrees(LOCK_CLAIM, fake.runClaimStep, true, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null, claim: LOCK_CLAIM }),
    inspectCheckInputs: (path, shipped, options) => inspectPooledCheckInputs(path, shipped, {
      ...options,
      timeoutMs: 500,
      workerUrl: stalledCheckWalkUrl,
    }),
  });
  const held = [];
  for (const key of ["prior-one", "prior-two"]) {
    const result = await manager.acquire({ repositoryPath: clone, baseSha: sha, owner: { kind: "task", key } });
    assert.equal(result.outcome, "acquired");
    held.push(result.lease);
    const nested = join(result.lease.path, "deps/Checkout");
    mkdirSync(nested, { recursive: true });
    gitIn(nested, "init", "-q");
    writeFileSync(join(nested, "cache.txt"), key);
    stalls.push(stallCheckWalk(nested));
  }
  for (const lease of held) assert.equal((await manager.release(lease)).outcome, "released");

  const runtime = new CheckRuntime(checkLeases(manager), {
    leaseStore: leaseRows, timeoutMs: 30_000, platform: () => ({ supported: true, note: "" }),
  });
  const request = { slot: "lint" as const, repoRoot: clone, headSha: sha, workingSubpath: "",
    command: [process.execPath, "-e", "process.exit(0)"] };
  try {
    const first = await runtime.executorFor(attempt())(request);
    assert.equal(stalls.filter((stall) => stall.started()).length, 1);
    assert.equal(first.kind, "infrastructure");
    assert.match(first.reason, /walk exceeded its time limit/);

    const waiting = await runtime.executorFor(attempt())(request);
    assert.equal(waiting.kind, "infrastructure");
    assert.equal(waiting.started, false);
    assert.match(waiting.reason, /timed out waiting for nested repository scan capacity/);
    assert.equal(stalls.filter((stall) => stall.started()).length, 1, "the waiting reservation did not start walking");
    const slots = manager.store.slots();
    const quarantined = slots.filter((slot) => slot.state === "quarantined");
    const available = slots.filter((slot) => slot.state === "available");
    assert.equal(quarantined.length, 1);
    assert.equal(quarantined[0]?.quarantineCategory, "observation");
    assert.equal(available.length, 1);
    assert.ok(slots.every((slot) => slot.activeLeaseId === null));
    assert.equal(fake.ran.length, 0);
    assert.equal(leaseRows.listLive().length, 0);
    assert.ok(readFileSync(join(available[0]!.path, "deps/Checkout/cache.txt"), "utf8").startsWith("prior-"));
  } finally {
    await Promise.all(stalls.map((stall) => stall.release()));
  }
});

test("an unconfirmed contamination quarantine reports the failed transition and returns the reservation", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  const { clone, sha } = repository("mission-check-contamination-quarantine-write-");
  const fake = steps(() => ok);
  const manager = worktrees(LOCK_CLAIM, fake.runClaimStep);
  const acquire = (kind: "task" | "check", key: string) =>
    manager.acquire({ repositoryPath: clone, baseSha: sha, owner: { kind, key } });
  const prior = await acquire("task", "prior");
  assert.equal(prior.outcome, "acquired");
  const residue = join(prior.lease.path, "deps/residue.go");
  mkdirSync(join(prior.lease.path, "deps"));
  writeFileSync(residue, "package residue\n");
  assert.equal((await manager.release(prior.lease)).outcome, "released");

  const quarantine = t.mock.method(manager.store, "quarantine", () => null);
  const failed = await acquire("check", "failed-write");
  assert.equal(failed.outcome, "outcomeUnknown");
  assert.match(failed.reason, /"deps\/residue\.go".*quarantine could not be confirmed/);
  assert.doesNotMatch(failed.reason, /Slot quarantined/);
  const available = manager.store.slot(prior.lease.slotId);
  assert.equal(available?.state, "available");
  assert.equal(available?.activeLeaseId, null);
  assert.equal(readFileSync(residue, "utf8"), "package residue\n");

  quarantine.mock.restore();
  const retry = await acquire("check", "confirmed-write");
  assert.equal(retry.outcome, "outcomeUnknown");
  assert.match(retry.reason, /Slot quarantined/);
  assert.equal(manager.store.slot(prior.lease.slotId)?.state, "quarantined");
});

test("a refused observation quarantine returns the unused reservation and preserves checkout files", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  const repo = repository("mission-check-observation-quarantine-write-");
  const fake = steps(() => ok);
  const reason = "Pool contamination inspection could not complete: nested repository walk exceeded its entry limit";
  const manager = worktrees(LOCK_CLAIM, fake.runClaimStep, true, {
    inspectCheckInputs: async () => ({ ok: false, category: "observation", reason }),
  });
  const file = "deps/residue.go";
  const [prior] = await releaseGoFixtures(manager, repo, [[file]]);
  assert.ok(prior);
  const quarantine = t.mock.method(manager.store, "quarantine", () => null);
  const result = await manager.acquire({
    repositoryPath: repo.clone, baseSha: repo.sha, owner: { kind: "check", key: "observation-write" }, runClaim: true,
  });
  assert.equal(result.outcome, "outcomeUnknown");
  assert.ok(result.reason.includes(reason));
  assert.match(result.reason, /quarantine could not be confirmed/);
  assert.equal(quarantine.mock.callCount(), 1);
  assert.equal(quarantine.mock.calls[0]?.arguments[1], "observation");
  const available = manager.store.slot(prior.slotId);
  assert.equal(available?.state, "available");
  assert.equal(available?.activeLeaseId, null);
  assert.equal(readFileSync(join(prior.path, file), "utf8"), "package residue\n// slot 0\n");
  assert.equal(fake.ran.length, 0);
  assert.equal(leaseRows.listLive().length, 0);
});

// ---- #2088: a check command that reinstalls its dependencies -------------------------------

/**
 * The sweep's real budget is 250,000 visits or 30 seconds per pass, which a 141,000-file
 * `yarn install --immutable` plus its `.yarn` cache exhausts. The same shape is reproduced at a
 * test's scale by giving the sweep a 2,000-visit budget.
 */
function reinstallBudget() {
  let visited = 0;
  return (visits = 1) => {
    visited += visits;
    if (visited > 2_000) throw new Error("Ignored entry inventory exceeded its observation budget");
  };
}

/** The check's own Command: installs a node_modules tree and a .yarn cache, then exits 0. */
const REINSTALLING_CHECK = [process.execPath, "-e", `
  const fs = require("node:fs");
  for (let d = 0; d < 20; d++) {
    fs.mkdirSync("node_modules/pkg-" + d, { recursive: true });
    for (let f = 0; f < 100; f++) fs.writeFileSync("node_modules/pkg-" + d + "/f" + f + ".js", "");
  }
  fs.mkdirSync(".yarn/cache", { recursive: true });
  for (let f = 0; f < 3000; f++) fs.writeFileSync(".yarn/cache/pkg-" + f + ".zip", "zip");
  console.log("installed");
`];

function reinstallingCheck(t: TestContext, leaseOwned: boolean) {
  overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, leaseOwned);
  const { origin, clone } = repository(`mission-check-reinstall-${leaseOwned ? "on" : "off"}-`);
  writeFileSync(join(origin, ".gitignore"), "deps/\nnode_modules/\n.yarn/\n");
  writeFileSync(join(origin, "package.json"), "{}");
  gitIn(origin, "add", ".gitignore", "package.json");
  gitIn(origin, "commit", "-qm", "a yarn workspace");
  gitIn(clone, "fetch", "-q", "origin");
  const sha = gitIn(clone, "rev-parse", "origin/main");
  const manager = worktrees(null, steps(() => ok).runClaimStep, true, { sweepObservation: { createBudget: reinstallBudget } });
  const runtime = new CheckRuntime(checkLeases(manager), { leaseStore: leaseRows, timeoutMs: 60_000 });
  const run = () => runtime.executorFor(attempt())({ slot: "test", repoRoot: clone, headSha: sha, workingSubpath: "", command: REINSTALLING_CHECK });
  return { manager, run };
}

test("#2088 reproduction: with the flag off, a passing check that reinstalls its dependencies is withheld and its slot quarantined", async (t) => {
  const { manager, run } = reinstallingCheck(t, false);
  const checked = await run();
  assert.equal(checked.kind, "infrastructure", JSON.stringify(checked));
  assert.match("reason" in checked ? String(checked.reason) : "",
    /ran and exited 0, but its result is withheld because its pooled worktree could not be accounted for: .*exceeded its observation budget/);
  const [slot] = manager.store.slots();
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot?.quarantineCategory, "observation");
});

test("#2088 fixed: with Lease-owned slot state on, the same check passes and returns its slot on every retry", async (t) => {
  const { manager, run } = reinstallingCheck(t, true);
  for (const retry of [1, 2, 3]) {
    const checked = await run();
    assert.equal(checked.kind, "exited", `retry ${retry}: ${JSON.stringify(checked)}`);
    assert.equal(checked.kind === "exited" && checked.exitCode, 0);
    const [slot] = manager.store.slots();
    assert.equal(slot?.state, "available", `retry ${retry}`);
    assert.equal(slot?.quarantineReason, null);
    assert.equal(existsSync(join(slot!.path, "node_modules")), false);
    assert.equal(existsSync(join(slot!.path, ".yarn")), false);
  }
});

async function targetCommitCheck(t: TestContext, scenario: "enforce" | "report-only" | "report-only-before-reset" | "incomplete" | "selective-clean") {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
  const { origin, clone } = repository("mission-check-sweep-");
  const ignore = "deps/\nnode_modules/\n.build/\n.pipeline/\n.local/\n";
  writeFileSync(join(origin, ".gitignore"), ignore);
  writeFileSync(join(origin, "package.json"), "{}");
  writeFileSync(join(origin, "Package.swift"), "// swift-tools-version: 6.0\n");
  gitIn(origin, "add", ".gitignore", "package.json", "Package.swift");
  gitIn(origin, "commit", "-qm", "track Node and Swift workspace markers");
  gitIn(clone, "fetch", "-q", "origin");
  const sha = gitIn(clone, "rev-parse", "origin/main");
  let checkProbes = 0;
  let checking = false;
  let target: string;
  const ordinaryBeforeReset: string[] = [];
  const claim = steps(({ cwd }) => {
    if (scenario === "selective-clean") assert.equal(existsSync(join(cwd, "dist/stale")), false);
    return ok;
  });
  const manager = worktrees(LOCK_CLAIM, claim.runClaimStep, true, {
    sweepObservation: { git: async (args, cwd) => {
      const listed = await isolatedGit(args, cwd);
      if (scenario === "incomplete" && checking && args[0] === "ls-files" && gitIn(cwd, "rev-parse", "HEAD") === target) {
        return { ...listed, stderr: "target inventory interrupted" };
      }
      return listed;
    } },
    occupancy: async (paths) => {
      // A nonignored file already present when idle slots are screened is held
      // as dirty work. Exercise residue appearing after that clean screen.
      if (checking && scenario !== "report-only-before-reset" && ++checkProbes === 2) {
        mkdirSync(join(paths[0]!, "dist"));
        writeFileSync(join(paths[0]!, "dist/stale"), "preserve this bundle");
        if (scenario === "selective-clean") {
          assert.equal(manager.store.slots().find(slot => slot.path === paths[0])?.state, "provisioning");
          assert.equal(gitIn(paths[0]!, "rev-parse", "HEAD"), sha);
          ordinaryBeforeReset.push(gitIn(paths[0]!, "ls-files", "--others", "--exclude-standard", "--", "dist/stale"));
        }
      }
      return emptyOccupancy(paths);
    },
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM, preservePaths: ["deps/installed"] }),
  });
  const prior = await manager.acquire({ repositoryPath: clone, baseSha: sha, owner: { kind: "task", key: "prior" } });
  assert.equal(prior.outcome, "acquired");
  const path = prior.lease.path;
  mkdirSync(join(path, "deps"));
  writeFileSync(join(path, "deps/installed"), "ready");
  assert.equal((await manager.release(prior.lease)).outcome, "released");
  if (scenario === "enforce") writeFileSync(join(path, "deps/diagnostic.go"), "bad input");
  if (scenario === "report-only" || scenario === "report-only-before-reset") {
    const previous = process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
    process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
    t.after(() => {
      if (previous === undefined) delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
      else process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = previous;
    });
  }
  checking = true;
  // The selective clean must distinguish two ordinary untracked paths under the
  // incoming rules. The other scenarios exercise dist/ becoming ignored at reset.
  writeFileSync(join(origin, ".gitignore"), scenario === "selective-clean" ? ignore.replace("deps/\n", "") : ignore + "dist/\n");
  gitIn(origin, "commit", "-qam", "change workspace ignore rules");
  gitIn(clone, "fetch", "-q", "origin");
  target = gitIn(clone, "rev-parse", "origin/main");
  const runtime = new CheckRuntime(checkLeases(manager), { leaseStore: leaseRows, timeoutMs: 30_000 });
  return { manager, slotId: prior.lease.slotId, path, clone, target, runtime, claim, ordinaryBeforeReset };
}

test("check acquisition selectively cleans late ordinary output before running the claim and command in the reused slot", async (t) => {
  const { manager, slotId, path, clone, target, runtime, claim, ordinaryBeforeReset } = await targetCommitCheck(t, "selective-clean");
  const inode = statSync(join(path, "deps/installed")).ino;
  const checked = await runtime.executorFor(attempt())({
    slot: "lint", repoRoot: clone, headSha: target, workingSubpath: "",
    command: [process.execPath, "-e", `
      const fs = require('node:fs');
      console.log(JSON.stringify({
        cwd: process.cwd(), stale: fs.existsSync('dist/stale'),
        installed: fs.readFileSync('deps/installed', 'utf8'), inode: fs.statSync('deps/installed').ino
      }));
    `],
  });
  assert.deepEqual(ordinaryBeforeReset, ["dist/stale"]);
  assert.equal(checked.kind, "exited", JSON.stringify(checked));
  assert.equal(checked.exitCode, 0);
  assert.deepEqual(claim.ran.map(step => step.cwd), [path]);
  assert.deepEqual(JSON.parse(checked.output), { cwd: path, stale: false, installed: "ready", inode });
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
  assert.equal(manager.store.slot(slotId)?.state, "available");
});

test("the sweep preview runs a check with unpinned Node and nested Swift dependencies and without ignored diagnostics", async (t) => {
  const { manager, slotId, path, clone, target, runtime, claim } = await targetCommitCheck(t, "enforce");
  const goFile = "node_modules/flatted/golang/pkg/flatted/flatted.go";
  mkdirSync(dirname(join(path, goFile)), { recursive: true });
  writeFileSync(join(path, goFile), "package flatted\n");
  writeFileSync(join(path, "node_modules/flatted/package.json"), '{"version":"3.4.5"}');
  const swift = join(path, ".build/checkouts/Library");
  mkdirSync(swift, { recursive: true });
  gitIn(swift, "init", "-q");
  writeFileSync(join(swift, "Library.swift"), "public struct Library {}\n");
  gitIn(swift, "add", "Library.swift");
  gitIn(swift, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Swift dependency");
  for (const dir of [".pipeline", ".local"]) {
    mkdirSync(join(path, dir));
    writeFileSync(join(path, dir, "diagnostic.go"), "package diagnostic\n");
  }
  const checked = await runtime.executorFor(attempt())({
    slot: "lint", repoRoot: clone, headSha: target, workingSubpath: "",
    command: [process.execPath, "-e", `
      const fs = require('node:fs');
      const assert = require('node:assert/strict');
      assert.equal(require('./node_modules/flatted/package.json').version, '3.4.5');
      assert.equal(fs.readFileSync(${JSON.stringify(goFile)}, 'utf8').trim(), 'package flatted');
      assert.equal(fs.readFileSync('.build/checkouts/Library/Library.swift', 'utf8').trim(), 'public struct Library {}');
      for (const debris of ['dist/stale', '.pipeline', '.local']) assert.equal(fs.existsSync(debris), false, debris);
      console.log(process.cwd(), fs.readdirSync('deps').join(','));
    `],
  });
  assert.equal(checked.kind, "exited", JSON.stringify(checked));
  assert.equal(checked.exitCode, 0);
  assert.equal(claim.ran.length, 1);
  assert.equal(checked.output.trim(), path + " installed");
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const preserved = readdirSync(evidence).map(batch => join(evidence, batch, "dist/stale")).filter(existsSync);
  assert.equal(preserved.length, 1);
  assert.equal(readFileSync(preserved[0]!, "utf8"), "preserve this bundle");
  assert.equal(manager.store.slot(slotId)?.state, "available");
});

test("report-only check acquisition reports outgoing debris and releases the reservation before reset", async (t) => {
  const { manager, slotId, path, clone, target, runtime, claim } = await targetCommitCheck(t, "report-only-before-reset");
  const outgoing = gitIn(path, "rev-parse", "HEAD");
  assert.notEqual(outgoing, target);
  const candidate = "deps/diagnostic.go";
  const file = join(path, candidate);
  const contents = "package diagnostic\n";
  writeFileSync(file, contents);
  const original = statSync(file);
  assert.equal(gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--", candidate), candidate);

  const log = t.mock.method(console, "info");
  const marker = join(clone, "check-command-ran");
  const checked = await runtime.executorFor(attempt())({
    slot: "lint", repoRoot: clone, headSha: target, workingSubpath: "",
    command: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
  });
  assert.equal(checked.kind, "infrastructure", JSON.stringify(checked));
  assert.equal(checked.started, false);
  assert.match(checked.reason, /Report-only sweep found ignored residue\. Slot not used/);
  const prefix = "[worktrees] ";
  const manifests = log.mock.calls.map(call => call.arguments[0])
    .filter(line => typeof line === "string" && line.startsWith(prefix))
    .map(line => JSON.parse(line.slice(prefix.length)))
    .filter(event => event.event === "ignored_sweep")
    .map(event => JSON.parse(event.detail));
  assert.deepEqual(manifests, [{ reportOnly: true, evidence: null, count: 1, entries: [{ path: candidate, bytes: original.size }] }]);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), outgoing);
  assert.equal(statSync(file).ino, original.ino);
  assert.equal(readFileSync(file, "utf8"), contents);
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
  assert.equal(claim.ran.length, 0);
  assert.equal(existsSync(marker), false);
  const slot = manager.store.slot(slotId);
  assert.equal(slot?.state, "available");
  assert.equal(slot.quarantineCategory, null);
  assert.equal(slot.activeLeaseId, null);
  assert.deepEqual(leaseRows.listLive(), []);
});

for (const scenario of ["report-only", "incomplete"] as const) {
  test("the target-commit sweep stops the claim and check when the scan is " + scenario, async (t) => {
    const { manager, slotId, path, clone, target, runtime, claim } = await targetCommitCheck(t, scenario);
    const marker = join(clone, "check-command-ran");
    const checked = await runtime.executorFor(attempt())({
      slot: "lint", repoRoot: clone, headSha: target, workingSubpath: "",
      command: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
    });
    assert.equal(checked.kind, "infrastructure", JSON.stringify(checked));
    assert.equal(checked.started, false);
    assert.match(checked.reason, scenario === "report-only" ? /Report-only sweep found ignored residue/ : /target inventory interrupted/);
    assert.equal(claim.ran.length, 0);
    assert.equal(existsSync(marker), false);
    assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
    assert.equal(readFileSync(join(path, "dist/stale"), "utf8"), "preserve this bundle");
    assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
    const slot = manager.store.slot(slotId);
    assert.equal(slot?.state, scenario === "report-only" ? "available" : "quarantined");
    assert.equal(slot.quarantineCategory, scenario === "report-only" ? null : "observation");
    assert.equal(slot.activeLeaseId, null);
    assert.equal(slot.currentHeadSha, target);
    if (scenario === "report-only") {
      await manager.reconcile();
      assert.equal(manager.store.slot(slotId)?.state, "available");
    }
    assert.deepEqual(leaseRows.listLive(), []);
  });
}

test("idle dependency inventory failure quarantines the reused slot before the check claim or command starts", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
  const { origin, clone, sha } = repository("mission-check-idle-dependency-");
  const claim = steps(() => ok);
  const manager = worktrees(LOCK_CLAIM, claim.runClaimStep, true, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM, preservePaths: ["deps"] }),
  });
  const prior = await manager.acquire({ repositoryPath: clone, baseSha: sha, owner: { kind: "task", key: "prior" } });
  assert.equal(prior.outcome, "acquired");
  const { path, slotId } = prior.lease;
  assert.deepEqual(await manager.release(prior.lease), { outcome: "released" });
  writeFileSync(join(origin, "lock.txt"), "v2\n");
  gitIn(origin, "commit", "-qam", "request a fresh dependency claim");
  gitIn(clone, "fetch", "-q", "origin");
  const target = gitIn(clone, "rev-parse", "origin/main");
  assert.notEqual(target, sha);
  mkdirSync(join(path, "deps"));
  const link = join(path, "deps/workspace");
  symlinkSync("missing-install", link);
  writeFileSync(join(path, "notes.txt"), "ordinary local work");
  assert.equal(gitIn(path, "status", "--porcelain"), "?? notes.txt");

  const marker = join(clone, "check-command-ran");
  const runtime = new CheckRuntime(checkLeases(manager), { leaseStore: leaseRows });
  const checked = await runtime.executorFor(attempt())({
    slot: "lint", repoRoot: clone, headSha: target, workingSubpath: "",
    command: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
  });
  assert.equal(checked.kind, "infrastructure", JSON.stringify(checked));
  assert.equal(checked.started, false);
  assert.match(checked.reason, /Could not verify untracked dependencies: .*ENOENT/);
  assert.equal(claim.ran.length, 0);
  assert.equal(existsSync(marker), false);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), sha);
  assert.equal(readFileSync(join(path, "notes.txt"), "utf8"), "ordinary local work");
  assert.equal(readlinkSync(link), "missing-install");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
  const slot = manager.store.slot(slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  assert.match(slot.quarantineReason ?? "", /Could not verify untracked dependencies/);
  assert.equal(slot.activeLeaseId, null);
  assert.deepEqual(leaseRows.listLive(), []);
});

test("a transient idle dependency inventory failure reuses the same check slot after a successful retry", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
  const { clone, sha } = repository("mission-check-idle-retry-");
  const retry = t.mock.fn(async (): Promise<void> => {
    assert.equal(manager.store.slot(slotId)?.state, "available");
    assert.equal(existsSync(link), false);
    renameSync(parked, installed);
  });
  const claim = steps(() => ok);
  const manager = worktrees(LOCK_CLAIM, claim.runClaimStep, true, {
    git: new NativeWorktreeGit(undefined, retry),
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM, preservePaths: ["packages"] }),
  });
  const prior = await manager.acquire({ repositoryPath: clone, baseSha: sha, owner: { kind: "task", key: "prior" } });
  assert.equal(prior.outcome, "acquired");
  const { path, slotId } = prior.lease;
  const installed = join(path, "deps/installed");
  const parked = join(path, "deps/parked");
  const link = join(path, "packages/workspace");
  mkdirSync(dirname(installed));
  mkdirSync(dirname(link));
  writeFileSync(installed, "warm dependency");
  symlinkSync("../deps/installed", link);
  const inode = statSync(link).ino;
  assert.deepEqual(await manager.release(prior.lease), { outcome: "released" });
  // The ordinary untracked link triggers dependency inspection. Its backing
  // file returns at the Git observer's retry boundary, keeping the same inode.
  renameSync(installed, parked);
  assert.equal(gitIn(path, "status", "--porcelain", "--untracked-files=all"), "?? packages/workspace");
  assert.equal(retry.mock.callCount(), 0);

  const runtime = new CheckRuntime(checkLeases(manager), { leaseStore: leaseRows });
  const checked = await runtime.executorFor(attempt())({
    slot: "lint", repoRoot: clone, headSha: sha, workingSubpath: "",
    command: [process.execPath, "-e", `
      const fs = require('node:fs');
      console.log(JSON.stringify([process.cwd(), fs.readFileSync('packages/workspace', 'utf8'), fs.statSync('packages/workspace').ino]));
    `],
  });
  assert.equal(checked.kind, "exited", JSON.stringify(checked));
  assert.equal(checked.exitCode, 0);
  assert.deepEqual(JSON.parse(checked.output), [path, "warm dependency", inode]);
  assert.equal(retry.mock.callCount(), 1);
  assert.deepEqual(claim.ran.map(step => step.cwd), [path]);
  const slot = manager.store.slot(slotId);
  assert.equal(slot?.state, "available");
  assert.equal(slot.quarantineCategory, null);
});

test("a preview check refuses to start when its claim edits a tracked file inside a kept root", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
  const { origin, clone } = repository("mission-check-tracked-dependency-");
  const tracked = "node_modules/tracked.js";
  writeFileSync(join(origin, "package.json"), "{}");
  mkdirSync(join(origin, "node_modules"));
  writeFileSync(join(origin, tracked), "committed\n");
  gitIn(origin, "add", "-f", "package.json", tracked);
  gitIn(origin, "commit", "-qm", "track a file in the dependency root");
  gitIn(clone, "fetch", "-q", "origin");
  const target = gitIn(clone, "rev-parse", "origin/main");
  const claim = steps(({ cwd }) => {
    writeFileSync(join(cwd, tracked), "edited by the claim\n");
    return ok;
  });
  const manager = worktrees(LOCK_CLAIM, claim.runClaimStep);
  const prior = await manager.acquire({ repositoryPath: clone, baseSha: target, owner: { kind: "task", key: "prior" } });
  assert.equal(prior.outcome, "acquired");
  const { path, slotId } = prior.lease;
  writeFileSync(join(path, "node_modules/installed.js"), "warm install\n");
  assert.deepEqual(await manager.release(prior.lease), { outcome: "released" });
  assert.equal(claim.ran.length, 0);

  const marker = join(clone, "check-command-ran");
  const runtime = new CheckRuntime(checkLeases(manager), { leaseStore: leaseRows });
  const checked = await runtime.executorFor(attempt())({
    slot: "lint", repoRoot: clone, headSha: target, workingSubpath: "",
    command: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
  });
  assert.deepEqual(claim.ran.map(step => step.cwd), [path]);
  assert.equal(checked.kind, "infrastructure", JSON.stringify(checked));
  assert.equal(checked.started, false);
  assert.match(checked.reason, /materialized slot failed .*cleanliness/);
  assert.equal(existsSync(marker), false);
  assert.equal(gitIn(path, "diff", "--name-only"), tracked);
  assert.equal(readFileSync(join(path, tracked), "utf8"), "edited by the claim\n");
  assert.equal(readFileSync(join(path, "node_modules/installed.js"), "utf8"), "warm install\n");
  const slot = manager.store.slot(slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "transition");
  assert.match(slot.quarantineReason ?? "", /materialized slot verification failed/);
});

test("a stale dependency claim installs the incoming workspace after the sweep clears ignored debris", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
  const { origin, clone, sha } = repository("mission-check-uninstalled-workspace-");
  const claim = steps(({ cwd }) => {
    if (readFileSync(join(cwd, "lock.txt"), "utf8") === "v2\n") {
      assert.equal(existsSync(join(cwd, "deps/stale")), false);
      assert.equal(existsSync(join(cwd, "deps/store/workspace")), false);
      mkdirSync(join(cwd, "deps/store/workspace"), { recursive: true });
      writeFileSync(join(cwd, "deps/store/workspace/index.js"), "module.exports = 'installed v2'");
    }
    return ok;
  });
  const manager = worktrees(LOCK_CLAIM, claim.runClaimStep, true, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM, preservePaths: ["deps/cache"] }),
  });
  const first = await manager.acquire({ repositoryPath: clone, baseSha: sha, owner: { kind: "check", key: "prime-claim" }, runClaim: true });
  assert.equal(first.outcome, "acquired", JSON.stringify(first));
  const path = first.lease.path;
  assert.deepEqual(await manager.release(first.lease), { outcome: "released" });

  writeFileSync(join(origin, "package.json"), "{}");
  writeFileSync(join(origin, "lock.txt"), "v2\n");
  mkdirSync(join(origin, "node_modules"));
  symlinkSync("../deps/store/workspace", join(origin, "node_modules/workspace"));
  mkdirSync(join(origin, "frontend"));
  writeFileSync(join(origin, "frontend/package.json"), "{}");
  symlinkSync("../deps/store", join(origin, "frontend/node_modules"));
  gitIn(origin, "add", "-f", "node_modules/workspace", "frontend", "package.json", "lock.txt");
  gitIn(origin, "commit", "-qm", "link the workspace installed by the new claim");
  gitIn(clone, "fetch", "-q", "origin");
  const target = gitIn(clone, "rev-parse", "origin/main");
  mkdirSync(join(path, "deps/cache"), { recursive: true });
  writeFileSync(join(path, "deps/cache/warm"), "cache");
  writeFileSync(join(path, "deps/stale"), "old output");

  const runtime = new CheckRuntime(checkLeases(manager), { leaseStore: leaseRows, timeoutMs: 30_000 });
  const checked = await runtime.executorFor(attempt())({
    slot: "lint", repoRoot: clone, headSha: target, workingSubpath: "",
    command: [process.execPath, "-e", `
      const pkg = require('./node_modules/workspace');
      require('node:assert/strict').equal(require('./frontend/node_modules/workspace'), pkg);
      console.log(process.cwd(), pkg);
    `],
  });
  assert.equal(checked.kind, "exited", JSON.stringify(checked));
  assert.equal(checked.exitCode, 0);
  assert.equal(checked.output.trim(), path + " installed v2");
  assert.equal(claim.ran.length, 2);
  assert.equal(manager.store.slot(first.lease.slotId)?.state, "available");
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  assert.equal(readFileSync(join(evidence, batch!, "deps/stale"), "utf8"), "old output");
});


for (const ignored of [true, false]) {
  const name = ignored ? "a cached claim reinstalls when cleanup retires its dependency root"
    : "selective clean invalidates the cached claim before cleaning an ordinary dependency root";
  test(name, async t => {
    overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
    const { origin, clone } = repository("mission-check-retired-install-");
    if (!ignored) {
      writeFileSync(join(origin, ".gitignore"), "");
      gitIn(origin, "commit", "-qam", "leave the installed files ordinary");
      gitIn(clone, "fetch", "origin");
    }
    const sha = gitIn(origin, "rev-parse", "HEAD");
    let preservePaths = ["deps"];
    let installs = 0;
    const claim = steps(({ cwd }) => {
      mkdirSync(join(cwd, "deps"), { recursive: true });
      writeFileSync(join(cwd, "deps/installed"), String(++installs));
      return ok;
    });
    const manager = worktrees(LOCK_CLAIM, claim.runClaimStep, true, {
      resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM, preservePaths }),
    });
    async function check(expectedInstall: number) {
      const result = await manager.acquire({ repositoryPath: clone, baseSha: sha, runClaim: true, owner: { kind: "check", key: "check" } });
      assert.equal(result.outcome, "acquired", JSON.stringify(result));
      assert.equal(readFileSync(join(result.lease.path, "deps/installed"), "utf8"), String(expectedInstall));
      return result.lease;
    }
    const first = await check(1);
    assert.deepEqual(await manager.release(first), { outcome: "released" });
    const warm = await check(1);
    preservePaths = [];
    assert.deepEqual(await manager.release(warm), { outcome: "released" });
    assert.equal(existsSync(join(warm.path, "deps/installed")), false);
    assert.equal(manager.store.slot(first.slotId)?.depsFingerprint, null);
    if (!ignored) preservePaths = ["deps"];
    const cold = await check(2);
    assert.equal(cold.slotId, first.slotId);
    assert.deepEqual(await manager.release(cold), { outcome: "released" });
    assert.deepEqual(await manager.release(await check(ignored ? 3 : 2)), { outcome: "released" });
  });
}

for (const idleChange of ["none", "added", "edited"] as const) {
  for (const transition of ["change preservePaths", "disable preview"] as const) {
    test(`retiring an ordinary install after release protects idle work: ${idleChange}, ${transition}`, async t => {
      const setSweep = overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
      const { origin, clone } = repository("mission-idle-install-policy-");
      writeFileSync(join(origin, ".gitignore"), transition === "disable preview" ? "new-install/\n" : "");
      gitIn(origin, "commit", "-qam", "leave install paths unignored");
      gitIn(clone, "fetch", "origin");
      const sha = gitIn(origin, "rev-parse", "HEAD");
      let installRoot = "deps";
      let preservePaths = [installRoot];
      const claim = steps(({ cwd }) => {
        mkdirSync(join(cwd, installRoot), { recursive: true });
        writeFileSync(join(cwd, installRoot, "installed"), installRoot);
        return ok;
      });
      const manager = worktrees(LOCK_CLAIM, claim.runClaimStep, true, {
        resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM, preservePaths }),
      });
      const acquire = () => manager.acquire({ repositoryPath: clone, baseSha: sha, runClaim: true, owner: { kind: "check", key: "build" } });
      const first = await acquire();
      assert.equal(first.outcome, "acquired", JSON.stringify(first));
      const { path, slotId } = first.lease;
      assert.deepEqual(await manager.release(first.lease), { outcome: "released" });
      const installed = join(path, "deps/installed");
      const extra = join(path, "deps/local-work");
      assert.ok(manager.store.slot(slotId)?.returnedInstallProof);
      installRoot = "new-install";
      if (transition === "disable preview") setSweep(false);
      else preservePaths = [installRoot];
      if (idleChange === "added") writeFileSync(extra, "local edits");
      if (idleChange === "edited") writeFileSync(installed, "local edits");
      await manager.reconcile();
      const next = await acquire();
      if (idleChange === "none") {
        assert.equal(next.outcome, "acquired", JSON.stringify(next));
        assert.equal(next.lease.slotId, slotId);
        assert.equal(existsSync(installed), false);
        assert.equal(readFileSync(join(path, "new-install/installed"), "utf8"), "new-install");
        assert.equal(claim.ran.length, 2);
        assert.deepEqual(await manager.release(next.lease), { outcome: "released" });
      } else {
        assert.notEqual(next.outcome, "acquired");
        assert.equal(manager.store.slot(slotId)?.state, "quarantined");
        assert.equal(readFileSync(installed, "utf8"), idleChange === "edited" ? "local edits" : "deps");
        if (idleChange === "added") assert.equal(readFileSync(extra, "utf8"), "local edits");
        assert.equal(claim.ran.length, 1);
      }
    });
  }
}

for (const extraOutput of [false, true]) {
  test(`disabling the sweep reuses the legacy fingerprint with preview-only output: ${extraOutput}`, async t => {
    const setSweep = overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
    const { origin, clone } = repository("mission-preview-off-cache-");
    writeFileSync(join(origin, ".gitignore"), "deps/\nbuild.log\n");
    gitIn(origin, "commit", "-qam", "ignore the optional build log");
    gitIn(clone, "fetch", "origin");
    const sha = gitIn(origin, "rev-parse", "HEAD");
    const claim = steps(({ cwd }) => {
      mkdirSync(join(cwd, "deps"), { recursive: true });
      writeFileSync(join(cwd, "deps/installed"), "warm");
      if (extraOutput) writeFileSync(join(cwd, "build.log"), "log");
      return ok;
    });
    const manager = worktrees(LOCK_CLAIM, claim.runClaimStep, true, {
      resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM, preservePaths: ["deps"] }),
    });
    const acquire = () => manager.acquire({ repositoryPath: clone, baseSha: sha, runClaim: true, owner: { kind: "check", key: "build" } });
    const first = await acquire();
    assert.equal(first.outcome, "acquired", JSON.stringify(first));
    assert.equal(Boolean(manager.store.slot(first.lease.slotId)?.depsInstalledRoots), !extraOutput);
    if (extraOutput) setSweep(false);
    assert.deepEqual(await manager.release(first.lease), { outcome: "released" });
    if (!extraOutput) setSweep(false);
    assert.equal(existsSync(join(first.lease.path, "build.log")), extraOutput);
    const next = await acquire();
    assert.equal(next.outcome, "acquired", JSON.stringify(next));
    assert.equal(next.lease.slotId, first.lease.slotId);
    assert.equal(claim.ran.length, 1);
    assert.equal(readFileSync(join(next.lease.path, "deps/installed"), "utf8"), "warm");
    assert.deepEqual(await manager.release(next.lease), { outcome: "released" });
  });
}

for (const { keepIgnored, extraOutput } of [
  { keepIgnored: false, extraOutput: false }, { keepIgnored: true, extraOutput: false },
  { keepIgnored: false, extraOutput: true }, { keepIgnored: true, extraOutput: true },
]) {
  test(`legacy reset after disabling preview checks the warm install (ignored: ${keepIgnored}, extra output: ${extraOutput})`, async t => {
    const setSweep = overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
    const { origin, clone } = repository("mission-preview-off-rules-");
    writeFileSync(join(origin, ".gitignore"), "deps/\nbuild.log\n");
    gitIn(origin, "commit", "-qam", "ignore optional install log");
    gitIn(clone, "fetch", "origin");
    const sha = gitIn(origin, "rev-parse", "HEAD");
    const claim = steps(({ cwd }) => {
      const root = gitIn(cwd, "rev-parse", "HEAD") === sha ? "deps" : "replacement";
      mkdirSync(join(cwd, root), { recursive: true });
      writeFileSync(join(cwd, root, "installed"), "installed by claim");
      if (extraOutput) writeFileSync(join(cwd, "build.log"), "installer output");
      return ok;
    });
    const manager = worktrees(LOCK_CLAIM, claim.runClaimStep, true, {
      resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM, preservePaths: ["deps"] }),
    });
    const acquire = (baseSha: string) => manager.acquire({ repositoryPath: clone, baseSha, runClaim: true, owner: { kind: "check", key: "build" } });
    const first = await acquire(sha);
    assert.equal(first.outcome, "acquired", JSON.stringify(first));
    if (extraOutput) setSweep(false);
    assert.deepEqual(await manager.release(first.lease), { outcome: "released" });
    const { path, slotId } = first.lease;
    const returned = manager.store.slot(slotId)!;
    assert.equal(Boolean(returned.depsInstalledRoots), !extraOutput);
    assert.equal(returned.depsRequireSelectiveReset, false);
    assert.equal(returned.returnedInstallProof, null);
    if (!extraOutput) setSweep(false);
    writeFileSync(join(origin, ".gitignore"), (keepIgnored ? "deps/\n" : "") + "replacement/\nbuild.log\n");
    gitIn(origin, "commit", "-qam", "update install ignore rules without changing the lockfile");
    gitIn(clone, "fetch", "origin");
    gitIn(path, "fetch", "origin");
    const next = await acquire(gitIn(origin, "rev-parse", "HEAD"));
    assert.equal(next.outcome, "acquired", JSON.stringify(next));
    assert.equal(next.lease.slotId, slotId);
    assert.equal(claim.ran.length, keepIgnored ? 1 : 2);
    assert.equal(existsSync(join(path, "deps/installed")), keepIgnored);
    assert.equal(readFileSync(join(path, keepIgnored ? "deps" : "replacement", "installed"), "utf8"), "installed by claim");
    assert.deepEqual(await manager.release(next.lease), { outcome: "released" });
  });
}

test("disabling the sweep invalidates a claim before legacy return cleans its ordinary install", async t => {
  const setSweep = overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
  const { origin, clone, sha: ignoredSha } = repository("mission-preview-off-ordinary-");
  writeFileSync(join(origin, ".gitignore"), "");
  gitIn(origin, "commit", "-qam", "keep the install as ordinary untracked output");
  gitIn(clone, "fetch", "origin");
  const ordinarySha = gitIn(origin, "rev-parse", "HEAD");
  const claim = steps(({ cwd }) => {
    mkdirSync(join(cwd, "deps"), { recursive: true });
    writeFileSync(join(cwd, "deps/installed"), "ready");
    return ok;
  });
  const manager = worktrees(LOCK_CLAIM, claim.runClaimStep, true, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM, preservePaths: ["deps"] }),
  });
  const acquire = (baseSha: string) => manager.acquire({ repositoryPath: clone, baseSha, runClaim: true, owner: { kind: "check", key: "build" } });
  const first = await acquire(ordinarySha);
  assert.equal(first.outcome, "acquired", JSON.stringify(first));
  const { path, slotId } = first.lease;
  assert.equal(gitIn(path, "ls-files", "--others", "--exclude-standard"), "deps/installed");
  assert.ok(manager.store.slot(slotId)?.depsFingerprint);

  setSweep(false);
  assert.deepEqual(await manager.release(first.lease), { outcome: "released" });
  assert.equal(existsSync(join(path, "deps/installed")), false);
  assert.equal(manager.store.slot(slotId)?.depsFingerprint, null);
  // Same lockfile, with an ignored destination so the legacy install can pass its cleanliness check.
  const next = await acquire(ignoredSha);
  assert.equal(next.outcome, "acquired", JSON.stringify(next));
  assert.equal(next.lease.slotId, slotId);
  assert.equal(claim.ran.length, 2);
  assert.equal(readFileSync(join(path, "deps/installed"), "utf8"), "ready");
  assert.deepEqual(await manager.release(next.lease), { outcome: "released" });
});

for (const ignored of [true, false]) {
  test(`a reset collision inside a warm install invalidates the cached claim (ignored=${ignored})`, async t => {
    overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
    const { origin, clone } = repository("mission-displaced-install-");
    if (!ignored) {
      writeFileSync(join(origin, ".gitignore"), "");
      gitIn(origin, "commit", "-qam", "make the dependency ordinary untracked");
      gitIn(clone, "fetch", "origin");
    }
    const sha = gitIn(origin, "rev-parse", "HEAD");
    const claim = steps(({ cwd }) => {
      mkdirSync(join(cwd, "deps"), { recursive: true });
      writeFileSync(join(cwd, "deps/tool"), "installed");
      writeFileSync(join(cwd, "deps/sibling"), "sibling");
      return ok;
    });
    const manager = worktrees(LOCK_CLAIM, claim.runClaimStep, true, {
      resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: LOCK_CLAIM, preservePaths: ["deps"] }),
    });
    const acquire = () => manager.acquire({ repositoryPath: clone, baseSha: sha, runClaim: true, owner: { kind: "check", key: "build" } });
    const first = await acquire();
    assert.equal(first.outcome, "acquired", JSON.stringify(first));
    const path = first.lease.path;
    const inode = statSync(join(path, "deps")).ino;
    const sibling = statSync(join(path, "deps/sibling")).ino;
    assert.equal(gitIn(path, "ls-files", "--others", "--exclude-standard").includes("deps/tool"), !ignored);
    assert.ok(manager.store.slot(first.lease.slotId)?.depsInstalledRoots);
    mkdirSync(join(origin, "deps"));
    writeFileSync(join(origin, "deps/tool"), "tracked");
    gitIn(origin, "add", "-f", "deps/tool");
    gitIn(origin, "commit", "-qm", "replace one installed file");
    assert.deepEqual(await manager.release(first.lease), { outcome: "released" });
    assert.equal(readFileSync(join(path, "deps/tool"), "utf8"), "tracked");
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    const [batch] = readdirSync(evidence);
    assert.equal(readFileSync(join(evidence, batch!, "deps/tool"), "utf8"), "installed");
    assert.equal(statSync(join(path, "deps/sibling")).ino, sibling);
    assert.equal(manager.store.slot(first.lease.slotId)?.depsFingerprint, null);
    const next = await acquire();
    assert.equal(next.outcome, "acquired", JSON.stringify(next));
    assert.equal(next.lease.slotId, first.lease.slotId);
    assert.equal(claim.ran.length, 2);
    assert.equal(statSync(join(path, "deps")).ino, inode);
    assert.equal(readFileSync(join(path, "deps/tool"), "utf8"), "installed");
    assert.deepEqual(await manager.release(next.lease), { outcome: "released" });
  });
}

test("a .bin alias to a renamed tracked executable is archived and reinstalled", async t => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
  const { origin, clone } = repository("mission-renamed-executable-");
  writeFileSync(join(origin, "package.json"), "{}");
  writeFileSync(join(origin, ".gitignore"), "node_modules/\n");
  writeFileSync(join(origin, "old-cli"), "#!/bin/sh\necho ready\n", { mode: 0o755 });
  gitIn(origin, "add", ".");
  gitIn(origin, "commit", "-qm", "track workspace executable");
  const old = gitIn(origin, "rev-parse", "HEAD");
  gitIn(origin, "mv", "old-cli", "new-cli");
  gitIn(origin, "commit", "-qm", "rename workspace executable");
  const target = gitIn(origin, "rev-parse", "HEAD");
  gitIn(clone, "fetch", "origin");
  const alias = "node_modules/.bin/tool";
  const claim = steps(({ cwd }) => {
    mkdirSync(join(cwd, "node_modules/.bin"), { recursive: true });
    symlinkSync(existsSync(join(cwd, "old-cli")) ? "../../old-cli" : "../../new-cli", join(cwd, alias));
    return ok;
  });
  const manager = worktrees(LOCK_CLAIM, claim.runClaimStep);
  const acquire = (sha: string) => manager.acquire({ repositoryPath: clone, baseSha: sha, runClaim: true, owner: { kind: "check", key: "cli" } });
  const first = await acquire(old);
  assert.equal(first.outcome, "acquired", JSON.stringify(first));
  const { path, slotId } = first.lease;
  assert.equal(readlinkSync(join(path, alias)), "../../old-cli");
  assert.deepEqual(await manager.release(first.lease), { outcome: "released" });
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  assert.equal(readlinkSync(join(evidence, batch!, alias)), "../../old-cli");
  const next = await acquire(target);
  assert.equal(next.outcome, "acquired", JSON.stringify(next));
  assert.equal(next.lease.slotId, slotId);
  assert.equal(claim.ran.length, 2);
  assert.equal(readlinkSync(join(path, alias)), "../../new-cli");
  assert.equal(readFileSync(join(path, alias), "utf8"), "#!/bin/sh\necho ready\n");
  assert.deepEqual(await manager.release(next.lease), { outcome: "released" });
});

test("return archives an install-created link when only its tracked intermediate hop disappears", async t => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
  const { origin, clone } = repository("mission-retired-hop-");
  writeFileSync(join(origin, "package.json"), "{}");
  writeFileSync(join(origin, ".gitignore"), "node_modules/\n");
  mkdirSync(join(origin, "packages/ui"), { recursive: true });
  writeFileSync(join(origin, "packages/ui/index.js"), "workspace");
  gitIn(origin, "add", ".");
  gitIn(origin, "commit", "-qm", "keep the workspace on main");
  gitIn(origin, "checkout", "-qb", "with-hop");
  symlinkSync("packages/ui", join(origin, "workspace-link"));
  gitIn(origin, "add", "workspace-link");
  gitIn(origin, "commit", "-qm", "route the install through a tracked link");
  const previous = gitIn(origin, "rev-parse", "HEAD");
  gitIn(origin, "checkout", "-q", "main");
  gitIn(clone, "fetch", "origin");
  const claim = steps(({ cwd }) => {
    mkdirSync(join(cwd, "node_modules"), { recursive: true });
    symlinkSync("../workspace-link", join(cwd, "node_modules/ui"));
    return ok;
  });
  const manager = worktrees(LOCK_CLAIM, claim.runClaimStep);
  const acquire = () => manager.acquire({ repositoryPath: clone, baseSha: previous, runClaim: true, owner: { kind: "check", key: "build" } });
  const first = await acquire();
  assert.equal(first.outcome, "acquired", JSON.stringify(first));
  const { path, slotId } = first.lease;
  assert.deepEqual(await manager.release(first.lease), { outcome: "released" });
  assert.equal(manager.store.slot(slotId)?.state, "available");
  assert.equal(readFileSync(join(path, "packages/ui/index.js"), "utf8"), "workspace");
  const root = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(root);
  assert.equal(readlinkSync(join(root, batch!, "node_modules/ui")), "../workspace-link");
  const next = await acquire();
  assert.equal(next.outcome, "acquired", JSON.stringify(next));
  assert.equal(next.lease.slotId, slotId);
  assert.equal(claim.ran.length, 2);
  assert.equal(readFileSync(join(path, "node_modules/ui/index.js"), "utf8"), "workspace");
  assert.deepEqual(await manager.release(next.lease), { outcome: "released" });
});

test("return archives the installed link to a retired workspace and the next check rebuilds it", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
  const { origin, clone } = repository("mission-check-retired-workspace-");
  writeFileSync(join(origin, "package.json"), "{}");
  writeFileSync(join(origin, ".gitignore"), "node_modules/\ncache/\n");
  gitIn(origin, "add", ".gitignore", "package.json");
  gitIn(origin, "commit", "-qm", "track root package");
  gitIn(origin, "checkout", "-qb", "with-workspace");
  mkdirSync(join(origin, "packages/ui"), { recursive: true });
  writeFileSync(join(origin, "packages/ui/package.json"), "workspace bytes");
  gitIn(origin, "add", ".");
  gitIn(origin, "commit", "-qm", "add workspace");
  const workspaceSha = gitIn(origin, "rev-parse", "HEAD");
  gitIn(origin, "checkout", "-q", "main");
  gitIn(clone, "fetch", "origin");
  const claim = steps(({ cwd }) => {
    mkdirSync(join(cwd, "node_modules"), { recursive: true });
    mkdirSync(join(cwd, "cache"), { recursive: true });
    symlinkSync("../packages/ui", join(cwd, "cache/shortcut"));
    symlinkSync("../cache/shortcut", join(cwd, "node_modules/ui"));
    return ok;
  });
  const manager = worktrees(LOCK_CLAIM, claim.runClaimStep);
  const acquire = () => manager.acquire({ repositoryPath: clone, baseSha: workspaceSha, runClaim: true, owner: { kind: "check", key: "build" } });
  const first = await acquire();
  assert.equal(first.outcome, "acquired", JSON.stringify(first));
  const { path, slotId } = first.lease;
  assert.equal(readFileSync(join(path, "node_modules/ui/package.json"), "utf8"), "workspace bytes");
  assert.deepEqual(await manager.release(first.lease), { outcome: "released" });
  assert.equal(manager.store.slot(slotId)?.state, "available");
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  assert.equal(readlinkSync(join(evidence, batch!, "node_modules/ui")), "../cache/shortcut");
  assert.equal(readlinkSync(join(evidence, batch!, "cache/shortcut")), "../packages/ui");
  const next = await acquire();
  assert.equal(next.outcome, "acquired", JSON.stringify(next));
  assert.equal(next.lease.slotId, slotId);
  assert.equal(claim.ran.length, 2);
  assert.equal(readFileSync(join(path, "node_modules/ui/package.json"), "utf8"), "workspace bytes");
  assert.deepEqual(await manager.release(next.lease), { outcome: "released" });
});
