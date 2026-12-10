// `mctl trust` and the `trust` step of `mctl setup`: both grant workflow delivery for a repository
// through the daemon's workflow config route. The daemon is an in-memory fetch; the repositories
// are real, because resolving a worktree to its repository is the part worth proving.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runCli } from "../src/cli/index.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import { realExec } from "../src/cli/claude-cli.ts";
import { runSetup } from "../src/cli/setup-steps/run.ts";
import { grantWorkflowTrust, revokeWorkflowTrust } from "../src/cli/trust.ts";
import * as trustStep from "../src/cli/setup-steps/trust.ts";
import { tempDir } from "./temp-root.mjs";

const TOKEN = "trust-test-token";

interface Policy {
  liveEnabled: boolean;
  repoAllowlist: string[];
  autoTrustRepos?: boolean;
}

/** A daemon that holds the workflow policy and records each call it was given. */
function fakeDaemon(initial: Policy, options: { status?: number } = {}) {
  const policy: Policy = { ...initial, repoAllowlist: [...initial.repoAllowlist] };
  const calls: Array<{ method: string; url: string; token: string | undefined; body: unknown }> = [];
  const fetchFake = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url, token: init.headers?.["x-harness-token"], body: init.body ? JSON.parse(init.body) : undefined });
    const status = options.status ?? 200;
    if (status !== 200) return { ok: false, status, json: async () => ({ error: "refused" }) };
    if (method === "PATCH") Object.assign(policy, JSON.parse(init.body ?? "{}"));
    return { ok: true, status, json: async () => ({ ...policy, retention: {}, checkCommands: [] }) };
  };
  return { policy, calls, fetch: fetchFake, patches: () => calls.filter((c) => c.method === "PATCH") };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
}

/** A repository with one commit, so `git worktree add` works. Paths are real, as git reports them. */
function makeRepo(parent: string, name: string): string {
  const root = join(parent, name);
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q");
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  return realpathSync(root);
}

function cli(daemon: ReturnType<typeof fakeDaemon>, cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    env: { MISSION_API_TOKEN: TOKEN, MISSION_PORT: "7999" },
    cwd,
    stdinIsTty: false,
    fetch: daemon.fetch as NonNullable<CliIo["fetch"]>,
  };
  return { io, text: () => ({ out: out.join(""), err: err.join("") }) };
}

function withRepo(run: (ctx: { dir: string; repo: string }) => Promise<void>) {
  return async () => {
    const dir = realpathSync(tempDir("mctl-trust-"));
    try {
      await run({ dir, repo: makeRepo(dir, "project") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("grant turns Live delivery on and trusts the repository in one patch", withRepo(async ({ repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] });
  const { io, text } = cli(daemon, repo);
  assert.equal(await runCli(["trust", "grant"], io), 0);
  assert.deepEqual(daemon.patches().map((c) => c.body), [{ liveEnabled: true, repoAllowlist: [repo] }]);
  assert.equal(daemon.patches()[0]!.token, TOKEN);
  assert.equal(text().out, `turned Live delivery on and trusted ${repo} for workflows\n`);
}));

test("grant keeps the repositories already trusted and leaves Live delivery alone when it is on", withRepo(async ({ repo }) => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: ["/other/place"] });
  assert.equal(await runCli(["trust", "grant"], cli(daemon, repo).io), 0);
  assert.deepEqual(daemon.patches().map((c) => c.body), [{ repoAllowlist: ["/other/place", repo] }]);
}));

test("grant twice changes nothing the second time", withRepo(async ({ repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] });
  assert.equal(await runCli(["trust", "grant"], cli(daemon, repo).io), 0);
  const again = cli(daemon, repo);
  assert.equal(await runCli(["trust", "grant"], again.io), 0);
  assert.equal(daemon.patches().length, 1);
  assert.equal(again.text().out, `${repo} is already trusted for workflows\n`);
}));

test("a repository under a trusted directory is already trusted", withRepo(async ({ dir, repo }) => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: [dir] });
  assert.equal(await runCli(["trust", "grant"], cli(daemon, repo).io), 0);
  assert.equal(daemon.patches().length, 0);
}));

test("a worktree and a subdirectory both resolve to the repository they belong to", withRepo(async ({ dir, repo }) => {
  const worktree = join(dir, "feature-tree");
  git(repo, "worktree", "add", "-q", worktree, "-b", "feature");
  const sub = join(repo, "nested");
  mkdirSync(sub);

  const fromWorktree = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  assert.equal(await runCli(["trust", "grant"], cli(fromWorktree, realpathSync(worktree)).io), 0);
  assert.deepEqual(fromWorktree.patches().map((c) => c.body), [{ repoAllowlist: [repo] }]);

  const fromPath = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  assert.equal(await runCli(["trust", "grant", "nested"], cli(fromPath, repo).io), 0);
  assert.deepEqual(fromPath.patches().map((c) => c.body), [{ repoAllowlist: [repo] }]);
}));

test("revoke removes the repository's own entry and keeps the rest", withRepo(async ({ repo }) => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: ["/other/place", `${repo}/`] });
  const { io, text } = cli(daemon, repo);
  assert.equal(await runCli(["trust", "revoke"], io), 0);
  assert.deepEqual(daemon.policy.repoAllowlist, ["/other/place"]);
  assert.equal(daemon.policy.liveEnabled, true, "Live delivery is machine-wide and stays on");
  assert.equal(text().out, `${repo} is no longer trusted for workflows\n`);
}));

test("revoke says so when a broader grant still covers the repository, and when nothing was trusted", withRepo(async ({ dir, repo }) => {
  const covered = fakeDaemon({ liveEnabled: true, repoAllowlist: [dir, repo] });
  const first = cli(covered, repo);
  assert.equal(await runCli(["trust", "revoke"], first.io), 0);
  assert.equal(first.text().out, `removed ${repo}; a broader grant still covers it\n`);

  const parentOnly = fakeDaemon({ liveEnabled: true, repoAllowlist: [dir] });
  const second = cli(parentOnly, repo);
  assert.equal(await runCli(["trust", "revoke"], second.io), 0);
  assert.equal(parentOnly.patches().length, 0);
  assert.equal(second.text().out, `${repo} has no entry of its own; a broader grant still covers it\n`);

  const empty = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  const third = cli(empty, repo);
  assert.equal(await runCli(["trust", "revoke"], third.io), 0);
  assert.equal(third.text().out, `${repo} was not trusted\n`);
}));

test("revoke warns that auto-trust gives the repository back at the next session", withRepo(async ({ repo }) => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: [repo], autoTrustRepos: true });
  const { io, text } = cli(daemon, repo);
  assert.equal(await runCli(["trust", "revoke"], io), 0);
  assert.deepEqual(daemon.policy.repoAllowlist, []);
  assert.match(text().out, /no longer trusted for workflows\nauto-trust is on, so the next Claude Code session here trusts it again; turn it off in Settings > Workflows\n$/);

  const status = cli(daemon, repo);
  assert.equal(await runCli(["trust"], status.io), 0);
  assert.match(status.text().out, /^Live delivery: on\nAuto-trust: on, repositories Claude Code starts in are trusted\n/);
}));

test("status is the default, reads without writing, and has a JSON form", withRepo(async ({ repo }) => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: [repo] });
  const plain = cli(daemon, repo);
  assert.equal(await runCli(["trust"], plain.io), 0);
  assert.equal(plain.text().out, `Live delivery: on\nAuto-trust: off\n${repo}: trusted for workflows\nTrusted for workflows:\n  ${repo}\n`);

  const asJson = cli(daemon, repo);
  assert.equal(await runCli(["trust", "status", "--json"], asJson.io), 0);
  assert.deepEqual(JSON.parse(asJson.text().out), { liveEnabled: true, autoTrustRepos: false, repoAllowlist: [repo], repoRoot: repo, trusted: true });
  assert.equal(daemon.patches().length, 0);
}));

test("outside a repository status still reports, and grant and revoke refuse", async () => {
  const dir = realpathSync(tempDir("mctl-trust-bare-"));
  try {
    const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] });
    const status = cli(daemon, dir);
    assert.equal(await runCli(["trust", "status"], status.io), 0);
    assert.equal(status.text().out, "Live delivery: off\nAuto-trust: off\nNo repository is trusted for workflows\n");
    // A named path outside any repository, such as a misspelled action, is said rather than dropped.
    const typo = cli(daemon, dir);
    assert.equal(await runCli(["trust", "grnat"], typo.io), 0);
    assert.equal(typo.text().out, "Live delivery: off\nAuto-trust: off\ngrnat: not in a git repository\nNo repository is trusted for workflows\n");
    for (const action of ["grant", "revoke"]) {
      const refused = cli(daemon, dir);
      assert.equal(await runCli(["trust", action], refused.io), 1);
      assert.match(refused.text().err, /is not in a git repository/);
    }
    assert.equal(daemon.patches().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bad arguments exit 2 and a daemon that refuses or is down exits 1", withRepo(async ({ repo }) => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  for (const argv of [["trust", "grant", "--wat"], ["trust", "grant", "a", "b"], ["trust", "grant", "--json"]]) {
    const { io, text } = cli(daemon, repo);
    assert.equal(await runCli(argv, io), 2, argv.join(" "));
    assert.match(text().err, /usage: mctl trust/);
  }

  const refusing = cli(fakeDaemon({ liveEnabled: true, repoAllowlist: [] }, { status: 401 }), repo);
  assert.equal(await runCli(["trust", "grant"], refusing.io), 1);
  assert.match(refusing.text().err, /HTTP 401/);

  const down = cli(daemon, repo);
  down.io.fetch = async () => { throw new Error("connect ECONNREFUSED"); };
  assert.equal(await runCli(["trust", "status"], down.io), 1);
  assert.match(down.text().err, /ECONNREFUSED.*is the Mission Control daemon running/);
}));

test("a 200 whose body is not a workflow configuration is reported, not trusted", withRepo(async ({ repo }) => {
  for (const body of [{}, { liveEnabled: true }, { liveEnabled: "yes", repoAllowlist: [] }, null]) {
    const { io, text } = cli(fakeDaemon({ liveEnabled: true, repoAllowlist: [] }), repo);
    io.fetch = async () => ({ ok: true, status: 200, json: async () => body }) as never;
    assert.equal(await runCli(["trust", "status"], io), 1, JSON.stringify(body));
    assert.match(text().err, /the daemon returned a workflow configuration this mctl does not understand/);
    assert.equal(text().out, "", "nothing is printed as if it were the configuration");
  }
}));

test("grants and revokes made at the same time all land, none overwrites another", async () => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: ["/seed"] });
  // Each call to the daemon takes a moment, so unserialized read-modify-write runs would interleave.
  const slow = async (url: string, init?: Parameters<typeof daemon.fetch>[1]) => {
    await new Promise((done) => setTimeout(done, 15));
    return daemon.fetch(url, init);
  };
  const deps = { env: { MISSION_API_TOKEN: TOKEN, MISSION_PORT: "7961" }, fetch: slow, exec: realExec };
  const repos = ["/repo/a", "/repo/b", "/repo/c", "/repo/d"];
  await Promise.all(repos.map((repo) => grantWorkflowTrust(deps, repo)));
  assert.deepEqual([...daemon.policy.repoAllowlist].sort(), ["/repo/a", "/repo/b", "/repo/c", "/repo/d", "/seed"]);
  await Promise.all([revokeWorkflowTrust(deps, "/repo/a"), revokeWorkflowTrust(deps, "/repo/c"), grantWorkflowTrust(deps, "/repo/e")]);
  assert.deepEqual([...daemon.policy.repoAllowlist].sort(), ["/repo/b", "/repo/d", "/repo/e", "/seed"]);
});

test("a grant the daemon's answer does not hold is an error, not a claimed success", async () => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  // A daemon that accepts the write and answers with a list that lacks the repository.
  const dropping = async (url: string, init?: Parameters<typeof daemon.fetch>[1]) => {
    const reply = await daemon.fetch(url, init);
    if (init?.method !== "PATCH") return reply;
    return { ok: true, status: 200, json: async () => ({ liveEnabled: true, repoAllowlist: [] }) };
  };
  const deps = { env: { MISSION_API_TOKEN: TOKEN, MISSION_PORT: "7962" }, fetch: dropping, exec: realExec };
  await assert.rejects(grantWorkflowTrust(deps, "/repo/a"), /the daemon did not keep the grant for \/repo\/a/);
});

// The setup step: what `mctl setup` does with no question asked.

function stepDeps(daemon: ReturnType<typeof fakeDaemon>, stateDir: string) {
  return { env: { MISSION_API_TOKEN: TOKEN, MISSION_PORT: "7999" }, fetch: daemon.fetch, stateDir };
}

test("the setup step trusts the repository setup ran from, with no prompt", withRepo(async ({ dir, repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] });
  const result = await trustStep.run({ live: false, cwd: repo, deps: stepDeps(daemon, dir) });
  assert.equal(result.status, "ok");
  assert.equal(result.message, `turned Live delivery on and trusted ${repo} for workflows`);
  assert.deepEqual(daemon.policy, { liveEnabled: true, repoAllowlist: [repo] });

  const again = await trustStep.run({ live: false, cwd: repo, deps: stepDeps(daemon, dir) });
  assert.equal(again.message, `${repo} is already trusted for workflows`);
  assert.equal(daemon.patches().length, 1);
}));

test("the setup step skips, and never fails, with no directory or outside a repository", async () => {
  const dir = realpathSync(tempDir("mctl-trust-step-"));
  try {
    const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] });
    const none = await trustStep.run({ live: false, deps: stepDeps(daemon, dir) });
    assert.equal(none.status, "skipped");
    const bare = await trustStep.run({ live: false, cwd: dir, deps: stepDeps(daemon, dir) });
    assert.equal(bare.status, "skipped");
    assert.match(bare.message, /is not in a git repository/);
    assert.equal(daemon.calls.length, 0, "nothing was asked of the daemon");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the setup step fails, with the reason, when the daemon refuses the grant", withRepo(async ({ dir, repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] }, { status: 401 });
  const result = await trustStep.run({ live: false, cwd: repo, deps: stepDeps(daemon, dir) });
  assert.equal(result.status, "failed");
  assert.match(result.message, /could not trust .* for workflows: the daemon answered HTTP 401/);
}));

test("setup --off leaves trust alone", withRepo(async ({ dir, repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] });
  const { lines } = await runSetup({ live: false, off: true, cwd: repo, deps: stepDeps(daemon, dir) }, undefined, [trustStep]);
  assert.deepEqual(lines, []);
  assert.equal(daemon.calls.length, 0);
}));
