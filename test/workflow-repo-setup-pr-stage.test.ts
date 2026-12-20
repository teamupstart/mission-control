import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// An agent setup task's Pull Request stage checks (docs/repo-setup.md, "The setup task"): the
// GitHub origin, the protected-branch check before any push, the packet's draft and push lines,
// the draft read after publication, and the unchanged proof. The remote is never contacted: the
// advertised-HEAD probe and `gh` are fakes.

const home = realpathSync(tempDir("mission-repo-setup-stage-"));
process.env.MISSION_HOME = home;
const guards = await import("../src/server/repo-setup/guards.ts");
const { bindTaskWorkEpisode, closeDb, openDb, upsertTask } = await import("../src/server/db.ts");
const { run: realRun } = await import("../src/server/util/exec.ts");
after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

let counter = 0;
/** A checkout whose origin fetches from and pushes to its GitHub repository, beside a local bare repository. */
function checkout(): { repo: string; bare: string; github: string } {
  const repo = join(home, `repo-${++counter}`);
  const bare = join(home, `bare-${counter}.git`);
  const github = `https://github.com/acme/repo-${counter}.git`;
  seedGitRepo(repo, { branch: "main", files: { "file.txt": "base\n" } });
  gitIn(home, "init", "-q", "--bare", bare);
  gitIn(repo, "remote", "add", "origin", github);
  return { repo, bare, github };
}
/** Real git, except that origin's push URLs read as `github`: lets a test push to a local bare repository. */
const pushUrlReadsAs = (github: string) => (bin: string, args: string[], options: { cwd: string; timeoutMs: number }) =>
  bin === "git" && args.join(" ") === "remote get-url --push --all origin"
    ? Promise.resolve({ code: 0, stdout: `${github}\n`, stderr: "", outcomeUnknown: false, overflowed: false })
    : realRun(bin, args, options);
const advertises = (branch: string) => async () => ({ ok: true as const, branch });
const unreachable = async () => ({ ok: false as const, reason: "ls-remote timed out" });

test("an action that would name the default branch fails before any push; the task branch proceeds and pushes only itself", async () => {
  const { repo, bare, github } = checkout();
  // The fake worker below pushes to a local bare repository standing in for GitHub.
  gitIn(repo, "remote", "set-url", "--push", "origin", bare);
  const deps = { advertisedDefaultBranch: advertises("main"), localDefaultBranch: async () => "main", run: pushUrlReadsAs(github) as never };
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch: "main" }, deps), guards.REPO_SETUP_STAGE_DEFAULT_BRANCH);
  gitIn(repo, "switch", "-q", "-c", "harness/set-up-agent-context-in-repo-abc123");
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch: "harness/set-up-agent-context-in-repo-abc123" }, deps), null);
  // A fake worker following the packet's push line: only the task branch reaches the remote.
  const packet = guards.repoSetupPacketInstruction("harness/set-up-agent-context-in-repo-abc123");
  assert.match(packet, /Push only this task's branch `harness\/set-up-agent-context-in-repo-abc123`\. Never push the default branch\./);
  gitIn(repo, "push", "-q", "origin", "harness/set-up-agent-context-in-repo-abc123");
  assert.deepEqual(gitIn(bare, "for-each-ref", "--format=%(refname)").trim().split("\n"), ["refs/heads/harness/set-up-agent-context-in-repo-abc123"]);
});

test("with origin advertising trunk and the local default main, both are refused and the task branch is not", async () => {
  const { repo } = checkout();
  const deps = { advertisedDefaultBranch: advertises("trunk"), localDefaultBranch: async () => "main" };
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch: "trunk" }, deps), guards.REPO_SETUP_STAGE_DEFAULT_BRANCH);
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch: "main" }, deps), guards.REPO_SETUP_STAGE_DEFAULT_BRANCH);
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch: "harness/set-up-agent-context-in-repo-1" }, deps), null);
});

test("an origin that cannot be asked fails closed, before any push", async () => {
  const { repo } = checkout();
  const problem = await guards.repoSetupPrePushProblem({ checkout: repo, branch: "harness/x" }, { advertisedDefaultBranch: unreachable });
  assert.equal(problem, guards.REPO_SETUP_STAGE_DEFAULT_UNCONFIRMED);
});

test("an origin changed after launch to none, or off GitHub, fails first with the GitHub-only reason", async () => {
  const { repo } = checkout();
  let probed = false;
  const deps = { advertisedDefaultBranch: async () => { probed = true; return { ok: true as const, branch: "main" }; } };
  gitIn(repo, "remote", "set-url", "origin", "https://gitlab.com/acme/repo.git");
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch: "harness/x" }, deps), guards.REPO_SETUP_STAGE_NO_GITHUB);
  gitIn(repo, "remote", "remove", "origin");
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch: "harness/x" }, deps), guards.REPO_SETUP_STAGE_NO_GITHUB);
  assert.equal(probed, false, "nothing asked the remote, so nothing was pushed");
});

test("the packet asks for a draft and the marker lines whatever the workflow, and a detached head names a new branch", () => {
  const packet = guards.repoSetupPacketInstruction(null);
  assert.match(packet, /as a draft \(`gh pr create --draft`/);
  assert.match(packet, /<!-- mission-control-agent-setup -->/);
  assert.match(packet, /Push only a new branch for this task\. Never push the default branch\./);
});

test("the draft read: a draft passes, a ready pull request does not, and a gh failure is unknown", async () => {
  const answer = (stdout: string, code = 0) => async () => ({ code, stdout, stderr: "", outcomeUnknown: false, overflowed: false });
  assert.equal(await guards.repoSetupPrIsDraft("u", home, { run: answer('{"isDraft":true}') }), true);
  assert.equal(await guards.repoSetupPrIsDraft("u", home, { run: answer('{"isDraft":false}') }), false);
  assert.equal(await guards.repoSetupPrIsDraft("u", home, { run: answer("", 1) }), null);
});

test("the stage's real git probes run against the checkout", async () => {
  const { repo } = checkout();
  // The local default, read by `sourceRef` with no network.
  const problem = await guards.repoSetupPrePushProblem({ checkout: repo, branch: "main" }, {
    advertisedDefaultBranch: advertises("trunk"),
    run: (bin, args, options) => realRun(bin, args, options),
  });
  assert.equal(problem, guards.REPO_SETUP_STAGE_DEFAULT_BRANCH, "main is the local default even when origin advertises trunk");
});

test("the pull request policy a setup task's session reads always asks for a draft; another session's is unchanged", () => {
  openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run("setup-policy", "/r", 1);
  assert.deepEqual(guards.repoSetupPullRequestPolicy({ alwaysDraftPr: false }, "setup-policy"), { alwaysDraftPr: true });
  assert.deepEqual(guards.repoSetupPullRequestPolicy({ alwaysDraftPr: false }, "plain-task"), { alwaysDraftPr: false });
  assert.deepEqual(guards.repoSetupPullRequestPolicy({ alwaysDraftPr: false }, undefined), { alwaysDraftPr: false });
});

/* ---------------------------------------------- did setup work reach the default branch? */

const commitIn = (dir: string, message: string, files: Record<string, string> = {}) => {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  gitIn(dir, "add", "-A");
  gitIn(dir, "-c", "user.email=t@test", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", message);
  return gitIn(dir, "rev-parse", "HEAD").trim();
};
/** Another clone of the checkout's origin, the way another machine or GitHub sees it. */
function cloneOf(repo: string): string {
  const other = join(home, `clone-${++counter}`);
  gitIn(home, "clone", "-q", gitIn(repo, "remote", "get-url", "origin").trim(), other);
  return other;
}

/**
 * A checkout with a real local origin, and the setup task's two commits on its task branch: one
 * writes AGENTS.md, the next the memory index. Neither is on the default branch yet.
 */
function withLocalOrigin(): { repo: string; base: string; first: string; head: string } {
  const repo = join(home, `local-origin-${++counter}`);
  const origin = join(home, `local-origin-${counter}.git`);
  seedGitRepo(repo, { branch: "main", files: { "file.txt": "base\n" } });
  gitIn(home, "init", "-q", "--bare", "-b", "main", origin);
  gitIn(repo, "remote", "add", "origin", origin);
  gitIn(repo, "push", "-q", "origin", "main");
  const base = gitIn(repo, "rev-parse", "HEAD").trim();
  gitIn(repo, "switch", "-q", "-c", "harness/set-up-agent-context-in-r-9");
  const first = commitIn(repo, "AGENTS.md", { "AGENTS.md": "# Agents\n" });
  const head = commitIn(repo, "memory", { ".agents/memory/MEMORY.md": "# Memory\n" });
  return { repo, base, first, head };
}

/** Merge `tip` into `branch` on origin, from another clone, as GitHub merges: the merge commit. */
function mergeOnOrigin(repo: string, tip: string, how: "merge" | "squash" = "merge", branch = "main"): string {
  const other = cloneOf(repo);
  if (branch !== "main") gitIn(other, "switch", "-q", "-c", branch);
  gitIn(other, "fetch", "-q", repo, tip);
  if (how === "merge") gitIn(other, "-c", "user.email=gh@test", "-c", "user.name=gh", "merge", "-q", "--no-ff", "-m", "Merge pull request", tip);
  else {
    gitIn(other, "merge", "-q", "--squash", tip);
    gitIn(other, "-c", "user.email=gh@test", "-c", "user.name=gh", "commit", "-q", "-m", "Set up agent context (#4)");
  }
  gitIn(other, "push", "-q", "origin", branch);
  return gitIn(other, "rev-parse", "HEAD").trim();
}

/** A task whose pull request merged with `mergeCommit` (or with none recorded). */
function mergedTask(id: string, repo: string, base: string, head: string, mergeCommit: string | null, prUrl = "https://github.com/acme/r/pull/4"): void {
  upsertTask(mkTask({ id, kind: "ship", status: "running", repoRoot: repo, baseSha: base }));
  bindTaskWorkEpisode({
    taskId: id, episodeId: `ep-${id}`, sessionId: `s-${id}`, agentSessionId: "a", branch: "harness/set-up-agent-context-in-r-9",
    prUrl, prHeadSha: head, mergedAt: 5, boundAt: 1, updatedAt: 1,
  });
  if (mergeCommit) openDb().prepare("UPDATE task_work_episode_bindings SET merge_commit_sha = ? WHERE task_id = ?").run(mergeCommit, id);
}
const reachedFor = (id: string, repo: string, base: string) => guards.repoSetupReachedDefault({ task: { id, baseSha: base }, checkout: repo });

test("reached-default: setup commits only on the task branch are clear; pushed straight to the default branch they are reached", async () => {
  const { repo, base } = withLocalOrigin();
  assert.equal(await reachedFor("setup-reached", repo, base), "clear");
  gitIn(repo, "push", "-q", "origin", "HEAD~1:main");
  assert.equal(await reachedFor("setup-reached", repo, base), "reached");
});

test("reached-default: a checkout reset back to its base after a direct push is still reached", async () => {
  const { repo, base } = withLocalOrigin();
  gitIn(repo, "push", "-q", "origin", "HEAD:main");
  gitIn(repo, "reset", "-q", "--hard", base);
  assert.equal(await reachedFor("setup-reset", repo, base), "reached");
});

test("reached-default: a setup change cherry-picked onto the default branch from another checkout, under a new id, is reached", async () => {
  const { repo, base, first } = withLocalOrigin();
  const other = cloneOf(repo);
  gitIn(other, "fetch", "-q", repo, first);
  gitIn(other, "-c", "user.email=o@test", "-c", "user.name=o", "cherry-pick", first);
  const copy = gitIn(other, "rev-parse", "HEAD").trim();
  assert.notEqual(copy, first, "the copy has a new commit id");
  gitIn(other, "push", "-q", "origin", "main");
  assert.equal(await reachedFor("setup-cherry-pick", repo, base), "reached");
});

test("reached-default: upstream commits the task merged or rebased onto are not its work; a valid draft stays clear", async () => {
  const { repo, base } = withLocalOrigin();
  // The default branch advances under the task with someone else's unrelated work.
  const other = cloneOf(repo);
  commitIn(other, "unrelated feature", { "src/feature.ts": "export {};\n" });
  gitIn(other, "push", "-q", "origin", "main");
  gitIn(repo, "fetch", "-q", "origin", "main");
  gitIn(repo, "-c", "user.email=t@test", "-c", "user.name=t", "merge", "-q", "--no-edit", "FETCH_HEAD");
  assert.equal(await reachedFor("setup-upstream-merge", repo, base), "clear", "merged in");
  gitIn(repo, "-c", "user.email=t@test", "-c", "user.name=t", "rebase", "-q", "FETCH_HEAD");
  assert.equal(await reachedFor("setup-upstream-rebase", repo, base), "clear", "rebased onto");
});

test("reached-default: origin's head this checkout never fetched is fetched, and a setup change pushed there with no pull request is reached", async () => {
  const { repo, base } = withLocalOrigin();
  const other = cloneOf(repo);
  commitIn(other, "someone else's AGENTS.md", { "AGENTS.md": "# Theirs\n" });
  gitIn(other, "push", "-q", "origin", "main");
  // Pushed straight to the default branch, and this origin is not on GitHub, so no pull request can excuse it.
  assert.equal(await reachedFor("setup-fetch", repo, base), "reached");
});

test("reached-default: an origin that cannot be asked is unknown, never clear", async () => {
  const { repo, base } = withLocalOrigin();
  gitIn(repo, "remote", "set-url", "origin", join(home, "missing-origin.git"));
  assert.equal(await reachedFor("setup-unknown", repo, base), "unknown");
});

test("reached-default: what a merged pull request's merge commit on the default branch brought is clear, merge or squash", async () => {
  const { repo, base, head } = withLocalOrigin();
  mergedTask("setup-merged-all", repo, base, head, mergeOnOrigin(repo, head));
  assert.equal(await reachedFor("setup-merged-all", repo, base), "clear", "a merge commit");
  const squashed = withLocalOrigin();
  mergedTask("setup-squashed", squashed.repo, squashed.base, squashed.head, mergeOnOrigin(squashed.repo, squashed.head, "squash"));
  assert.equal(await reachedFor("setup-squashed", squashed.repo, squashed.base), "clear", "a squash merge");
});

test("reached-default: a commit pushed straight to the default branch stays reached even when a later merged pull request contains it", async () => {
  const { repo, base, head } = withLocalOrigin();
  gitIn(repo, "push", "-q", "origin", "HEAD~1:main");
  mergedTask("setup-push-then-merge", repo, base, head, mergeOnOrigin(repo, head));
  assert.equal(await reachedFor("setup-push-then-merge", repo, base), "reached");
});

test("reached-default: an earlier merge excuses only what it brought, never a later setup change pushed straight to the default branch", async () => {
  const { repo, base, first } = withLocalOrigin();
  mergedTask("setup-merged-first", repo, base, first, mergeOnOrigin(repo, first));
  gitIn(repo, "fetch", "-q", "origin", "main");
  gitIn(repo, "switch", "-q", "-c", "direct-push", "FETCH_HEAD");
  commitIn(repo, "pushed directly", { ".agents/repo-facts.json": "{}\n" });
  gitIn(repo, "push", "-q", "origin", "HEAD:main");
  assert.equal(await reachedFor("setup-merged-first", repo, base), "reached");
});

test("reached-default: a merge into another branch excuses nothing on the default branch", async () => {
  const { repo, base, head } = withLocalOrigin();
  mergedTask("setup-merged-elsewhere-branch", repo, base, head, mergeOnOrigin(repo, head, "merge", "release"));
  gitIn(repo, "push", "-q", "origin", "HEAD:main");
  assert.equal(await reachedFor("setup-merged-elsewhere-branch", repo, base), "reached");
});

test("reached-default: an open pull request excuses none of the setup changes already on the default branch", async () => {
  const { repo, base, head } = withLocalOrigin();
  gitIn(repo, "push", "-q", "origin", "HEAD:main");
  upsertTask(mkTask({ id: "setup-open-pr", kind: "ship", status: "running", repoRoot: repo, baseSha: base }));
  bindTaskWorkEpisode({
    taskId: "setup-open-pr", episodeId: "ep-open", sessionId: "s", agentSessionId: "a", branch: "b",
    prUrl: "https://github.com/acme/r/pull/5", prHeadSha: head, mergedAt: null, boundAt: 1, updatedAt: 1,
  });
  assert.equal(await reachedFor("setup-open-pr", repo, base), "reached");
});

test("reached-default: a merge with no recorded merge commit is unknown; one not in the default branch's history excuses nothing", async () => {
  const { repo, base, head } = withLocalOrigin();
  gitIn(repo, "push", "-q", "origin", "HEAD:main");
  mergedTask("setup-merge-unrecorded", repo, base, head, null);
  assert.equal(await reachedFor("setup-merge-unrecorded", repo, base), "unknown");
  mergedTask("setup-merge-missing", repo, base, head, "d".repeat(40), "https://github.com/acme/r/pull/6");
  assert.equal(await reachedFor("setup-merge-missing", repo, base), "reached");
});

test("reached-default: a merge commit that writes AGENTS.md in its own resolution, pushed straight to the default branch, is reached", async () => {
  const { repo, base } = withLocalOrigin();
  // Neither parent touches a setup file: one side adds a.txt, the other b.txt.
  gitIn(repo, "switch", "-q", "-c", "side", base);
  commitIn(repo, "side work", { "a.txt": "a\n" });
  gitIn(repo, "switch", "-q", "-c", "line", base);
  commitIn(repo, "line work", { "b.txt": "b\n" });
  gitIn(repo, "merge", "-q", "--no-ff", "--no-commit", "side");
  writeFileSync(join(repo, "AGENTS.md"), "# Agents, written while merging\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "-c", "user.email=t@test", "-c", "user.name=t", "commit", "-q", "-m", "Merge side");
  assert.equal(gitIn(repo, "rev-list", "--count", "--no-merges", `${base}..HEAD`, "--", "AGENTS.md").trim(), "0", "no non-merge commit touches it");
  gitIn(repo, "push", "-q", "origin", "HEAD:main");
  assert.equal(await reachedFor("setup-merge-resolution", repo, base), "reached");
  // The same kind of merge, but carrying only the two parents' work, is not setup work.
  const plain = withLocalOrigin();
  gitIn(plain.repo, "switch", "-q", "-c", "side", plain.base);
  commitIn(plain.repo, "side work", { "a.txt": "a\n" });
  gitIn(plain.repo, "switch", "-q", "-c", "line", plain.base);
  commitIn(plain.repo, "line work", { "b.txt": "b\n" });
  gitIn(plain.repo, "-c", "user.email=t@test", "-c", "user.name=t", "merge", "-q", "--no-ff", "-m", "Merge side", "side");
  gitIn(plain.repo, "push", "-q", "origin", "HEAD:main");
  assert.equal(await reachedFor("setup-merge-plain", plain.repo, plain.base), "clear");
});

/** The default-branch check with a fake GitHub that reports `pulls` for each commit, and real git. */
function withGitHub(pulls: Map<string, unknown[]> | null) {
  const run = async (bin: string, args: string[], options: { cwd: string; timeoutMs: number }) => {
    if (bin !== "gh") return realRun(bin, args, options);
    // The call must pin github.com, so an inherited GH_HOST cannot redirect it.
    const pinned = args[0] === "api" && args[1] === "--hostname" && args[2] === "github.com";
    const sha = /^repos\/acme\/r\/commits\/([0-9a-f]{40})\/pulls$/.exec(args.find((arg) => arg.startsWith("repos/")) ?? "")?.[1];
    if (!pulls || !sha || !pinned) return { code: 1, stdout: "", stderr: "gh: HTTP 502", outcomeUnknown: false, overflowed: false };
    return { code: 0, stdout: JSON.stringify(pulls.get(sha) ?? []), stderr: "", outcomeUnknown: false, overflowed: false };
  };
  return { run: run as never, githubRepository: async () => "acme/r" };
}

test("reached-default: another person's setup change merged through their own pull request is clear; the same change pushed directly is reached", async () => {
  const { repo, base } = withLocalOrigin();
  // Someone else's pull request changes AGENTS.md and merges into the default branch.
  const other = cloneOf(repo);
  gitIn(other, "switch", "-q", "-c", "their-docs");
  const theirs = commitIn(other, "their AGENTS.md", { "AGENTS.md": "# Theirs\n" });
  gitIn(other, "switch", "-q", "main");
  gitIn(other, "-c", "user.email=o@test", "-c", "user.name=o", "merge", "-q", "--no-ff", "-m", "Merge pull request #12", "their-docs");
  const merge = gitIn(other, "rev-parse", "HEAD").trim();
  gitIn(other, "push", "-q", "origin", "main");
  const pr = { number: 12, merged_at: "2026-12-19T00:00:00Z", base: { ref: "main" }, merge_commit_sha: merge };
  const pulls = new Map<string, unknown[]>([[theirs, [pr]], [merge, [pr]]]);
  const task = { id: "setup-their-pr", baseSha: base };
  assert.equal(await guards.repoSetupReachedDefault({ task, checkout: repo }, withGitHub(pulls)), "clear", "verified with GitHub, then in git");
  // A pull request merged into another branch excuses nothing.
  const intoRelease = new Map<string, unknown[]>([[theirs, [{ ...pr, base: { ref: "release" } }]], [merge, [{ ...pr, base: { ref: "release" } }]]]);
  assert.equal(await guards.repoSetupReachedDefault({ task, checkout: repo }, withGitHub(intoRelease)), "reached");
  // GitHub knows no pull request for it: a direct push.
  assert.equal(await guards.repoSetupReachedDefault({ task, checkout: repo }, withGitHub(new Map())), "reached");
  // GitHub does not answer: unknown, never clear.
  assert.equal(await guards.repoSetupReachedDefault({ task, checkout: repo }, withGitHub(null)), "unknown");
});

test("reached-default: a setup change pushed straight to the default branch, then carried by someone's merged pull request, is still reached", async () => {
  const { repo, base } = withLocalOrigin();
  const other = cloneOf(repo);
  const pushed = commitIn(other, "AGENTS.md pushed directly", { "AGENTS.md": "# Pushed\n" });
  gitIn(other, "push", "-q", "origin", "main");
  // Later, a pull request whose branch contains that commit merges too.
  gitIn(other, "switch", "-q", "-c", "later");
  commitIn(other, "later work", { "c.txt": "c\n" });
  gitIn(other, "switch", "-q", "main");
  gitIn(other, "-c", "user.email=o@test", "-c", "user.name=o", "merge", "-q", "--no-ff", "-m", "Merge pull request #13", "later");
  const merge = gitIn(other, "rev-parse", "HEAD").trim();
  gitIn(other, "push", "-q", "origin", "main");
  const pr = { number: 13, merged_at: "2026-12-19T00:00:00Z", base: { ref: "main" }, merge_commit_sha: merge };
  // GitHub lists the pull request for the pushed commit, but git shows the merge did not bring it.
  const pulls = new Map<string, unknown[]>([[pushed, [pr]]]);
  assert.equal(await guards.repoSetupReachedDefault({ task: { id: "setup-pushed-then-pr", baseSha: base }, checkout: repo }, withGitHub(pulls)), "reached");
});

test("origin's push destination must be its own GitHub repository: a push URL elsewhere, or one of several elsewhere, is refused", async () => {
  const { repo, bare, github } = checkout();
  const deps = { advertisedDefaultBranch: advertises("main"), localDefaultBranch: async () => "main" };
  const branch = "harness/set-up-agent-context-in-repo-push";
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch }, deps), null, "no push URL: pushes where it fetches, GitHub");
  // A separate push URL to another server.
  gitIn(repo, "remote", "set-url", "--push", "origin", bare);
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch }, deps), guards.REPO_SETUP_STAGE_PUSH_ELSEWHERE);
  // Several push URLs, one of them elsewhere.
  gitIn(repo, "remote", "set-url", "--push", "origin", github);
  gitIn(repo, "remote", "set-url", "--add", "--push", "origin", "https://gitlab.com/acme/mirror.git");
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch }, deps), guards.REPO_SETUP_STAGE_PUSH_ELSEWHERE);
  // A GitHub push URL for another repository.
  gitIn(repo, "config", "--unset-all", "remote.origin.pushurl");
  gitIn(repo, "remote", "set-url", "--push", "origin", "https://github.com/someone-else/fork.git");
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch }, deps), guards.REPO_SETUP_STAGE_PUSH_ELSEWHERE);
  // Its own GitHub repository, spelled as SSH: accepted.
  gitIn(repo, "config", "--unset-all", "remote.origin.pushurl");
  gitIn(repo, "remote", "set-url", "--push", "origin", github.replace("https://github.com/", "git@github.com:"));
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: repo, branch }, deps), null);
});

test("the branch a setup packet names is read back from the packet itself", () => {
  assert.equal(guards.repoSetupPacketBranch(guards.repoSetupPacketInstruction("harness/set-up-agent-context-in-r-1")), "harness/set-up-agent-context-in-r-1");
  assert.equal(guards.repoSetupPacketBranch(guards.repoSetupPacketInstruction("odd`name")), "odd`name");
  assert.equal(guards.repoSetupPacketBranch(guards.repoSetupPacketInstruction(null)), null, "a detached checkout's packet names no branch");
  assert.equal(guards.repoSetupPacketBranch("Mission Control session action: Pull Request"), undefined, "not a setup packet");
});
