import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deferred } from "./helpers/deferred.ts";
import { tempDir } from "./temp-root.mjs";

// Isolate the daemon's SQLite DB before anything reads config/db.
process.env.HARNESS_HOME = tempDir("harness-driver-git-");
const { Registry } = await import("../src/server/registry.ts");
const { pollOnce, refreshDriverGit } = await import("../src/server/discovery/poller.ts");
const { pollAndReconcilePrs } = await import("../src/server/pr.ts");

/**
 * What is at stake: a driver-run session's PR chip.
 *
 * A pane-backed session's `gitBranch` is re-read from its cwd on every discovery sweep, so
 * it follows the agent onto whatever branch it cuts. A driver-run session never passes
 * through that sweep - it is registered once, from `wt.branch` at dispatch - and a pooled
 * worktree is routinely leased with NO branch. So the field stayed null for the life of the
 * session while the agent worked on, and opened a pull request from, a branch nobody could
 * see. `prPollTargets` reported `branch: null`, the poller never spent a `gh` call on it,
 * and the chip never appeared.
 *
 * The retraction is the half that makes it worse than a missing decoration: a session that
 * is in neither `found` nor `skip` is read by `reconcilePrs` as "provably no PR", so a chip
 * the hook had set optimistically was actively wiped ~20s later.
 */

const PR = "https://github.com/o/r/pull/264";
const BRANCH = "mancej/topbar-responsive-ladder";

function gitSnapshot(branch: string | null) {
  return { branch };
}

function sdkSession(reg: InstanceType<typeof Registry>, over: { gitBranch?: string | null } = {}) {
  return reg.registerSdkSession({
    id: "sdk:one",
    agent: "claude",
    name: "embedded",
    cwd: "/wt/pooled",
    gitBranch: over.gitBranch ?? null,
  });
}

test("a driver-run session adopts a branch cut after it launched", async () => {
  const reg = new Registry();
  sdkSession(reg);
  assert.equal(reg.snapshot().sessions[0]?.gitBranch, null, "leased with no branch");

  // The agent cuts its feature branch mid-run; the next sweep re-reads the checkout.
  await refreshDriverGit(reg, async () => gitSnapshot(BRANCH));

  assert.equal(reg.snapshot().sessions[0]?.gitBranch, BRANCH);
});

test("the adopted branch is what makes the PR poller ask, and the chip appear", async () => {
  const reg = new Registry();
  sdkSession(reg);

  const asked: string[] = [];
  const lookup = async (_cwd: string, branch: string) => {
    asked.push(branch);
    return {
      url: PR,
      number: 264,
      state: "open" as const,
      checks: null,
      createdAt: 1,
      mergedAt: null,
      headSha: "abc",
      worktreeHeadSha: "abc",
    };
  };

  // Before the refresh: branch is null, so the poller has nothing to ask about.
  await pollAndReconcilePrs(reg, lookup, async () => null);
  assert.deepEqual(asked, [], "no gh call for a session with no branch");
  assert.equal(reg.snapshot().sessions[0]?.prUrl, null);

  // After it: the branch is real, so the PR is found and the chip is set.
  await refreshDriverGit(reg, async () => gitSnapshot(BRANCH));
  await pollAndReconcilePrs(reg, lookup, async () => null);

  assert.deepEqual(asked, [BRANCH], "the adopted branch is what gets queried");
  const s = reg.snapshot().sessions[0];
  assert.equal(s?.prUrl, PR);
  assert.equal(s?.prNumber, 264);
  assert.equal(s?.prState, "open");
});

test("a detached HEAD reads as no branch, and does not invent one", async () => {
  const reg = new Registry();
  sdkSession(reg, { gitBranch: BRANCH });

  // `branchFromHead` returns null for a detached checkout - every `git rebase` passes
  // through one. Null must overwrite, exactly as it does for a pane-backed session, so the
  // first REAL branch is later adopted in place rather than looking like a branch change.
  await refreshDriverGit(reg, async () => gitSnapshot(null));

  assert.equal(reg.snapshot().sessions[0]?.gitBranch, null);
});

test("the refresh is scoped to driver-run sessions and never touches a pane-backed one", async () => {
  const reg = new Registry();
  reg.applyDiscovery([
    {
      syntheticId: "proc:ttys1:1:0",
      agent: "claude",
      name: "paned",
      nameSource: "process",
      cwd: "/wt/paned",
      gitBranch: "mancej/from-the-sweep",
      gitRoot: null,
      repoRoot: null,
      pid: 1,
      tty: "ttys1",
      terminals: [],
      startedAt: 0,
    },
  ]);
  sdkSession(reg);

  const read = async (cwd: string) => {
    // The sweep already answered for the pane-backed session; asking again here would be a
    // second answer to the same question, on a different cadence.
    assert.equal(cwd, "/wt/pooled", "only the driver-run session's checkout is re-read");
    return gitSnapshot(BRANCH);
  };
  await refreshDriverGit(reg, read);

  const byId = new Map(reg.snapshot().sessions.map((s) => [s.id, s]));
  assert.equal(byId.get("proc:ttys1:1:0")?.gitBranch, "mancej/from-the-sweep");
  assert.equal(byId.get("sdk:one")?.gitBranch, BRANCH);
});

test("an unchanged Git snapshot emits nothing", async () => {
  const reg = new Registry();
  sdkSession(reg, { gitBranch: BRANCH });

  let emitted = 0;
  reg.on("event", (e: { type: string }) => {
    if (e.type === "session_upsert") emitted++;
  });
  await refreshDriverGit(reg, async () => gitSnapshot(BRANCH));

  assert.equal(emitted, 0, "steady Git state must not churn SSE on every 1.5s tick");
});

test("an unchanged Git snapshot is still the session's heartbeat: a copy carries the newer lastSeen and nothing is emitted", async () => {
  const reg = new Registry();
  // Registered long ago, so a refresh's `now` is distinguishable from the registration time.
  reg.registerSdkSession({ id: "sdk:one", agent: "claude", name: "embedded", cwd: "/wt/pooled", gitBranch: BRANCH, now: 1_000 });
  const held = reg.getSession("sdk:one")!;
  assert.equal(held.lastSeen, 1_000);

  let emitted = 0;
  reg.on("event", (e: { type: string }) => {
    if (e.type === "session_upsert") emitted++;
  });
  await refreshDriverGit(reg, async () => gitSnapshot(BRANCH));

  const current = reg.getSession("sdk:one")!;
  assert.ok(current.lastSeen > 1_000, "a refresh that finds the branch unchanged still advances lastSeen");
  assert.equal(held.lastSeen, 1_000, "the stored session is replaced by a copy, never mutated in place");
  assert.notEqual(current, held);
  // `lastSeen` is `alwaysEqual` in SESSION_FIELD_COMPARATORS: it moves on every sweep by
  // definition, so it never emits on its own.
  assert.equal(emitted, 0);
});


test("a failed terminal sweep does not skip the driver Git refresh", async () => {
  const reg = new Registry();
  sdkSession(reg);

  const previousError = console.error;
  console.error = () => {};
  try {
    await pollOnce(
      reg,
      async () => {
        throw new Error("terminal backend unavailable");
      },
      (registry) => refreshDriverGit(registry, async () => gitSnapshot(BRANCH)),
    );
  } finally {
    console.error = previousError;
  }

  assert.equal(reg.snapshot().sessions[0]?.gitBranch, BRANCH);
});

test("the production refresh yields the event loop while reading 24 linked checkouts", async () => {
  const reg = new Registry();
  const root = tempDir("driver-git-worktrees-");
  for (let i = 0; i < 24; i++) {
    const cwd = join(root, String(i));
    const admin = join(root, `admin-${i}`);
    mkdirSync(cwd);
    mkdirSync(admin);
    writeFileSync(join(cwd, ".git"), `gitdir: ../admin-${i}\n`);
    writeFileSync(join(admin, "HEAD"), `ref: refs/heads/topic/${i}\n`);
    reg.registerSdkSession({ id: `sdk:${i}`, agent: "claude", name: "linked", cwd, gitBranch: null });
  }
  let serviced = false;
  setImmediate(() => { serviced = true; });
  await refreshDriverGit(reg);
  assert.ok(serviced, "the daemon must service queued work during Git I/O");
  for (const session of reg.snapshot().sessions) {
    assert.equal(session.gitBranch, `topic/${session.id.slice(4)}`);
  }
});

test("sessions sharing a checkout use one fresh read on each tick", async () => {
  const reg = new Registry();
  sdkSession(reg);
  reg.registerSdkSession({ id: "sdk:two", agent: "claude", name: "second", cwd: "/wt/pooled", gitBranch: null });
  let reads = 0;
  const read = async () => ({ branch: `branch-${++reads}` });
  for (let tick = 1; tick <= 2; tick++) {
    await refreshDriverGit(reg, read);
    assert.equal(reads, tick);
    assert.deepEqual(reg.snapshot().sessions.map(s => s.gitBranch), [`branch-${tick}`, `branch-${tick}`]);
  }
});

test("daemon timers run while checkout HEAD I/O is stalled", { skip: process.platform === "win32" }, async () => {
  const reg = new Registry();
  const cwd = tempDir("driver-git-slow-");
  reg.registerSdkSession({ id: "sdk:slow", agent: "claude", name: "slow", cwd, gitBranch: null });
  mkdirSync(join(cwd, ".git"));
  const head = join(cwd, ".git", "HEAD");
  execFileSync("mkfifo", [head]);
  // The writer starts its delay only once the real reader connects. An independent
  // process can release even a synchronous reader, so a regression fails without hanging.
  const writer = promisify(execFile)(process.execPath, ["-e", `
    const fs = require("node:fs");
    const fd = fs.openSync(process.argv[1], "w");
    setTimeout(() => { fs.writeSync(fd, "ref: refs/heads/slow\\n"); fs.closeSync(fd); }, 300);
  `, head], { timeout: 10_000 });
  let heartbeats = 0;
  const timer = setInterval(() => heartbeats++, 25);
  try {
    await refreshDriverGit(reg);
    assert.ok(heartbeats >= 2, `expected timer progress during stalled read, got ${heartbeats}`);
    assert.equal(reg.snapshot().sessions[0]?.gitBranch, "slow");
  } finally {
    clearInterval(timer);
    await writer;
  }
});

test("driver Git snapshots update a session only when the checkout cwd matches", () => {
  const reg = new Registry();
  const session = sdkSession(reg, { gitBranch: "main" });

  reg.applyDriverGit(new Map([[session.id, { cwd: "/wt/previous", branch: BRANCH }]]));
  assert.equal(reg.snapshot().sessions[0]?.gitBranch, "main");

  reg.applyDriverGit(new Map([[session.id, { cwd: "/wt/pooled", branch: BRANCH }]]));
  assert.equal(reg.snapshot().sessions[0]?.gitBranch, BRANCH);
});

test("a timed-out checkout keeps its branch and cannot stall or duplicate reads in later sweeps", async (t) => {
  const reg = new Registry();
  sdkSession(reg, { gitBranch: "known" });
  reg.registerSdkSession({ id: "sdk:healthy", agent: "claude", cwd: "/wt/healthy", name: "healthy", gitBranch: null });
  const warnings = t.mock.method(console, "warn", () => {});
  const stalled = deferred();
  let slowReads = 0;
  let healthyReads = 0;
  const read = async (cwd: string) => {
    if (cwd === "/wt/healthy") return { branch: `healthy-${++healthyReads}` };
    if (++slowReads === 1) {
      await stalled.promise;
      return { branch: "stale" };
    }
    return { branch: "recovered" };
  };
  for (let tick = 1; tick <= 2; tick++) {
    await refreshDriverGit(reg, read, 20);
    assert.equal(slowReads, 1);
    assert.equal(reg.getSession("sdk:one")?.gitBranch, "known");
    assert.equal(reg.getSession("sdk:healthy")?.gitBranch, `healthy-${tick}`);
  }
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /timed out.*\/wt\/pooled/);
  stalled.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reg.getSession("sdk:one")?.gitBranch, "known");
  await refreshDriverGit(reg, read, 20);
  assert.equal(reg.getSession("sdk:one")?.gitBranch, "recovered");
  assert.equal(slowReads, 2);
});

test("a rejected checkout read warns, preserves its branch and retries on the next sweep", async (t) => {
  const reg = new Registry();
  sdkSession(reg, { gitBranch: "known" });
  reg.registerSdkSession({ id: "sdk:healthy", agent: "claude", cwd: "/wt/healthy", name: "healthy", gitBranch: null });
  const warnings = t.mock.method(console, "warn", () => {});
  const error = new Error("checkout unavailable");

  await refreshDriverGit(reg, async cwd => {
    if (cwd === "/wt/pooled") throw error;
    return { branch: "healthy" };
  });
  assert.equal(warnings.mock.callCount(), 1);
  assert.deepEqual(warnings.mock.calls[0]?.arguments, ["[poller] Git branch read failed for /wt/pooled", error]);
  assert.equal(reg.getSession("sdk:one")?.gitBranch, "known");
  assert.equal(reg.getSession("sdk:healthy")?.gitBranch, "healthy");

  await refreshDriverGit(reg, async () => ({ branch: "recovered" }));
  assert.equal(reg.getSession("sdk:one")?.gitBranch, "recovered");
});
