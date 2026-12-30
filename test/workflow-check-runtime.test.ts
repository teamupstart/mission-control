/**
 * What is at stake: until this change a configured, authorized check gate reported "Not run"
 * and PASSED, because the execution runtime it reaches was null in production. So the whole
 * file is about one claim - the gate now runs the operator's command, in the right tree, at
 * the right commit, and a non-zero exit really does fail the submission.
 *
 * Nothing here mocks the part that matters. The command is a real process with a real exit
 * code, the worktree it runs in is a real linked `git worktree` pinned by the real
 * `pinLeasedWorktree`, and the commit is verified by the real `verifyPinnedBase`. Only the
 * `treehouse` binary is faked, because a test that needed a pool installed would be a test
 * that never ran in CI - and the fake is a pool that behaves like one, so the identity rules
 * are exercised against something that actually changes.
 */
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitIn, originAndCloneAt, seedGitRepo } from "./helpers/git-fixture.ts";
import type { PublishedWorkflowGraph, WorkflowCheckSlot, WorkflowContextSnapshot } from "../src/shared/workflow.ts";
import { emptyWorkflowCommandView, WORKFLOW_COMMAND_OUTPUT_LIMITS } from "../src/shared/workflow.ts";
import { workflowStageLedger } from "../src/shared/workflow-stage-status.ts";
import { workflowCheckCleanupBlock } from "../src/shared/workflow-lifecycle.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { tempDir } from "./temp-root.mjs";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";

// A fresh state dir BEFORE anything that resolves it is imported - static imports hoist above
// assignments, so every module below arrives through a dynamic import (see db-isolation.test.ts).
// `realpathSync` because $TMPDIR is a symlink into /private on macOS and every path this
// subsystem stores is canonicalized.
const home = realpathSync(tempDir("mission-check-runtime-"));
process.env.HARNESS_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { CheckLeaseManager, CheckLeaseStore, GitCheckTreeProvider } =
  await import("../src/server/workflows/check-lease.ts");
const { CheckRuntime } = await import("../src/server/workflows/check-runtime.ts");
const { WorkflowCommandArtifactService } =
  await import("../src/server/workflows/command-artifacts.ts");
const { WorkflowStore, workflowJson } = await import("../src/server/workflows/store.ts");
const { WorkflowEngine } = await import("../src/server/workflows/engine.ts");
const { ModeledCheckTreeProvider, checkHolderToken, pinModeledWorktree } =
  await import("./helpers/modeled-check-provider.ts");
const { verifyPinnedBase } = await import("../src/server/dispatcher.ts");
const { processStartIdentity, checkRuntimeSupport } = await import("../src/server/workflows/check-identity.ts");
const { run: runCommand, stubRun } = await import("../src/server/util/exec.ts");
const { WorktreeManager } = await import("../src/server/worktrees/manager.ts");
const { NativeWorktreeGit } = await import("../src/server/worktrees/git.ts");
// The Git provider's interrupted-removal repair writes through the anchored native addon.
ensureNativeStateLockAddon();

type TreehouseCli = import("./helpers/modeled-check-provider.ts").TreehouseCli;
type CheckTreeProvider = import("../src/server/workflows/check-lease.ts").CheckTreeProvider;
type CheckSpawnOutcome = import("../src/server/workflows/check-supervisor.ts").CheckSpawnOutcome;
type CheckRuntimeDeps = import("../src/server/workflows/check-runtime.ts").CheckRuntimeDeps;
type ArtifactService = InstanceType<typeof WorkflowCommandArtifactService>;

const db = openDb();
const leaseRows = new CheckLeaseStore(db);
const modeledProvider = (cli: TreehouseCli) =>
  new ModeledCheckTreeProvider(cli, pinModeledWorktree);

/**
 * Every case here starts a real process, and a platform that cannot read a process start
 * identity declines checks by design. Rather than pretend, the suite says so out loud.
 */
const SUPPORTED = checkRuntimeSupport().supported;

const liveRows = (): unknown[] =>
  db
    .prepare(
      `SELECT attempt_id, lease_path, cleanup_state FROM workflow_check_leases
        WHERE cleanup_state IN ('held', 'returning')`,
    )
    .all();

/** The leak assertion, per test - the cheapest guard against the worst failure mode here. */
afterEach((t) => {
  const live = liveRows();
  db.exec("DELETE FROM workflow_check_leases");
  assert.deepEqual(live, [], `${t.name} ended still holding a check lease`);
});

after(() => {
  assert.deepEqual(liveRows(), [], "the suite ended still holding a check lease");
  for (const w of worktreesToPrune) {
    try {
      execFileSync("git", ["-C", w.repoRoot, "worktree", "remove", "--force", w.path], { stdio: "pipe" });
    } catch {
      // The temp tree is about to be deleted wholesale; a failed unregister costs nothing.
    }
  }
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

// ---- a real repository, and a fake pool of real worktrees over it ----------

const worktreesToPrune: { repoRoot: string; path: string }[] = [];
let seq = 0;

/** A real git repository with one commit and a nested package, so a subpath has somewhere to go. */
function gitRepo(): { repoRoot: string; headSha: string } {
  const repoRoot = realpathSync(mkdtempSync(join(home, `repo-${seq++}-`)));
  const headSha = seedGitRepo(repoRoot, {
    branch: "main",
    files: { "packages/web/marker.txt": "web\n", "root.txt": "root\n" },
    email: "checks@example.com",
    name: "Check Fixture",
    config: { "commit.gpgsign": "false" },
  });
  return { repoRoot, headSha };
}

interface FakeTree {
  name: string;
  path: string;
  state: "available" | "leased";
  holder: string | null;
}

interface CliCall {
  cmd: "status" | "get" | "return";
  path?: string;
  holder?: string;
  force?: boolean;
}

/**
 * A pool of REAL linked worktrees of `repoRoot`, handed out the way treehouse hands trees out.
 *
 * Real worktrees rather than bare directories because the pin is real: `pinLeasedWorktree`
 * refuses a tree it cannot prove belongs to the repository, and then hard-resets it to the
 * captured commit. Faking that away would leave the single most important claim in this file -
 * that the command runs against the commit the run captured, in the tree the pool handed over -
 * resting on nothing.
 */
function fakePool(repoRoot: string, slots: number) {
  const trees: FakeTree[] = [];
  for (let i = 1; i <= slots; i++) {
    const path = join(home, `pool-${seq++}-${i}`);
    execFileSync("git", ["-C", repoRoot, "worktree", "add", "-q", "--detach", path, "HEAD"], {
      stdio: "pipe",
    });
    worktreesToPrune.push({ repoRoot, path });
    trees.push({ name: String(i), path: realpathSync(path), state: "available", holder: null });
  }
  const calls: CliCall[] = [];
  const dry = { get: false };
  const failReturn = { value: false };
  const render = (): string =>
    trees
      .map((t) => `${t.name}     ${t.state}       ${t.path}${t.holder ? `  (held by ${t.holder})` : ""}`)
      .join("\n");
  const cli: TreehouseCli = {
    status: async () => {
      calls.push({ cmd: "status" });
      return stubRun({ stdout: render(), stderr: "", code: 0 });
    },
    get: async (_repoRoot, holder) => {
      calls.push({ cmd: "get", holder });
      const free = dry.get ? undefined : trees.find((t) => t.state === "available");
      if (!free) return stubRun({ stdout: "", stderr: "no trees available", code: 1 });
      free.state = "leased";
      free.holder = holder;
      return stubRun({ stdout: `${free.path}\n`, stderr: "", code: 0 });
    },
    return: async ({ path, force }) => {
      calls.push({ cmd: "return", path, force });
      if (failReturn.value) return stubRun({ stdout: "", stderr: "tree is busy", code: 1 });
      const t = trees.find((x) => realpathSync(x.path) === realpathSync(path));
      if (t) {
        t.state = "available";
        t.holder = null;
      }
      return stubRun({ stdout: "", stderr: "", code: 0 });
    },
  };
  return { cli, trees, calls, dry, failReturn };
}

interface Fixture {
  repoRoot: string;
  headSha: string;
  pool: ReturnType<typeof fakePool>;
  leases: InstanceType<typeof CheckLeaseManager>;
  runtime: InstanceType<typeof CheckRuntime>;
}

/** Timings the ladder is driven with here: the same shape, in test time rather than build time. */
const TEARDOWN = { graceMs: 300, confirmMs: 3_000, pollMs: 20 };

function fixture(over: { slots?: number; supervise?: CheckRuntimeDeps["supervise"] } = {}): Fixture {
  const { repoRoot, headSha } = gitRepo();
  const pool = fakePool(repoRoot, over.slots ?? 2);
  const leases = new CheckLeaseManager(db, {
    // The REAL pin and the REAL commit verification. This is what makes "pinned to the
    // captured commit" a property of the test rather than a claim in a comment.
    verifyBase: verifyPinnedBase,
    acquisitionProvider: modeledProvider(pool.cli),
  });
  const runtime = new CheckRuntime(leases, { leaseStore: leaseRows, teardown: TEARDOWN, timeoutMs: 30_000, supervise: over.supervise });
  return { repoRoot, headSha, pool, leases, runtime };
}

let attemptSeq = 0;
function attemptRef(): { attemptId: string; submissionId: string; nodeId: string } {
  const n = attemptSeq++;
  return { attemptId: `att-${n}`, submissionId: `sub-${n}`, nodeId: "gate" };
}

/** An argv that prints where it is standing. No shell anywhere: `node -e` is the whole command. */
const REPORT_CWD = [process.execPath, "-e", "console.log(process.cwd())"];
const PASSES = [process.execPath, "-e", "console.log('42 passing')"];
const FAILS = [process.execPath, "-e", "console.error('src/x.ts(1,1): error TS2345'); process.exit(3)"];

function run(
  f: Fixture,
  over: {
    command?: string[];
    workingSubpath?: string;
    headSha?: string | null;
    ref?: { attemptId: string; submissionId: string; nodeId: string };
  } = {},
) {
  const ref = over.ref ?? attemptRef();
  return {
    ref,
    result: f.runtime.executorFor(ref)({
      slot: "test",
      command: over.command ?? PASSES,
      repoRoot: f.repoRoot,
      workingSubpath: over.workingSubpath ?? "",
      headSha: over.headSha === undefined ? f.headSha : over.headSha,
    }),
  };
}

// ---- the gate actually runs ------------------------------------------------

test("a failing command fails with its own output, and its tree goes back", { skip: !SUPPORTED }, async () => {
  const f = fixture();
  const { ref, result } = run(f, { command: FAILS });
  const outcome = await result;

  assert.equal(outcome.kind, "exited");
  assert.equal(outcome.kind === "exited" && outcome.exitCode, 3);
  assert.match(outcome.kind === "exited" ? outcome.output : "", /error TS2345/);
  // The lease is back, terminally, and treehouse was asked to take it.
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.ok(f.pool.calls.some((c) => c.cmd === "return"), "no return was issued");
  assert.deepEqual(f.pool.trees.filter((t) => t.state === "leased"), []);
  assert.equal(f.leases.unresolvedLeaseForNode(ref.submissionId, ref.nodeId), false);
});

test("a passing command passes, and its tree goes back too", { skip: !SUPPORTED }, async () => {
  const f = fixture();
  const { ref, result } = run(f, { command: PASSES });
  const outcome = await result;

  assert.equal(outcome.kind, "exited");
  assert.equal(outcome.kind === "exited" && outcome.exitCode, 0);
  assert.match(outcome.kind === "exited" ? outcome.output : "", /42 passing/);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.deepEqual(f.pool.trees.filter((t) => t.state === "leased"), []);
});

/**
 * THE assertion of this phase.
 *
 * The tempting shortcut is to run the command in the binding's `sessionRepoRoot`, and on the
 * ordinary dispatch shape that names the shared main repository behind a linked worktree - so
 * the gate would test an unrelated checkout and report the answer as if it were about this
 * submission. A wrong verdict, not a crash, which is the worst shape available here.
 */
test("the command runs in the LEASED worktree, never in the session's repository", { skip: !SUPPORTED }, async () => {
  const f = fixture();
  const { ref, result } = run(f, { command: REPORT_CWD });
  const outcome = await result;

  assert.equal(outcome.kind, "exited");
  const where = outcome.kind === "exited" ? outcome.output.trim() : "";
  const leased = leaseRows.get(ref.attemptId)!.leasePath;
  assert.equal(where, leased, "the command did not run in the tree it was handed");
  assert.notEqual(where, f.repoRoot, "the command ran in the session's own repository");
  assert.ok(
    f.pool.trees.some((t) => t.path === leased),
    "the directory it ran in was not one the pool handed over",
  );
  // And that tree was stamped with a holder the shared reaper structurally cannot collect.
  assert.equal(leaseRows.get(ref.attemptId)?.holderToken, checkHolderToken(ref.attemptId));
});

test("a nested working subpath runs where it was configured", { skip: !SUPPORTED }, async () => {
  const f = fixture();
  const { ref, result } = run(f, { command: REPORT_CWD, workingSubpath: "packages/web" });
  const outcome = await result;

  assert.equal(outcome.kind, "exited");
  const leased = leaseRows.get(ref.attemptId)!.leasePath;
  assert.equal(
    outcome.kind === "exited" ? outcome.output.trim() : "",
    join(leased, "packages", "web"),
    "a monorepo package's command ran at the top of the tree instead of in its own directory",
  );
});

// ---- the failures that must never become verdicts --------------------------

test("a null head sha is infrastructure and leases nothing", async () => {
  const f = fixture();
  const { ref, result } = run(f, { headSha: null });
  const outcome = await result;

  // NOT `unavailable`, which would PASS the gate. There is nothing to pin a worktree to.
  assert.equal(outcome.kind, "infrastructure");
  assert.match(outcome.kind === "infrastructure" ? outcome.reason : "", /captured no commit/);
  assert.equal(leaseRows.get(ref.attemptId), null, "a lease row was written with nothing to pin");
  assert.deepEqual(f.pool.calls, [], "the pool was asked for a tree with no commit to pin it to");
});

test("a dry pool is infrastructure, never a failed verdict", async () => {
  const f = fixture();
  f.pool.dry.get = true;
  const { ref, result } = run(f);
  const outcome = await result;

  assert.equal(outcome.kind, "infrastructure");
  assert.match(outcome.kind === "infrastructure" ? outcome.reason : "", /could not be prepared/);
  assert.equal(leaseRows.get(ref.attemptId), null);
});

/**
 * The shape production actually produces, and the reason this file exists rather than a diff
 * review: evidence capture records `git rev-parse --short HEAD`, so every real submission
 * carries an ABBREVIATED commit - while a pin refuses anything shorter than 40 hex characters,
 * deliberately. Wired without the resolve step, every check on every real submission failed as
 * infrastructure before it leased anything, and the gate went on never running.
 *
 * Found end to end on a real repository, not here. This is the case that keeps it fixed.
 */
test("an abbreviated captured commit still pins the worktree", { skip: !SUPPORTED }, async () => {
  const f = fixture();
  const short = f.headSha.slice(0, 7);
  assert.notEqual(short, f.headSha);
  const ref = attemptRef();
  const outcome = await f.runtime.executorFor(ref)({
    slot: "typecheck",
    command: [process.execPath, "-e", "console.log(require('node:child_process').execSync('git rev-parse HEAD').toString().trim())"],
    repoRoot: f.repoRoot,
    workingSubpath: "",
    headSha: short,
  });

  assert.equal(outcome.kind, "exited");
  assert.equal(outcome.kind === "exited" && outcome.exitCode, 0);
  // The tree really is standing on the commit the capture named, resolved rather than guessed.
  assert.equal(outcome.kind === "exited" ? outcome.output.trim() : "", f.headSha);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

/**
 * `git rev-parse` resolves REVISION EXPRESSIONS, not just object ids, and the resolve step
 * added above shells out to it. So a captured `headSha` of `HEAD~1`, or a branch name, would
 * answer with a real commit - just not the one the submission captured - and the check would
 * run against the wrong tree and report the answer as if it were about this submission. That is
 * the wrong-verdict-rather-than-a-crash failure this whole unit exists to avoid, arriving
 * through the door opened to fix a different one.
 */
test("a revision expression is refused rather than resolved", { skip: !SUPPORTED }, async () => {
  for (const expression of ["HEAD", "HEAD~1", "main", "@{yesterday}", "refs/heads/main"]) {
    const f = fixture();
    const ref = attemptRef();
    const outcome = await f.runtime.executorFor(ref)({
      slot: "typecheck",
      command: PASSES,
      repoRoot: f.repoRoot,
      workingSubpath: "",
      headSha: expression,
    });

    assert.equal(outcome.kind, "infrastructure", `${expression} was accepted as a commit`);
    assert.match(outcome.kind === "infrastructure" ? outcome.reason : "", /is not a commit id/);
    // And it is refused BEFORE the pool is asked: an unidentifiable commit costs no slot.
    assert.deepEqual(f.pool.calls, [], `${expression} reached the pool`);
    assert.equal(leaseRows.get(ref.attemptId), null);
  }
});

/**
 * The hazard a hex-prefix rule does NOT close, measured rather than assumed: git prefers a
 * REFNAME over an abbreviated object id of the same spelling. A branch literally named `04a6ee7`
 * wins over the commit whose id starts with `04a6ee7` - git warns on stderr and answers anyway.
 *
 * Reachable in practice, because branch names in this product are generated: a `harness/<slug>`
 * scheme that ever emitted a short hex slug would do it.
 *
 * The assertion is that resolution does not consult refs AT ALL, which is stronger than
 * catching the cases where a ref points somewhere obviously wrong - and it has to be, because a
 * ref pointing at a different commit that happens to share the prefix would defeat any
 * after-the-fact comparison. So this asserts the leased worktree stands on the OBJECT the
 * prefix names, while a ref of that exact spelling points somewhere else entirely.
 */
test("a ref cannot decide which commit an abbreviation pins", { skip: !SUPPORTED }, async () => {
  const f = fixture();
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", f.repoRoot, ...args], { stdio: "pipe" }).toString();
  // A second commit, so there are two to confuse. The branch is named after the SECOND commit's
  // prefix but points at the FIRST, which is what makes a wrong answer detectable.
  const first = f.headSha;
  writeFileSync(join(f.repoRoot, "second.txt"), "second\n");
  git("add", "-A");
  git("commit", "-qm", "second");
  const second = git("rev-parse", "HEAD").trim();
  const prefix = second.slice(0, 7);
  git("update-ref", `refs/heads/${prefix}`, first);
  // The premise, asserted rather than trusted: plain `rev-parse` really does hand back the
  // BRANCH's commit here. Everything below is about not going through that door.
  assert.equal(git("rev-parse", "--verify", "--quiet", `${prefix}^{commit}`).trim(), first);

  const ref = attemptRef();
  const outcome = await f.runtime.executorFor(ref)({
    slot: "typecheck",
    command: [process.execPath, "-e", "console.log(require('node:child_process').execSync('git rev-parse HEAD').toString().trim())"],
    repoRoot: f.repoRoot,
    workingSubpath: "",
    headSha: prefix,
  });

  assert.equal(outcome.kind, "exited");
  assert.equal(
    outcome.kind === "exited" ? outcome.output.trim() : "",
    second,
    "the check ran against the ref's commit instead of the object the abbreviation names",
  );
  assert.notEqual(outcome.kind === "exited" ? outcome.output.trim() : "", first);
});

/**
 * An abbreviation that names more than one commit is refused rather than guessed at.
 *
 * The fixture is deterministic rather than brute-forced: with the author and committer identity
 * and date pinned, `commit-tree` output is a pure function of its inputs, so these two messages
 * over the empty tree collide on `186c` on any machine. Searching for the pair took 672 commits
 * and 15 seconds once; reproducing it takes two calls.
 */
test("an ambiguous abbreviated commit is refused rather than guessed", { skip: !SUPPORTED }, async () => {
  const f = fixture();
  const fixedIdentity = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@e",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@e",
    GIT_AUTHOR_DATE: "100000000 +0000",
    GIT_COMMITTER_DATE: "100000000 +0000",
  };
  const git = (args: string[]): string =>
    execFileSync("git", ["-C", f.repoRoot, ...args], { stdio: "pipe", env: fixedIdentity }).toString().trim();
  // The empty tree, whose id is the same in every git repository there has ever been.
  const emptyTree = execFileSync("git", ["-C", f.repoRoot, "hash-object", "-t", "tree", "-w", "--stdin"], {
    input: "",
    stdio: ["pipe", "pipe", "pipe"],
  }).toString().trim();
  assert.equal(emptyTree, "4b825dc642cb6eb9a060e54bf8d69288fbee4904");
  const a = git(["commit-tree", emptyTree, "-m", "collide-166"]);
  const b = git(["commit-tree", emptyTree, "-m", "collide-291"]);
  assert.equal(a.slice(0, 4), "186c", "the pinned-identity collision fixture no longer reproduces");
  assert.equal(b.slice(0, 4), "186c", "the pinned-identity collision fixture no longer reproduces");
  assert.notEqual(a, b);

  const ref = attemptRef();
  const outcome = await f.runtime.executorFor(ref)({
    slot: "typecheck",
    command: PASSES,
    repoRoot: f.repoRoot,
    workingSubpath: "",
    headSha: "186c",
  });

  assert.equal(outcome.kind, "infrastructure", "an ambiguous abbreviation picked a commit anyway");
  assert.match(outcome.kind === "infrastructure" ? outcome.reason : "", /ambiguous/);
  assert.equal(leaseRows.get(ref.attemptId), null, "an unidentifiable commit must cost no pool slot");
});

/**
 * The mirror of the case above, and it comes out the OTHER way - which is why the resolve step
 * short-circuits a full id instead of round-tripping it through git.
 *
 * A ref can shadow an ABBREVIATED object id (proven above). It cannot shadow a full 40-character
 * one: git ignores such a ref by construction and says so in its own warning - *"Git normally
 * never creates a ref that ends with 40 hex characters because it will be ignored when you just
 * specify 40-hex."* Measured through the whole path rather than read: `rev-parse`, the
 * `reset --hard` inside the leased worktree, and `verifyPinnedBase` all answer with the object.
 *
 * This test exists because that asymmetry is the entire argument for treating the two lengths
 * differently, and an argument nothing executes is an argument that quietly stops being true.
 * If a future git ever let a 40-hex ref win, this fails - and `verifyPinnedBase`'s
 * `resolved !== baseSha` and `verifyHeadIs` would each still refuse the pin before any command
 * ran, so the failure would be a blocked run rather than a verdict about the wrong tree.
 */
test("a ref named like a full commit id cannot shadow it", { skip: !SUPPORTED }, async () => {
  const f = fixture();
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", f.repoRoot, ...args], { stdio: "pipe" }).toString();
  const first = f.headSha;
  writeFileSync(join(f.repoRoot, "second.txt"), "second\n");
  git("add", "-A");
  git("commit", "-qm", "second");
  const second = git("rev-parse", "HEAD").trim();
  // A ref named EXACTLY the second commit's full id, pointing at the first.
  git("update-ref", `refs/heads/${second}`, first);

  const ref = attemptRef();
  const outcome = await f.runtime.executorFor(ref)({
    slot: "typecheck",
    command: [process.execPath, "-e", "console.log(require('node:child_process').execSync('git rev-parse HEAD').toString().trim())"],
    repoRoot: f.repoRoot,
    workingSubpath: "",
    headSha: second,
  });

  assert.equal(outcome.kind, "exited");
  assert.equal(
    outcome.kind === "exited" ? outcome.output.trim() : "",
    second,
    "the leased worktree stood on the ref's commit instead of the captured one",
  );
  assert.notEqual(outcome.kind === "exited" ? outcome.output.trim() : "", first);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("a commit this repository does not have is infrastructure, and costs no pool slot", async () => {
  const f = fixture();
  const { ref, result } = run(f, { headSha: "b".repeat(40) });
  const outcome = await result;

  assert.equal(outcome.kind, "infrastructure");
  assert.equal(leaseRows.get(ref.attemptId), null);
  assert.deepEqual(
    f.pool.calls.filter((c) => c.cmd === "get"),
    [],
    "the commit must be verified before a tree is taken, not after",
  );
});

// ---- cleanup precedes classification ---------------------------------------

/**
 * A supervisor stand-in, so the tri-state emptiness can be forced. Everything else in this
 * file uses the real one; these cases are about what the executor does with an answer it
 * cannot otherwise produce on demand.
 *
 * It still keeps the real one's ORDERING - identity persisted through Contract P before it
 * claims a supervisor exists - because the sentinel that leaves behind is load-bearing
 * downstream: a row that never released its gate is proof no branch code ran, and recovery
 * returns such a tree on ownership alone. A stub that skipped the `record` would report a
 * live group and a sentinel row in the same breath, and the case would pass for the wrong
 * reason.
 */
function fixedSupervisor(outcome: CheckSpawnOutcome): typeof import("../src/server/workflows/check-supervisor.ts").runSupervisedCheck {
  return async (request, deps) => {
    if (outcome.supervisor) {
      deps.registry.record(request.attemptId, outcome.supervisor.pid, outcome.supervisor.identity);
    }
    return outcome;
  };
}

test("slot defaults and a configured request timeout reach the supervisor", async () => {
  const { repoRoot, headSha } = gitRepo();
  const pool = fakePool(repoRoot, 1);
  const leases = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
    acquisitionProvider: modeledProvider(pool.cli),
  });
  const timeouts: number[] = [];
  const announced: number[] = [];
  const onCommandStart = (timeoutMs: number) => {
    announced.push(timeoutMs);
    assert.equal(timeouts.length, announced.length - 1, "the limit is announced before its Command launches");
  };
  const runtime = new CheckRuntime(leases, {
    leaseStore: leaseRows,
    platform: () => ({ supported: true, note: "" }),
    supervise: async (request) => {
      timeouts.push(request.timeoutMs ?? -1);
      return {
        result: { kind: "exited", exitCode: 0, output: "ok\n", truncatedBytes: 0 },
        emptiness: "empty",
        supervisor: null,
      };
    },
  });

  for (const slot of ["test", "typecheck"] as const) {
    const outcome = await runtime.executorFor({ ...attemptRef(), onCommandStart })({
      slot,
      command: PASSES,
      repoRoot,
      workingSubpath: "",
      headSha,
    });
    assert.equal(outcome.kind, "exited");
  }

  const configured = await runtime.executorFor({ ...attemptRef(), onCommandStart })({
    slot: "build",
    command: PASSES,
    repoRoot,
    workingSubpath: "",
    headSha,
    timeoutMs: 90 * 60_000,
  });
  assert.equal(configured.kind, "exited");

  assert.deepEqual(timeouts, [60 * 60_000, 10 * 60_000, 90 * 60_000]);
  assert.deepEqual(announced, timeouts);
});

test("an unavailable output directory does not prevent the Command from running", async () => {
  const { repoRoot, headSha } = gitRepo();
  const pool = fakePool(repoRoot, 1);
  const leases = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
    acquisitionProvider: modeledProvider(pool.cli),
  });
  const outputRoot = join(home, `unavailable-command-output-${seq++}`);
  mkdirSync(outputRoot, { recursive: true });
  writeFileSync(join(outputRoot, ".tmp"), "not a directory");
  const artifacts = new WorkflowCommandArtifactService(db, outputRoot);
  let launched = false;
  const runtime = new CheckRuntime(leases, {
    artifacts,
    leaseStore: leaseRows,
    platform: () => ({ supported: true, note: "" }),
    supervise: async (request) => {
      launched = true;
      request.capture?.push("stdout", Buffer.from("command still ran\n"));
      return {
        result: { kind: "exited", exitCode: 0, output: "command still ran\n", truncatedBytes: 0 },
        emptiness: "empty",
        supervisor: null,
      };
    },
  });
  const ref = { ...attemptRef(), runId: `run-output-failure-${seq++}` };
  const outcome = await runtime.executorFor(ref)({
    slot: "test",
    command: PASSES,
    repoRoot,
    workingSubpath: "",
    headSha,
  });

  assert.equal(launched, true);
  assert.equal(outcome.kind, "exited");
  assert.equal(outcome.kind === "exited" ? outcome.exitCode : null, 0);
  assert.equal(outcome.kind === "exited" && outcome.artifacts?.length, 2);
  assert.equal(outcome.kind === "exited" && outcome.artifacts?.every(
    (artifact) => artifact.availability === "unavailable",
  ), true);
});

test("a capped capture losing its temporary path preserves the Command verdict", async () => {
  const { repoRoot, headSha } = gitRepo();
  const pool = fakePool(repoRoot, 1);
  const leases = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
    acquisitionProvider: modeledProvider(pool.cli),
  });
  const outputRoot = join(home, `missing-capped-command-output-${seq++}`);
  const artifacts = new WorkflowCommandArtifactService(db, outputRoot);
  const runtime = new CheckRuntime(leases, {
    artifacts,
    leaseStore: leaseRows,
    platform: () => ({ supported: true, note: "" }),
    supervise: async (request) => {
      request.capture?.push("stdout", Buffer.concat([
        Buffer.alloc(WORKFLOW_COMMAND_OUTPUT_LIMITS.retainedBytesPerAttempt - 1, 120),
        Buffer.from("🙂", "utf8"),
      ]));
      const stdoutTemp = readdirSync(join(outputRoot, ".tmp"))
        .find((name) => name.includes("-stdout-"));
      assert.ok(stdoutTemp);
      rmSync(join(outputRoot, ".tmp", stdoutTemp), { force: true });
      return {
        result: { kind: "exited", exitCode: 0, output: "ok\n", truncatedBytes: 0 },
        emptiness: "empty",
        supervisor: null,
      };
    },
  });
  const ref = { ...attemptRef(), runId: `run-capped-output-failure-${seq++}` };

  const outcome = await runtime.executorFor(ref)({
    slot: "test",
    command: PASSES,
    repoRoot,
    workingSubpath: "",
    headSha,
  });

  assert.equal(outcome.kind, "exited");
  assert.equal(outcome.kind === "exited" ? outcome.exitCode : null, 0);
  assert.equal(outcome.kind === "exited" && outcome.artifacts?.every(
    (artifact) => artifact.availability === "unavailable",
  ), true);
});

for (const failurePoint of ["reservation", "finalization", "supervisor-and-finalization"] as const) {
  test(`artifact ${failurePoint} database failure settles the lease before propagating`, async () => {
    const { repoRoot, headSha } = gitRepo();
    const pool = fakePool(repoRoot, 1);
    const leases = new CheckLeaseManager(db, {
      verifyBase: verifyPinnedBase,
      acquisitionProvider: modeledProvider(pool.cli),
    });
    const databaseError = new Error("injected artifact database failure");
    const supervisorError = new Error("injected supervisor failure");
    class FailingArtifacts extends WorkflowCommandArtifactService {
      override beginCapture(input: Parameters<ArtifactService["beginCapture"]>[0]) {
        if (failurePoint === "reservation") throw databaseError;
        return super.beginCapture(input);
      }
      override finalizeCapture(...args: Parameters<ArtifactService["finalizeCapture"]>) {
        if (failurePoint !== "reservation") throw databaseError;
        return super.finalizeCapture(...args);
      }
    }
    let launched = false;
    const runtime = new CheckRuntime(leases, {
      artifacts: new FailingArtifacts(db, join(home, `metadata-failure-${seq++}`)),
      leaseStore: leaseRows,
      platform: () => ({ supported: true, note: "" }),
      supervise: async () => {
        launched = true;
        if (failurePoint === "supervisor-and-finalization") throw supervisorError;
        return {
          result: { kind: "exited", exitCode: 0, output: "ok", truncatedBytes: 0 },
          emptiness: "empty",
          supervisor: null,
        };
      },
    });
    const ref = { ...attemptRef(), runId: `run-metadata-failure-${seq++}` };
    await assert.rejects(runtime.executorFor(ref)({
      slot: "test", command: PASSES, repoRoot, workingSubpath: "", headSha,
    }), (error: unknown) => failurePoint === "supervisor-and-finalization"
      ? error instanceof AggregateError
        && error.errors[0] === supervisorError && error.errors[1] === databaseError
      : error === databaseError);
    assert.equal(launched, failurePoint !== "reservation");
    if (failurePoint === "supervisor-and-finalization") {
      assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "held");
      // Unknown supervision cannot authorize release, but must drop this daemon's active
      // claim so ordinary reclamation can settle it once the group is proven empty.
      await leases.reclaimLeaked(async () => "empty");
    }
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
    assert.equal(leases.unresolvedLeaseForNode(ref.submissionId, ref.nodeId), false);
  });
}

test("an infrastructure result is not returned until the lease is resolved", async () => {
  const { repoRoot, headSha } = gitRepo();
  const pool = fakePool(repoRoot, 2);
  const leases = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
    acquisitionProvider: modeledProvider(pool.cli),
  });
  const runtime = new CheckRuntime(leases, {
    leaseStore: leaseRows,
    supervise: fixedSupervisor({
      result: { kind: "infrastructure", reason: "the check command was killed by SIGKILL" },
      emptiness: "empty",
      supervisor: null,
    }),
  });
  const ref = attemptRef();
  const outcome = await runtime.executorFor(ref)({
    slot: "test",
    command: PASSES,
    repoRoot,
    workingSubpath: "",
    headSha,
  });

  // Read at the moment the result surfaces: the retry the engine is about to schedule must
  // not be able to take a second tree behind this one.
  assert.equal(outcome.kind, "infrastructure");
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.equal(leases.unresolvedLeaseForNode(ref.submissionId, ref.nodeId), false);
  assert.deepEqual(pool.trees.filter((t) => t.state === "leased"), []);
});

/**
 * The case where a PASSING command must still not produce a verdict.
 *
 * A cleanup failure is an infrastructure failure and outranks whatever the command said. The
 * shape that makes it matter is exactly this one: exit 0 with a process group left behind. Let
 * the exit code through and the node completes, the graph advances, the run finishes green -
 * and a pooled worktree is held with nothing anywhere saying so, because the retry gate that
 * would have said so is only ever reached through the infrastructure path.
 */
test("a group that cannot be proven empty withholds the verdict and keeps its lease", async () => {
  const { repoRoot, headSha } = gitRepo();
  const pool = fakePool(repoRoot, 2);
  const leases = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
    acquisitionProvider: modeledProvider(pool.cli),
  });
  const runtime = new CheckRuntime(leases, {
    leaseStore: leaseRows,
    supervise: fixedSupervisor({
      // The command answered, and answered WELL; its process group did not go away. Two
      // different questions, and only the second may authorise handing the tree back.
      result: { kind: "exited", exitCode: 0, output: "ok\n", truncatedBytes: 0 },
      emptiness: "not-empty",
      supervisor: { pid: 424242, identity: "made-up" },
    }),
  });
  const ref = attemptRef();
  const outcome = await runtime.executorFor(ref)({
    slot: "test",
    command: PASSES,
    repoRoot,
    workingSubpath: "",
    headSha,
  });

  // Infrastructure, NOT a pass. A gate whose worktree is unaccounted for has not been shown to
  // have run against the commit it claims.
  assert.equal(outcome.kind, "infrastructure");
  const reason = outcome.kind === "infrastructure" ? outcome.reason : "";
  assert.match(reason, /could not be proven empty/);
  // The command's own outcome is carried rather than dropped: "passed then cleanup broke" and
  // "failed then cleanup broke" need different things done about them.
  assert.match(reason, /exited 0/);
  // The tree stays ours. No return was issued and the row is still live.
  assert.deepEqual(pool.calls.filter((c) => c.cmd === "return"), []);
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "held");
  assert.equal(leases.unresolvedLeaseForNode(ref.submissionId, ref.nodeId), true);
  // And the claim was handed off, so reclamation stops treating it as a check still running.
  // Proven by the reclamation pass now acting on it: with the group unprovable it keeps the
  // lease, and with it provably gone it hands the tree back.
  await leases.reclaimLeaked(async () => "unknown");
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "held");
  await leases.reclaimLeaked(async () => "empty");
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.deepEqual(pool.trees.filter((t) => t.state === "leased"), []);
});

/**
 * The other cleanup failure, and the one whose danger is easiest to miss: the return itself
 * failed, so the tree is still ours and still `returning`. The command may have run perfectly.
 */
test("a worktree that could not be handed back withholds the verdict too", async () => {
  const { repoRoot, headSha } = gitRepo();
  const pool = fakePool(repoRoot, 2);
  pool.failReturn.value = true;
  // A clock this test can move, because a failed return backs off before it is retried and the
  // point below is that the retry eventually lands - not that it lands immediately.
  const clock = { now: Date.now() };
  const leases = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
    acquisitionProvider: modeledProvider(pool.cli),
    now: () => clock.now,
  });
  const runtime = new CheckRuntime(leases, {
    leaseStore: leaseRows,
    supervise: fixedSupervisor({
      result: { kind: "exited", exitCode: 0, output: "ok\n", truncatedBytes: 0 },
      emptiness: "empty",
      supervisor: { pid: 424244, identity: "made-up" },
    }),
  });
  const ref = attemptRef();
  const outcome = await runtime.executorFor(ref)({
    slot: "test",
    command: PASSES,
    repoRoot,
    workingSubpath: "",
    headSha,
  });

  assert.equal(outcome.kind, "infrastructure");
  assert.match(outcome.kind === "infrastructure" ? outcome.reason : "", /could not be handed back/);
  assert.equal(outcome.kind === "infrastructure" && outcome.cleanupFailed, true);
  // `returning` means AUTHORISED and failed: the row and the pin are retained and reclamation
  // retries, and no second lease is possible for this attempt in the meantime.
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
  assert.equal(leases.unresolvedLeaseForNode(ref.submissionId, ref.nodeId), true);

  // Still in backoff: a failed return is retried on a schedule, not on the next tick.
  pool.failReturn.value = false;
  await leases.reclaimLeaked(async () => "empty");
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");

  clock.now += 120_000;
  await leases.reclaimLeaked(async () => "empty");
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.deepEqual(pool.trees.filter((t) => t.state === "leased"), []);
});

// ---- startup recovery is wired ---------------------------------------------

test("startup recovery returns a lease whose group is provably gone", { skip: !SUPPORTED }, async () => {
  const f = fixture();
  const ref = attemptRef();
  const leasePath = await f.leases.acquireForAttempt({ ...ref, repoRoot: f.repoRoot, headSha: f.headSha });

  // A NON-sentinel row - a supervisor really was recorded - whose process is long gone. The
  // refusing default would keep this forever, so a return happening at all is what proves the
  // injection exists.
  const dead = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });
  const deadPid = dead.pid!;
  const identity = processStartIdentity(deadPid) ?? "gone";
  await new Promise<void>((resolve) => dead.once("exit", () => resolve()));
  dead.unref();
  f.leases.processes.record(ref.attemptId, deadPid, identity);
  assert.notEqual(leaseRows.get(ref.attemptId)?.supervisorPid, 0);

  // A fresh manager over the same table, which is what a restart is.
  const restarted = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
    acquisitionProvider: modeledProvider(f.pool.cli),
  });
  const restartedRuntime = new CheckRuntime(restarted, { leaseStore: leaseRows, teardown: TEARDOWN });
  await restarted.reconcileOnStartup(restartedRuntime.groupRecovery);

  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.ok(
    f.pool.calls.some((c) => c.cmd === "return" && realpathSync(c.path!) === leasePath),
    "the reconciled tree was never handed back",
  );
});

test("startup recovery keeps a lease whose group it may not signal", { skip: !SUPPORTED }, async () => {
  const f = fixture();
  const ref = attemptRef();
  await f.leases.acquireForAttempt({ ...ref, repoRoot: f.repoRoot, headSha: f.headSha });

  // A live process group recorded under a WRONG identity: exactly the recycled-pid shape the
  // rule exists for. It may not be signalled, it still answers, so the answer is "unknown" -
  // and unknown keeps the tree rather than hard-resetting something that may be writing in it.
  const alive = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    detached: true,
    stdio: "ignore",
  });
  const alivePid = alive.pid!;
  alive.unref();
  f.leases.processes.record(ref.attemptId, alivePid, "an-identity-this-process-does-not-have");
  const before = f.pool.calls.filter((c) => c.cmd === "return").length;

  const restarted = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
    acquisitionProvider: modeledProvider(f.pool.cli),
  });
  const restartedRuntime = new CheckRuntime(restarted, { leaseStore: leaseRows, teardown: TEARDOWN });
  await restarted.reconcileOnStartup(restartedRuntime.groupRecovery);

  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "held", "an unprovable group lost its lease");
  assert.equal(f.pool.calls.filter((c) => c.cmd === "return").length, before, "a return was issued anyway");
  // And nothing was signalled: the process a mismatched identity protects is still there.
  assert.doesNotThrow(() => process.kill(alivePid, 0), "a process we could not identify was signalled");

  process.kill(-alivePid, "SIGKILL");
  // Cleaned up by hand, because the point of the case is that the product refused to.
  await f.leases.releaseForAttempt(ref.attemptId);
});

// ---- the retry gate, composed with the engine ------------------------------

const checkGraph: PublishedWorkflowGraph = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "gate", kind: "check", slot: "test", position: { x: 200, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 400, y: 0 } },
  ],
  edges: [
    { id: "s-gate", source: "session", sourcePort: "submitted", target: "gate", targetPort: "activate" },
    { id: "gate-pass", source: "gate", sourcePort: "pass", target: "end", targetPort: "terminal" },
    { id: "gate-fail", source: "gate", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
};

/**
 * The captured commit is the REAL one, because the engine reads the check's `headSha` out of
 * this snapshot and the lease manager verifies it against the repository before it leases. A
 * placeholder here would refuse at that check, and the run would block for a reason that has
 * nothing to do with what the case is about.
 */
const contextAt = (headSha: string): WorkflowContextSnapshot => ({
  primaryGoal: { rawPrompt: "Ship it", refined: null, sourceNoteKey: "note" },
  humanDecisions: [],
  constraints: [],
  acceptanceCriteria: [],
  priorPersonaFeedback: [],
  session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
  evidence: {
    headSha,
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
});

function seedCheckRun(
  id: string,
  repoRoot: string,
  headSha: string,
  slot: WorkflowCheckSlot = "test",
): InstanceType<typeof WorkflowStore> {
  const context = contextAt(headSha);
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, '', '{"nodes":[],"edges":[]}', '{"kind":"none"}', ?, 1, ?, NULL, 1, 1)`,
  ).run(`workflow-${id}`, `Review ${id}`, `review-${id}`, defaults, `version-${id}`);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(`version-${id}`, `workflow-${id}`, JSON.stringify({
    ...checkGraph,
    nodes: checkGraph.nodes.map((node) => node.kind === "check" ? { ...node, slot } : node),
  }), defaults);
  const store = new WorkflowStore();
  const binding = store.insertBinding({
    id: `binding-${id}`,
    workflowVersionId: `version-${id}`,
    noteKey: `note-${id}`,
    sessionId: `session-${id}`,
    sessionAgent: "claude",
    sessionName: id,
    sessionCwd: repoRoot,
    sessionRepoRoot: repoRoot,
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

test("restart during CodeRabbit findings publication preserves raw output without completing the review", async () => {
  const { repoRoot, headSha } = gitRepo();
  const id = "coderabbit-publication-interrupted";
  const store = seedCheckRun(id, repoRoot, headSha, "coderabbit");
  const ref = { runId: `run-${id}`, submissionId: `submission-${id}`, attemptId: `attempt-${id}` };
  store.setRunState(ref.runId, "running", "persona_review");
  store.insertAttempt({
    id: ref.attemptId, submissionId: ref.submissionId, nodeId: "gate", attempt: 1,
    state: "running", persona: null, inputFingerprint: id, now: 4,
  });
  assert.deepEqual(store.reserveCheckRun(ref.runId, ref.attemptId, "coderabbit", 10, null),
    { granted: true, spent: 0 });

  const root = join(home, id);
  const artifacts = new WorkflowCommandArtifactService(db, root);
  const capture = artifacts.beginCapture({ ...ref, semanticBytes: 4 * 1024 * 1024 });
  const finding = { type: "finding", severity: "minor", fileName: "root.txt", title: "Verify advisory",
    comment: "This finding must survive in raw output when semantic publication is interrupted" };
  const stdout = [finding, { type: "complete", status: "review_completed", outcome: "completed",
    unreviewedFileCount: 0, findings: 1, gate: { threshold: "major", status: "passed", blockingFindings: 0 } }]
    .map((event) => JSON.stringify(event)).join("\n") + "\n";
  const stderr = "review process exited before findings were published\n";
  capture.push("stdout", Buffer.from(stdout));
  capture.push("stderr", Buffer.from(stderr));
  const raw = capture.finalize(true);
  const reservation = () => db.prepare(
    "SELECT state, retained_bytes FROM workflow_command_artifact_reservations WHERE attempt_id = ?",
  ).get(ref.attemptId);
  assert.equal((reservation() as { state: string }).state, "reserved");
  assert.deepEqual(raw.map((artifact) => [artifact.kind, artifact.availability, artifact.captureState]),
    [["stdout", "retained", "complete"], ["stderr", "retained", "complete"]]);

  // Crash after raw finalization, before publishFindings: startup must preserve those
  // bodies and publish an explicit missing-findings descriptor rather than trust stdout.
  const restarted = new WorkflowCommandArtifactService(db, root);
  const recovered = restarted.listForAttempt(ref.attemptId);
  assert.deepEqual(recovered.filter((artifact) => artifact.kind !== "findings"), raw);
  for (const [kind, text] of [["stdout", stdout], ["stderr", stderr]]) {
    const artifact = recovered.find((item) => item.kind === kind)!;
    assert.equal(restarted.read({ ...ref, artifactId: artifact.id }).text, text);
  }
  const findings = recovered.find((artifact) => artifact.kind === "findings");
  assert.ok(findings, "CodeRabbit recovery must describe unpublished findings explicitly");
  assert.equal(findings.availability, "unavailable");
  assert.equal(findings.captureState, "partial");
  assert.match(findings.unavailableReason!, /interrupted/);
  assert.throws(() => restarted.read({ ...ref, artifactId: findings.id }),
    { code: "command_output_unavailable", status: 409 });
  assert.deepEqual({ ...reservation() }, {
    state: "interrupted", retained_bytes: Buffer.byteLength(stdout) + Buffer.byteLength(stderr),
  });
  restarted.recoverInterrupted();
  assert.deepEqual(restarted.listForAttempt(ref.attemptId), recovered);
  assert.deepEqual(restarted.publishFindings(ref, Buffer.from(JSON.stringify(finding) + "\n"), true), findings,
    "late publication must not turn interrupted findings into a complete review");

  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: () => { throw new Error("startup recovery must not call a model"); },
    checkDeps: () => { throw new Error("a fresh review is outside this recovery test"); },
  });
  engine.start();
  // Startup recovery is synchronous. Stop before the queued pump executes a fresh attempt.
  await engine.stop();
  const interrupted = store.getAttempt(ref.attemptId)!;
  assert.equal(interrupted.state, "error");
  assert.match(interrupted.error!, /Interrupted by daemon restart/);
  assert.equal(interrupted.verdict, null);
  assert.equal(interrupted.output, null);
  assert.notEqual(store.getRun(ref.runId)!.status, "completed");
  assert.equal(store.latestAttemptForNode(ref.submissionId, "gate")!.state, "retry_wait");
});

async function waitFor(check: () => boolean, message: string, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a supervised command timeout persists typed evidence through the engine and stage ledger", {
  skip: !SUPPORTED, timeout: 30_000,
}, async (t) => {
  const id = "stage-ledger-command-timeout";
  const { repoRoot, headSha, leases } = fixture();
  const store = seedCheckRun(id, repoRoot, headSha);
  // Keep the production supervisor and the worktree lease path. Override the runtime
  // clock budget since the smallest configured operator timeout is one minute.
  const timeoutMs = 2_500;
  const runtime = new CheckRuntime(leases, { leaseStore: leaseRows, teardown: TEARDOWN, timeoutMs });
  const engine = new WorkflowEngine(store, () => {}, {
    retryBaseMs: 1,
    workflowPolicy: () => ({
      liveEnabled: false, repoAllowlist: [repoRoot], kindWorkflowDefaults: { ship: null },
      retention: { rawEvidenceDays: 30, completedRunDays: 180, maxCompletedRuns: 1_000 },
      checksEnabled: true, skipPassedJudges: true, autoTrustRepos: false, checkConcurrency: 2,
    }),
    workflowCommand: (slot) => ({
      ...emptyWorkflowCommandView(slot),
      overrides: slot === "test"
        ? [{ repoRoot, command: [process.execPath, "-e", "setInterval(() => {}, 1000)"] }]
        : [],
    }),
    checkDeps: (attempt) => ({ execute: runtime.executorFor(attempt) }),
    unresolvedCheckLease: (submissionId, nodeId) => leases.unresolvedLeaseForNode(submissionId, nodeId),
  });
  t.after(() => engine.stop());
  engine.start();
  engine.activateSubmission(`submission-${id}`);
  await waitFor(() => store.getRun(`run-${id}`)?.status === "blocked", "the timed-out check did not block the run", 25_000);

  const detail = store.runDetail(`run-${id}`);
  assert.ok(detail);
  assert.equal(detail.run.currentPhase, "infrastructure_error");
  const failed = store.latestAttemptForNode(`submission-${id}`, "gate");
  assert.ok(failed);
  assert.equal(failed.state, "error");
  assert.equal(failed.verdict, null);
  assert.match(failed.error ?? "", /the check command did not finish within 2500ms/);
  if (process.platform === "darwin") {
    assert.match(failed.error ?? "", /macOS (utility|direct) launch, supervisor priority -?\d+, load averages/);
  }
  assert.ok(failed.output && typeof failed.output === "object" && !Array.isArray(failed.output));
  assert.equal(failed.output.commandTimeoutMs, timeoutMs);
  assert.equal(failed.output.workingSubpath, "");

  detail.summary.attention = { need: "hard", since: 1, stopKey: id, cause: "Command could not finish" };
  const ledger = workflowStageLedger(detail, { redact: String, readArtifact: () => ({ state: "unavailable" }) });
  const failure = ledger?.stages[0]?.members[0]?.failure;
  assert.equal(failure?.reason, "timeout");
  assert.equal(failure?.timeoutMs, timeoutMs);
  assert.equal(failure?.exitCode, null);
  assert.equal(failure?.verdict, null);
});

test("engine shutdown refuses a check released after lease acquisition", { skip: !SUPPORTED, timeout: 20_000 }, async (t) => {
  const f = fixture({ slots: 1 });
  const id = "shutdown-before-spawn";
  const marker = join(home, "shutdown-command-ran");
  const command = [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`];
  const store = seedCheckRun(id, f.repoRoot, f.headSha);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let heldAttemptId = "";
  const acquire = f.leases.acquireForAttempt.bind(f.leases);
  t.mock.method(f.leases, "acquireForAttempt", async (input: Parameters<typeof acquire>[0]) => {
    const path = await acquire(input);
    heldAttemptId = input.attemptId;
    // The real lease is durable, but the runtime has not reached its real supervisor yet.
    await hold;
    return path;
  });
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: () => { throw new Error("this check-only workflow must not call a model"); },
    workflowPolicy: () => ({
      liveEnabled: false, repoAllowlist: [f.repoRoot], kindWorkflowDefaults: {},
      retention: { rawEvidenceDays: 30, completedRunDays: 180, maxCompletedRuns: 1_000 },
      checksEnabled: true, skipPassedJudges: true, autoTrustRepos: false, checkConcurrency: 2,
    }),
    workflowCommand: (slot) => ({ ...emptyWorkflowCommandView(slot),
      overrides: slot === "test" ? [{ repoRoot: f.repoRoot, command }] : [] }),
    checkDeps: (attempt) => ({ execute: f.runtime.executorFor(attempt) }),
    unresolvedCheckLease: (submissionId, nodeId) => f.leases.unresolvedLeaseForNode(submissionId, nodeId),
  });
  let shutdown: Promise<void> | undefined;
  engine.start();
  try {
    engine.activateSubmission(`submission-${id}`);
    await waitFor(() => heldAttemptId !== "", "the engine never reached the held lease acquisition");
    assert.equal(leaseRows.get(heldAttemptId)?.cleanupState, "held");
    assert.equal(existsSync(marker), false);
    let stopped = false;
    shutdown = engine.stop().then(() => { stopped = true; });
    await Promise.resolve();
    assert.equal(stopped, false, "shutdown must wait for the held attempt to settle");

    release();
    await shutdown;

    assert.equal(existsSync(marker), false, "a check released after shutdown must never execute its command");
    const interrupted = store.getAttempt(heldAttemptId)!;
    assert.equal(interrupted.state, "error");
    assert.match(interrupted.error!, /Mission Control is shutting down/);
    assert.equal(leaseRows.get(heldAttemptId)?.cleanupState, "returned");
    assert.equal(f.leases.unresolvedLeaseForNode(`submission-${id}`, "gate"), false);
    assert.deepEqual(liveRows(), []);
    assert.deepEqual(f.pool.trees.filter((tree) => tree.state === "leased"), []);
  } finally {
    release();
    await (shutdown ?? engine.stop());
    store.cancelRun(`run-${id}`, "test_cleanup");
  }
});

test("a second CodeRabbit hand-back probe timeout keeps the lease pinned while reclamation retries", async () => {
  const { clone: repoRoot } = originAndCloneAt(mkdtempSync(join(home, "hand-back-probe-")));
  writeFileSync(join(repoRoot, "keep.txt"), "reviewed change\n");
  gitIn(repoRoot, "-c", "commit.gpgsign=false", "commit", "-qam", "Change under review");
  const headSha = gitIn(repoRoot, "rev-parse", "HEAD");
  const store = seedCheckRun("hand-back-probe", repoRoot, headSha, "coderabbit");
  const runId = "run-hand-back-probe";
  const submissionId = "submission-hand-back-probe";
  const captured = contextAt(headSha);
  captured.evidence.coderabbit = {
    source: ".coderabbit.yaml", digest: "a".repeat(64), enabled: true, state: "enabled", diagnostic: "enabled",
  };
  store.updateSubmissionCapture(submissionId, {
    context: workflowJson(captured), evidence: workflowJson(captured.evidence),
    fingerprint: submissionId, status: "running",
  }, Date.now());

  let now = Date.now();
  let executions = 0;
  let timedOutProbes = 0;
  let failProbe = true;
  const pool = new WorktreeManager(db, {
    occupancy: async paths => new Map(paths.map(path => [path, { status: "known", occupants: [] }])),
    git: new NativeWorktreeGit(async (bin, args, options) => {
      if (failProbe && executions > 0 && args.slice(2).join(" ") === "ls-remote --symref origin HEAD") {
        assert.equal(options?.timeoutMs, 30_000);
        timedOutProbes++;
        return { ...stubRun({ code: 1, stdout: "", stderr: "" }), outcomeUnknown: true, timedOut: true };
      }
      return runCommand(bin, args, options);
    }),
  });
  const leases = new CheckLeaseManager(db, { manager: pool, now: () => now });
  const runtime = new CheckRuntime(leases, {
    leaseStore: leaseRows,
    platform: () => ({ supported: true, note: "" }),
    supervise: async (input) => {
      executions++;
      gitIn(input.leasePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "moved HEAD during the check");
      return { result: { kind: "exited", exitCode: 2, output: "", truncatedBytes: 0 }, emptiness: "empty", supervisor: null };
    },
  });
  const engine = new WorkflowEngine(store, () => {}, {
    workflowPolicy: () => ({
      liveEnabled: false, repoAllowlist: [repoRoot], kindWorkflowDefaults: {},
      retention: { rawEvidenceDays: 30, completedRunDays: 180, maxCompletedRuns: 1_000 },
      checksEnabled: true, skipPassedJudges: true, autoTrustRepos: false, checkConcurrency: 2,
    }),
    workflowCommand: slot => ({ ...emptyWorkflowCommandView(slot), maxRuns: 1 }),
    checkDeps: attempt => ({
      codeRabbitProbe: async () => ({ command: "/fake/coderabbit", env: {}, error: null }),
      execute: runtime.executorFor(attempt),
    }),
    unresolvedCheckLease: (submission, node) => leases.unresolvedLeaseForNode(submission, node),
  });
  engine.start();
  try {
    engine.activateSubmission(submissionId);
    await waitFor(() => store.getRun(runId)?.status === "blocked", "CodeRabbit never blocked on hand-back", 60_000);
    const first = store.latestAttemptForNode(submissionId, "gate")!;
    assert.match(first.error ?? "", /network probe timeout: git ls-remote --symref origin HEAD timed out after 30 s/);
    assert.equal(timedOutProbes, 1);
    const lease = leaseRows.get(first.id)!;
    assert.equal(lease.cleanupState, "returning");
    assert.equal(lease.provider, "mission");
    assert.ok(lease.leaseId);
    const lookup = () => pool.lookupLease({ path: lease.leasePath, leaseId: lease.leaseId!, owner: { kind: "check", key: first.id } });
    const before = lookup();
    assert.equal(before.state, "active");

    now += 60_000;
    await leases.reclaimLeaked(runtime.groupRecovery);
    engine.resumeClearedCheckCleanup();

    assert.equal(timedOutProbes, 2, "reclamation did not retry the timed-out probe");
    assert.equal(leaseRows.get(first.id)?.cleanupState, "returning");
    assert.deepEqual(lookup(), before, "the failed probe changed native lease ownership");
    assert.ok(leases.pinnedPaths().includes(lease.leasePath));
    assert.equal(store.getRun(runId)?.currentPhase, "check_cleanup_unresolved");
    assert.equal(store.getRun(runId)?.status, "blocked");
    assert.equal(store.getSubmission(submissionId)?.status, "failed");
    const checkAttempts = store.listAttempts(submissionId).filter(attempt => attempt.nodeId === first.nodeId);
    assert.deepEqual(checkAttempts.map(attempt => attempt.id), [first.id]);
    assert.equal(executions, 1);
    assert.equal(store.checkRunsSpent(runId, "coderabbit", null), 0);
    assert.ok(!store.listEvents(runId).some(event =>
      event.kind === "check_cleanup_resolved" || event.kind === "command_action_required"));
  } finally {
    await engine.stop();
    failProbe = false;
    now += 120_000;
    await leases.reclaimLeaked(runtime.groupRecovery);
    await pool.stop();
  }
  const returned = leaseRows.get(store.latestAttemptForNode(submissionId, "gate")!.id)!;
  assert.equal(returned.cleanupState, "returned");
  assert.equal(pool.lookupLease({
    path: returned.leasePath,
    leaseId: returned.leaseId!,
    owner: { kind: "check", key: returned.attemptId },
  }).state, "released");
  assert.equal(gitIn(returned.leasePath, "rev-parse", "HEAD"), gitIn(repoRoot, "rev-parse", "origin/main"));
});

test("reclaims a partially removed Git check worktree and resumes the same submission", { skip: !SUPPORTED }, async (t) => {
  const { repoRoot, headSha } = gitRepo();
  const id = "interrupted-git-hand-back";
  const runId = `run-${id}`;
  const submissionId = `submission-${id}`;
  const activeId = `${id}-unrelated-active`;
  const store = seedCheckRun(id, repoRoot, headSha);
  const original = store.getSubmission(submissionId)!;

  // Git must not prune every broken registration in the shared repository.
  const otherBroken = join(home, `${id}-unrelated-prunable`);
  gitIn(repoRoot, "worktree", "add", "--detach", otherBroken, headSha);
  unlinkSync(join(otherBroken, ".git"));
  const registrations = () => gitIn(repoRoot, "worktree", "list", "--porcelain").split("\n\n");
  const registrationAt = (records: string[], path: string) =>
    records.find((record) => record.split("\n", 1)[0] === `worktree ${path}`);
  assert.match(registrationAt(registrations(), otherBroken) ?? "", /\nprunable /);

  let now = Date.now();
  const leases = new CheckLeaseManager(db, {
    acquisitionProvider: new GitCheckTreeProvider(),
    now: () => now,
  });
  const runtime = new CheckRuntime(leases, { leaseStore: leaseRows });
  const engine = new WorkflowEngine(store, () => {}, {
    retryBaseMs: 1,
    workflowPolicy: () => ({
      liveEnabled: false, repoAllowlist: [repoRoot], kindWorkflowDefaults: {},
      retention: { rawEvidenceDays: 30, completedRunDays: 180, maxCompletedRuns: 1_000 },
      checksEnabled: true, skipPassedJudges: true, autoTrustRepos: false, checkConcurrency: 2,
    }),
    workflowCommand: (slot) => ({ ...emptyWorkflowCommandView(slot),
      overrides: slot === "test" ? [{ repoRoot, command: PASSES }] : [] }),
    checkDeps: (attempt) => ({ execute: runtime.executorFor(attempt) }),
    unresolvedCheckLease: (submission, node) => leases.unresolvedLeaseForNode(submission, node),
  });
  let interruptedAttemptId: string | undefined;
  try {
    const activePath = await leases.acquireForAttempt({
      attemptId: activeId, submissionId: `${submissionId}-other`, nodeId: "gate",
      repoRoot, headSha, runClaim: false,
    });
    const activeLease = leaseRows.get(activeId)!;
    assert.equal(activeLease.cleanupState, "held");
    const activeEdit = join(activePath, "root.txt");
    writeFileSync(activeEdit, "unrelated in-flight edit\n");
    const before = registrations();

    // Model the exact on-disk interruption and timeout at the first hand-back only.
    // Acquisition, all subsequent removals, and the reclamation/engine paths are real.
    t.mock.method(GitCheckTreeProvider.prototype, "handBack", async (ref: import("../src/server/workflows/check-lease.ts").CheckTreeRef) => {
      interruptedAttemptId = ref.attemptId;
      unlinkSync(join(ref.leasePath, ".git"));
      return { ...stubRun({ code: null, stdout: "", stderr: "" }),
        outcomeUnknown: true, timedOut: true, timeoutMs: 30_000 };
    }, { times: 1 });

    engine.start();
    engine.activateSubmission(submissionId);
    await waitFor(() => store.getRun(runId)?.status === "blocked", "the run never blocked on Git hand-back", 60_000);
    assert.equal(store.getRun(runId)?.currentPhase, "check_cleanup_unresolved");
    const first = store.latestAttemptForNode(submissionId, "gate")!;
    assert.equal(first.id, interruptedAttemptId);
    assert.match(first.error ?? "", /exited 0.*timed out after 30 s/);
    assert.equal(first.verdict, null);
    const stranded = leaseRows.get(first.id)!;
    assert.equal(stranded.provider, "git");
    assert.equal(stranded.cleanupState, "returning");
    assert.ok(existsSync(join(stranded.leasePath, "packages/web/marker.txt")));
    assert.match(registrationAt(registrations(), stranded.leasePath) ?? "", /\nprunable /);

    now += 60_000;
    await leases.reclaimLeaked(runtime.groupRecovery);
    assert.equal(leaseRows.get(first.id)?.cleanupState, "returned", "the sweep did not settle the interrupted Git lease");
    assert.equal(leases.unresolvedLeaseForNode(submissionId, "gate"), false);
    assert.ok(!leases.pinnedPaths().includes(stranded.leasePath));
    assert.equal(existsSync(stranded.leasePath), false, "the residual checkout was left behind");
    assert.deepEqual(registrations(), before, "only the interrupted checkout's registration should disappear");
    assert.deepEqual(leaseRows.get(activeId), activeLease);
    assert.equal(readFileSync(activeEdit, "utf8"), "unrelated in-flight edit\n");
    assert.ok(existsSync(join(otherBroken, "root.txt")));

    engine.resumeClearedCheckCleanup();
    await waitFor(() => store.getRun(runId)?.status === "completed", "the original run did not complete after reclamation", 60_000);
    assert.deepEqual(store.listSubmissions(runId).map((submission) => submission.id), [submissionId]);
    const completed = store.getSubmission(submissionId)!;
    assert.equal(completed.round, original.round);
    assert.equal(completed.evidenceFingerprint, original.evidenceFingerprint);
    assert.deepEqual(completed.evidence, original.evidence);
    const retry = store.latestAttemptForNode(submissionId, "gate")!;
    assert.equal(retry.attempt, 2);
    assert.equal(retry.inputFingerprint, first.inputFingerprint);
    assert.equal((retry.output as { status: string }).status, "passed");
    assert.equal(gitIn(repoRoot, "rev-parse", "HEAD"), headSha);
  } finally {
    await engine.stop();
    store.cancelRun(runId, "test_cleanup");
    // A red run must not strand test rows for this file's shared leak assertion. All
    // checkouts and their Git metadata are under the suite's disposable home.
    leaseRows.delete(activeId);
    if (interruptedAttemptId) leaseRows.delete(interruptedAttemptId);
  }
});

/**
 * The defect this gate exists for is invisible without this test, because the happy path and
 * the broken path both end with "the check eventually finished".
 *
 * A retry is a FRESH attempt id, so it carries a fresh holder token and the pool has other
 * slots to give it - nothing about leasing would stop a second build starting while the first
 * attempt's group may still be writing into the first tree.
 *
 * The command here exits ZERO, deliberately. That is the shape the gate has to survive: if a
 * clean exit could carry a verdict past a stranded lease, this node would complete, the run
 * would go green, and the gate below would never be consulted at all - it is only ever reached
 * through the infrastructure path.
 */
test("an unresolved lease blocks the retry instead of taking a second tree", async () => {
  const { repoRoot, headSha } = gitRepo();
  const pool = fakePool(repoRoot, 3);
  const leases = new CheckLeaseManager(db, {
    verifyBase: verifyPinnedBase,
    acquisitionProvider: modeledProvider(pool.cli),
  });
  const runtime = new CheckRuntime(leases, {
    leaseStore: leaseRows,
    supervise: fixedSupervisor({
      result: { kind: "exited", exitCode: 0, output: "ok\n", truncatedBytes: 0 },
      emptiness: "unknown",
      supervisor: { pid: 424243, identity: "made-up" },
    }),
  });
  const store = seedCheckRun("gate-block", repoRoot, headSha);
  const engine = new WorkflowEngine(store, () => {}, {
    retryBaseMs: 1,
    workflowPolicy: () => ({
      liveEnabled: false,
      repoAllowlist: [repoRoot],
      kindWorkflowDefaults: { ship: null },
      retention: { rawEvidenceDays: 30, completedRunDays: 180, maxCompletedRuns: 1_000 },
      checksEnabled: true,
      skipPassedJudges: true,
      autoTrustRepos: false,
      checkConcurrency: 2,
    }),
    workflowCommand: (slot) => ({
      ...emptyWorkflowCommandView(slot),
      overrides: slot === "test" ? [{ repoRoot, command: PASSES }] : [],
    }),
    checkDeps: (attempt) => ({ execute: runtime.executorFor(attempt) }),
    unresolvedCheckLease: (submissionId, nodeId) => leases.unresolvedLeaseForNode(submissionId, nodeId),
  });
  engine.start();
  engine.activateSubmission("submission-gate-block");
  await waitFor(
    () => store.getRun("run-gate-block")?.status === "blocked",
    "the run never blocked on the unresolved lease",
  );
  await engine.stop();

  assert.equal(store.getRun("run-gate-block")?.currentPhase, "check_cleanup_unresolved");
  // The clean exit did NOT become a passing gate. Had it, the run would have completed rather
  // than blocked, and the stranded worktree would have gone unmentioned.
  assert.notEqual(store.getRun("run-gate-block")?.status, "completed");
  // No second attempt, and therefore no second tree.
  const attempts = store.listAttempts("submission-gate-block").filter((a) => a.nodeId === "gate");
  assert.equal(attempts.length, 1, "a retry was created behind an unresolved lease");
  assert.equal(attempts[0]?.state, "error", "a cleanup failure must not finish as a verdict");
  assert.equal(pool.calls.filter((c) => c.cmd === "get").length, 1, "a second pooled worktree was taken");
  assert.deepEqual(
    store.listEvents("run-gate-block").filter((e) => e.kind === "persona_retry_scheduled"),
    [],
    "the run scheduled a retry it had just refused",
  );
  assert.equal(
    store.listEvents("run-gate-block").filter((e) => e.kind === "check_cleanup_unresolved").length,
    1,
    "the block must be on the event log, not only in the phase",
  );

  // It is self-clearing, not terminal: reclamation proves the group gone and the tree goes home.
  await leases.reclaimLeaked(async () => "empty");
  assert.equal(leases.unresolvedLeaseForNode("submission-gate-block", "gate"), false);
  assert.deepEqual(pool.trees.filter((t) => t.state === "leased"), []);

  // And "self-clearing" has to mean the RUN clears, not just the lease. This assertion is the
  // one this test was missing: the tree went home, the fault was gone, and the run stayed
  // blocked forever because nothing continued it.
  engine.resumeClearedCheckCleanup();
  const resumed = store.getRun("run-gate-block");
  assert.equal(resumed?.status, "running", "the run stayed blocked after its cleanup resolved");
  assert.equal(resumed?.currentPhase, "persona_review");
  // The submission has to come back with it: a running run over a failed submission is
  // invisible to `listRunnableAttempts`, so the run would look alive and never execute.
  assert.equal(store.getSubmission("submission-gate-block")?.status, "running");
  // The retry the block withheld now exists - the SECOND attempt of the same node, carrying
  // the first one's fingerprint rather than a fresh review of different evidence.
  const afterResume = store.listAttempts("submission-gate-block").filter((a) => a.nodeId === "gate");
  assert.deepEqual(afterResume.map((a) => a.attempt), [1, 2]);
  assert.equal(afterResume[1]?.state, "retry_wait");
  assert.equal(afterResume[1]?.inputFingerprint, afterResume[0]?.inputFingerprint);
  assert.equal(
    store.listEvents("run-gate-block").filter((e) => e.kind === "check_cleanup_resolved").length,
    1,
    "the resume must be on the event log, not only in the phase",
  );

  // The sweep runs on a timer, so it will see this run again the moment before the retry
  // executes. A second pass must not grant a third attempt or a second resume event.
  engine.resumeClearedCheckCleanup();
  assert.deepEqual(
    store.listAttempts("submission-gate-block").filter((a) => a.nodeId === "gate").map((a) => a.attempt),
    [1, 2],
    "a second sweep granted an extra attempt",
  );
  assert.equal(
    store.listEvents("run-gate-block").filter((e) => e.kind === "check_cleanup_resolved").length,
    1,
  );
  store.cancelRun("run-gate-block", "test_cleanup", 99);
});


/**
 * Issue #1854 end to end: a passing check whose Git worktree hand-back was killed part-way, after
 * git had deleted the tree's `.git` file. The run blocks at `check_cleanup_unresolved`; the
 * reclamation pass has to account for the half-removed tree, and the workflow sweep has to carry
 * the run past the block to the check's real result.
 *
 * Every hand-back after the first is the real `GitCheckTreeProvider`, so the repair under test
 * is the shipped one. Only the first is replaced, by what a removal killed by its timeout leaves.
 */
test("a half-removed check worktree is reclaimed and the blocked run completes on the check's result", async () => {
  const { repoRoot, headSha } = gitRepo();
  const git = new GitCheckTreeProvider();
  let killedPath: string | null = null;
  const killedOnce: CheckTreeProvider = {
    kind: "mission",
    acquire: (input) => git.acquire(input),
    pin: (input) => git.pin(input),
    ownership: (ref) => git.ownership(ref),
    withLock: (root, fn) => git.withLock(root, fn),
    handBack: async (ref) => {
      if (killedPath !== null) return git.handBack(ref);
      killedPath = ref.leasePath;
      // `.git` and every entry except `packages/` are gone; the registration remains.
      for (const entry of readdirSync(ref.leasePath)) {
        if (entry !== "packages") rmSync(join(ref.leasePath, entry), { recursive: true, force: true });
      }
      return { ...stubRun({ code: 1, stdout: "", stderr: "" }), outcomeUnknown: true, timedOut: true };
    },
  };
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: killedOnce });
  const runtime = new CheckRuntime(leases, {
    leaseStore: leaseRows,
    platform: () => ({ supported: true, note: "" }),
    supervise: async ({ leasePath }) => {
      if (killedPath === null) {
        gitIn(leasePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "moved HEAD during the check");
      }
      return {
        result: { kind: "exited", exitCode: 0, output: "42 passing\n", truncatedBytes: 0 },
        emptiness: "empty",
        supervisor: null,
      };
    },
  });
  const store = seedCheckRun("half-removed", repoRoot, headSha);
  const engineFor = () => new WorkflowEngine(store, () => {}, {
    retryBaseMs: 1,
    workflowPolicy: () => ({
      liveEnabled: false,
      repoAllowlist: [repoRoot],
      kindWorkflowDefaults: { ship: null },
      retention: { rawEvidenceDays: 30, completedRunDays: 180, maxCompletedRuns: 1_000 },
      checksEnabled: true,
      skipPassedJudges: true, autoTrustRepos: false, checkConcurrency: 2,
    }),
    workflowCommand: (slot) => ({
      ...emptyWorkflowCommandView(slot),
      overrides: slot === "test" ? [{ repoRoot, command: PASSES }] : [],
    }),
    checkDeps: (attempt) => ({ execute: runtime.executorFor(attempt) }),
    unresolvedCheckLease: (submissionId, nodeId) => leases.unresolvedLeaseForNode(submissionId, nodeId),
  });

  const blocking = engineFor();
  blocking.start();
  blocking.activateSubmission("submission-half-removed");
  await waitFor(() => store.getRun("run-half-removed")?.status === "blocked", "the run never blocked");
  await blocking.stop();
  assert.equal(store.getRun("run-half-removed")?.currentPhase, "check_cleanup_unresolved");
  const first = store.latestAttemptForNode("submission-half-removed", "gate")!;
  assert.equal(leaseRows.get(first.id)?.cleanupState, "returning");
  const path = killedPath as unknown as string;
  assert.ok(existsSync(join(path, "packages")), "the fixture left no remnant");
  assert.equal(existsSync(join(path, ".git")), false);
  assert.match(gitIn(repoRoot, "worktree", "list", "--porcelain"), /prunable gitdir file points to non-existent location/);

  // A restarted daemon's reclamation pass, then the workflow sweep, then the retry runs.
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: killedOnce }).reclaimLeaked();
  assert.equal(leaseRows.get(first.id)?.cleanupState, "returned");
  assert.equal(existsSync(path), false, "the half-removed tree was left on disk");
  assert.ok(!gitIn(repoRoot, "worktree", "list", "--porcelain").includes(path), "the registration was left");

  const resuming = engineFor();
  resuming.start();
  try {
    resuming.resumeClearedCheckCleanup();
    assert.notEqual(store.getRun("run-half-removed")?.currentPhase, "check_cleanup_unresolved");
    await waitFor(
      () => store.getRun("run-half-removed")?.status === "completed",
      "the run did not proceed to the retried check's result",
    );
  } finally {
    await resuming.stop();
  }
  const attempts = store.listAttempts("submission-half-removed").filter((a) => a.nodeId === "gate");
  assert.deepEqual(attempts.map((a) => [a.attempt, a.state]), [[1, "error"], [2, "completed"]]);
  assert.ok(store.listEvents("run-half-removed").some((e) => e.kind === "check_cleanup_resolved"));
});

/**
 * The same block on a lease recorded before tree identities, whose remnant still holds the
 * checkout's files. Its directory cannot be proven to be the check's, so the run must not read
 * as self-clearing: it stays blocked, and its block says what a person has to do. Once they
 * have, the next reclamation pass and the next sweep carry the run on to its result.
 */
test("a pre-upgrade lease that cannot be proven keeps the run blocked and tells a person what to do", async () => {
  const { repoRoot, headSha } = gitRepo();
  const git = new GitCheckTreeProvider();
  let killedPath: string | null = null;
  const killedOnce: CheckTreeProvider = {
    kind: "mission",
    acquire: (input) => git.acquire(input),
    pin: (input) => git.pin(input),
    ownership: (ref) => git.ownership(ref),
    withLock: (root, fn) => git.withLock(root, fn),
    handBack: async (ref) => {
      if (killedPath !== null) return git.handBack(ref);
      killedPath = ref.leasePath;
      // The removal is killed after deleting `.git`; the checkout's own files remain.
      rmSync(join(ref.leasePath, ".git"));
      return { ...stubRun({ code: 1, stdout: "", stderr: "" }), outcomeUnknown: true, timedOut: true };
    },
  };
  const leases = new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: killedOnce });
  const runtime = new CheckRuntime(leases, {
    leaseStore: leaseRows,
    platform: () => ({ supported: true, note: "" }),
    supervise: async ({ leasePath }) => {
      if (killedPath === null) {
        gitIn(leasePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "moved HEAD during the check");
      }
      return {
        result: { kind: "exited", exitCode: 0, output: "42 passing\n", truncatedBytes: 0 },
        emptiness: "empty",
        supervisor: null,
      };
    },
  });
  const store = seedCheckRun("legacy-unproven", repoRoot, headSha);
  const engineFor = () => new WorkflowEngine(store, () => {}, {
    retryBaseMs: 1,
    workflowPolicy: () => ({
      liveEnabled: false,
      repoAllowlist: [repoRoot],
      kindWorkflowDefaults: { ship: null },
      retention: { rawEvidenceDays: 30, completedRunDays: 180, maxCompletedRuns: 1_000 },
      checksEnabled: true,
      skipPassedJudges: true, autoTrustRepos: false, checkConcurrency: 2,
    }),
    workflowCommand: (slot) => ({
      ...emptyWorkflowCommandView(slot),
      overrides: slot === "test" ? [{ repoRoot, command: PASSES }] : [],
    }),
    checkDeps: (attempt) => ({ execute: runtime.executorFor(attempt) }),
    unresolvedCheckLease: (submissionId, nodeId) => runtime.unresolvedLeaseForNode(submissionId, nodeId),
    checkCleanupAttention: (submissionId, nodeId) => runtime.cleanupAttentionForNode(submissionId, nodeId),
  });

  const blocking = engineFor();
  blocking.start();
  blocking.activateSubmission("submission-legacy-unproven");
  await waitFor(() => store.getRun("run-legacy-unproven")?.status === "blocked", "the run never blocked");
  await blocking.stop();
  const first = store.latestAttemptForNode("submission-legacy-unproven", "gate")!;
  // What a row from an earlier build looks like: no recorded tree identity.
  db.prepare("UPDATE workflow_check_leases SET tree_identity = NULL WHERE attempt_id = ?").run(first.id);
  const path = killedPath as unknown as string;
  const remnant = readdirSync(path).sort();
  assert.ok(remnant.length > 0, "the fixture left no remnant");

  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: killedOnce }).reclaimLeaked();
  assert.equal(leaseRows.get(first.id)?.cleanupState, "returning");
  assert.deepEqual(readdirSync(path).sort(), remnant, "an unproven remnant lost files");

  const sweeping = engineFor();
  sweeping.resumeClearedCheckCleanup();
  const blocked = store.getRun("run-legacy-unproven")!;
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.currentPhase, "check_cleanup_unresolved");
  const block = workflowCheckCleanupBlock({ status: blocked.status, phase: blocked.currentPhase, gateState: blocked.gateState });
  assert.match(block?.attention ?? "", /it holds files Git checked out for this attempt, but the directory itself cannot be proven/);
  assert.ok(block?.attention?.includes(`delete ${path}`), block?.attention ?? "");
  assert.equal(block?.nodeId, "gate");

  // The person deletes the leftover; reclamation settles the lease and the run goes on.
  rmSync(path, { recursive: true, force: true });
  await new CheckLeaseManager(db, { verifyBase: verifyPinnedBase, acquisitionProvider: killedOnce }).reclaimLeaked();
  assert.equal(leaseRows.get(first.id)?.cleanupState, "returned");
  sweeping.start();
  try {
    sweeping.resumeClearedCheckCleanup();
    await waitFor(
      () => store.getRun("run-legacy-unproven")?.status === "completed",
      "the run did not proceed once the person had acted",
    );
  } finally {
    await sweeping.stop();
  }
});

test("checks require the reviewed publication tree and cannot depend on a local report", { skip: !SUPPORTED }, async () => {
  const { captureWorkflowPublication } = await import("../src/server/workflows/publication.ts");
  const f = fixture();
  mkdirSync(join(f.repoRoot, "docs/reports/result"), { recursive: true });
  writeFileSync(join(f.repoRoot, "docs/reports/result/report.html"), "<!doctype html><title>Result</title><p>Local evidence</p>");
  const captured = await captureWorkflowPublication(f.repoRoot);
  const request = {
    slot: "test" as const, repoRoot: f.repoRoot, headSha: f.headSha, workingSubpath: "",
    publicationTreeOid: captured.publication.treeOid,
    command: [process.execPath, "-e", "require('node:fs').accessSync('docs/reports/result/report.html')"],
  };
  const dependent = await f.runtime.executorFor(attemptRef())(request);
  assert.equal(dependent.kind, "exited");
  assert.notEqual(dependent.kind === "exited" && dependent.exitCode, 0,
    "a check cannot pass by reading an excluded local fixture");
  const success = await f.runtime.executorFor(attemptRef())({ ...request, command: PASSES });
  assert.equal(success.kind, "exited");
  assert.equal(success.kind === "exited" && success.exitCode, 0);
  writeFileSync(join(f.repoRoot, "required-source.ts"), "export {};\n");
  const changed = await captureWorkflowPublication(f.repoRoot);
  const poolCallsBeforeMismatch = f.pool.calls.length;
  const mismatch = await f.runtime.executorFor(attemptRef())({
    ...request, command: PASSES, publicationTreeOid: changed.publication.treeOid,
  });
  assert.equal(mismatch.kind, "infrastructure");
  assert.match(mismatch.kind === "infrastructure" ? mismatch.reason : "", /Commit the required deliverables/);
  assert.equal(f.pool.calls.length, poolCallsBeforeMismatch,
    "a publication mismatch must not acquire a worktree or begin its dependency claim");

  // A pre-commit review runs the required source from its publication snapshot. Retained
  // report bytes remain available to Personas, but can never become a Command's fixture.
  const { captureReviewSnapshot } = await import("../src/server/git/review-snapshot.ts");
  const persisted = await captureWorkflowPublication(f.repoRoot, [], { objectStorage: "repository" });
  const snapshot = await captureReviewSnapshot(f.repoRoot, Date.now(), {
    treeOid: persisted.publication.treeOid, headOid: persisted.headOid,
  });
  const reviewed = await f.runtime.executorFor(attemptRef())({
    ...request,
    headSha: snapshot.commitOid,
    publicationTreeOid: persisted.publication.treeOid,
    command: [process.execPath, "-e", "const fs = require('node:fs'); require('node:assert/strict').equal(fs.readFileSync('required-source.ts', 'utf8'), 'export {};\\n'); if (fs.existsSync('docs/reports/result/report.html')) process.exit(1)"],
  });
  assert.equal(reviewed.kind, "exited");
  assert.equal(reviewed.kind === "exited" && reviewed.exitCode, 0);
});

// ---- CodeRabbit coverage is checked against the pinned diff ----------------

/**
 * CLI 0.9.2 stopped printing `unreviewedFileCount` and prints `reviewedFiles` instead, and every
 * real review then blocked as "Invalid CodeRabbit completion/gate". A fake CLI prints that
 * exact completion shape here, so the runtime has to list the pinned diff and accept it.
 */
function codeRabbitRun(id: string, reviewedFiles: string[]) {
  const f = fixture();
  const git = (...args: string[]) => execFileSync("git", ["-C", f.repoRoot, ...args], { stdio: "pipe" }).toString().trim();
  const base = f.headSha;
  // A modification, an addition and a deletion: the deletion is allowed but never required.
  writeFileSync(join(f.repoRoot, "root.txt"), "changed\n");
  writeFileSync(join(f.repoRoot, "added.ts"), "export const added = 1;\n");
  git("rm", "-q", "packages/web/marker.txt");
  git("add", "-A");
  git("commit", "-qm", "feature");
  const head = git("rev-parse", "HEAD");
  const store = seedCheckRun(id, f.repoRoot, head, "coderabbit");
  const ref = { runId: `run-${id}`, submissionId: `submission-${id}`, attemptId: `attempt-${id}`, nodeId: "gate" };
  store.insertAttempt({ id: ref.attemptId, submissionId: ref.submissionId, nodeId: "gate", attempt: 1,
    state: "running", persona: null, inputFingerprint: id, now: 4 });
  const complete = { type: "complete", status: "review_completed", findings: 0,
    gate: { threshold: "major", status: "passed", blockingFindings: 0 },
    reviewedFiles, outcome: "completed", message: "Review completed" };
  const stdout = [{ type: "status", phase: "setup", status: "setting_up" }, { type: "heartbeat", status: "reviewing" }, complete]
    .map((event) => JSON.stringify(event)).join("\n") + "\n";
  return { f, ref, store, request: {
    slot: "coderabbit" as const,
    command: [process.execPath, "-e", `process.stdout.write(${JSON.stringify(stdout)})`],
    repoRoot: f.repoRoot, workingSubpath: "", headSha: head,
    coderabbit: { interpreterVersion: 1 as const,
      yaml: { source: ".coderabbit.yaml" as const, digest: null, enabled: true, state: "enabled" as const, diagnostic: "fixture" },
      baseRef: "main", baseTip: base, mergeBase: base, head, empty: false, severity: "major" as const,
      ruleRevision: 1, timeoutMs: 30_000, maxRuns: 10, error: null },
  } };
}

test("a reviewedFiles completion covering the pinned diff is a complete review", { skip: !SUPPORTED }, async () => {
  const { ref, store, f, request } = codeRabbitRun("coderabbit-reviewed-files", ["added.ts", "root.txt"]);
  const outcome = await f.runtime.executorFor(ref)(request);
  assert.equal(outcome.kind, "exited");
  if (outcome.kind !== "exited") return;
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.review?.status, "complete", outcome.review?.diagnostic);
  assert.match(outcome.review!.diagnostic, /Complete CodeRabbit review: 0 findings/);
  store.cancelRun(ref.runId, "test_cleanup", 99);
});

test("a reviewedFiles completion that skipped a changed file is incomplete", { skip: !SUPPORTED }, async () => {
  const { ref, store, f, request } = codeRabbitRun("coderabbit-reviewed-files-missed", ["root.txt"]);
  const outcome = await f.runtime.executorFor(ref)(request);
  assert.equal(outcome.kind, "exited");
  if (outcome.kind !== "exited") return;
  assert.equal(outcome.review?.status, "incomplete");
  assert.match(outcome.review!.diagnostic, /1 of 2 changed files not reviewed/);
  store.cancelRun(ref.runId, "test_cleanup", 99);
});

test("changed paths that cannot be listed are infrastructure, before any tree is leased", { skip: !SUPPORTED }, async () => {
  const { ref, store, f, request } = codeRabbitRun("coderabbit-changed-paths-unavailable", []);
  const runtime = new CheckRuntime(f.leases, { leaseStore: leaseRows, teardown: TEARDOWN, timeoutMs: 30_000,
    changedPaths: async () => { throw new Error("git refused"); } });
  const outcome = await runtime.executorFor(ref)(request);
  assert.equal(outcome.kind, "infrastructure");
  if (outcome.kind !== "infrastructure") return;
  assert.equal(outcome.started, false);
  assert.match(outcome.reason, /changed files could not be listed: git refused/);
  assert.deepEqual(f.pool.calls.filter((call) => call.cmd === "get"), []);
  store.cancelRun(ref.runId, "test_cleanup", 99);
});

test('an already aborted check acquires no worktree and never reaches platform lookup or supervision', async () => {
  const f = fixture();
  const calls: string[] = [];
  const runtime = new CheckRuntime(f.leases, {
    leaseStore: leaseRows,
    platform: () => { calls.push('platform'); return {supported: false, note: 'must not probe'}; },
    supervise: async () => { throw new Error('must not spawn'); },
  });
  const shutdown = new AbortController();
  shutdown.abort();
  const outcome = await runtime.executorFor(attemptRef())({slot: 'test', command: PASSES,
    repoRoot: f.repoRoot, workingSubpath: '', headSha: f.headSha, signal: shutdown.signal});
  assert.deepEqual(outcome, {kind: 'infrastructure', started: false,
    reason: 'check interrupted because Mission Control is shutting down'});
  assert.deepEqual(calls, []);
  assert.deepEqual(f.pool.calls, []);
  assert.deepEqual(liveRows(), []);
});

// ---- Lease-owned slot state: a proved run's result stands ------------------


/**
 * A native pool over a real clone, whose hand-back can be made to fail: while `failProbe` is
 * set, the remote-default probe every return asks first answers as a timeout, which leaves the
 * slot leased and the lease live, exactly as the field's 30-second probe timeout does.
 */
function provedRunHarness(prefix: string, command: (leasePath: string) => Promise<void> | void = () => {},
  emptiness: CheckSpawnOutcome["emptiness"] = "empty", exitCode = 0) {
  const { clone: repoRoot } = originAndCloneAt(mkdtempSync(join(home, prefix)));
  const headSha = gitIn(repoRoot, "rev-parse", "HEAD");
  const failProbe = { value: true };
  let now = Date.now();
  const pool = new WorktreeManager(db, {
    occupancy: async paths => new Map(paths.map(path => [path, { status: "known", occupants: [] }])),
    git: new NativeWorktreeGit(async (bin, args, options) => {
      if (failProbe.value && args.slice(2).join(" ") === "ls-remote --symref origin HEAD") {
        return { ...stubRun({ code: 1, stdout: "", stderr: "" }), outcomeUnknown: true, timedOut: true };
      }
      return runCommand(bin, args, options);
    }),
  });
  const leases = new CheckLeaseManager(db, { manager: pool, now: () => now });
  const runtime = new CheckRuntime(leases, {
    leaseStore: leaseRows,
    platform: () => ({ supported: true, note: "" }),
    supervise: async (request) => {
      await command(request.leasePath);
      return { result: { kind: "exited", exitCode, output: exitCode === 0 ? "42 passing\n" : "1 failing\n", truncatedBytes: 0 }, emptiness, supervisor: null };
    },
  });
  /** Let the hand-back succeed and reclaim the lease, so no test ends holding it. */
  const settle = async () => {
    failProbe.value = false;
    now += 3_600_000;
    await leases.reclaimLeaked(async () => "empty");
    await pool.settleReplacements();
    await pool.stop();
  };
  return { repoRoot, headSha, pool, leases, runtime, failProbe, settle };
}

function provedRunRequest(h: { repoRoot: string; headSha: string }) {
  return { slot: "test" as const, command: PASSES, repoRoot: h.repoRoot, workingSubpath: "", headSha: h.headSha };
}

test("by default a proved run whose hand-back fails reports exited 0 with handBack", async () => {
  const h = provedRunHarness("proved-run-");
  const ref = attemptRef();
  try {
    const outcome = await h.runtime.executorFor(ref)(provedRunRequest(h));
    assert.equal(outcome.kind, "exited", JSON.stringify(outcome));
    assert.equal(outcome.kind === "exited" && outcome.exitCode, 0);
    assert.match(outcome.kind === "exited" ? outcome.handBack?.reason ?? "" : "", /could not be handed back/);
    // Nothing was given up to report it: the lease stays live for reclamation's retries.
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returning");
    assert.equal(h.leases.unresolvedLeaseForNode(ref.submissionId, ref.nodeId), true);
  } finally {
    await h.settle();
  }
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});

test("a proved older check keeps its lease for operator recovery of unverified env files", async () => {
  let envPath: string | undefined;
  const h = provedRunHarness("env-ownership-hand-back-", (path) => {
    db.prepare("UPDATE worktree_slots SET lease_env_copies = NULL WHERE path = ?").run(path);
    envPath = join(path, ".env.local");
    writeFileSync(envPath, "FROM=fixture\n");
  });
  h.failProbe.value = false;
  const ref = attemptRef();
  try {
    const outcome = await h.runtime.executorFor(ref)(provedRunRequest(h));
    assert.equal(outcome.kind, "exited", JSON.stringify(outcome));
    assert.equal(outcome.kind === "exited" && outcome.exitCode, 0);
    const handBack = outcome.kind === "exited" ? outcome.handBack : undefined;
    assert.equal(handBack?.ok, false);
    assert.doesNotMatch(handBack?.reason ?? "", /being rebuilt/);
    const recovery = /untracked env files with unknown ownership.*before retrying return/;
    assert.match(handBack?.reason ?? "", recovery);
    const row = leaseRows.get(ref.attemptId);
    assert.equal(row?.cleanupState, "returning");
    assert.match(row?.attention ?? "", recovery);
    assert.equal(h.leases.unresolvedLeaseForNode(ref.submissionId, ref.nodeId), true);
    const [slot] = h.pool.store.slots().filter(row => row.activeOwnerKey === ref.attemptId);
    assert.equal(slot?.state, "quarantined");
    assert.equal(slot.quarantineCategory, "env-ownership");
    assert.equal(readFileSync(envPath!, "utf8"), "FROM=fixture\n");
  } finally {
    if (envPath) rmSync(envPath, { force: true });
    await h.settle();
  }
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
  assert.equal(leaseRows.get(ref.attemptId)?.attention, null);
});

test("lease-owned slot state: a proved run that failed keeps its failing exit when the hand-back fails", async () => {
  const h = provedRunHarness("proved-failing-run-", () => {}, "empty", 1);
  const ref = attemptRef();
  try {
    const outcome = await h.runtime.executorFor(ref)(provedRunRequest(h));
    assert.equal(outcome.kind, "exited", JSON.stringify(outcome));
    assert.equal(outcome.kind === "exited" && outcome.exitCode, 1, "a failing verdict stands too");
    assert.match(outcome.kind === "exited" ? outcome.output : "", /1 failing/);
    assert.match(outcome.kind === "exited" ? outcome.handBack?.reason ?? "" : "", /could not be handed back/);
  } finally {
    await h.settle();
  }
});

for (const [unproved, command, emptiness] of [
  ["a HEAD the command moved", (path: string) => {
    gitIn(path, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "-q", "--allow-empty", "-m", "moved under the check");
  }, "empty"],
  ["a lease the pool no longer names", () => {
    db.prepare("UPDATE worktree_slots SET active_owner_key = 'another-attempt' WHERE active_owner_kind = 'check'").run();
  }, "empty"],
  ["a process that outlived the command", () => {}, "not-empty"],
] as const) {
  test(`lease-owned slot state: ${unproved} keeps the withhold path`, async () => {
    const h = provedRunHarness("unproved-run-", command, emptiness);
    const ref = attemptRef();
    try {
      const outcome = await h.runtime.executorFor(ref)(provedRunRequest(h));
      assert.equal(outcome.kind, "infrastructure", JSON.stringify(outcome));
      assert.equal(outcome.kind === "infrastructure" && outcome.cleanupFailed, true);
    } finally {
      if (unproved === "a lease the pool no longer names") {
        // The row cannot be reclaimed through a pool that no longer names it; drop it by hand.
        db.prepare("UPDATE workflow_check_leases SET cleanup_state = 'lost' WHERE attempt_id = ?").run(ref.attemptId);
      }
      await h.settle();
    }
  });
}

/**
 * A directory a test makes read-only so the return cannot delete what is in it. Root ignores
 * directory permissions, so these cases are skipped there. `restore` makes it writable again
 * before the harness settles, whatever an assertion did first.
 */
const READ_ONLY_DIRECTORIES_ENFORCED = process.getuid?.() !== 0;

function readOnlyOutput() {
  const locked: string[] = [];
  return {
    make(path: string) {
      const directory = join(path, "locked", "read-only");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "file"), "kept");
      chmodSync(directory, 0o555);
      locked.push(directory);
    },
    restore() {
      for (const directory of locked) if (existsSync(directory)) chmodSync(directory, 0o755);
    },
  };
}

test("lease-owned slot state: a hand-back that quarantines lets the lease go to the pool's rebuild",
  { skip: !READ_ONLY_DIRECTORIES_ENFORCED && "root ignores directory permissions" }, async () => {
  // The command leaves ignored output that cannot be deleted, so the return quarantines the slot.
  const output = readOnlyOutput();
  const h = provedRunHarness("quarantined-hand-back-", (path) => output.make(path));
  appendFileSync(join(h.repoRoot, ".git", "info", "exclude"), "\nlocked/\n");
  h.failProbe.value = false;
  const ref = attemptRef();
  try {
    const outcome = await h.runtime.executorFor(ref)(provedRunRequest(h));
    assert.equal(outcome.kind, "exited", JSON.stringify(outcome));
    assert.equal(outcome.kind === "exited" && outcome.exitCode, 0, "the verdict stands");
    // The pool took the slot over, and the check row still says its worktree is being cleaned up.
    const handBack = outcome.kind === "exited" ? outcome.handBack : undefined;
    assert.equal(handBack?.ok, false);
    assert.match(handBack?.reason ?? "", /^the slot is being rebuilt: /);
    assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
    const [slot] = h.pool.store.slots().filter(row => row.activeOwnerKey === ref.attemptId);
    assert.equal(slot?.state, "quarantined");
    // Its lease is stale now: once the files can be removed, maintenance rebuilds the slot.
    output.restore();
    assert.equal((await h.pool.rebuildSlot(slot!.id, "fixture")).outcome, "refused",
      "an observation quarantine first gets its recovery window");
    db.prepare("UPDATE worktree_slots SET quarantine_category = 'state' WHERE id = ?").run(slot!.id);
    assert.equal((await h.pool.rebuildSlot(slot!.id, "fixture")).outcome, "removed");
    assert.equal(existsSync(slot!.path), false);
  } finally {
    output.restore();
    await h.settle();
  }
});

test("lease-owned slot state: an unproved run whose hand-back quarantines is still withheld",
  { skip: !READ_ONLY_DIRECTORIES_ENFORCED && "root ignores directory permissions" }, async () => {
  // The command moves HEAD, so the run is not proved, and leaves files the return cannot delete.
  const output = readOnlyOutput();
  const h = provedRunHarness("unproved-quarantined-hand-back-", (path) => {
    gitIn(path, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "-q", "--allow-empty", "-m", "moved under the check");
    output.make(path);
  });
  appendFileSync(join(h.repoRoot, ".git", "info", "exclude"), "\nlocked/\n");
  h.failProbe.value = false;
  const ref = attemptRef();
  try {
    const outcome = await h.runtime.executorFor(ref)(provedRunRequest(h));
    assert.equal(outcome.kind, "infrastructure", JSON.stringify(outcome));
    assert.equal(outcome.kind === "infrastructure" && outcome.cleanupFailed, true);
    assert.match(outcome.kind === "infrastructure" ? outcome.reason : "",
      /exited 0, but its result is withheld .*the pool took its slot to rebuild it/);
    const [slot] = h.pool.store.slots().filter(row => row.activeOwnerKey === ref.attemptId);
    assert.equal(slot?.state, "quarantined", "the pool still rebuilds the slot");
  } finally {
    output.restore();
    await h.settle();
  }
});

test("lease-owned slot state: the engine reports a proved run's verdict instead of blocking on cleanup", async () => {
  const h = provedRunHarness("proved-run-engine-");
  const id = "proved-run-engine";
  const store = seedCheckRun(id, h.repoRoot, h.headSha);
  const runId = `run-${id}`;
  const submissionId = `submission-${id}`;
  const engine = new WorkflowEngine(store, () => {}, {
    workflowPolicy: () => ({
      liveEnabled: false, repoAllowlist: [h.repoRoot], kindWorkflowDefaults: {},
      retention: { rawEvidenceDays: 30, completedRunDays: 180, maxCompletedRuns: 1_000 },
      checksEnabled: true, skipPassedJudges: true, autoTrustRepos: false, checkConcurrency: 2,
    }),
    workflowCommand: slot => ({ ...emptyWorkflowCommandView(slot), maxRuns: 1, defaultCommand: PASSES }),
    checkDeps: attempt => ({ execute: h.runtime.executorFor(attempt) }),
    unresolvedCheckLease: (submission, node) => h.leases.unresolvedLeaseForNode(submission, node),
  });
  engine.start();
  try {
    engine.activateSubmission(submissionId);
    await waitFor(() => store.getRun(runId)?.status === "completed" || store.getRun(runId)?.status === "blocked",
      "the run never settled", 60_000);
    assert.equal(store.getRun(runId)?.status, "completed", store.getRun(runId)?.currentPhase);
    assert.ok(!store.listEvents(runId).some(event => event.kind === "check_cleanup_unresolved"));
    const attempt = store.latestAttemptForNode(submissionId, "gate")!;
    const output = attempt.output as { status?: string; handBack?: { ok: boolean; reason: string } };
    assert.equal(output.status, "passed");
    assert.equal(output.handBack?.ok, false);
    assert.match(output.handBack?.reason ?? "", /could not be handed back/);
  } finally {
    await engine.stop();
    await h.settle();
  }
});

test("a check that crosses the live deadline during lease preparation releases its tree without spawning", { skip: !SUPPORTED }, async (t) => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  // Model the later supervisor gate: the result would still be a drain refusal if the early guard regressed.
  const supervise = t.mock.fn(async () => { throw new LiveRunDraining(); });
  const f = fixture({ supervise });
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const acquire = f.leases.acquireForAttempt.bind(f.leases);
  t.mock.method(f.leases, "acquireForAttempt", async (...args: Parameters<typeof acquire>) => {
    const path = await acquire(...args);
    admitting = false;
    return path;
  });
  const { ref, result } = run(f);
  await assert.rejects(result, LiveRunDraining);
  assert.equal(supervise.mock.callCount(), 0);
  assert.equal(leaseRows.get(ref.attemptId), null);
  assert.deepEqual(f.pool.trees.filter(tree => tree.state === "leased"), []);
});

for (const discardFails of [false, true]) test(`expiry at the supervisor gate returns the lease (${discardFails ? "capture discard fails" : "retryable"})`, { skip: !SUPPORTED }, async (t) => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  const f = fixture();
  const outputRoot = join(home, `deferred-command-output-${seq++}`);
  const artifacts = new WorkflowCommandArtifactService(db, outputRoot);
  if (discardFails) {
    const begin = artifacts.beginCapture.bind(artifacts);
    t.mock.method(artifacts, "beginCapture", (...args: Parameters<typeof begin>) => {
      const capture = begin(...args);
      const discard = capture.discardUnstarted.bind(capture);
      t.mock.method(capture, "discardUnstarted", () => {
        discard();
        throw new Error("capture discard failed");
      });
      return capture;
    });
  }
  const runtime = new CheckRuntime(f.leases, { artifacts, leaseStore: leaseRows, teardown: TEARDOWN, timeoutMs: 30_000 });
  const marker = join(f.repoRoot, "command-ran");
  let admitting = true;
  let deferredPid: number | undefined;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const record = f.leases.processes.record.bind(f.leases.processes);
  t.mock.method(f.leases.processes, "record", (...args: Parameters<typeof record>) => {
    record(...args);
    if (deferredPid === undefined) {
      deferredPid = args[1];
      admitting = false;
    }
  });
  const ref = { ...attemptRef(), runId: `run-deferred-command-${seq++}` };
  const request = { command: [process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker], ref };
  const result = run({ ...f, runtime }, request).result;
  if (discardFails) {
    const outcome = await result;
    assert.equal(outcome.kind, "infrastructure");
    assert.equal(outcome.cleanupFailed, true);
    assert.equal(outcome.ranNothing, true);
    assert.equal(outcome.started, false);
    assert.match(outcome.reason, /capture discard failed/);
  } else await assert.rejects(result, LiveRunDraining);
  assert.ok(deferredPid, "the supervisor reached the gate");
  assert.equal(processStartIdentity(deferredPid), null, "the unreleased supervisor has stopped");
  assert.equal(existsSync(marker), false, "the gate did not release the command");
  assert.equal(leaseRows.get(ref.attemptId), null, "no returned lease can block retrying this attempt");
  assert.ok(f.pool.calls.some(call => call.cmd === "return"), "the provider confirmed the lease was returned");
  assert.deepEqual(f.pool.trees.filter(tree => tree.state === "leased"), []);
  assert.deepEqual(artifacts.listForAttempt(ref.attemptId), []);
  assert.deepEqual(readdirSync(join(outputRoot, ".tmp")), []);
  assert.equal(db.prepare("SELECT 1 FROM workflow_command_artifact_reservations WHERE attempt_id = ?").get(ref.attemptId), undefined);

  admitting = true;
  const retry = await run({ ...f, runtime }, request).result;
  assert.equal(retry.kind, "exited");
  assert.ok(existsSync(marker), "the deferred command ran after admission reopened");
  assert.equal(leaseRows.get(ref.attemptId)?.cleanupState, "returned");
});
