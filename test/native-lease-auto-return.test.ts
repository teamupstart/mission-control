import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkTask } from "./helpers/session-fixture.ts";
import { gitIn, mkLinkedWorktree, mkOriginAndClone } from "./helpers/git-fixture.ts";
import { taskRepoRefs } from "../src/shared/task-repos.ts";
import type { Task } from "../src/shared/types.ts";
import type { TaskArchiveGate, TaskManagerStartupDeps } from "../src/server/tasks.ts";
import type { NativeReturnTarget } from "../src/server/worktrees/native-lease-return.ts";
import { tempDir } from "./temp-root.mjs";

// A physical home: macOS's temp directory sits behind the `/var` -> `/private/var` link.
const home = realpathSync(tempDir("mission-native-lease-return-"));
process.env.MISSION_HOME = home;
const { NativeWorktreeGit } = await import("../src/server/worktrees/git.ts");
const { cleanupEnvCopies } = await import("../src/server/worktrees/lease-env.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { worktreeSlotPath } = await import("../src/server/dispatcher.ts");
const { closeDb, getTaskWorktreeRetention } = await import("../src/server/db.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const {
  createDaemonRetentionObserver, subscribeNativeLeaseReturns, backgroundWorktreeRetentionStatus, RETENTION_WINDOW_MS: WEEK,
} = await import("../src/server/task-worktree-retention.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

let sequence = 0;

function setPreview(t: TestContext, value: string | undefined): void {
  for (const prefix of ["MISSION", "FLEET", "HARNESS"]) {
    const key = `${prefix}_WORKTREE_CLEANUP_PREVIEW`;
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    delete process.env[key];
  }
  if (value !== undefined) process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = value;
}

/** Enforced cleanup: the default seven-day retention, with early and late native returns. */
function enable(t: TestContext): void {
  setPreview(t, undefined);
}

interface WorldOptions {
  returnPolicy?: Omit<NativeReturnTarget, "sha">;
  /** Shape the slot while it is still a clean checkout of the default branch. */
  prepare?: (path: string) => void;
  /** Shape the slot after the task finished: what an agent left behind. */
  leave?: (path: string) => void;
  status?: Task["status"];
  provider?: "mission" | "git";
  archive?: (input: { files: readonly { path: string }[]; checkout: string; source?: string }) => { ok: true } | { ok: false; error: string };
  /** Runs inside the provider stub, after its boundary check passed and before the reset. */
  duringTeardown?: (path: string) => void;
  /** The library refuses to hold the archive through the reset, as it does for one that was deleted. */
  holdRefusal?: string;
  deps?: TaskManagerStartupDeps;
}

/**
 * A real Registry, TaskManager, ledger, retention observer and Git checkout. What is stubbed is
 * only what a unit test cannot have: the allocator (replaced by a provider that runs the
 * boundary check it is handed and then performs the same reset the allocator does), host process
 * occupancy, and the archive library.
 */
function world(t: TestContext, options: WorldOptions = {}) {
  const id = `native-return-${++sequence}`;
  const { root, clone } = mkOriginAndClone("mission-native-return-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const provider = options.provider ?? "mission";
  const path = provider === "git" ? worktreeSlotPath(id, 0) : join(root, "slot");
  mkdirSync(dirname(path), { recursive: true });
  const branch = `harness/${id}`;
  mkLinkedWorktree(clone, branch, path);
  t.after(() => rmSync(path, { recursive: true, force: true }));
  options.prepare?.(path);
  const baseSha = gitIn(path, "rev-parse", "HEAD");
  options.leave?.(path);

  const state = {
    now: 1_900_000_000_000,
    teardowns: [] as string[],
    order: [] as string[],
    preserved: [] as { files: readonly { path: string; sha256: string }[]; checkout: string; content: string[]; source?: string }[],
  };
  const archives: TaskArchiveGate = {
    ensureReady: async () => ({ ok: true }),
    settleBeforeCleanup: async () => ({ ok: true }),
    preserveCheckoutFiles: async (input) => {
      const verdict = options.archive?.(input) ?? { ok: true as const };
      if (!verdict.ok) return verdict;
      state.order.push("archive");
      state.preserved.push({
        files: input.files,
        checkout: input.checkout,
        source: input.source,
        content: input.files.map((file) => readFileSync(join(input.checkout, file.path), "utf8")),
      });
      return verdict;
    },
  };
  archives.withCheckoutFilesHeld = async (_input, removal) => {
    if (options.holdRefusal) throw new Error(options.holdRefusal);
    state.order.push("hold");
    try {
      return await removal();
    } finally {
      state.order.push("release");
    }
  };
  const registry = new Registry();
  const supervisor = { requestStop: () => true, stop: async () => {}, handleFor: () => null, taskLiveness: () => null };
  const manager = new TaskManager(
    registry, undefined, supervisor as never, undefined, archives,
    {
      occupancy: async (paths) => new Map(paths.map((entry) => [entry, { status: "known" as const, occupants: [] }])),
      teardown: async (task, _legacy, _priority, _manager, beforeReturn, extensions) => {
        const held = taskRepoRefs(task as Task).flatMap((ref) => (ref.worktreePath ? [ref.worktreePath] : []));
        for (const checkout of held) {
          const refusal = await beforeReturn?.(checkout);
          if (refusal) throw new Error(refusal);
          options.duringTeardown?.(checkout);
          // What the allocator's return does: discard uncommitted and untracked work, keep
          // ignored files, and leave the branch ref where it was.
          state.order.push("reset");
          const retained = extensions?.retainedUnder?.get(checkout);
          if (retained) {
            const { sha, preservePaths = [], omittedPaths, omittedEnvCopies, envCopies } = retained;
            const result = await new NativeWorktreeGit().reset(checkout, sha, { savedPaths: preservePaths, omittedPaths, omittedEnvCopies, envCopies: envCopies ?? [],
                beforeCheckout: async () => null, checkRetention: () => null });
            assert.equal(result.ok, true, JSON.stringify(result));
            if (envCopies?.length) {
              // The real manager removes recorded copies separately after Git clean.
              const removed = await cleanupEnvCopies(checkout, envCopies, "delete");
              assert.deepEqual(removed, { copies: envCopies, failed: [] });
            }
          } else {
            gitIn(checkout, "reset", "--hard", "-q");
            gitIn(checkout, "clean", "-fdq");
          }
        }
        state.teardowns.push((task as Task).id);
      },
      ...options.deps,
    },
    // The slice of the allocator `TaskManager` reads: construction subscribes to claim changes,
    // and the safety check asks whether the recorded lease is still the slot's active one.
    { retentionReturnTarget: async () => ({ sha: baseSha, ...(options.returnPolicy ?? { preservePaths: [] }) }),
      store: { slots: () => [] }, lookupLease: () => ({ state: "active" }), onClaimChange: () => () => {}, stopTaskClaims: () => {} } as never,
  );
  registry.applyDiscovery([]);
  registry.upsertTask(mkTask({
    id, status: options.status ?? "done", repoRoot: clone, worktreePath: path, branch, provider,
    worktreeLeaseId: provider === "mission" ? `lease-${id}` : null, baseSha, sessionId: null, homeName: null,
    extraRepos: [],
  }));
  const shim = {
    listTasks: () => [registry.getTask(id)!].filter(Boolean),
    refreshTaskAutomaticCleanup: (taskId: string) => registry.refreshTaskAutomaticCleanup(taskId),
  };
  const observer = createDaemonRetentionObserver(shim, manager, () => state.now);
  return {
    id, path, clone, branch, baseSha, registry, manager, observer, state,
    row: () => getTaskWorktreeRetention(id),
    task: () => registry.getTask(id)!,
    /** Observe once, then move to the deadline the first observation granted and observe again. */
    async runToDeadline() {
      await observer.runPass();
      const due = getTaskWorktreeRetention(id)?.cleanupDueAt;
      assert.ok(due, "the checkout earned a deadline");
      state.now = due;
      return observer.runPass();
    },
  };
}

/** A pool slot the way the allocator leaves it: an ignored, warm dependency cache. */
function warm(path: string): void {
  writeFileSync(join(path, ".gitignore"), "node_modules/\ndist/\n");
  gitIn(path, "add", ".gitignore");
  gitIn(path, "commit", "-qm", "ignore caches");
  // The fixture's origin has `main` checked out, so it takes the commit on a side branch. That is
  // all publication needs: reachable from some ref of `origin`.
  gitIn(path, "push", "-q", "origin", "HEAD:refs/heads/published");
  mkdirSync(join(path, "node_modules"), { recursive: true });
  writeFileSync(join(path, "node_modules", "warm.js"), "cache\n");
}

/** What an agent leaves when it stops mid-edit. */
function leaveLocalWork(path: string): void {
  writeFileSync(join(path, "README.md"), "edited by the agent\n");
  mkdirSync(join(path, "docs", "reports"), { recursive: true });
  writeFileSync(join(path, "docs", "reports", "scout.md"), "# findings\n");
}

test("a clean, published pool slot goes back on the first verified observation, before the window", async (t) => {
  enable(t);
  const w = world(t, { prepare: warm });
  const pass = await w.observer.runPass();
  assert.deepEqual(pass.cleanups, { reclaimed: 1 });
  assert.deepEqual(w.state.teardowns, [w.id]);
  assert.equal(w.task().worktreePath, null);
  assert.equal(w.task().status, "done", "status and outcome are kept");
  assert.equal(w.row(), null, "the ledger row finished through claim and complete");
  assert.deepEqual(w.state.preserved, [], "a clean slot needs no archive");
  assert.ok(existsSync(join(w.path, "node_modules", "warm.js")), "the warm cache survives the return");
});

test("an early return applies to a failed or cancelled task as it does to a done one", async (t) => {
  enable(t);
  for (const status of ["failed", "cancelled"] as const) {
    const w = world(t, { prepare: warm, status });
    assert.deepEqual((await w.observer.runPass()).cleanups, { reclaimed: 1 }, status);
  }
});

test("a slot with local work is not returned early, archives nothing, and keeps its deadline unpenalised", async (t) => {
  enable(t);
  const w = world(t, { prepare: warm, leave: leaveLocalWork });
  const pass = await w.observer.runPass();
  assert.deepEqual(w.state.teardowns, []);
  assert.deepEqual(pass.cleanups, {}, "no claim was even taken: the proof refused first");
  assert.deepEqual(w.state.preserved, []);
  assert.equal(w.row()?.cleanupDueAt, w.state.now + WEEK, "the window is exactly the default seven days");
  assert.equal(w.row()?.cleanupState, "observing");
  assert.equal(w.row()?.retryAt, null);
  assert.equal(readFileSync(join(w.path, "README.md"), "utf8"), "edited by the agent\n");
});

test("an unpublished commit keeps the slot out of an early return", async (t) => {
  enable(t);
  const w = world(t, {
    prepare: warm,
    leave: (path) => {
      writeFileSync(join(path, "kept.txt"), "work\n");
      gitIn(path, "add", "kept.txt");
      gitIn(path, "commit", "-qm", "local only");
    },
  });
  await w.observer.runPass();
  assert.deepEqual(w.state.teardowns, []);
  assert.equal(w.task().worktreePath, w.path);
});

test("a merged pull request's recorded head counts as published when no origin ref holds it", async (t) => {
  enable(t);
  let head = "";
  const w = world(t, {
    prepare: warm,
    leave: (path) => {
      writeFileSync(join(path, "squashed.txt"), "shipped\n");
      gitIn(path, "add", "squashed.txt");
      gitIn(path, "commit", "-qm", "squash merged, branch deleted");
      head = gitIn(path, "rev-parse", "HEAD");
    },
    deps: { orphanPullRequest: () => ({ url: "https://example.test/pull/1", headSha: head, merged: true }) },
  });
  assert.deepEqual((await w.observer.runPass()).cleanups, { reclaimed: 1 });
});

test("a recorded merged head that is not this checkout's HEAD proves nothing", async (t) => {
  enable(t);
  const w = world(t, {
    prepare: warm,
    leave: (path) => {
      writeFileSync(join(path, "later.txt"), "after the merge\n");
      gitIn(path, "add", "later.txt");
      gitIn(path, "commit", "-qm", "work after the merged head");
    },
    deps: { orphanPullRequest: () => ({ url: "https://example.test/pull/1", headSha: "f".repeat(40), merged: true }) },
  });
  await w.observer.runPass();
  assert.deepEqual(w.state.teardowns, []);
});

test("after the window, a slot with local work is archived first and only then reset", async (t) => {
  enable(t);
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  for (const status of ["done", "failed", "cancelled"] as const) {
    const w = world(t, { prepare: warm, leave: leaveLocalWork, status });
    const pass = await w.runToDeadline();
    assert.deepEqual(pass.cleanups, { reclaimed: 1 }, status);
    assert.deepEqual(
      w.state.order,
      ["archive", "hold", "reset", "release"],
      "the archive is settled first, and held for exactly as long as the reset takes",
    );
    assert.deepEqual(w.state.preserved[0]?.files.map((file) => file.path), ["README.md", "docs/reports/scout.md"]);
    assert.deepEqual(w.state.preserved[0]?.content, ["edited by the agent\n", "# findings\n"], "the archive saw the real bytes");
    assert.equal(w.state.preserved[0]?.source, "pool-slot", "the library records where the files came from");
    assert.equal(w.task().worktreePath, null);
    assert.equal(w.row(), null);
    assert.equal(existsSync(join(w.path, "docs", "reports", "scout.md")), false, "the reset did discard them");
    assert.ok(existsSync(join(w.path, "node_modules", "warm.js")));
  }
});

test("retention archives ordinary files inside an unignored dependency directory", async t => {
  enable(t);
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  const w = world(t, {
    prepare(path) {
      warm(path);
      writeFileSync(join(path, "package.json"), "{}");
      writeFileSync(join(path, ".gitignore"), "dist/\n");
      gitIn(path, "add", ".gitignore", "package.json");
      gitIn(path, "commit", "-qm", "make the dependency install ordinary untracked work");
      gitIn(path, "push", "-q", "origin", "HEAD:refs/heads/published");
    },
    leave(path) {
      leaveLocalWork(path);
    },
  });
  assert.deepEqual((await w.runToDeadline()).cleanups, { reclaimed: 1 });
  assert.deepEqual(w.state.preserved[0]?.files.map(file => file.path), ["README.md", "docs/reports/scout.md", "node_modules/warm.js"]);
  assert.deepEqual(w.state.order, ["archive", "hold", "reset", "release"]);
  assert.equal(w.task().worktreePath, null);
  assert.equal(existsSync(join(w.path, "node_modules")), false);
});

test("task retention sends only task work to the archive beside a saved link and a recorded env copy", async t => {
  enable(t);
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  const w = world(t, {
    returnPolicy: { preservePaths: ["tools"], envCopies: [".env.local"] },
    leave(path) {
      mkdirSync(join(path, "tools"));
      writeFileSync(join(path, "tools/compiler"), "warm install");
      symlinkSync("compiler", join(path, "tools/current"));
      writeFileSync(join(path, ".env.local"), "FROM=fixture\n");
      leaveLocalWork(path);
    },
  });
  assert.deepEqual((await w.runToDeadline()).cleanups, { reclaimed: 1 });
  assert.deepEqual(w.state.order, ["archive", "hold", "reset", "release"]);
  assert.deepEqual(w.state.preserved[0]?.files.map(file => file.path), ["README.md", "docs/reports/scout.md"]);
  assert.equal(readFileSync(join(w.path, "tools/current"), "utf8"), "warm install");
  assert.equal(existsSync(join(w.path, ".env.local")), false);
});

test("after the window, a clean slot returns without any archive", async (t) => {
  enable(t);
  // Early return is off for this one: the deadline is the only way it can leave.
  const w = world(t, { prepare: warm, deps: { orphanPullRequest: () => null } });
  w.manager.backgroundNativeEarlyReturnBlocker = async () => "forced to wait for the window";
  const pass = await w.runToDeadline();
  assert.deepEqual(pass.cleanups, { reclaimed: 1 });
  assert.deepEqual(w.state.preserved, []);
});

test("an archive the library will not hold through the reset stops the reset before it starts", async (t) => {
  enable(t);
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  const w = world(t, {
    prepare: warm,
    leave: leaveLocalWork,
    holdRefusal: "the archive of this checkout's local-only files was deleted",
  });
  const pass = await w.runToDeadline();
  assert.deepEqual(pass.cleanups, { failed: 1 });
  assert.deepEqual(w.state.teardowns, []);
  assert.deepEqual(w.state.order, ["archive"], "archived, then refused before any reset");
  assert.equal(readFileSync(join(w.path, "README.md"), "utf8"), "edited by the agent\n", "the files are still there");
  assert.equal(w.row()?.cleanupState, "retry");
  assert.match(w.row()?.lastError ?? "", /could not be held through the reset/);
});

test("a slot whose local work cannot be archived is held untouched and retried later", async (t) => {
  enable(t);
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  const w = world(t, {
    prepare: warm,
    leave: leaveLocalWork,
    archive: () => ({ ok: false, error: "the archive library is unavailable" }),
  });
  const pass = await w.runToDeadline();
  assert.deepEqual(pass.cleanups, { "archive-refused": 1 });
  assert.deepEqual(w.state.teardowns, []);
  assert.equal(readFileSync(join(w.path, "README.md"), "utf8"), "edited by the agent\n", "nothing was discarded");
  assert.equal(w.row()?.cleanupState, "retry");
  assert.match(w.row()?.lastError ?? "", /archive library is unavailable/);
  assert.ok(w.row()!.retryAt! > w.state.now, "the ordinary backoff applies once the window is up");
});

test("a file written while the archive is taken aborts the attempt before anything is reset", async (t) => {
  enable(t);
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  const w = world(t, {
    prepare: warm,
    leave: leaveLocalWork,
    // A write that lands while the archive is being taken.
    archive: (input) => {
      writeFileSync(join(input.checkout, "late.txt"), "written while archiving\n");
      return { ok: true };
    },
  });
  const pass = await w.runToDeadline();
  // The claim's fingerprint hashes every modified and untracked file, so the guard that runs
  // before the provider sees the new file and gives the attempt up without penalty.
  assert.deepEqual(pass.cleanups, { "activity-changed": 1 });
  assert.deepEqual(w.state.teardowns, []);
  assert.deepEqual(w.state.order, ["archive"], "the archive ran, and nothing was reset");
  assert.equal(existsSync(join(w.path, "late.txt")), true, "the late file was not discarded");
  assert.equal(w.task().worktreePath, w.path);
});

test("after the window, unpublished commits on a named branch go back and the branch stays on them", async (t) => {
  enable(t);
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  let unpublished = "";
  const w = world(t, {
    prepare: warm,
    leave: (path) => {
      writeFileSync(join(path, "kept.txt"), "work\n");
      gitIn(path, "add", "kept.txt");
      gitIn(path, "commit", "-qm", "local only");
      unpublished = gitIn(path, "rev-parse", "HEAD");
    },
  });
  const pass = await w.runToDeadline();
  assert.deepEqual(pass.cleanups, { reclaimed: 1 });
  assert.equal(gitIn(w.clone, "rev-parse", w.branch), unpublished, "the branch still points at the unpublished commit");
});

// With automatic worktree cleanup on (the default), the window no longer forces a return over work that fails
// the sweep's proofs: local work or a local-only commit holds the slot, and the reason is
// reported. With the flag off (the tests above), retention archives and resets as before.
test("with automatic worktree cleanup on, a slot with local work or a local-only commit is held at its deadline, not reset", async (t) => {
  enable(t);
  const leaveUnpublished = (path: string) => {
    writeFileSync(join(path, "kept.txt"), "work\n");
    gitIn(path, "add", "kept.txt");
    gitIn(path, "commit", "-qm", "local only");
  };
  for (const [label, leave, reason] of [
    ["local work", leaveLocalWork, /uncommitted|untracked|tracked changes/],
    ["a local-only commit", leaveUnpublished, /unpublished|not published|pushed/],
  ] as const) {
    const w = world(t, { prepare: warm, leave });
    const pass = await w.runToDeadline();
    assert.deepEqual(pass.cleanups, {}, label);
    assert.deepEqual(w.state.teardowns, [], `${label}: nothing was reset`);
    assert.deepEqual(w.state.preserved, [], `${label}: nothing was archived`);
    assert.ok(w.task().worktreePath, `${label}: the task still holds its slot`);
    assert.match(w.row()?.lastError ?? "", reason, `${label}: ${w.row()?.lastError}`);
    assert.ok(existsSync(join(w.path, label === "local work" ? "docs/reports/scout.md" : "kept.txt")), `${label}: the work is in place`);
  }
  // A clean, published slot still goes back with the preview on, at its first observation.
  const clean = world(t, { prepare: warm });
  assert.deepEqual((await clean.observer.runPass()).cleanups, { reclaimed: 1 });
  assert.deepEqual(clean.state.teardowns, [clean.id]);
});

test("after the window, unpublished commits on a detached HEAD are held rather than orphaned", async (t) => {
  enable(t);
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  const w = world(t, {
    prepare: warm,
    leave: (path) => {
      gitIn(path, "switch", "-q", "--detach");
      writeFileSync(join(path, "lost.txt"), "work\n");
      gitIn(path, "add", "lost.txt");
      gitIn(path, "commit", "-qm", "on no branch");
    },
  });
  const pass = await w.runToDeadline();
  assert.deepEqual(w.state.teardowns, []);
  assert.deepEqual(pass.cleanups, { "validation-unknown": 1 });
  assert.match(w.row()?.lastError ?? "", /detached HEAD/);
});

test("the backstop never reaches a disposable checkout", async (t) => {
  enable(t);
  const w = world(t, { provider: "git", leave: leaveLocalWork });
  const pass = await w.runToDeadline();
  assert.deepEqual(w.state.teardowns, []);
  assert.deepEqual(w.state.preserved, []);
  assert.equal(pass.cleanups["reclaimed"], undefined);
  assert.equal(readFileSync(join(w.path, "README.md"), "utf8"), "edited by the agent\n");
});

test("a task that also holds a disposable checkout keeps the ordinary safety rules for its pool slot", async (t) => {
  enable(t);
  const w = world(t, { prepare: warm });
  const attachedGit = {
    repoRoot: "/other", worktreePath: "/wt/other", branch: "b", provider: "git" as const,
    worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null,
  };
  // The same slot: a warm cache is no reason to hold it for a pool-only task, and it still is for a mixed one.
  assert.equal(await w.manager.backgroundWorktreeSafety(w.task(), w.path, false), null);
  assert.match(
    await w.manager.backgroundWorktreeSafety({ ...w.task(), extraRepos: [attachedGit] }, w.path, false) ?? "",
    /uncommitted, untracked or ignored work/,
  );
});

test("a task holding anything but native pool leases is never an early candidate", async (t) => {
  enable(t);
  const w = world(t, { provider: "git" });
  assert.equal(
    await w.manager.backgroundNativeEarlyReturnBlocker(w.task()),
    "the task holds a checkout that is not a native pool lease",
  );
});

test("report-only mode neither returns early nor archives", async (t) => {
  setPreview(t, "report-only");
  const w = world(t, { prepare: warm, leave: leaveLocalWork });
  await w.runToDeadline();
  assert.deepEqual(w.state.teardowns, []);
  assert.deepEqual(w.state.preserved, []);
  assert.equal(readFileSync(join(w.path, "README.md"), "utf8"), "edited by the agent\n");
});

// ---------------------------------------------------------------------------------------------
// The nudge that makes "when the task finishes" prompt rather than six hours later.

function nudgeWorld(enabled: boolean) {
  const listeners: Array<(event: unknown) => void> = [];
  const native = mkTask({ id: "nudge-native", status: "done", worktreePath: "/pool/1/repo", provider: "mission", dispatchedAt: 1 });
  const disposable = mkTask({ id: "nudge-git", status: "done", worktreePath: "/wt/git", provider: "git", dispatchedAt: 1 });
  const running = mkTask({ id: "nudge-running", status: "running", worktreePath: "/pool/2/repo", provider: "mission", dispatchedAt: 1 });
  const nudged: string[][] = [];
  const stop = subscribeNativeLeaseReturns(
    {
      listTasks: () => [native, disposable, running],
      subscribe: (listener: (event: never) => void) => {
        listeners.push(listener as (event: unknown) => void);
        return () => listeners.splice(0);
      },
    },
    { nudge: (ids, quarantineScope) => { if (quarantineScope === undefined) nudged.push([...ids]); } },
    () => enabled,
  );
  const emit = (event: unknown) => listeners.forEach((listener) => listener(event));
  return { native, disposable, running, nudged, emit, stop, listeners };
}

test("a finished task that holds pool slots nudges the observer, and nothing else does", () => {
  const w = nudgeWorld(true);
  w.emit({ type: "task_upsert", task: w.native });
  w.emit({ type: "task_upsert", task: w.disposable });
  w.emit({ type: "task_upsert", task: w.running });
  w.emit({ type: "session_exit", id: "s" });
  assert.deepEqual(w.nudged, [["nudge-native"]]);
});

test("an upsert that changes nothing about the task's status or resources does not nudge again", () => {
  const w = nudgeWorld(true);
  w.emit({ type: "task_upsert", task: w.native });
  // What observing a task does: refresh its summary, which is an upsert of the same task.
  w.emit({ type: "task_upsert", task: { ...w.native, automaticCleanup: { state: "observing" } } });
  w.emit({ type: "task_upsert", task: { ...w.native, updatedAt: w.native.updatedAt + 1 } });
  assert.deepEqual(w.nudged, [["nudge-native"]]);
  // A real change does: the task released its lease and was re-leased, so its resources differ.
  w.emit({ type: "task_upsert", task: { ...w.native, worktreeLeaseId: "a-different-lease" } });
  assert.deepEqual(w.nudged, [["nudge-native"], ["nudge-native"]]);
});

test("a departing session nudges every finished task that holds only pool slots", () => {
  const w = nudgeWorld(true);
  w.emit({ type: "session_remove", id: "gone" });
  assert.deepEqual(w.nudged, [["nudge-native"]]);
});

test("quarantine cleanup schedules task updates without rescheduling its own summary", t => {
  const registry = new Registry();
  const scopes: Array<string | null | undefined> = [];
  t.after(subscribeNativeLeaseReturns(registry, { nudge: (_, scope) => scopes.push(scope) }));
  const task = mkTask({ id: "summary-refresh", status: "done", completedAt: null,
    automaticCleanup: { state: "retrying", retryAt: 1, detail: "previous attempt" } });
  registry.upsertTask(task);
  assert.deepEqual(scopes, [task.id]);
  registry.refreshTaskAutomaticCleanup(task.id);
  assert.equal(registry.getTask(task.id)?.automaticCleanup, null);
  assert.deepEqual(scopes, [task.id]);
  registry.upsertTask({ ...task, completedAt: Date.now() });
  assert.deepEqual(scopes, [task.id, task.id]);
});

test("an automatic cleanup sweep's own summary never schedules another sweep", t => {
  const registry = new Registry();
  const scopes: Array<string | null | undefined> = [];
  t.after(subscribeNativeLeaseReturns(registry, { nudge: (_, scope) => scopes.push(scope) }));
  registry.emitWorktreesChanged("automatic_cleanup");
  assert.deepEqual(scopes, [], "the sweep's summary is not a change to answer");
  registry.emitWorktreesChanged();
  assert.deepEqual(scopes, [null], "any other worktree change still is");
});

test("a task that ends failed schedules the task-end sweep, as done and cancelled do", async (t) => {
  const { TaskWorktreeRetentionObserver, defaultRetentionObserverDeps, RETENTION_NUDGE_DELAY_MS } =
    await import("../src/server/task-worktree-retention.ts");
  const registry = new Registry();
  const triggers: string[] = [];
  const nudges: Array<() => void> = [];
  let swept = () => {};
  const observer = new TaskWorktreeRetentionObserver({
    ...defaultRetentionObserverDeps,
    listTasks: () => registry.listTasks(),
    listOrphans: () => [],
    afterPass: async (_result, trigger) => { triggers.push(trigger); swept(); },
    schedule: (fn, delay) => {
      if (delay === RETENTION_NUDGE_DELAY_MS) nudges.push(fn);
      return () => {};
    },
  });
  t.after(() => observer.stop());
  const started = new Promise<void>((resolve) => { swept = resolve; });
  observer.start();
  await started;
  t.after(subscribeNativeLeaseReturns(registry, observer, () => true));

  for (const status of ["running", "failed", "done", "cancelled"] as const) {
    nudges.length = 0;
    triggers.length = 0;
    registry.upsertTask(mkTask({ id: `ends-${status}`, status, worktreePath: null, dispatchedAt: 1, completedAt: 1 }));
    if (status === "running") {
      assert.equal(nudges.length, 0, "a task still running ends nothing");
      continue;
    }
    assert.equal(nudges.length, 1, `a task ending ${status} schedules a targeted pass`);
    const ran = new Promise<void>((resolve) => { swept = resolve; });
    nudges[0]!();
    await ran;
    assert.deepEqual(triggers, ["task-end"], `the pass for a task ending ${status} runs the sweep as a task end`);
  }
});

test("in report-only mode the subscription is silent", () => {
  const w = nudgeWorld(false);
  w.emit({ type: "task_upsert", task: w.native });
  w.emit({ type: "session_remove", id: "gone" });
  assert.deepEqual(w.nudged, []);
});

test("stopping unsubscribes", () => {
  const w = nudgeWorld(true);
  w.stop();
  assert.equal(w.listeners.length, 0);
});

test("the retention diagnostics report the effective mode", async (t) => {
  const mode = async () => (await backgroundWorktreeRetentionStatus([], worktreeSlotPath)).nativeLeaseReturn;
  setPreview(t, undefined);
  assert.equal(await mode(), "enforce");
  setPreview(t, "report-only");
  assert.equal(await mode(), "report-only");
});
