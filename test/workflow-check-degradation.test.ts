/**
 * The guarantee: dispatch and Workflow checks both preserve isolated-worktree execution when
 * native allocation positively refuses before reservation. A check uses a detached Git
 * worktree pinned to the captured commit, runs the configured command, records its real
 * verdict, and removes the tree.
 */
import type { StorageUnitSink } from "../src/server/storage-unit-sink.ts";
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";

// A fresh state dir BEFORE anything that resolves it is imported - static imports hoist above
// assignments, so every module below arrives through a dynamic import (see db-isolation.test.ts).
const home = realpathSync(tempDir("mission-check-degrade-"));
process.env.HARNESS_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { CheckLeaseManager, CheckLeaseStore, GitCheckTreeProvider, directoryIdentity, isRecordedFile, removeEntryAnchored, withRegistrationLock } =
  await import("../src/server/workflows/check-lease.ts");
const { CheckRuntime } = await import("../src/server/workflows/check-runtime.ts");
const { provisionWorktree, verifyPinnedBase } =
  await import("../src/server/dispatcher.ts");
const { checkRuntimeSupport } = await import("../src/server/workflows/check-identity.ts");
const { CHECK_WORKTREES_DIR } = await import("../src/server/config.ts");
const { setWorktreesConfig } = await import("../src/server/worktrees/config.ts");
const { WorktreeManager } = await import("../src/server/worktrees/manager.ts");
const { run: runCommand, stubRun } = await import("../src/server/util/exec.ts");
// The repair deletes through the same anchored native operations managed plans use.
ensureNativeStateLockAddon();


const db = openDb();
const leaseRows = new CheckLeaseStore(db);
setWorktreesConfig({ enabled: false });

/** A real process is started only by the case that gets that far; the rest are platform-free. */
const SUPPORTED = checkRuntimeSupport().supported;

const liveRows = (): unknown[] =>
  db
    .prepare(
      `SELECT attempt_id, lease_path, cleanup_state FROM workflow_check_leases
        WHERE cleanup_state IN ('held', 'returning')`,
    )
    .all();

/**
 * The leak assertion, per case. A degradation path is exactly where a lease row gets stranded,
 * because the failure happens with the bookkeeping half-written.
 */
afterEach((t) => {
  const live = liveRows();
  db.exec("DELETE FROM workflow_check_leases");
  setWorktreesConfig({ enabled: false });
  assert.deepEqual(live, [], `${t.name} ended still holding a check lease`);
});

const worktreesToPrune: { repoRoot: string; path: string }[] = [];

after(() => {
  for (const w of worktreesToPrune) {
    try {
      execFileSync("git", ["-C", w.repoRoot, "worktree", "remove", "--force", w.path], {
        stdio: "pipe",
      });
    } catch {
      // The temp tree is about to be deleted wholesale; a failed unregister costs nothing.
    }
  }
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

/**
 * A real repository. Native worktrees are default-on, while this suite explicitly disables
 * them to exercise the single allowed disposable Git degradation.
 */
function mkRepo(name: string): { repo: string; head: string } {
  const repo = join(home, name);
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" }).toString().trim();
  git("config", "user.email", "t@test");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "file.txt"), "first\n");
  git("add", "-A");
  git("commit", "-qm", "first");
  return { repo, head: git("rev-parse", "HEAD") };
}

/** An argv that would PASS. Any failure below is the harness's, never the command's. */
const PASSES = [process.execPath, "-e", "console.log('42 passing')"];
const REPORT_HEAD = [
  process.execPath,
  "-e",
  "console.log(require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD']).toString().trim())",
];

function runtimeFor(over: {
  platform?: () => { supported: boolean; note: string };
} = {}) {
  const leases = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
  });
  return new CheckRuntime(leases, {
    leaseStore: leaseRows,
    timeoutMs: 30_000,
    ...(over.platform ? { platform: over.platform } : {}),
  });
}

let attemptSeq = 0;
function attemptRef(): { attemptId: string; submissionId: string; nodeId: string } {
  const n = attemptSeq++;
  return { attemptId: `degrade-att-${n}`, submissionId: `degrade-sub-${n}`, nodeId: "gate" };
}

// ---- dispatch degrades -----------------------------------------------------------------

test("dispatch keeps isolation when native allocation is disabled", async () => {
  const { repo, head } = mkRepo("dispatch-degrades");
  const wt = await provisionWorktree(
    repo,
    "degrade-task",
    "slug",
    "abc123",
    head,
    0,
    new WorktreeManager(db),
  );
  worktreesToPrune.push({ repoRoot: repo, path: wt.path });

  assert.equal(wt.provider, "git", "the positive native refusal did not reach Git degradation");
  assert.ok(existsSync(wt.path), "a fallback that returns a path must return one that exists");
  assert.notEqual(
    realpathSync(wt.path),
    realpathSync(repo),
    "the invariant survives degradation: this is not the shared checkout",
  );
});

// ---- checks degrade without declining the gate -----------------------------------------

/**
 * The regression. Same machine and repository as dispatch, with a command that reports the
 * commit it actually tested. A real verdict proves the gate did not silently decline, and
 * matching HEAD proves the cold tree kept the captured-commit contract.
 */
test("a check with native allocation disabled runs in git and reports its real verdict", { skip: !SUPPORTED }, async () => {
  const { repo, head } = mkRepo("check-degrades");
  const ref = attemptRef();

  const outcome = await runtimeFor().executorFor(ref)({
    slot: "test",
    command: REPORT_HEAD,
    repoRoot: repo,
    workingSubpath: "",
    headSha: head,
  });

  assert.equal(outcome.kind, "exited", `the configured command reported ${outcome.kind}`);
  assert.equal(outcome.kind === "exited" && outcome.exitCode, 0);
  assert.equal(outcome.kind === "exited" ? outcome.output.trim() : "", head);

  const row = leaseRows.get(ref.attemptId);
  assert.equal(row?.provider, "git", "the acquire-time provider choice was not persisted");
  assert.equal(row?.cleanupState, "returned", "the git worktree did not reach a terminal row");
  assert.ok(row, "the check did not record its worktree lifecycle");
  assert.equal(existsSync(row.leasePath), false, "the returned git check tree still exists");
  const registered = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], {
    stdio: "pipe",
  }).toString();
  assert.doesNotMatch(registered, new RegExp(row.leasePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

/** The true decline stays distinct: an unsupported runtime records the gate as not run. */
test("an unsupported platform, by contrast, is recorded and passed", async () => {
  const { repo, head } = mkRepo("platform-declines");
  const runtime = runtimeFor({
    platform: () => ({ supported: false, note: "this daemon cannot run check commands" }),
  });

  const outcome = await runtime.executorFor(attemptRef())({
    slot: "test",
    command: PASSES,
    repoRoot: repo,
    workingSubpath: "",
    headSha: head,
  });

  assert.equal(
    outcome.kind,
    "unavailable",
    "a platform that cannot run checks declines by passing, and leases nothing",
  );
});

test("a Git row remains provider-authoritative after native allocation is enabled", async () => {
  const { repo, head } = mkRepo("git-provider-stays-authoritative");
  const leases = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
  });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({
    ...ref,
    repoRoot: repo,
    headSha: head,
  });
  assert.equal(leaseRows.get(ref.attemptId)?.provider, "git");

  setWorktreesConfig({ enabled: true });
  assert.deepEqual(await leases.releaseForAttempt(ref.attemptId), { outcome: "returned" });
  assert.equal(leaseRows.get(ref.attemptId)?.provider, "git");
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.equal(existsSync(path), false);
});

test("a git provider refuses to reuse an existing attempt path", async () => {
  const { repo, head } = mkRepo("git-provider-refuses-existing-path");
  const ref = attemptRef();
  const path = join(CHECK_WORKTREES_DIR, ref.attemptId);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "keep.txt"), "not this attempt's tree\n");
  const leases = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
  });

  await assert.rejects(
    () => leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head }),
    /refusing to reuse it/,
  );
  assert.equal(leaseRows.get(ref.attemptId), null);
  assert.ok(existsSync(join(path, "keep.txt")), "the provider altered a path it did not create");
});

// ---- a hand-back killed part-way -------------------------------------------------------

/**
 * What a `git worktree remove --force` killed by its timeout can leave: the tree's `.git`
 * pointer and most files gone, a `src/` remnant, and git's registration still in place.
 */
function interruptRemoval(path: string): void {
  mkdirSync(join(path, "src"), { recursive: true });
  writeFileSync(join(path, "src", "left.txt"), "remnant\n");
  rmSync(join(path, ".git"));
  rmSync(join(path, "file.txt"));
}

function worktreeList(repo: string): string {
  return execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { stdio: "pipe" }).toString();
}

/** Plain `git worktree remove --force`, the argv the hand-back used to be limited to. */
function plainRemove(repo: string, path: string): { status: number; stderr: string } {
  try {
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", path], { stdio: "pipe" });
    return { status: 0, stderr: "" };
  } catch (err) {
    const failed = err as { status: number; stderr: Buffer };
    return { status: failed.status, stderr: failed.stderr.toString() };
  }
}

test("reclamation settles a check tree whose earlier removal was killed after deleting .git", async () => {
  const { repo, head } = mkRepo("git-provider-half-removed");
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });

  // The first hand-back timed out, which left the row authorised and `returning`.
  leaseRows.setState(ref.attemptId, "returning", Date.now());
  interruptRemoval(path);
  assert.match(worktreeList(repo), /prunable gitdir file points to non-existent location/);
  const plain = plainRemove(repo, path);
  assert.equal(plain.status, 128, "plain removal is the dead end the issue reported");
  assert.match(plain.stderr, /validation failed, cannot remove working tree/);

  // A restarted daemon has no in-memory backoff, so its first reclamation pass is due now.
  const reclaimer = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  await reclaimer.reclaimLeaked();

  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.equal(existsSync(path), false, "the src/ remnant was left behind");
  assert.ok(!worktreeList(repo).includes(path), "the registration was left behind");
  assert.deepEqual(reclaimer.pinnedPaths(), []);
});

// A removal killed after the whole directory went: the repair drops just that registration.
test("a check tree whose directory is gone but whose registration remains is handed back", async () => {
  const { repo, head } = mkRepo("git-provider-dir-gone");
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  rmSync(path, { recursive: true, force: true });
  assert.ok(worktreeList(repo).includes(path), "git still registers the deleted tree");

  assert.deepEqual(await leases.releaseForAttempt(ref.attemptId), { outcome: "returned" });
  assert.equal(existsSync(path), false);
  assert.ok(!worktreeList(repo).includes(path));
});

test("repairing one half-removed check tree leaves other prunable registrations alone", async () => {
  const { repo, head } = mkRepo("git-provider-targeted-repair");
  const other = join(home, "git-provider-targeted-repair-other");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "--detach", other, head]);
  rmSync(join(other, ".git"));
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  interruptRemoval(path);

  assert.deepEqual(await leases.releaseForAttempt(ref.attemptId), { outcome: "returned" });
  assert.equal(existsSync(path), false);
  assert.ok(
    worktreeList(repo).includes(realpathSync(other)),
    "the hand-back pruned a registration it does not own",
  );
  assert.equal(existsSync(join(other, ".git")), false, "the hand-back wrote into a tree it does not own");
});

test("the hand-back repair refuses a tree outside the check worktree directory", async () => {
  const { repo, head } = mkRepo("git-provider-repair-outside");
  const outside = join(home, "git-provider-repair-outside-tree");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "--detach", outside, head]);
  rmSync(join(outside, ".git"));
  const ref = attemptRef();

  const returned = await new GitCheckTreeProvider().handBack({
    ...ref,
    repoRoot: repo,
    leasePath: realpathSync(outside),
    holderToken: "unused",
    leaseId: null,
  });
  assert.equal(returned.code, 1);
  assert.match(returned.stderr, /outside .* refusing to repair it/);
  assert.equal(existsSync(join(outside, ".git")), false, "the repair wrote outside its own directory");
  assert.ok(existsSync(join(outside, "file.txt")), "the refused hand-back still removed files");
});

// ---- the repair's boundaries -------------------------------------------------------------

/** A Git check tree taken straight from the provider, with no lease row around it. */
async function providerTree(
  name: string,
  provider = new GitCheckTreeProvider(),
): Promise<{ repo: string; path: string; ref: Parameters<InstanceType<typeof GitCheckTreeProvider>["handBack"]>[0] }> {
  const { repo, head } = mkRepo(name);
  const { attemptId } = attemptRef();
  const taken = await provider.acquire({ repoRoot: repo, attemptId, baseSha: head });
  return {
    repo,
    path: taken.path,
    ref: {
      attemptId, repoRoot: repo, leasePath: taken.path, holderToken: taken.holderToken, leaseId: null,
      treeIdentity: taken.treeIdentity ?? null, treeRegistration: taken.treeRegistration ?? null, treeRegistrationIdentity: taken.treeRegistrationIdentity ?? null,
    },
  };
}

/**
 * The same tree as a lease recorded before tree identities sees it: no identity and no recorded
 * registration, so the repair can only find its registration by scanning all of them. The
 * scan's own safeguards are exercised through this.
 */
function scannedRef<T extends { treeIdentity?: string | null; treeRegistration?: string | null; treeRegistrationIdentity?: string | null }>(ref: T): T {
  return { ...ref, treeIdentity: null, treeRegistration: null, treeRegistrationIdentity: null };
}

function adminDirs(repo: string): string[] {
  const root = join(repo, ".git", "worktrees");
  return existsSync(root) ? readdirSync(root).sort() : [];
}

test("the repair refuses an in-scope remnant that no registration names, and keeps its files", async () => {
  const { repo } = mkRepo("git-provider-repair-unregistered");
  const { attemptId } = attemptRef();
  mkdirSync(join(CHECK_WORKTREES_DIR, attemptId, "src"), { recursive: true });
  const path = realpathSync(join(CHECK_WORKTREES_DIR, attemptId));
  writeFileSync(join(path, "src", "left.txt"), "remnant\n");

  const returned = await new GitCheckTreeProvider().handBack({
    attemptId, repoRoot: repo, leasePath: path, holderToken: "unused", leaseId: null,
  });
  assert.equal(returned.code, 1);
  // A non-empty pre-upgrade remnant it cannot finish checking is kept and asks a person.
  assert.match(returned.stderr, /^operator action needed: .*no Git worktree registration names it any more, so it cannot be proven/);
  assert.equal(existsSync(join(path, ".git")), false, "the refused repair wrote a .git file");
  assert.ok(existsSync(join(path, "src", "left.txt")), "the refused repair removed files");
  assert.deepEqual(adminDirs(repo), []);
});

test("the repair refuses a remnant two registrations name, and keeps both and its files", async () => {
  const { repo, path, ref } = await providerTree("git-provider-repair-two-registrations");
  const [admin] = adminDirs(repo);
  assert.ok(admin, "the fixture registered no worktree");
  cpSync(join(repo, ".git", "worktrees", admin), join(repo, ".git", "worktrees", `${admin}-dup`), { recursive: true });
  interruptRemoval(path);

  const returned = await new GitCheckTreeProvider().handBack(scannedRef(ref));
  assert.equal(returned.code, 1);
  assert.match(returned.stderr, /^operator action needed: 2 Git worktree registrations name .*\. None was removed\./);
  // Each registration by its own path, whatever order the filesystem listed them in.
  const named = /name [^:]+: (.*?)\. None was removed\./.exec(returned.stderr)?.[1]?.split(", ") ?? [];
  assert.deepEqual(
    named.map((found) => basename(found)).sort(),
    [admin, `${admin}-dup`],
    returned.stderr,
  );
  assert.ok(returned.stderr.includes(`delete ${path}; otherwise move it out of ${path}`), returned.stderr);
  assert.equal(existsSync(join(path, ".git")), false, "the refused repair wrote a .git file");
  assert.ok(existsSync(join(path, "src", "left.txt")), "the refused repair removed files");
  assert.deepEqual(adminDirs(repo), [admin, `${admin}-dup`], "the refused repair changed a registration");
});

test("a repository that cannot be read refuses the repair and leaves the tree for the next retry", async () => {
  const { repo, path, ref } = await providerTree("git-provider-repair-unreadable-repo");
  const events: string[][] = [];
  const storageUnitSink: StorageUnitSink = { touched(path, reason) { events.push([path, reason]); } };
  const provider = new GitCheckTreeProvider({ storageUnitSink });
  interruptRemoval(path);
  const notARepository = join(home, "git-provider-repair-not-a-repository");
  mkdirSync(notARepository, { recursive: true });

  const refused = await provider.handBack({ ...ref, repoRoot: notARepository });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /has no \.git file, and its repository could not be read: .*not a git repository/);
  assert.equal(existsSync(join(path, ".git")), false);
  assert.ok(existsSync(join(path, "src", "left.txt")));
  assert.equal(adminDirs(repo).length, 1, "the refused repair changed the registration");

  assert.deepEqual(events, []);

  // The next reclamation pass reads the right repository and finishes the job.
  assert.equal((await provider.handBack(ref)).code, 0);
  assert.equal(existsSync(path), false);
  assert.deepEqual(adminDirs(repo), []);
  assert.deepEqual(events, [[path, "removed"]]);
});

test("the repair finds a registration whose gitdir is recorded relative to its administrative directory", async (t) => {
  const { repo, head } = mkRepo("git-provider-repair-relative-registration");
  execFileSync("git", ["-C", repo, "config", "worktree.useRelativePaths", "true"]);
  const { attemptId } = attemptRef();
  const provider = new GitCheckTreeProvider();
  const taken = await provider.acquire({ repoRoot: repo, attemptId, baseSha: head });
  const [admin] = adminDirs(repo);
  const recorded = readFileSync(join(repo, ".git", "worktrees", admin!, "gitdir"), "utf8").trim();
  if (recorded.startsWith("/")) {
    // Git before 2.48 ignores `worktree.useRelativePaths` and records an absolute path.
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", taken.path]);
    t.skip(`this git records an absolute gitdir (${recorded})`);
    return;
  }
  interruptRemoval(taken.path);

  const returned = await provider.handBack({
    attemptId, repoRoot: repo, leasePath: taken.path, holderToken: taken.holderToken, leaseId: null,
    treeIdentity: taken.treeIdentity ?? null, treeRegistration: taken.treeRegistration ?? null, treeRegistrationIdentity: taken.treeRegistrationIdentity ?? null,
  });
  assert.equal(returned.code, 0, returned.stderr);
  assert.equal(existsSync(taken.path), false, "the src/ remnant was left behind");
  assert.deepEqual(adminDirs(repo), [], "the relative registration was left behind");
});

/**
 * The deadlines are pinned through the command seam rather than by waiting: removal of a whole
 * throwaway tree gets the minute native removal gets, reads keep 30 s. And a removal that times
 * out AFTER the pointer was restored must stay an unresolved hand-back, never a quiet success.
 */
/** The manager routes a non-git row through the given provider, not its own default Git one. */
function asMissionRow(git: InstanceType<typeof GitCheckTreeProvider>) {
  return {
    kind: "mission" as const,
    acquire: git.acquire.bind(git),
    pin: git.pin.bind(git),
    ownership: git.ownership.bind(git),
    handBack: git.handBack.bind(git),
    withLock: git.withLock.bind(git),
  };
}

test("two check trees of one repository hand back in turn, so git never reads a registration mid-removal", async () => {
  // Git does not lock .git/worktrees: a `worktree list` that reads a registration while another
  // hand-back deletes it can die. The fake git below always loses that race.
  const { repo, head } = mkRepo("git-provider-concurrent-hand-back");
  let midRemoval: string | null = null;
  let resume: () => void = () => {};
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  let pausedOnce = false;
  const git = new GitCheckTreeProvider({
    execute: async (bin, args, options) => {
      if (midRemoval && args.includes("worktree") && args.includes("list")) {
        return stubRun({ code: 128, stdout: "", stderr: `fatal: failed to read ${midRemoval}/commondir: No such file or directory` });
      }
      return runCommand(bin, args, options);
    },
    removeEntry: async (directory, name) => {
      await removeEntryAnchored(directory, name);
      if (name !== "commondir" || pausedOnce) return;
      pausedOnce = true;
      midRemoval = join(repo, ".git", "worktrees", "registration-of-the-first-check");
      await paused;
      midRemoval = null;
    },
  });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const first = attemptRef();
  const second = attemptRef();
  await leases.acquireForAttempt({ ...first, repoRoot: repo, headSha: head });
  await leases.acquireForAttempt({ ...second, repoRoot: repo, headSha: head });

  const firstReleased = leases.releaseForAttempt(first.attemptId);
  while (!midRemoval) await new Promise((resolve) => setImmediate(resolve));
  const secondReleased = leases.releaseForAttempt(second.attemptId);
  // Every git call the second hand-back could make without waiting has been made by now.
  await new Promise((resolve) => setImmediate(resolve));
  resume();

  assert.deepEqual(await firstReleased, { outcome: "returned" });
  assert.deepEqual(await secondReleased, { outcome: "returned" });
  assert.equal(leaseRows.get(second.attemptId)?.cleanupState, "returned");
});

test("a check tree is not added to a repository while another check's registration is mid-removal", async () => {
  const { repo, head } = mkRepo("git-provider-add-waits-for-hand-back");
  let midRemoval = false;
  const addsDuringRemoval: boolean[] = [];
  let resume: () => void = () => {};
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  let pausedOnce = false;
  const git = new GitCheckTreeProvider({
    execute: (bin, args, options) => {
      if (args.includes("worktree") && args.includes("add")) addsDuringRemoval.push(midRemoval);
      return runCommand(bin, args, options);
    },
    removeEntry: async (directory, name) => {
      await removeEntryAnchored(directory, name);
      if (name !== "commondir" || pausedOnce) return;
      pausedOnce = true;
      midRemoval = true;
      await paused;
      midRemoval = false;
    },
  });
  let verified: () => void = () => {};
  const secondVerified = new Promise<void>((resolve) => { verified = resolve; });
  let verifications = 0;
  const leases = new CheckLeaseManager(db, {
    acquisitionProvider: asMissionRow(git),
    verifyBase: async (root, sha) => {
      const base = await verifyPinnedBase(root, sha);
      if (++verifications === 2) verified();
      return base;
    },
  });
  const first = attemptRef();
  const second = attemptRef();
  await leases.acquireForAttempt({ ...first, repoRoot: repo, headSha: head });

  const firstReleased = leases.releaseForAttempt(first.attemptId);
  while (!midRemoval) await new Promise((resolve) => setImmediate(resolve));
  const secondAcquired = leases.acquireForAttempt({ ...second, repoRoot: repo, headSha: head });
  // Past its commit check, the second acquisition would call `git worktree add` without waiting.
  await secondVerified;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(addsDuringRemoval, [false], "the second add ran while the first registration was mid-removal");
  resume();

  assert.deepEqual(await firstReleased, { outcome: "returned" });
  const secondPath = await secondAcquired;
  assert.deepEqual(addsDuringRemoval, [false, false]);
  assert.equal(existsSync(join(secondPath, ".git")), true);
  assert.deepEqual(await leases.releaseForAttempt(second.attemptId), { outcome: "returned" });
});

test("the registration lock releases after a failure, keeps later waiters queued, and is per repository", async () => {
  const repoA = join(home, "registration-lock-a");
  const repoB = join(home, "registration-lock-b");
  const aliasOfA = join(home, "registration-lock-a-alias");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  symlinkSync(repoA, aliasOfA);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const gate = () => {
    let open: () => void = () => {};
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { open, opened };
  };

  // A rejected operation hands the lock on rather than stalling the queue.
  await assert.rejects(withRegistrationLock(repoA, async () => { throw new Error("git worktree add failed"); }), /add failed/);
  assert.equal(await withRegistrationLock(repoA, async () => "ran after the failure"), "ran after the failure");

  // While A is held, another repository runs at once; the same repository under another spelling waits.
  const holdA = gate();
  const heldA = withRegistrationLock(repoA, () => holdA.opened);
  let ranB = false;
  let ranAlias = false;
  const onB = withRegistrationLock(repoB, async () => { ranB = true; });
  const onAlias = withRegistrationLock(aliasOfA, async () => { ranAlias = true; });
  await flush();
  assert.equal(ranB, true, "repository B waited behind repository A");
  assert.equal(ranAlias, false, "a symlinked path to A did not share A's lock");
  holdA.open();
  await Promise.all([heldA, onB, onAlias]);
  assert.equal(ranAlias, true);

  // The first holder finishing must not drop the queue a second, still-running holder heads.
  const holdFirst = gate();
  const holdSecond = gate();
  const first = withRegistrationLock(repoA, () => holdFirst.opened);
  let secondRunning = false;
  const second = withRegistrationLock(repoA, async () => { secondRunning = true; await holdSecond.opened; });
  holdFirst.open();
  await first;
  await flush();
  assert.equal(secondRunning, true);
  let thirdRan = false;
  const third = withRegistrationLock(repoA, async () => { thirdRan = true; });
  await flush();
  assert.equal(thirdRan, false, "a later operation ran beside the one still holding the lock");
  holdSecond.open();
  await Promise.all([second, third]);
  assert.equal(thirdRan, true);
});

/** Everything this attempt has left in the check worktree directory, besides the tree itself. */
const leftovers = (path: string): string[] =>
  readdirSync(CHECK_WORKTREES_DIR).filter((name) => name.startsWith(`${basename(path)}.`));

/**
 * Git's removal is used only for an intact tree of a lease recorded before tree identities,
 * the one tree nothing binds a removal to. Its deadlines are pinned through the command seam
 * rather than by waiting: a minute to remove, 30 s to read. A removal that times out stays an
 * unresolved hand-back, never a quiet success, and the next pass finishes it. Every tree with
 * a recorded identity - intact or half-removed - is removed without handing git its path.
 */
test("git removes only pre-identity intact trees, inside its deadlines, and a timed-out removal stays retryable", async () => {
  const { repo, head } = mkRepo("git-provider-deadlines");
  const calls: { args: string; timeoutMs: number | undefined }[] = [];
  let removalTimesOut = true;
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    const command = args.slice(2).join(" ");
    calls.push({ args: command, timeoutMs: options?.timeoutMs });
    if (removalTimesOut && command.startsWith("worktree remove")) {
      return { ...stubRun({ code: 1, stdout: "", stderr: "" }), outcomeUnknown: true, timedOut: true };
    }
    return runCommand(bin, args, options);
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });

  const legacy = attemptRef();
  const legacyPath = await leases.acquireForAttempt({ ...legacy, repoRoot: repo, headSha: head });
  asPreUpgradeRow(legacy.attemptId);
  assert.equal((await leases.releaseForAttempt(legacy.attemptId)).outcome, "retry");
  assert.equal(leaseRows.get(legacy.attemptId)?.cleanupState, "returning");
  assert.equal(leases.unresolvedLeaseForNode(legacy.submissionId, legacy.nodeId), true);
  assert.ok(existsSync(join(legacyPath, ".git")));

  const intact = attemptRef();
  const intactPath = await leases.acquireForAttempt({ ...intact, repoRoot: repo, headSha: head });
  assert.deepEqual(await leases.releaseForAttempt(intact.attemptId), { outcome: "returned" });
  assert.equal(existsSync(intactPath), false);
  const halfRemoved = attemptRef();
  const halfPath = await leases.acquireForAttempt({ ...halfRemoved, repoRoot: repo, headSha: head });
  interruptRemoval(halfPath);
  assert.deepEqual(await leases.releaseForAttempt(halfRemoved.attemptId), { outcome: "returned" });

  const deadline = (prefix: string) => [...new Set(
    calls.filter((call) => call.args.startsWith(prefix)).map((call) => call.timeoutMs),
  )];
  assert.deepEqual(deadline("worktree remove"), [60_000]);
  assert.deepEqual(deadline("worktree list"), [30_000]);
  assert.deepEqual(deadline("rev-parse --path-format=absolute --git-common-dir"), [30_000]);
  const handedToGit = calls.filter((call) => call.args.startsWith("worktree remove")).map((call) => call.args);
  assert.ok(handedToGit.every((args) => args.endsWith(legacyPath)), `git was handed ${handedToGit.join(", ")}`);

  removalTimesOut = false;
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(legacy.attemptId)?.cleanupState, "returned");
  assert.equal(existsSync(legacyPath), false);
  assert.deepEqual(adminDirs(repo), []);
});

for (const failing of ["the remnant's files", "the registration"] as const) {
  test(`deleting ${failing} that fails part-way is finished by the next reclamation pass`, async () => {
    const { repo, head } = mkRepo(`git-provider-repair-fails-${failing.split(" ").at(-1)}`);
    let fail = true;
    // Failing on the registration's last entry other than `gitdir` shows `gitdir` is kept for
    // last whatever order the directory lists in; the extra entries give that order room to
    // put `gitdir` anywhere.
    let registrationEntries = 0;
    let registrationRemoved = 0;
    const git = new GitCheckTreeProvider({ removeEntry: async (directory, name) => {
      if (name !== "src" && name !== "gitdir") registrationRemoved++;
      const target = failing === "the registration"
        ? name !== "src" && name !== "gitdir" && registrationRemoved === registrationEntries - 1
        : name === "src";
      if (fail && target) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      await removeEntryAnchored(directory, name);
    } });
    const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
    const ref = attemptRef();
    const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
    const registration = join(repo, ".git", "worktrees", adminDirs(repo)[0]!);
    for (let i = 0; i < 24; i++) writeFileSync(join(registration, `extra-${i}`), "");
    registrationEntries = readdirSync(registration).length;
    interruptRemoval(path);

    const released = await leases.releaseForAttempt(ref.attemptId);
    assert.equal(released.outcome, "retry");
    assert.match(released.outcome === "retry" ? released.reason : "", /EIO/);
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
    assert.equal(existsSync(path), failing === "the remnant's files", "the remnant went at the wrong step");
    const [admin] = adminDirs(repo);
    assert.ok(admin, "the registration went before its tree did");
    assert.ok(existsSync(join(repo, ".git", "worktrees", admin, "gitdir")), "gitdir went before the rest");

    fail = false;
    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
      .reclaimLeaked();
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
    assert.deepEqual(leftovers(path), []);
    assert.equal(existsSync(path), false);
    assert.deepEqual(adminDirs(repo), []);
  });
}

for (const replacement of ["a directory with a valid .git pointer", "a symlink out of the check root"] as const) {
  test(`a tree replaced by ${replacement} before its deletion is left whole`, async () => {
    const outside = join(home, `outside-check-root-${replacement.split(" ")[1]}`);
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "keep.txt"), "not a check tree\n");
    let replaced = false;
    const provider = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
      const result = await runCommand(bin, args, options);
      if (args.includes("--git-common-dir") && !replaced) {
        // Another process moves the held tree away and puts something else at its path.
        replaced = true;
        renameSync(tree.path, `${tree.path}-original`);
        if (replacement === "a symlink out of the check root") {
          symlinkSync(outside, tree.path);
        } else {
          mkdirSync(tree.path);
          const [admin] = adminDirs(tree.repo);
          writeFileSync(join(tree.path, ".git"), `gitdir: ${join(realpathSync(tree.repo), ".git", "worktrees", admin!)}\n`);
          writeFileSync(join(tree.path, "replacement.txt"), "someone else's\n");
        }
      }
      return result;
    } });
    const tree = await providerTree(`git-provider-repair-replaced-${replacement.split(" ")[1]}`, provider);
    interruptRemoval(tree.path);

    const refused = await provider.handBack(tree.ref);
    assert.ok(replaced, "the replacement never happened");
    assert.equal(refused.code, 1);
    assert.match(
      refused.stderr,
      replacement === "a symlink out of the check root"
        // The recorded registration names the original path, which now resolves out of the
        // check root, so it no longer names the tree back.
        ? /does not name it back - refusing to remove it/
        : /was replaced after it was validated, and the replacement was left whole/,
    );
    if (replacement === "a symlink out of the check root") {
      assert.ok(lstatSync(tree.path).isSymbolicLink());
      assert.ok(existsSync(join(`${tree.path}-original`, "src", "left.txt")), "files were deleted before the lookup refused");
    } else {
      assert.deepEqual(readdirSync(tree.path).sort(), [".git", "replacement.txt"], "the replacement was not left whole");
      // The deletes went to the held remnant, wherever it was moved: it is empty, not gone.
      assert.deepEqual(readdirSync(`${tree.path}-original`), []);
    }
    assert.deepEqual(readdirSync(outside), ["keep.txt"], "the repair touched a directory outside the check root");
    assert.equal(adminDirs(tree.repo).length, 1, "the refused repair changed the registration");
  });
}

test("a replacement without .git stays whole on every later pass, across a restart", async () => {
  const { repo, head } = mkRepo("git-provider-repair-replacement-persists");
  let replaced = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    const result = await runCommand(bin, args, options);
    if (args.includes("--git-common-dir") && !replaced) {
      // During the first repair, another process moves the tree away and puts its own
      // non-empty directory, with no .git, at the path.
      replaced = true;
      renameSync(path, `${path}-original`);
      mkdirSync(path);
      writeFileSync(join(path, "replacement.txt"), "someone else's\n");
    }
    return result;
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  assert.match(leaseRows.get(ref.attemptId)?.treeIdentity ?? "", /^\d+:\d+:\d+$/, "the tree's identity was not recorded");
  interruptRemoval(path);

  const first = await leases.releaseForAttempt(ref.attemptId);
  assert.ok(replaced, "the replacement never happened");
  assert.equal(first.outcome, "retry");
  assert.match(first.outcome === "retry" ? first.reason : "", /the replacement was left whole/);
  // The first pass only finds the replacement while deleting; it retries and says so later.
  assert.deepEqual(readdirSync(path), ["replacement.txt"]);

  // A restarted daemon, then the pass the replacement used to be emptied by.
  for (let pass = 0; pass < 2; pass++) {
    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
      .reclaimLeaked();
  }
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.deepEqual(readdirSync(path), ["replacement.txt"], "a later pass deleted the replacement's contents");
  assert.match(leaseRows.get(ref.attemptId)?.attention ?? "", /occupied by a directory this check did not create, so it was left intact/);
  assert.equal(readFileSync(join(path, "replacement.txt"), "utf8"), "someone else's\n");
  assert.equal(adminDirs(repo).length, 1, "the registration was removed for a tree that was not deleted");

  // The run is not settled behind the operator's back: the lease stays unresolved until a
  // person moves the replacement. Clear it here so the suite's leak check passes.
  rmSync(path, { recursive: true, force: true });
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.deepEqual(adminDirs(repo), []);
});

/** Make a live Git row look like one an earlier build wrote: no recorded tree identity. */
/**
 * What a row an earlier build wrote looks like: nothing recorded about the tree or its
 * registration, so the repair can only find the registration by scanning all of them.
 */
function asPreUpgradeRow(attemptId: string): void {
  db.prepare(`UPDATE workflow_check_leases
                 SET tree_identity = NULL, tree_registration = NULL, tree_registration_identity = NULL,
                     cleanup_state = 'returning'
               WHERE attempt_id = ?`).run(attemptId);
}

for (const remnant of ["an empty directory", "no directory at all"] as const) {
  test(`a pre-upgrade lease whose remnant is ${remnant} is still finished`, async () => {
    const { repo, head } = mkRepo(`git-provider-repair-legacy-${remnant.split(" ")[1]}`);
    const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
    const ref = attemptRef();
    const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
    asPreUpgradeRow(ref.attemptId);
    // What a killed removal leaves when it got further: an empty directory, or none at all.
    rmSync(join(path, ".git"));
    rmSync(join(path, "file.txt"));
    if (remnant === "no directory at all") rmSync(path, { recursive: true });

    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }).reclaimLeaked();
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
    assert.equal(leaseRows.get(ref.attemptId)?.attention, null);
    assert.equal(existsSync(path), false);
    assert.deepEqual(adminDirs(repo), []);
  });
}

/**
 * The boundary for a lease recorded before tree identities. Git records the inode of every
 * file it checked out, but nothing about the directory, so even a remnant full of the very
 * files git wrote - the reported incident - cannot be proven to be the check's directory. It
 * is kept on every pass, and the lease asks a person, saying what the files did show.
 */
for (const remnant of ["files Git checked out", "someone else's files"] as const) {
  test(`a pre-upgrade lease whose remnant holds ${remnant} is kept on every pass and asks a person`, async () => {
    const { repo, head } = mkRepo(`git-provider-repair-legacy-${remnant.split(" ")[0]}`);
    const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
    const ref = attemptRef();
    const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
    asPreUpgradeRow(ref.attemptId);
    if (remnant === "files Git checked out") {
      // The incident: the killed removal took `.git`, and the checkout's own files remain.
      rmSync(join(path, ".git"));
    } else {
      // Another directory, without `.git`, stands at its path with the same tracked name; the tree
      // is deleted only once that directory's files exist, so none can be given its inode numbers.
      renameSync(path, `${path}-gone`);
      mkdirSync(path);
      writeFileSync(join(path, "file.txt"), "someone else's\n");
      writeFileSync(join(path, "notes.txt"), "also theirs\n");
      rmSync(`${path}-gone`, { recursive: true, force: true });
    }
    const before = readdirSync(path).sort();
    const contents = readFileSync(join(path, "file.txt"), "utf8");

    // Retries, the last in a restarted daemon: none of them deletes anything.
    for (let pass = 0; pass < 3; pass++) {
      await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }).reclaimLeaked();
      assert.deepEqual(readdirSync(path).sort(), before, `pass ${pass + 1} deleted from an unproven remnant`);
    }
    assert.equal(readFileSync(join(path, "file.txt"), "utf8"), contents);
    const row = leaseRows.get(ref.attemptId)!;
    assert.equal(row.cleanupState, "returning");
    assert.equal(adminDirs(repo).length, 1, "the registration went while its path is unresolved");
    assert.match(row.attention ?? "", /was leased before Mission Control recorded check tree identities/);
    assert.match(
      row.attention ?? "",
      remnant === "files Git checked out"
        ? /it holds files Git checked out for this attempt, but the directory itself cannot be proven/
        : /none of its files is one Git checked out for this attempt, so it cannot be proven/,
    );
    assert.ok(row.attention?.includes(`delete ${path}; otherwise move it out of ${path}`), row.attention ?? "");
    assert.equal(leases.cleanupAttentionForNode(ref.submissionId, ref.nodeId), row.attention);

    // A person acts on it - here, moving it away - and the next pass settles the lease.
    renameSync(path, `${path}-kept`);
    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }).reclaimLeaked();
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
    assert.deepEqual(readdirSync(`${path}-kept`).sort(), before);
    assert.deepEqual(adminDirs(repo), []);
    assert.equal(leases.cleanupAttentionForNode(ref.submissionId, ref.nodeId), null);
  });
}

test("a pre-upgrade remnant whose file was given a checked-out file's freed inode number is not said to hold Git's checkout", async () => {
  const { repo, head } = mkRepo("git-provider-repair-legacy-reused-inode");
  let path = "";
  let compared = false;
  let keepsBirthTime = true;
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    const result = await runCommand(bin, args, options);
    if (!args.includes("ls-files")) return result;
    // The filesystem gave the deleted file.txt's inode number to the replacement's file.txt,
    // which was born after git last recorded the deleted one, when birth times are kept.
    compared = true;
    const replacement = lstatSync(join(path, "file.txt"), { bigint: true });
    keepsBirthTime = replacement.birthtimeNs > 0n;
    const recordedNs = keepsBirthTime ? replacement.birthtimeNs - 1n : replacement.ctimeNs;
    return {
      ...result,
      stdout: result.stdout
        .replace(/ctime: \d+:\d+/, `ctime: ${recordedNs / 1_000_000_000n}:${recordedNs % 1_000_000_000n}`)
        .replace(/dev: \d+(\s+)ino: \d+/, `dev: ${replacement.dev & 0xffffffffn}$1ino: ${replacement.ino & 0xffffffffn}`),
    };
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path);
  writeFileSync(join(path, "file.txt"), "someone else's\n");

  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.ok(compared, "the checkout was never compared");
  assert.match(
    leaseRows.get(ref.attemptId)?.attention ?? "",
    keepsBirthTime
      ? /none of its files is one Git checked out for this attempt, so it cannot be proven/
      // Without birth times a reused inode cannot be told apart, so the inode alone decides.
      : /it holds files Git checked out for this attempt, but the directory itself cannot be proven/,
  );
  assert.equal(readFileSync(join(path, "file.txt"), "utf8"), "someone else's\n");

  rmSync(path, { recursive: true, force: true });
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("a file is the one an index entry recorded only when born by its ctime, or by its inode where birth times are not kept", () => {
  const recorded = { dev: 16777234n, ino: 629758241n, ctimeNs: 1796306404119112661n };
  const file = { dev: recorded.dev, ino: recorded.ino, birthtimeNs: recorded.ctimeNs - 5n };
  assert.equal(isRecordedFile(file, recorded), true);
  assert.equal(isRecordedFile({ ...file, birthtimeNs: recorded.ctimeNs }, recorded), true, "git stats in the tick it creates");
  assert.equal(isRecordedFile({ ...file, birthtimeNs: recorded.ctimeNs + 1n }, recorded), false, "a reused inode passed");
  assert.equal(isRecordedFile({ ...file, ino: recorded.ino + 1n }, recorded), false);
  assert.equal(isRecordedFile({ ...file, dev: recorded.dev + 1n }, recorded), false);
  // A filesystem that keeps no birth time reads 0: the inode alone decides, as before.
  assert.equal(isRecordedFile({ ...file, birthtimeNs: 0n }, recorded), true);
  assert.equal(isRecordedFile({ ...file, birthtimeNs: 0n, ino: recorded.ino + 1n }, recorded), false);
  // The index keeps only the low 32 bits of device, inode and ctime seconds.
  const wide = {
    dev: recorded.dev + (1n << 32n),
    ino: recorded.ino + (1n << 32n),
    birthtimeNs: file.birthtimeNs + (1n << 32n) * 1_000_000_000n,
  };
  assert.equal(isRecordedFile(wide, recorded), true);
});

test("a replacement whose .git names this registration is never handed to git, across a restart", async () => {
  const { repo, head } = mkRepo("git-provider-repair-valid-pointer-retry");
  const removals: string[] = [];
  let replaced = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    const result = await runCommand(bin, args, options);
    if (args.includes("--git-common-dir") && !replaced) {
      // During the first repair, another process moves the tree away and puts its own
      // directory at the path, with a valid `.git` naming this very registration.
      replaced = true;
      renameSync(path, `${path}-original`);
      mkdirSync(path);
      const [admin] = adminDirs(repo);
      writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
      writeFileSync(join(path, "replacement.txt"), "someone else's\n");
    }
    return result;
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  interruptRemoval(path);

  assert.equal((await leases.releaseForAttempt(ref.attemptId)).outcome, "retry");
  assert.ok(replaced, "the replacement never happened");
  // Later passes, in restarted daemons: the replacement has a `.git`, so git's own removal is
  // what would have taken it.
  for (let pass = 0; pass < 2; pass++) {
    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
      .reclaimLeaked();
  }
  assert.deepEqual(removals, [], "git was handed the replacement's path");
  assert.deepEqual(readdirSync(path).sort(), [".git", "replacement.txt"], "the replacement lost files");
  assert.equal(adminDirs(repo).length, 1, "the registration went while its path is unresolved");
  const row = leaseRows.get(ref.attemptId)!;
  assert.equal(row.cleanupState, "returning");
  assert.match(row.attention ?? "", /occupied by a directory this check did not create, so it was left intact/);

  // Moved away by a person, the lease settles on the next pass.
  renameSync(path, `${path}-kept`);
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.deepEqual(readdirSync(`${path}-kept`).sort(), [".git", "replacement.txt"]);
  assert.deepEqual(adminDirs(repo), []);
});

/**
 * The pre-upgrade diagnostic only chooses words for an instruction that is already known, so
 * it runs inside a small budget and at most once per remnant and index - not once per pass.
 */
for (const budget of ["within budget", "an index over budget", "a listing over budget"] as const) {
  test(`a pre-upgrade remnant's checkout comparison, ${budget}, runs at most once and keeps the instruction`, async () => {
    const { repo, head } = mkRepo(`git-provider-repair-legacy-budget-${budget.split(" ")[1]}`);
    const listings: (number | undefined)[] = [];
    const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
      if (args.includes("ls-files")) {
        listings.push(options?.maxBuffer);
        if (budget === "a listing over budget") {
          return { ...stubRun({ code: 1, stdout: "", stderr: "maxBuffer exceeded" }), overflowed: true };
        }
      }
      return runCommand(bin, args, options);
    } });
    const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
    const ref = attemptRef();
    const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
    asPreUpgradeRow(ref.attemptId);
    rmSync(join(path, ".git"));
    if (budget === "an index over budget") {
      const index = join(repo, ".git", "worktrees", adminDirs(repo)[0]!, "index");
      writeFileSync(index, Buffer.alloc(9 * 1024 * 1024), { flag: "a" });
    }

    for (let pass = 0; pass < 3; pass++) {
      await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
        .reclaimLeaked();
    }
    assert.deepEqual(listings, budget === "an index over budget" ? [] : [16 * 1024 * 1024], "the comparison ran again, or without its budget");
    const attention = leaseRows.get(ref.attemptId)?.attention ?? "";
    assert.match(
      attention,
      budget === "within budget"
        ? /it holds files Git checked out for this attempt, but the directory itself cannot be proven/
        : budget === "an index over budget"
          ? /its files were not compared with Git's checkout \(its Git index is larger than 8 MiB\), so it cannot be proven/
          : /its files were not compared with Git's checkout \(its Git index lists more than 16 MiB of files\), so it cannot be proven/,
    );
    assert.ok(attention.includes(`delete ${path}; otherwise move it out of ${path}`), attention);
    assert.ok(existsSync(join(path, "file.txt")), "an unproven remnant lost files");

    rmSync(path, { recursive: true, force: true });
    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
      .reclaimLeaked();
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  });
}

test("an intact tree swapped for a valid-pointer replacement after its identity check is never handed to git", async () => {
  const { repo, head } = mkRepo("git-provider-intact-swap");
  const removals: string[] = [];
  let replaced = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    const result = await runCommand(bin, args, options);
    if (args.includes("--git-common-dir") && !replaced) {
      // After the identity check passed, another process moves the intact tree away and puts
      // its own directory at the path, with a `.git` naming this very registration.
      replaced = true;
      renameSync(path, `${path}-original`);
      mkdirSync(path);
      const [admin] = adminDirs(repo);
      writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
      writeFileSync(join(path, "replacement.txt"), "someone else's\n");
    }
    return result;
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  assert.ok(existsSync(join(path, ".git")), "the tree should be intact");

  const released = await leases.releaseForAttempt(ref.attemptId);
  assert.ok(replaced, "the swap never happened");
  assert.equal(released.outcome, "retry");
  assert.deepEqual(removals, [], "git was handed the path after the identity check");
  assert.deepEqual(readdirSync(path).sort(), [".git", "replacement.txt"], "the replacement lost files");
  // The deletes went through the verified directory, wherever it was moved.
  assert.deepEqual(readdirSync(`${path}-original`), []);
  assert.equal(adminDirs(repo).length, 1);

  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.deepEqual(removals, []);
  assert.deepEqual(readdirSync(path).sort(), [".git", "replacement.txt"]);
  assert.match(leaseRows.get(ref.attemptId)?.attention ?? "", /occupied by a directory this check did not create/);
  renameSync(path, `${path}-kept`);
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("a pre-upgrade remnant that fills up after it was seen empty is kept, and the next pass asks a person", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-fills-up");
  let filled = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    const result = await runCommand(bin, args, options);
    if (args.includes("--git-common-dir") && !filled) {
      // Between this pass seeing the remnant empty and removing it, a file arrives.
      filled = true;
      writeFileSync(join(path, "arrived.txt"), "not this check's\n");
    }
    return result;
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  rmSync(join(path, ".git"));
  rmSync(join(path, "file.txt"));

  const released = await leases.releaseForAttempt(ref.attemptId);
  assert.ok(filled, "the file never arrived");
  assert.equal(released.outcome, "retry");
  assert.match(released.outcome === "retry" ? released.reason : "", /empty when this pass looked but not when it was removed/);
  assert.deepEqual(readdirSync(path), ["arrived.txt"], "a file was deleted from an unproven remnant");
  assert.equal(adminDirs(repo).length, 1, "the registration went while its path is unresolved");

  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.deepEqual(readdirSync(path), ["arrived.txt"]);
  assert.match(leaseRows.get(ref.attemptId)?.attention ?? "", /none of its files is one Git checked out for this attempt/);
  rmSync(path, { recursive: true, force: true });
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("what a pre-upgrade remnant is said to hold is checked again on every pass", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-evidence-current");
  let listings = 0;
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.includes("ls-files")) listings++;
    return runCommand(bin, args, options);
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  rmSync(join(path, ".git"));

  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.match(leaseRows.get(ref.attemptId)?.attention ?? "", /it holds files Git checked out for this attempt/);
  // The checked-out file goes and an unrelated one arrives; directory and index are unchanged.
  rmSync(join(path, "file.txt"));
  writeFileSync(join(path, "notes.txt"), "unrelated\n");

  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.match(leaseRows.get(ref.attemptId)?.attention ?? "", /none of its files is one Git checked out for this attempt/);
  assert.equal(listings, 1, "the index was listed again rather than reused");
  rmSync(path, { recursive: true, force: true });
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("a pre-upgrade remnant a person was asked about is not handed to git when a valid .git appears in it", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-sticky");
  const removals: string[] = [];
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    return runCommand(bin, args, options);
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  rmSync(join(path, ".git"));
  writeFileSync(join(path, "notes.txt"), "kept\n");

  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  const asked = leaseRows.get(ref.attemptId)?.attention;
  assert.match(asked ?? "", /cannot be proven to be this check's tree/);

  // A `.git` naming the surviving registration appears in it before the next pass.
  const [admin] = adminDirs(repo);
  writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
  for (let pass = 0; pass < 2; pass++) {
    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  }
  assert.deepEqual(removals, [], "git was handed a remnant whose ownership was never established");
  assert.deepEqual(readdirSync(path).sort(), [".git", "file.txt", "notes.txt"]);
  assert.equal(adminDirs(repo).length, 1);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.equal(leaseRows.get(ref.attemptId)?.attention, asked, "the request to a person changed or cleared");

  renameSync(path, `${path}-kept`);
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.deepEqual(readdirSync(`${path}-kept`).sort(), [".git", "file.txt", "notes.txt"]);
  assert.deepEqual(adminDirs(repo), []);
});

test("an intact tree is handed back despite an unrelated malformed registration in its repository", async () => {
  const { repo, head } = mkRepo("git-provider-intact-unrelated-broken");
  const broken = join(repo, ".git", "worktrees", "unrelated-broken");
  mkdirSync(join(broken, "gitdir"), { recursive: true });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  const [own] = adminDirs(repo).filter((name) => name !== "unrelated-broken");

  assert.deepEqual(await leases.releaseForAttempt(ref.attemptId), { outcome: "returned" });
  assert.equal(existsSync(path), false);
  assert.ok(!adminDirs(repo).includes(own!), "the tree's own registration was left behind");
  assert.ok(existsSync(join(broken, "gitdir")), "the unrelated registration was touched");
});

test("an intact tree whose registration does not name it back is refused and kept", async () => {
  const { repo, path, ref } = await providerTree("git-provider-intact-no-backlink");
  const [admin] = adminDirs(repo);
  writeFileSync(join(repo, ".git", "worktrees", admin!, "gitdir"), `${join(home, "somewhere-else")}/.git\n`);

  const refused = await new GitCheckTreeProvider().handBack(ref);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /does not name it back - refusing to remove it/);
  assert.ok(existsSync(join(path, "file.txt")));
  assert.ok(existsSync(join(path, ".git")));
  assert.deepEqual(adminDirs(repo), [admin]);
});

test("an asked-about pre-upgrade remnant seen empty, then given a valid .git and files, is never handed to git", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-asked-refilled");
  const removals: string[] = [];
  let refill = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    const result = await runCommand(bin, args, options);
    if (refill && args.includes("--git-common-dir")) {
      // After this pass saw the directory empty, and before it decides how to remove it,
      // someone puts a `.git` naming the registration and files back into it.
      refill = false;
      const [admin] = adminDirs(repo);
      writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
      writeFileSync(join(path, "arrived.txt"), "not this check's\n");
    }
    return result;
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  rmSync(join(path, ".git"));
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.ok(leaseRows.get(ref.attemptId)?.attention, "the first pass did not ask a person");

  // The person empties it but leaves the directory, and the refill lands mid-pass.
  rmSync(join(path, "file.txt"));
  assert.deepEqual(readdirSync(path), []);
  refill = true;
  for (let pass = 0; pass < 2; pass++) {
    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  }
  assert.deepEqual(removals, [], "git was handed a remnant a person was asked about");
  assert.deepEqual(readdirSync(path).sort(), [".git", "arrived.txt"], "a file was deleted from an unproven remnant");
  assert.equal(adminDirs(repo).length, 1);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.ok(leaseRows.get(ref.attemptId)?.attention, "the request to a person lapsed");

  rmSync(path, { recursive: true, force: true });
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.deepEqual(adminDirs(repo), []);
});

for (const interrupted of ["after its .git is gone", "after the whole tree is gone"] as const) {
  test(`an intact-tree cleanup interrupted ${interrupted} finishes despite an unrelated malformed registration`, async () => {
    const { repo, head } = mkRepo(`git-provider-intact-interrupted-${interrupted.split(" ")[2]}`);
    const broken = join(repo, ".git", "worktrees", "unrelated-broken");
    mkdirSync(join(broken, "gitdir"), { recursive: true });
    let fail = true;
    const git = new GitCheckTreeProvider({ removeEntry: async (directory, name) => {
      if (fail && interrupted === "after its .git is gone" && name !== ".git") {
        // The tree's pointer is already gone when the pass stops.
        await removeEntryAnchored(directory, ".git");
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      if (fail && interrupted === "after the whole tree is gone" && name === "HEAD") {
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      await removeEntryAnchored(directory, name);
    } });
    const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
    const ref = attemptRef();
    const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
    const own = leaseRows.get(ref.attemptId)?.treeRegistration;
    assert.ok(own && adminDirs(repo).includes(own), "the tree's registration was not recorded");

    assert.equal((await leases.releaseForAttempt(ref.attemptId)).outcome, "retry");
    assert.equal(existsSync(join(path, ".git")), false, "the interruption should come after the pointer went");
    assert.equal(existsSync(path), interrupted === "after its .git is gone");

    fail = false;
    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned", "the unrelated entry held up the retry");
    assert.equal(existsSync(path), false);
    assert.ok(!adminDirs(repo).includes(own!), "the tree's own registration was left behind");
    assert.ok(existsSync(join(broken, "gitdir")), "the unrelated registration was touched");
  });
}

test("an asked-about pre-upgrade lease keeps its protection through other refusals until it settles", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-protection-lasts");
  const removals: string[] = [];
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    return runCommand(bin, args, options);
  } });
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  rmSync(join(path, ".git"));
  await pass();
  const asked = leaseRows.get(ref.attemptId)?.attention;
  assert.ok(asked, "the first pass did not ask a person");

  // Between passes the path is briefly something else: a regular file, then a symlink to a
  // directory with no `.git`. Neither may cost the lease its request.
  renameSync(path, `${path}-moved`);
  writeFileSync(path, "a file\n");
  await pass();
  assert.ok(leaseRows.get(ref.attemptId)?.attention, "a non-directory pass cleared the request");
  rmSync(path);
  const elsewhere = join(home, "git-provider-legacy-protection-elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  symlinkSync(elsewhere, path);
  await pass();
  assert.ok(leaseRows.get(ref.attemptId)?.attention, "a symlink pass cleared the request");

  // Then a directory with a `.git` naming the surviving registration, and files, stands there.
  rmSync(path);
  mkdirSync(path);
  const [admin] = adminDirs(repo);
  writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
  writeFileSync(join(path, "theirs.txt"), "someone else's\n");
  await pass();
  assert.deepEqual(removals, [], "git was handed a directory nobody proved was the check's");
  assert.deepEqual(readdirSync(path).sort(), [".git", "theirs.txt"]);
  assert.equal(adminDirs(repo).length, 1);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.ok(leaseRows.get(ref.attemptId)?.attention, "the request lapsed before the lease settled");

  rmSync(path, { recursive: true, force: true });
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

for (const when of ["before the registration is looked up", "after its final read"] as const) {
  test(`a registration swapped ${when} for a copy that still names the tree is left whole across a restart`, async () => {
    const { repo, head } = mkRepo(`git-provider-registration-copy-${when.split(" ")[0]}`);
    let registration = "";
    let swapped = false;
    const swap = () => {
      if (swapped) return;
      swapped = true;
      // Another process copies the registration - same gitdir backlink - and puts the copy in
      // its place.
      cpSync(registration, `${registration}-copy`, { recursive: true });
      renameSync(registration, `${registration}-original`);
      renameSync(`${registration}-copy`, registration);
      writeFileSync(join(registration, "theirs"), "someone else's\n");
    };
    const git = new GitCheckTreeProvider({
      execute: async (bin, args, options) => {
        const result = await runCommand(bin, args, options);
        if (when === "before the registration is looked up" && args.includes("--git-common-dir")) swap();
        return result;
      },
      removeEntry: async (directory, name) => {
        if (when === "after its final read" && name === "HEAD") swap();
        await removeEntryAnchored(directory, name);
      },
    });
    const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
    const ref = attemptRef();
    const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
    registration = join(repo, ".git", "worktrees", leaseRows.get(ref.attemptId)!.treeRegistration!);
    assert.match(leaseRows.get(ref.attemptId)?.treeRegistrationIdentity ?? "", /^\d+:\d+:\d+$/);
    interruptRemoval(path);

    assert.equal((await leases.releaseForAttempt(ref.attemptId)).outcome, "retry");
    assert.ok(swapped, "the swap never happened");
    for (let pass = 0; pass < 2; pass++) {
      await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
        .reclaimLeaked();
    }
    assert.ok(existsSync(join(registration, "theirs")), "a later pass emptied the replacement registration");
    assert.ok(existsSync(join(registration, "gitdir")), "a later pass emptied the replacement registration");
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
    assert.match(leaseRows.get(ref.attemptId)?.attention ?? "", /is not the one Git made for this check, so it was left intact/);

    const shown = leaseRows.get(ref.attemptId)?.attention ?? "";
    assert.ok(shown.includes(`Move it out of ${join(repo, ".git", "worktrees")}`), shown);

    // Exactly what the run tells the person to do - move the copy out, nothing more - and the
    // next pass deletes the check's tree, verified by its identity, and settles the lease.
    renameSync(registration, join(home, `${basename(registration)}-${when.split(" ")[0]}-kept`));
    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
      .reclaimLeaked();
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
    assert.equal(existsSync(path), false, "the check's tree was left behind");
    assert.ok(existsSync(join(home, `${basename(registration)}-${when.split(" ")[0]}-kept`, "theirs")));
    // The check's own registration, renamed within worktrees/ by the swap, was found by its
    // identity and removed too: nothing is left registering the check's path.
    assert.equal(existsSync(`${registration}-original`), false, "the renamed original registration was left behind");
    assert.deepEqual(adminDirs(repo), []);
    assert.ok(!worktreeList(repo).includes(path), "git still lists the check's path");
  });
}

test("a check tree whose registration git pruned is finished rather than forgotten", async () => {
  const { repo, head } = mkRepo("git-provider-pruned-registration");
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  leaseRows.setState(ref.attemptId, "returning", Date.now());
  // The issue's own route to this state: the removal was killed after `.git` went, and
  // `git worktree prune` then cleared the registration, leaving the rest of the tree behind.
  interruptRemoval(path);
  execFileSync("git", ["-C", repo, "worktree", "prune"]);
  assert.ok(!worktreeList(repo).includes(path), "git still lists the pruned tree");
  assert.deepEqual(adminDirs(repo), []);

  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.equal(existsSync(path), false, "the identity-verified leftover was forgotten on disk");
});

test("a pre-upgrade remnant that gains a .git during its first pass is kept on that pass and the next", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-git-appears");
  const removals: string[] = [];
  let appear = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    const result = await runCommand(bin, args, options);
    if (appear && args.includes("--git-common-dir")) {
      appear = false;
      const [admin] = adminDirs(repo);
      writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
    }
    return result;
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  rmSync(join(path, ".git"));
  assert.equal(leaseRows.get(ref.attemptId)?.attention, null);

  // First pass: no `.git` when it begins, one by the time it looks inside.
  appear = true;
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.ok(leaseRows.get(ref.attemptId)?.attention, "the first pass recorded no protection");
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.deepEqual(removals, [], "the next pass handed the remnant to git");
  assert.deepEqual(readdirSync(path).sort(), [".git", "file.txt"]);
  assert.equal(adminDirs(repo).length, 1);

  rmSync(path, { recursive: true, force: true });
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("a pre-upgrade lease's scanned registration swapped for a copy is left whole on every later pass", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-scan-swap");
  let swap = false;
  let registration = "";
  const displaced = join(home, "git-provider-legacy-scan-swap-original");
  const git = new GitCheckTreeProvider({ beforeRegistrationRemoval: () => {
    if (!swap) return;
    swap = false;
    // After the scan matched it, another process copies it - same backlink - into its place,
    // and moves the original right out of Git's worktrees directory.
    cpSync(registration, `${registration}-copy`, { recursive: true });
    renameSync(registration, displaced);
    renameSync(`${registration}-copy`, registration);
    writeFileSync(join(registration, "theirs"), "someone else's\n");
  } });
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  // Genuinely pre-upgrade: nothing about the tree or its registration was recorded.
  db.prepare(`UPDATE workflow_check_leases
                 SET tree_identity = NULL, tree_registration = NULL, tree_registration_identity = NULL,
                     cleanup_state = 'returning'
               WHERE attempt_id = ?`).run(ref.attemptId);
  registration = join(repo, ".git", "worktrees", adminDirs(repo)[0]!);
  // The killed removal took the whole tree; only the registration is left to remove.
  rmSync(path, { recursive: true, force: true });

  swap = true;
  await pass();
  // What the scan found is recorded before anything is removed.
  assert.equal(leaseRows.get(ref.attemptId)?.treeRegistration, basename(registration));
  assert.match(leaseRows.get(ref.attemptId)?.treeRegistrationIdentity ?? "", /^\d+:\d+:\d+$/);
  assert.ok(existsSync(join(registration, "theirs")), "the copy was emptied");

  // The copy stays where it is, the only registration naming the path. Restarted daemons do
  // not take it for the check's.
  for (let retry = 0; retry < 2; retry++) await pass();
  assert.ok(existsSync(join(registration, "theirs")), "a later pass emptied the copy");
  assert.ok(existsSync(join(registration, "gitdir")), "a later pass emptied the copy");
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.match(leaseRows.get(ref.attemptId)?.attention ?? "", /is not the one Git made for this check, so it was left intact/);

  // Moved out by a person, as the run asks, the lease settles.
  renameSync(registration, join(home, "git-provider-legacy-scan-swap-kept"));
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.ok(existsSync(join(home, "git-provider-legacy-scan-swap-kept", "theirs")));
});

test("a pre-upgrade remnant whose first pass fails to read its repository as a .git appears is kept from git", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-read-fails");
  const removals: string[] = [];
  let sabotage = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    if (sabotage && args.includes("--git-common-dir")) {
      sabotage = false;
      // In the same pass: a `.git` naming the registration appears, and the repository read fails.
      const [admin] = adminDirs(repo);
      writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
      return stubRun({ code: 128, stdout: "", stderr: "fatal: unable to read repository" });
    }
    return runCommand(bin, args, options);
  } });
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  rmSync(join(path, ".git"));

  sabotage = true;
  await pass();
  assert.match(leaseRows.get(ref.attemptId)?.attention ?? "", /this pass could not finish checking it \(its repository could not be read/);
  await pass();
  assert.deepEqual(removals, [], "the next pass handed the remnant to git");
  assert.deepEqual(readdirSync(path).sort(), [".git", "file.txt"]);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");

  rmSync(path, { recursive: true, force: true });
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("a recorded registration emptied down to its name by an interrupted pass is finished after a restart", async () => {
  const { repo, head } = mkRepo("git-provider-registration-gitdir-gone");
  let stop = true;
  const git = new GitCheckTreeProvider({ removeEntry: async (directory, name) => {
    await removeEntryAnchored(directory, name);
    // The pass stops right after the registration's last entry, `gitdir`, went.
    if (stop && name === "gitdir") throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  const own = leaseRows.get(ref.attemptId)!.treeRegistration!;
  assert.equal((await leases.releaseForAttempt(ref.attemptId)).outcome, "retry");
  assert.equal(existsSync(path), false, "the tree should already be gone");
  assert.deepEqual(readdirSync(join(repo, ".git", "worktrees", own)), [], "the registration should be empty");
  assert.ok(!worktreeList(repo).includes(path), "git should no longer list the tree");

  stop = false;
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.ok(!adminDirs(repo).includes(own), "the empty registration was left behind");
});

test("a pre-upgrade remnant's protection survives a daemon that stops while its pass waits on git", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-stops-mid-pass");
  const removals: string[] = [];
  let stopMidPass = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    if (stopMidPass && args.includes("--git-common-dir")) {
      stopMidPass = false;
      // While the pass waits on the repository read, a `.git` naming the registration appears -
      // and the daemon stops, so the pass never reaches its own outcome.
      const [admin] = adminDirs(repo);
      writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
      throw new Error("daemon stopped");
    }
    return runCommand(bin, args, options);
  } });
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  rmSync(join(path, ".git"));

  stopMidPass = true;
  const logged = console.error;
  console.error = () => {};
  try {
    await pass();
  } finally {
    console.error = logged;
  }
  // The guard is on the lease before the pass waits on git; nobody is asked anything yet.
  assert.equal(leaseRows.get(ref.attemptId)?.guarded, true, "the guard was not recorded before waiting on git");

  // The restarted daemon finds the request already there.
  await pass();
  assert.deepEqual(removals, [], "the restarted daemon handed the remnant to git");
  assert.deepEqual(readdirSync(path).sort(), [".git", "file.txt"]);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.ok(leaseRows.get(ref.attemptId)?.attention);

  rmSync(path, { recursive: true, force: true });
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("an empty pre-upgrade remnant that fills while its read fails is protected across a restart", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-empty-fills");
  const removals: string[] = [];
  let fill = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    if (fill && args.includes("--git-common-dir")) {
      fill = false;
      // While the read is pending: a valid `.git` and a file arrive, and the read fails.
      const [admin] = adminDirs(repo);
      writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
      writeFileSync(join(path, "arrived.txt"), "not this check's\n");
      return stubRun({ code: 128, stdout: "", stderr: "fatal: unable to read repository" });
    }
    return runCommand(bin, args, options);
  } });
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  // Empty, with no `.git`, and its registration still there.
  rmSync(join(path, ".git"));
  rmSync(join(path, "file.txt"));
  assert.deepEqual(readdirSync(path), []);

  fill = true;
  await pass();
  assert.ok(leaseRows.get(ref.attemptId)?.attention, "the pass recorded no protection before waiting on git");
  // A restarted daemon: the `.git` is there now, and so is the request.
  await pass();
  assert.deepEqual(removals, [], "the remnant that filled was handed to git");
  assert.deepEqual(readdirSync(path).sort(), [".git", "arrived.txt"]);
  assert.equal(adminDirs(repo).length, 1);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");

  rmSync(path, { recursive: true, force: true });
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.equal(leaseRows.get(ref.attemptId)?.attention, null, "a settled lease still asks a person");
});

test("a replaced registration beside an unverified remnant gives both steps, and following them settles the lease", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-replaced-and-remnant");
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }).reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  db.prepare(`UPDATE workflow_check_leases
                 SET tree_identity = NULL, tree_registration = NULL, tree_registration_identity = NULL,
                     cleanup_state = 'returning'
               WHERE attempt_id = ?`).run(ref.attemptId);
  rmSync(join(path, ".git"));
  // The first pass keeps the unverified remnant, and records the registration it found.
  await pass();
  const registration = join(repo, ".git", "worktrees", leaseRows.get(ref.attemptId)!.treeRegistration!);
  assert.ok(existsSync(registration));

  // A copy with the same backlink replaces the registration; the original leaves worktrees/.
  cpSync(registration, `${registration}-copy`, { recursive: true });
  renameSync(registration, join(home, "git-provider-legacy-replaced-original"));
  renameSync(`${registration}-copy`, registration);
  await pass();
  const both = leaseRows.get(ref.attemptId)?.attention ?? "";
  assert.ok(both.includes(`Move it out of ${join(realpathSync(repo), ".git", "worktrees")}`) || both.includes(`Move it out of ${join(repo, ".git", "worktrees")}`), both);
  assert.ok(both.includes(`delete ${path}; otherwise move it out of ${path}`), both);

  // Step one: the copy goes. The request now names only what is left.
  renameSync(registration, join(home, "git-provider-legacy-replaced-copy-kept"));
  await pass();
  const left = leaseRows.get(ref.attemptId)?.attention ?? "";
  assert.match(left, /no Git worktree registration names it any more/);
  assert.ok(left.includes(`delete ${path}; otherwise move it out of ${path}`), left);
  assert.doesNotMatch(left, /is not the one Git made/);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.ok(existsSync(join(path, "file.txt")), "the unverified remnant lost files");

  // Step two: the remnant goes. The lease settles.
  rmSync(path, { recursive: true, force: true });
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("a registration whose check worktree directory is gone altogether is still finished", async () => {
  const { repo, head } = mkRepo("git-provider-check-root-gone");
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  leaseRows.setState(ref.attemptId, "returning", Date.now());
  // The whole check worktree directory goes, the tree with it; git's registration stays.
  rmSync(CHECK_WORKTREES_DIR, { recursive: true, force: true });
  assert.ok(worktreeList(repo).includes(path), "git should still register the tree");
  try {
    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }).reclaimLeaked();
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
    assert.deepEqual(adminDirs(repo), [], "the registration was left behind");
    assert.ok(!worktreeList(repo).includes(path));
  } finally {
    mkdirSync(CHECK_WORKTREES_DIR, { recursive: true });
  }
});

test("a registration renamed within worktrees/ after its final lookup is still found and removed", async () => {
  const { repo, head } = mkRepo("git-provider-registration-renamed-late");
  let registration = "";
  let renamed = false;
  const git = new GitCheckTreeProvider({ beforeRegistrationRemoval: () => {
    if (renamed) return;
    renamed = true;
    // After the lookup checked it, it moves to another name - and nothing takes the old one.
    renameSync(registration, `${registration}-moved`);
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  registration = join(repo, ".git", "worktrees", leaseRows.get(ref.attemptId)!.treeRegistration!);
  interruptRemoval(path);

  assert.deepEqual(await leases.releaseForAttempt(ref.attemptId), { outcome: "returned" });
  assert.ok(renamed, "the rename never happened");
  assert.equal(existsSync(`${registration}-moved`), false, "the renamed registration was left behind");
  assert.deepEqual(adminDirs(repo), []);
  assert.ok(!worktreeList(repo).includes(path), "git still lists the check's path");
});

for (const remnant of ["the checkout's files", "nothing"] as const) {
  test(`a pre-upgrade remnant holding ${remnant} whose registration was pruned before any retry is not abandoned`, async () => {
    const { repo, head } = mkRepo(`git-provider-legacy-pruned-${remnant === "nothing" ? "empty" : "files"}`);
    const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
    const ref = attemptRef();
    const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
    db.prepare(`UPDATE workflow_check_leases
                   SET tree_identity = NULL, tree_registration = NULL, tree_registration_identity = NULL,
                       cleanup_state = 'returning'
                 WHERE attempt_id = ?`).run(ref.attemptId);
    rmSync(join(path, ".git"));
    if (remnant === "nothing") rmSync(join(path, "file.txt"));
    execFileSync("git", ["-C", repo, "worktree", "prune"]);
    assert.ok(!worktreeList(repo).includes(path), "git still lists the remnant");
    assert.equal(leaseRows.get(ref.attemptId)?.attention, null);

    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }).reclaimLeaked();
    if (remnant === "nothing") {
      // Empty, it is removed only while empty, and the lease settles.
      assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
      assert.equal(existsSync(path), false);
      return;
    }
    const row = leaseRows.get(ref.attemptId)!;
    assert.equal(row.cleanupState, "returning", "the run resumed while the remnant was abandoned");
    assert.ok(existsSync(join(path, "file.txt")), "the unverified remnant lost files");
    assert.match(row.attention ?? "", /no Git worktree registration names it any more/);
    assert.ok(row.attention?.includes(`delete ${path}; otherwise move it out of ${path}`), row.attention ?? "");

    renameSync(path, `${path}-kept`);
    await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }).reclaimLeaked();
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
    assert.ok(existsSync(join(`${path}-kept`, "file.txt")));
  });
}

test("a registration moved away while it is emptied, its name taken by an empty directory, is not taken as removed", async () => {
  const { repo, head } = mkRepo("git-provider-registration-moved-while-emptied");
  let registration = "";
  let moved = false;
  const git = new GitCheckTreeProvider({ removeEntry: async (directory, name) => {
    if (!moved && name === "HEAD") {
      // Mid-emptying, the registration moves within worktrees/ and an empty directory takes
      // its old name.
      moved = true;
      renameSync(registration, `${registration}-moved`);
      mkdirSync(registration);
    }
    await removeEntryAnchored(directory, name);
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  registration = join(repo, ".git", "worktrees", leaseRows.get(ref.attemptId)!.treeRegistration!);
  interruptRemoval(path);

  const first = await leases.releaseForAttempt(ref.attemptId);
  assert.ok(moved, "the move never happened");
  assert.equal(first.outcome, "retry", "the lease settled while the verified registration survived");
  assert.ok(existsSync(`${registration}-moved`), "the verified registration should still be there");

  // The next pass finds it by its identity and finishes it.
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.equal(existsSync(`${registration}-moved`), false, "the verified registration was left behind");
  assert.deepEqual(adminDirs(repo), []);
});

test("a pre-upgrade remnant that gains a .git while ownership reads git's worktree list is kept from git", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-pointer-during-list");
  const removals: string[] = [];
  let arrive = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    const result = await runCommand(bin, args, options);
    if (arrive && args.slice(2, 4).join(" ") === "worktree list") {
      // The very first git read of the pass: while it is pending, a valid pointer appears.
      arrive = false;
      const [admin] = adminDirs(repo);
      writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
    }
    return result;
  } });
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  rmSync(join(path, ".git"));
  assert.equal(leaseRows.get(ref.attemptId)?.attention, null);

  arrive = true;
  await pass();
  await pass();
  assert.deepEqual(removals, [], "git was handed the remnant");
  assert.deepEqual(readdirSync(path).sort(), [".git", "file.txt"]);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.ok(leaseRows.get(ref.attemptId)?.attention, "no request for a person was recorded");

  rmSync(path, { recursive: true, force: true });
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("an already-emptied registration moved away just before its removal is not taken as removed", async () => {
  const { repo, head } = mkRepo("git-provider-empty-registration-moved");
  let stopAfterGitdir = true;
  let swapBeforeRemoval = false;
  let registration = "";
  const git = new GitCheckTreeProvider({
    removeEntry: async (directory, name) => {
      await removeEntryAnchored(directory, name);
      if (stopAfterGitdir && name === "gitdir") throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    },
    beforeRegistrationRemoval: () => {
      if (!swapBeforeRemoval) return;
      swapBeforeRemoval = false;
      // The emptied registration moves within worktrees/ and an empty directory takes its name.
      renameSync(registration, `${registration}-moved`);
      mkdirSync(registration);
    },
  });
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  registration = join(repo, ".git", "worktrees", leaseRows.get(ref.attemptId)!.treeRegistration!);
  // First pass: the tree goes, then the registration down to its name.
  assert.equal((await leases.releaseForAttempt(ref.attemptId)).outcome, "retry");
  stopAfterGitdir = false;
  assert.equal(existsSync(path), false);
  assert.deepEqual(readdirSync(registration), []);

  // Second pass: the already-empty registration is swapped out just before its removal.
  swapBeforeRemoval = true;
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning", "the lease settled while the verified registration survived");
  assert.ok(existsSync(`${registration}-moved`));

  // Third pass: found by its identity, finished.
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.equal(existsSync(`${registration}-moved`), false, "the verified registration was left behind");
  assert.deepEqual(adminDirs(repo), []);
});

test("a directory that appears at a pre-upgrade path git's listing found empty is never handed to git", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-absent-then-filled");
  const removals: string[] = [];
  let appear = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    const result = await runCommand(bin, args, options);
    if (appear && args.slice(2, 4).join(" ") === "worktree list") {
      // While the very first git read is pending, a directory with files and a valid pointer
      // to the surviving registration appears where nothing stood.
      appear = false;
      mkdirSync(path);
      const [admin] = adminDirs(repo);
      writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
      writeFileSync(join(path, "theirs.txt"), "someone else's\n");
    }
    return result;
  } });
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  // The pre-upgrade tree is gone; its registration still names the path.
  rmSync(path, { recursive: true, force: true });

  appear = true;
  await pass();
  await pass();
  assert.deepEqual(removals, [], "git was handed a directory that appeared at an empty path");
  assert.deepEqual(readdirSync(path).sort(), [".git", "theirs.txt"]);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.ok(leaseRows.get(ref.attemptId)?.attention, "no request for a person was recorded");

  // Once it is moved out, the path is empty again and the registration is finished.
  renameSync(path, `${path}-kept`);
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.deepEqual(adminDirs(repo), []);
  assert.deepEqual(readdirSync(`${path}-kept`).sort(), [".git", "theirs.txt"]);
});

test("a locked pre-upgrade registration names the unlock step, and following each step settles the lease", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-locked-steps");
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }).reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  db.prepare(`UPDATE workflow_check_leases
                 SET tree_identity = NULL, tree_registration = NULL, tree_registration_identity = NULL,
                     cleanup_state = 'returning'
               WHERE attempt_id = ?`).run(ref.attemptId);
  execFileSync("git", ["-C", repo, "worktree", "lock", path]);
  rmSync(join(path, ".git"));

  await pass();
  const both = leaseRows.get(ref.attemptId)?.attention ?? "";
  assert.match(both, /is locked, so it was left in place\. .* unlocked with this command:\ngit -C '.*' worktree unlock '.*'$/, both);
  assert.ok(both.includes(`delete ${path}; otherwise move it out of ${path}`), both);
  assert.ok(existsSync(join(path, "file.txt")));

  // Step one: the remnant goes. The request now names only the lock.
  rmSync(path, { recursive: true, force: true });
  await pass();
  const lockOnly = leaseRows.get(ref.attemptId)?.attention ?? "";
  assert.match(lockOnly, /is locked, so it was left in place/, lockOnly);
  assert.doesNotMatch(lockOnly, /delete .*; otherwise move it out/, lockOnly);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.equal(adminDirs(repo).length, 1, "a locked registration was removed");

  // Step two, exactly as written: the request's last line, pasted into a shell as it reads.
  const command = lockOnly.split("\n").at(-1) ?? "";
  assert.match(command, /^git -C '.*' worktree unlock '.*'$/, lockOnly);
  execFileSync("/bin/sh", ["-c", command]);
  assert.equal(existsSync(join(repo, ".git", "worktrees", adminDirs(repo)[0]!, "locked")), false, "the pasted command left it locked");
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.deepEqual(adminDirs(repo), []);
});

test("a lease does not settle while git still lists its path through a registration the check did not make", async () => {
  const { repo, head } = mkRepo("git-provider-impostor-registration");
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }).reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  leaseRows.setState(ref.attemptId, "returning", Date.now());
  interruptRemoval(path);
  // The check's own registration goes; a copy under another name still names the path.
  const registration = join(repo, ".git", "worktrees", leaseRows.get(ref.attemptId)!.treeRegistration!);
  const impostor = join(repo, ".git", "worktrees", "impostor");
  cpSync(registration, impostor, { recursive: true });
  rmSync(registration, { recursive: true, force: true });
  assert.ok(worktreeList(repo).includes(path), "git should list the path through the impostor");

  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning", "the lease settled while git still lists the path");
  assert.equal(existsSync(path), false, "the verified tree itself should be gone");
  assert.ok(existsSync(join(impostor, "gitdir")), "the impostor registration was touched");
  assert.match(leaseRows.get(ref.attemptId)?.attention ?? "", /Git still lists .* through a worktree registration this check did not make/);

  renameSync(impostor, join(home, "git-provider-impostor-kept"));
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.ok(!worktreeList(repo).includes(path));
});

test("an unrelated registration directory that cannot be opened does not hold up a hand-back", { skip: process.getuid?.() === 0 }, async () => {
  const { repo, head } = mkRepo("git-provider-unrelated-unopenable");
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  const own = leaseRows.get(ref.attemptId)!.treeRegistration!;
  // Listed and stat-able through its parent, but not openable by this user.
  const sealed = join(repo, ".git", "worktrees", "unrelated-sealed");
  mkdirSync(sealed);
  chmodSync(sealed, 0o000);
  try {
    assert.deepEqual(await leases.releaseForAttempt(ref.attemptId), { outcome: "returned" });
    assert.equal(existsSync(path), false);
    assert.ok(!adminDirs(repo).includes(own), "the check's registration was left behind");
    assert.ok(adminDirs(repo).includes("unrelated-sealed"), "the unrelated entry was touched");
  } finally {
    chmodSync(sealed, 0o755);
  }
});

test("a pre-upgrade intact tree replaced while ownership reads git's worktree list is never handed to git", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-intact-swapped");
  const removals: string[] = [];
  let swap = false;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    const result = await runCommand(bin, args, options);
    if (swap && args.slice(2, 4).join(" ") === "worktree list") {
      // While the read is pending, the intact tree moves away and another directory with files
      // and a pointer to the surviving registration takes its place.
      swap = false;
      const [admin] = adminDirs(repo);
      renameSync(path, `${path}-original`);
      mkdirSync(path);
      writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
      writeFileSync(join(path, "theirs.txt"), "someone else's\n");
    }
    return result;
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  assert.ok(existsSync(join(path, ".git")), "the pre-upgrade tree should be intact");

  swap = true;
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.deepEqual(removals, [], "git was handed the replacement");
  assert.deepEqual(readdirSync(path).sort(), [".git", "theirs.txt"]);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.match(leaseRows.get(ref.attemptId)?.attention ?? "", /it was replaced while this pass checked it/);
  // A person clears the path; the next pass finishes the registration and settles.
  rmSync(path, { recursive: true, force: true });
  rmSync(`${path}-original`, { recursive: true, force: true });
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("the unlock command a person is shown works when pasted, even with a quote in a path", async () => {
  const { repo, path, ref } = await providerTree("git-provider-o'quoted-lock");
  execFileSync("git", ["-C", repo, "worktree", "lock", path]);
  interruptRemoval(path);

  const refused = await new GitCheckTreeProvider().handBack(ref);
  // Everything after "running: " to the end of the message is the command, with nothing after it.
  const command = /unlocked with this command:\n(git -C .*)$/.exec(refused.stderr)?.[1];
  assert.ok(command, refused.stderr);
  // Pasted into a shell exactly as shown.
  execFileSync("/bin/sh", ["-c", command]);
  assert.equal((await new GitCheckTreeProvider().handBack(ref)).code, 0, "the shown command did not unlock it");
  assert.equal(existsSync(path), false);
  assert.deepEqual(adminDirs(repo), []);
});

test("a directory recreated with a reused inode number is not the directory that was recorded", () => {
  // Filesystems hand freed inode numbers out again, so a check directory deleted and recreated
  // can come back with the very same device and inode. Its birth time cannot match.
  const recorded = { dev: 16777234n, ino: 629758241n, birthtimeNs: 1796306404119112661n };
  const recreated = { ...recorded, birthtimeNs: recorded.birthtimeNs + 1n };
  assert.notEqual(directoryIdentity(recreated), directoryIdentity(recorded));
  assert.equal(directoryIdentity({ ...recorded }), directoryIdentity(recorded));
  // And a real directory's recorded identity carries its birth time.
  const dir = join(home, "identity-birth-time");
  mkdirSync(dir);
  const stat = lstatSync(dir, { bigint: true });
  assert.equal(directoryIdentity(stat), `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`);
});

test("an absent pre-upgrade path is guarded without asking anyone, even when git cannot be read", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-absent-unreadable");
  const removals: string[] = [];
  let unreadable = true;
  let path = "";
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    if (unreadable && args.slice(2, 4).join(" ") === "worktree list") {
      return stubRun({ code: 128, stdout: "", stderr: "fatal: unable to read repository" });
    }
    return runCommand(bin, args, options);
  } });
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  rmSync(path, { recursive: true, force: true });

  await pass();
  await pass();
  // Nothing for a person to do at an empty path, so nothing is shown - but git is barred.
  assert.equal(leaseRows.get(ref.attemptId)?.attention, null, "an empty path asked a person to act");
  assert.equal(leaseRows.get(ref.attemptId)?.guarded, true);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");

  // Git can be read again, and a directory with a valid pointer has appeared at the path.
  unreadable = false;
  mkdirSync(path);
  const [admin] = adminDirs(repo);
  writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(repo), ".git", "worktrees", admin!)}\n`);
  writeFileSync(join(path, "theirs.txt"), "someone else's\n");
  await pass();
  assert.deepEqual(removals, [], "git was handed a directory that appeared at a guarded path");
  assert.deepEqual(readdirSync(path).sort(), [".git", "theirs.txt"]);
  assert.ok(leaseRows.get(ref.attemptId)?.attention, "now there is something to act on, and nobody was asked");

  rmSync(path, { recursive: true, force: true });
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("a locked intact pre-upgrade tree is not handed to git, and the copied unlock command lets it settle", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-intact-locked");
  const removals: string[] = [];
  const git = new GitCheckTreeProvider({ execute: async (bin, args, options) => {
    if (args.slice(2, 4).join(" ") === "worktree remove") removals.push(args.at(-1)!);
    return runCommand(bin, args, options);
  } });
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) })
    .reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  execFileSync("git", ["-C", repo, "worktree", "lock", path]);

  await pass();
  assert.deepEqual(removals, [], "a locked tree was handed to git, which refuses it on every pass");
  const shown = leaseRows.get(ref.attemptId)?.attention ?? "";
  const command = /unlocked with this command:\n(git -C .*)$/.exec(shown)?.[1];
  assert.ok(command, shown);
  assert.ok(existsSync(join(path, "file.txt")));

  execFileSync("/bin/sh", ["-c", command]);
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.equal(existsSync(path), false);
});

test("once its remnant is moved, a doubly-registered pre-upgrade path names the registrations, not the old step", async () => {
  const { repo, head } = mkRepo("git-provider-legacy-two-registrations-moved");
  const pass = () => new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }).reclaimLeaked();
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  asPreUpgradeRow(ref.attemptId);
  const [admin] = adminDirs(repo);
  cpSync(join(repo, ".git", "worktrees", admin!), join(repo, ".git", "worktrees", `${admin}-dup`), { recursive: true });
  rmSync(join(path, ".git"));

  await pass();
  const first = leaseRows.get(ref.attemptId)?.attention ?? "";
  assert.ok(first.includes(`delete ${path}; otherwise move it out of ${path}`), first);

  // The person moves the remnant; both registrations still name the path.
  renameSync(path, `${path}-kept`);
  await pass();
  const now = leaseRows.get(ref.attemptId)?.attention ?? "";
  // Sorted, so the request reads the same whatever order the filesystem lists them in.
  assert.ok(
    now.includes(`: ${join(repo, ".git", "worktrees", admin!)}, ${join(repo, ".git", "worktrees", `${admin}-dup`)}. None was removed.`),
    now,
  );
  assert.match(now, /^2 Git worktree registrations name .*\. Move the ones this check did not make out of /);
  assert.doesNotMatch(now, /delete .*; otherwise move it out of/, "the request repeats a step already taken");
  assert.deepEqual(adminDirs(repo), [admin, `${admin}-dup`]);

  rmSync(join(repo, ".git", "worktrees", `${admin}-dup`), { recursive: true, force: true });
  await pass();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("a registration locked while it is being removed keeps its gitdir and asks for an unlock", async () => {
  const { repo, head } = mkRepo("git-provider-locked-mid-removal");
  let registration = "";
  let locked = false;
  const git = new GitCheckTreeProvider({ removeEntry: async (directory, name) => {
    if (!locked && name === "HEAD") {
      // After the entries were listed, someone locks the registration.
      locked = true;
      writeFileSync(join(registration, "locked"), "being inspected\n");
    }
    await removeEntryAnchored(directory, name);
  } });
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) });
  const ref = attemptRef();
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  registration = join(repo, ".git", "worktrees", leaseRows.get(ref.attemptId)!.treeRegistration!);
  interruptRemoval(path);

  const released = await leases.releaseForAttempt(ref.attemptId);
  assert.ok(locked, "the lock never arrived");
  assert.equal(released.outcome, "retry");
  assert.match(released.outcome === "retry" ? released.reason : "", /is locked, so it was left in place\. .* unlocked with this command:\ngit -C /);
  assert.doesNotMatch(released.outcome === "retry" ? released.reason : "", /was replaced/);
  assert.ok(existsSync(join(registration, "gitdir")), "gitdir went while a lock stood beside it");
  assert.ok(existsSync(join(registration, "locked")));

  execFileSync("git", ["-C", repo, "worktree", "unlock", path]);
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: asMissionRow(git) }).reclaimLeaked();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.deepEqual(adminDirs(repo), []);
});

test("a registration replaced after its final read is left whole", async () => {
  const { repo, path, ref } = await providerTree("git-provider-repair-registration-replaced");
  const [admin] = adminDirs(repo);
  const registration = join(repo, ".git", "worktrees", admin!);
  let replaced = false;
  const provider = new GitCheckTreeProvider({ removeEntry: async (directory, name) => {
    if (name === "HEAD" && !replaced) {
      // After the registration was read and checked, another process swaps in its own.
      replaced = true;
      renameSync(registration, `${registration}-moved`);
      mkdirSync(registration);
      writeFileSync(join(registration, "gitdir"), "/somewhere/else/.git\n");
      writeFileSync(join(registration, "HEAD"), "someone else's\n");
    }
    await removeEntryAnchored(directory, name);
  } });
  interruptRemoval(path);

  const refused = await provider.handBack(ref);
  assert.ok(replaced, "the replacement never happened");
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /registration was replaced after it was validated, and the replacement was left whole/);
  assert.equal(existsSync(path), false, "the remnant itself should already be gone");
  assert.deepEqual(readdirSync(registration).sort(), ["HEAD", "gitdir"], "the replacement registration was emptied");
  assert.equal(readFileSync(join(registration, "HEAD"), "utf8"), "someone else's\n");
  assert.deepEqual(readdirSync(`${registration}-moved`), [], "the checked registration was not the one emptied");
});

test("an entry named like a set-aside remnant is never deleted", async () => {
  const { repo, path, ref } = await providerTree("git-provider-repair-foreign-removing");
  const lookalike = `${path}.removing`;
  mkdirSync(lookalike);
  writeFileSync(join(lookalike, "keep.txt"), "not this attempt's\n");
  interruptRemoval(path);

  assert.equal((await new GitCheckTreeProvider().handBack(ref)).code, 0);
  assert.equal(existsSync(path), false);
  assert.deepEqual(adminDirs(repo), []);
  assert.deepEqual(readdirSync(lookalike), ["keep.txt"], "the repair deleted an entry by its name");
});

test("a registration whose gitdir is not a regular file refuses the repair instead of trusting the other match", async () => {
  const { repo, path, ref } = await providerTree("git-provider-repair-unreadable-registration");
  const [admin] = adminDirs(repo);
  const duplicate = join(repo, ".git", "worktrees", `${admin}-dup`);
  cpSync(join(repo, ".git", "worktrees", admin!), duplicate, { recursive: true });
  // Not absent: present, and not a file that can be read.
  rmSync(join(duplicate, "gitdir"));
  mkdirSync(join(duplicate, "gitdir"));
  interruptRemoval(path);

  const refused = await new GitCheckTreeProvider().handBack(scannedRef(ref));
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /its Git worktree registrations could not be read: .*-dup\/gitdir: not a regular file/);
  assert.ok(existsSync(join(path, "src", "left.txt")), "the repair acted on an incomplete scan");
  assert.equal(existsSync(join(path, ".git")), false);
  assert.deepEqual(adminDirs(repo), [admin, `${admin}-dup`]);
});

test("a registration whose gitdir is a FIFO is refused promptly instead of blocking the daemon", { timeout: 10_000 }, async () => {
  const { repo, path, ref } = await providerTree("git-provider-repair-fifo-registration");
  const [admin] = adminDirs(repo);
  const duplicate = join(repo, ".git", "worktrees", `${admin}-dup`);
  cpSync(join(repo, ".git", "worktrees", admin!), duplicate, { recursive: true });
  rmSync(join(duplicate, "gitdir"));
  execFileSync("mkfifo", [join(duplicate, "gitdir")]);
  interruptRemoval(path);

  const started = Date.now();
  const refused = await new GitCheckTreeProvider().handBack(scannedRef(ref));
  assert.ok(Date.now() - started < 5_000, "the hand-back waited on a FIFO with no writer");
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /its Git worktree registrations could not be read: .*-dup\/gitdir: not a regular file/);
  assert.ok(existsSync(join(path, "src", "left.txt")));
  assert.equal(existsSync(join(path, ".git")), false);
  assert.deepEqual(adminDirs(repo), [admin, `${admin}-dup`]);
});

test("a registration directory that cannot be listed is reported, not read as no registration", async () => {
  const { repo, path, ref } = await providerTree("git-provider-repair-unlistable-registrations");
  const worktrees = join(repo, ".git", "worktrees");
  renameSync(worktrees, `${worktrees}.held`);
  writeFileSync(worktrees, "not a directory\n");
  interruptRemoval(path);

  const refused = await new GitCheckTreeProvider().handBack(scannedRef(ref));
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /its Git worktree registrations could not be read: .*worktrees: ENOTDIR/);
  assert.doesNotMatch(refused.stderr, /no Git worktree registration names it/);
  assert.ok(existsSync(join(path, "src", "left.txt")));

  // Once the registrations can be read again, the next retry finishes.
  rmSync(worktrees);
  renameSync(`${worktrees}.held`, worktrees);
  assert.equal((await new GitCheckTreeProvider().handBack(ref)).code, 0);
  assert.equal(existsSync(path), false);
  assert.deepEqual(adminDirs(repo), []);
});

test("a locked registration is refused and keeps its files", async () => {
  const { repo, path, ref } = await providerTree("git-provider-repair-locked");
  execFileSync("git", ["-C", repo, "worktree", "lock", path]);
  interruptRemoval(path);

  const refused = await new GitCheckTreeProvider().handBack(ref);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /is locked, so it was left in place\. .* unlocked with this command:\ngit -C '.*' worktree unlock '.*'$/);
  assert.ok(existsSync(join(path, "src", "left.txt")));
  assert.equal(adminDirs(repo).length, 1);
});

test("a git directory whose name ends in a space is found, and its half-removed tree reclaimed", async () => {
  const repo = join(home, "git-provider-repair-trailing-space");
  const gitDir = join(home, "git-provider-repair-trailing-space-gitdir ");
  execFileSync("git", ["init", "-q", "-b", "main", "--separate-git-dir", gitDir, repo]);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" }).toString().trim();
  git("config", "user.email", "t@test");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "file.txt"), "first\n");
  git("add", "-A");
  git("commit", "-qm", "first");
  const provider = new GitCheckTreeProvider();
  const { attemptId } = attemptRef();
  const taken = await provider.acquire({ repoRoot: repo, attemptId, baseSha: git("rev-parse", "HEAD") });
  interruptRemoval(taken.path);

  const returned = await provider.handBack({
    attemptId, repoRoot: repo, leasePath: taken.path, holderToken: taken.holderToken, leaseId: null,
    treeIdentity: taken.treeIdentity ?? null, treeRegistration: taken.treeRegistration ?? null, treeRegistrationIdentity: taken.treeRegistrationIdentity ?? null,
  });
  assert.equal(returned.code, 0, returned.stderr);
  assert.equal(existsSync(taken.path), false);
  assert.equal(existsSync(join(gitDir, "worktrees")), false, "the registration was left behind");
});

test("Git check acquisition and startup recovery report creation and verified removal to their injected storage sinks", async () => {
  const events: Array<[string, string]> = [];
  const storageUnitSink: StorageUnitSink = { touched(path, reason) { events.push([path, reason]); } };
  const { repo, head } = mkRepo("storage-check-provider");
  const ref = attemptRef();
  const leases = new CheckLeaseManager(db, { storageUnitSink });
  const path = await leases.acquireForAttempt({ ...ref, repoRoot: repo, headSha: head });
  assert.equal(leaseRows.get(ref.attemptId)?.provider, "git");
  assert.deepEqual(events, [[path, "created"]]);

  const recovered: Array<[string, string]> = [];
  const restarted = new CheckLeaseManager(db, { storageUnitSink: {
    touched(path, reason) { recovered.push([path, reason]); },
  } });
  await restarted.reconcileOnStartup();
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.equal(existsSync(path), false);
  assert.deepEqual(events, [[path, "created"]]);
  assert.deepEqual(recovered, [[path, "removed"]]);
});
