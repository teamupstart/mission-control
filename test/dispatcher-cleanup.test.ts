import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import { gitIn, originAndCloneAt, seedGitHistory, seedGitRepo } from "./helpers/git-fixture.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-dispatch-cleanup-");
process.env.HARNESS_HOME = home;
// A stand-in bundle: the terminal ask channel only checks that the path EXISTS, and every
// Claude launch now requires `request_input`, so with no bundle at all (CI runs `npm test`
// before `npm run build`) the launch is refused. What it publishes is answered by
// `MISSION_TEST_MCP_DEPS`.
process.env.MISSION_MCP_SERVER = join(home, "mission-mcp-stand-in.mjs");
writeFileSync(process.env.MISSION_MCP_SERVER, "// not executed by this test\n");
// A binary that exists, so bin resolution cannot be what fails below. The dispatch under
// test never reaches a spawn.
process.env.MISSION_CLAUDE_BIN = "/bin/echo";
const { Registry } = await import("../src/server/registry.ts");
const { Dispatcher, inactiveTerminalCheckoutBlocker, teardownWorktree } = await import("../src/server/dispatcher.ts");
const { MULTIPLEXERS } = await import("../src/server/terminal/registry.ts");
const { fakeMultiplexer, muxPane, FAIL, OK } = await import("./helpers/terminal-fakes.ts");
const { WORKTREES_DIR } = await import("../src/server/config.ts");
const { closeDb, getTask } = await import("../src/server/db.ts");
const { resolveBinPath } = await import("../src/server/util/exec.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  delete process.env.MISSION_CLAUDE_BIN;
});

test("a cancelled in-flight dispatch retains handles when teardown fails", async () => {
  const registry = new Registry();
  registry.upsertTask(mkTask({
    id: "dispatch-reset-race",
    status: "cancelled",
    repoRoot: "/repo",
    worktreePath: "/repo/worktree",
    branch: "harness/dispatch-reset-race",
    provider: "git",
    homeName: "dispatch-reset-race",
  }));
  const dispatcher = new Dispatcher(registry, async () => {
    throw new Error("worktree is busy");
  });

  const stopped = await (
    dispatcher as unknown as { abortIfSettled(taskId: string): Promise<boolean> }
  ).abortIfSettled("dispatch-reset-race");

  assert.equal(stopped, true);
  const retained = registry.getTask("dispatch-reset-race");
  assert.equal(retained?.worktreePath, "/repo/worktree");
  assert.equal(retained?.branch, "harness/dispatch-reset-race");
  assert.equal(retained?.provider, "git");
  assert.equal(retained?.homeName, "dispatch-reset-race");
  assert.match(retained?.error ?? "", /resource cleanup failed: worktree is busy/);
});

for (const race of ["advanced tip", "another checkout", "unknown base"] as const) {
  test(`drain cleanup preserves a fallback ref with ${race}`, async (t) => {
    const repoRoot = join(home, `drain-cleanup-${race}`);
    const [baseSha, laterSha] = seedGitHistory(repoRoot, {
      branch: "main", later: [{ files: { "keep.txt": "later\n" }, message: "later" }],
    });
    assert.ok(baseSha && laterSha);
    const worktreePath = join(home, `drain-tree-${race}`);
    const branch = "harness/deferred";
    const ref = `refs/heads/${branch}`;
    gitIn(repoRoot, "worktree", "add", "-qb", branch, worktreePath, baseSha);
    const raced = join(home, "branch-tip-advanced");
    if (race === "advanced tip") {
      const git = await resolveBinPath("git");
      assert.ok(git);
      const shim = join(home, "git-advance-before-delete");
      const override = process.env.MISSION_GIT_BIN;
      t.after(() => {
        if (override === undefined) delete process.env.MISSION_GIT_BIN;
        else process.env.MISSION_GIT_BIN = override;
      });
      // Advance at the deletion itself, after any number of preflight reads. A tip
      // comparison in Node followed by a force delete would still lose this commit.
      writeFileSync(shim, `#!/bin/sh
set -eu
case "$3 $4" in
  'branch -D'|'update-ref --no-deref')
    ${JSON.stringify(git)} -C "$2" update-ref ${ref} ${laterSha} ${baseSha}
    touch ${JSON.stringify(raced)}
    ;;
esac
exec ${JSON.stringify(git)} "$@"
`, { mode: 0o755 });
      process.env.MISSION_GIT_BIN = shim;
    }
    await teardownWorktree({
      repoRoot, worktreePath, branch, provider: "git", homeName: null,
      baseSha: race === "unknown base" ? null : baseSha,
    }, undefined, "foreground", undefined, async () => {
      if (race === "another checkout" && !existsSync(worktreePath)) {
        gitIn(repoRoot, "worktree", "add", "-q", join(home, "still-checked-out"), branch);
      }
      return null;
    }, { deleteFallbackBranch: true });
    assert.equal(existsSync(worktreePath), false);
    if (race === "advanced tip") assert.equal(existsSync(raced), true, "the ref moved during deletion");
    assert.equal(gitIn(repoRoot, "rev-parse", "--verify", ref), race === "advanced tip" ? laterSha : baseSha);
  });
}

test("a pinned base this repo does not have fails the task and provisions nothing", async () => {
  // The pin is checked before anything is created, so the failure costs an error message
  // rather than a worktree, a terminal home and an agent that has to be torn down again.
  // Getting that ordering wrong is not visible in the happy path at all.
  const repo = join(home, "pinned-repo");
  seedGitRepo(repo, { branch: "main", files: { "file.txt": "base\n" } });

  const registry = new Registry();
  registry.upsertTask(mkTask({
    id: "pinned-missing-base",
    status: "dispatching",
    repoRoot: repo,
  }));
  const dispatcher = new Dispatcher(registry, async () => {
    throw new Error("teardown should never be reached - there is nothing to tear down");
  });

  await dispatcher.dispatch("pinned-missing-base", { baseSha: "0".repeat(40) });

  const failed = registry.getTask("pinned-missing-base");
  assert.equal(failed?.status, "failed");
  assert.match(failed?.error ?? "", /pinned base 0{40} is not a commit in/);
  assert.equal(failed?.worktreePath, null);
  assert.equal(failed?.branch, null);
  assert.equal(failed?.homeName, null);
  assert.equal(existsSync(join(WORKTREES_DIR, "pinned-missing-base")), false);
});

test("cancellation before discovery retains the identity captured by terminal launch", async () => {
  const repo = join(home, "capture-before-discovery");
  const base = seedGitRepo(repo, { branch: "main", files: { "file.txt": "base\n" } });
  const registry = new Registry();
  const id = "capture-before-discovery";
  registry.upsertTask(mkTask({ id, status: "dispatching", repoRoot: repo }));
  const captured = { homeName: "launched", homeBackend: "tmux" as const, terminalResourceId: "multiplexer:tmux:captured-address" };
  let cleanupResource: string | null | undefined;
  const dispatcher = new Dispatcher(registry, async (task) => {
    cleanupResource = task.terminalResourceId;
    assert.equal(getTask(id)?.terminalResourceId, captured.terminalResourceId, "saved before cancellation cleanup");
    throw new Error("fixture preserves the launch for manual cleanup");
  }, {
    resolveRuntime: () => "terminal",
    resolveBases: async () => ({ primary: base, extras: [] }),
    ...MISSION_TEST_MCP_DEPS,
    spawn: async () => {
      registry.upsertTask({ ...registry.getTask(id)!, status: "cancelled" });
      return captured;
    },
  });
  await dispatcher.dispatch(id);
  assert.equal(cleanupResource, captured.terminalResourceId);
  assert.equal(registry.getTask(id)?.homeBackend, "tmux", "Automatic must retain the actual creator");
  assert.equal(registry.getTask(id)?.terminalResourceId, captured.terminalResourceId);
});

test("a repository-free resident retains its terminal identity until cleanup can close it", async (t) => {
  const closed: string[] = [];
  const original = MULTIPLEXERS.tmux;
  MULTIPLEXERS.tmux = fakeMultiplexer({
    bin: { env: null, candidates: [process.execPath], dropEnv: [] },
    sessions: {
      ...original.sessions!,
      kill: async address => { closed.push(address); return OK; },
    },
  });
  t.after(() => { MULTIPLEXERS.tmux = original; });
  const task = mkTask({
    kind: "resident", workspaceKind: "resident-workspace", worktreePath: null,
    homeName: "resident-home", homeBackend: "tmux", terminalResourceId: "multiplexer:tmux:resident-address",
  });
  await assert.rejects(teardownWorktree(task, undefined, undefined, undefined, undefined, {
    beforeHomeClose: () => false,
  }), /terminal must be preserved/);
  assert.deepEqual(closed, []);
  await teardownWorktree(task);
  assert.deepEqual(closed, ["resident-address"]);
});

for (const state of ["absent", "live", "unknown"] as const) {
  test(`failed close with a verified ${state} multiplexer home ${state === "absent" ? "releases" : "preserves"} the worktree`, async () => {
    const repo = join(home, `home-${state}`);
    const worktree = join(home, `worktree-${state}`);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]);
    execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "task", worktree]);
    const original = MULTIPLEXERS.tmux;
    const attempts: string[] = [];
    MULTIPLEXERS.tmux = fakeMultiplexer({
      bin: { env: null, candidates: [process.execPath], dropEnv: [] },
      // The old label has been reused. Absence must be about the recorded identity.
      list: async () => [muxPane({ session: state === "live" ? "captured-id" : "replacement-id", sessionName: "task" })],
      sessions: {
        ...original.sessions!,
        alive: state === "unknown" ? async () => null : null,
        kill: async (address) => { attempts.push(address); return FAIL("no such resource"); },
      },
    });
    const task = {
      repoRoot: repo, worktreePath: worktree, branch: "task", provider: "git" as const,
      homeName: "task", homeBackend: "tmux", terminalResourceId: "multiplexer:tmux:captured-id",
    };
    try {
      if (state === "absent") {
        await teardownWorktree(task);
        assert.equal(existsSync(worktree), false);
      } else {
        await assert.rejects(teardownWorktree(task), /worktree preserved/);
        assert.equal(existsSync(worktree), true);
      }
      assert.deepEqual(attempts, ["captured-id"], "never retry against the replacement name");
    } finally {
      MULTIPLEXERS.tmux = original;
    }
  });
}

for (const blocker of ["primary", "secondary", "after-home", "none"] as const) {
  test(`automatic return guards terminal-home cleanup and repeats provider checks: ${blocker}`, async () => {
    const repo = join(home, `guarded-home-${blocker}`);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]);
    const trees = ["primary", "secondary"].map((branch) => {
      const worktreePath = join(home, `guarded-${blocker}-${branch}`);
      execFileSync("git", ["-C", repo, "worktree", "add", "-qb", branch, worktreePath]);
      return { repoRoot: repo, worktreePath, branch, provider: "git" as const };
    });
    const original = MULTIPLEXERS.tmux;
    const events: string[] = [];
    let homeClosed = false;
    MULTIPLEXERS.tmux = fakeMultiplexer({
      bin: { env: null, candidates: [process.execPath], dropEnv: [] },
      sessions: {
        ...original.sessions!,
        kill: async () => { events.push("close home"); homeClosed = true; return OK; },
      },
    });
    const task = {
      ...trees[0]!, extraRepos: [trees[1]!], homeName: "task", homeBackend: "tmux",
      terminalResourceId: "multiplexer:tmux:captured-id",
    };
    try {
      const returning = teardownWorktree(task, undefined, "foreground", undefined, async (path) => {
        const tree = trees.find((entry) => entry.worktreePath === path)!;
        events.push(`guard ${tree.branch}`);
        return blocker === tree.branch || (blocker === "after-home" && homeClosed)
          ? "checkout became unsafe" : null;
      });
      if (blocker === "none") {
        await returning;
        assert.deepEqual(trees.map((tree) => existsSync(tree.worktreePath)), [false, false]);
      } else {
        await assert.rejects(returning, /checkout became unsafe/);
        assert.deepEqual(trees.map((tree) => existsSync(tree.worktreePath)), [true, true]);
      }
      assert.deepEqual(events, blocker === "primary" ? ["guard primary"]
        : blocker === "secondary" ? ["guard primary", "guard secondary"]
          : ["guard primary", "guard secondary", "close home", "guard primary", "guard secondary"]);
      assert.equal(homeClosed, blocker === "none" || blocker === "after-home");
    } finally {
      MULTIPLEXERS.tmux = original;
    }
  });
}

test("a renamed legacy cmux home keeps its worktree when cleanup has no captured identity", async () => {
  const repo = join(home, "legacy-cmux-repo");
  const worktree = join(home, "legacy-cmux-worktree");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]);
  execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "legacy-task", worktree]);
  writeFileSync(join(worktree, "unfinished.txt"), "keep this work\n");
  const original = MULTIPLEXERS.cmux;
  MULTIPLEXERS.cmux = fakeMultiplexer({
    id: "cmux",
    bin: { env: null, candidates: [process.execPath], dropEnv: [] },
    list: async () => [muxPane({ session: "owned-uuid", sessionName: "renamed" })],
    sessions: {
      ...original.sessions!,
      kill: async () => { throw new Error("no identity authorizes a close"); },
    },
  });
  try {
    await assert.rejects(teardownWorktree({
      repoRoot: repo, worktreePath: worktree, branch: "legacy-task", provider: "git",
      homeName: "original", homeBackend: "cmux", terminalResourceId: null,
    }), /identity.*unknown.*worktree preserved/);
    assert.equal(existsSync(join(worktree, "unfinished.txt")), true);
  } finally {
    MULTIPLEXERS.cmux = original;
  }
});

for (const afterFetch of ["occupied", "unknown", "empty"] as const) {
  test(`fallback removal after an inactive terminal observes ${afterFetch} occupancy after the fetch`, async () => {
    const { clone } = originAndCloneAt(join(home, `fallback-${afterFetch}`));
    const tree = join(home, `checkout-${afterFetch}`);
    const branch = `harness/cleanup-${afterFetch}`;
    gitIn(clone, "worktree", "add", "-qb", branch, tree);
    const fetched = gitIn(tree, "rev-parse", "--path-format=absolute", "--git-path", "FETCH_HEAD");
    rmSync(fetched, { force: true });
    const remove = teardownWorktree({ repoRoot: clone, worktreePath: tree, branch, provider: "git", homeName: null },
      undefined, "foreground", undefined, (path) => inactiveTerminalCheckoutBlocker(path, "git", async () => {
        // The first occupancy snapshot would be empty. Model a process entering the
        // checkout (or an unreadable scan) while the real fetch is in progress.
        let occupancy: WorktreeOccupancy = { status: "known", occupants: [] };
        if (existsSync(fetched)) {
          if (afterFetch === "unknown") occupancy = { status: "unknown", reason: "fixture process scan unavailable" };
          else if (afterFetch === "occupied") occupancy.occupants.push({
            pid: 123, ppid: 1, startMs: 1, startRaw: "fixture", command: "editor", cwd: path, knownOwner: null,
          });
        }
        return new Map([[path, occupancy]]);
      }));
    if (afterFetch === "empty") {
      await remove;
      assert.equal(existsSync(tree), false);
    } else {
      await assert.rejects(remove, /occupied or occupancy is unknown/);
      assert.ok(existsSync(fetched), "the remote was refreshed");
      assert.ok(existsSync(tree), "the checkout remains available to its occupant");
    }
  });
}

for (const change of ["edit", "commit"] as const) {
  test(`late terminal cleanup retains a checkout after an editor leaves a new ${change} during the occupancy scan`, async () => {
    const { clone } = originAndCloneAt(join(home, `late-${change}`));
    const tree = join(home, `edited-${change}`);
    const branch = `harness/late-${change}`;
    gitIn(clone, "worktree", "add", "-qb", branch, tree);
    const file = join(tree, "unfinished.txt");
    const fetched = gitIn(tree, "rev-parse", "--path-format=absolute", "--git-path", "FETCH_HEAD");
    rmSync(fetched, { force: true });
    const remove = teardownWorktree({ repoRoot: clone, worktreePath: tree, branch, provider: "git", homeName: null },
      undefined, "foreground", undefined, (path) => inactiveTerminalCheckoutBlocker(path, "git", async () => {
        assert.ok(existsSync(fetched), "origin was refreshed before checking occupants");
        writeFileSync(file, "keep this work");
        if (change === "commit") {
          gitIn(tree, "add", "unfinished.txt");
          gitIn(tree, "commit", "-qm", "local work");
        }
        return new Map([[path, { status: "known", occupants: [] }]]);
      }));
    await assert.rejects(remove, change === "commit" ? /unpublished commits/ : /uncommitted, untracked or ignored work/);
    assert.equal(readFileSync(file, "utf8"), "keep this work");
    assert.equal(gitIn(tree, "branch", "--show-current"), branch);
  });
}
