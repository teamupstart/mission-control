// `mctl trust` and the `trust` step of `mctl setup`: both grant workflow delivery for a repository
// through the daemon's workflow config route. The daemon is an in-memory fetch; the repositories
// are real, because resolving a worktree to its repository is the part worth proving.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runCli } from "../src/cli/index.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import { realExec } from "../src/cli/claude-cli.ts";
import { runSetup } from "../src/cli/setup-steps/run.ts";
import { grantWorkflowTrust, resolveRepoRoot, revokeWorkflowTrust } from "../src/cli/trust.ts";
import * as trustStep from "../src/cli/setup-steps/trust.ts";
import { tempDir } from "./temp-root.mjs";

const TOKEN = "trust-test-token";

interface Policy {
  liveEnabled: boolean;
  repoAllowlist: string[];
  autoTrustRepos?: boolean;
}

/** A daemon that holds the workflow policy and records each call it was given. */
/**
 * A daemon that applies `POST /api/workflows/trust` to its own current policy, as the real one does,
 * and answers the config read and the legacy PATCH the way the dashboard's route would.
 */
function fakeDaemon(initial: Policy, options: { status?: number; liveSet?: boolean; legacy?: boolean } = {}) {
  // Whether the operator has set Live delivery. Set by default, so only a test about the first run opts out.
  let liveSet = options.liveSet ?? true;
  const policy: Policy = { ...initial, repoAllowlist: [...initial.repoAllowlist] };
  const calls: Array<{ method: string; url: string; token: string | undefined; body: unknown }> = [];
  const strip = (entry: string): string => (entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry);
  const covered = (repo: string): boolean => policy.repoAllowlist.some((entry) => strip(entry) === repo || repo.startsWith(strip(entry) + "/"));
  const fetchFake = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, token: init.headers?.["x-harness-token"], body });
    const status = options.status ?? 200;
    if (status !== 200) return { ok: false, status, json: async () => ({ error: "refused" }) };
    // A daemon older than the marker: its strict request schema refuses the field, applying nothing.
    if (options.legacy && body?.firstSetup !== undefined) return { ok: false, status: 400, json: async () => ({ error: "unrecognized key" }) };
    const view = () => ({ ...policy, retention: {}, checkCommands: [] });
    if (method === "POST" && url.endsWith("/api/workflows/trust")) {
      let liveChanged = false;
      let repoChanged = false;
      let liveFirstSet = false;
      if (body.op === "grant") {
        liveFirstSet = body.firstSetup === true && !liveSet;
        if ((body.enableLive || liveFirstSet) && !policy.liveEnabled) { policy.liveEnabled = true; liveChanged = true; }
        if (body.enableLive || liveFirstSet) liveSet = true;
        if (!covered(body.repo)) { policy.repoAllowlist.push(body.repo); repoChanged = true; }
      } else {
        const kept = policy.repoAllowlist.filter((entry) => strip(entry) !== body.repo);
        repoChanged = kept.length !== policy.repoAllowlist.length;
        policy.repoAllowlist = kept;
      }
      return { ok: true, status, json: async () => ({ ...view(), liveChanged, repoChanged, liveFirstSet }) };
    }
    return { ok: true, status, json: async () => view() };
  };
  return { policy, calls, liveSet: () => liveSet, fetch: fetchFake, changes: () => calls.filter((c) => c.method === "POST") };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
}

/** A repository with one commit, so `git worktree add` works. Paths are real, as git reports them. */
function makeRepo(parent: string, name: string): string {
  const root = join(parent, name);
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q");
  writeFileSync(join(root, "tracked.txt"), "x");
  git(root, "add", "tracked.txt");
  git(root, "commit", "-q", "-m", "init");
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
  assert.deepEqual(daemon.changes().map((c) => c.body), [{ op: "grant", repo, enableLive: true }]);
  assert.equal(daemon.changes()[0]!.token, TOKEN);
  assert.equal(text().out, `turned Live delivery on and trusted ${repo} for workflows\n`);
}));

test("grant keeps the repositories already trusted and leaves Live delivery alone when it is on", withRepo(async ({ repo }) => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: ["/other/place"] });
  assert.equal(await runCli(["trust", "grant"], cli(daemon, repo).io), 0);
  assert.deepEqual(daemon.changes().map((c) => c.body), [{ op: "grant", repo, enableLive: true }]);
  assert.deepEqual(daemon.policy.repoAllowlist, ["/other/place", repo]);
}));

test("grant twice changes nothing the second time", withRepo(async ({ repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] });
  assert.equal(await runCli(["trust", "grant"], cli(daemon, repo).io), 0);
  const again = cli(daemon, repo);
  assert.equal(await runCli(["trust", "grant"], again.io), 0);
  assert.deepEqual(daemon.policy.repoAllowlist, [repo], "the second grant adds nothing");
  assert.equal(again.text().out, `${repo} is already trusted for workflows\n`);
}));

test("a repository under a trusted directory is already trusted", withRepo(async ({ dir, repo }) => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: [dir] });
  assert.equal(await runCli(["trust", "grant"], cli(daemon, repo).io), 0);
  assert.deepEqual(daemon.policy.repoAllowlist, [dir], "no entry of its own is added under a trusted parent");
}));

test("a worktree and a subdirectory both resolve to the repository they belong to", withRepo(async ({ dir, repo }) => {
  const worktree = join(dir, "feature-tree");
  git(repo, "worktree", "add", "-q", worktree, "-b", "feature");
  const sub = join(repo, "nested");
  mkdirSync(sub);

  const fromWorktree = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  assert.equal(await runCli(["trust", "grant"], cli(fromWorktree, realpathSync(worktree)).io), 0);
  assert.deepEqual(fromWorktree.policy.repoAllowlist, [repo]);

  const fromPath = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  assert.equal(await runCli(["trust", "grant", "nested"], cli(fromPath, repo).io), 0);
  assert.deepEqual(fromPath.policy.repoAllowlist, [repo]);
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
  assert.deepEqual(parentOnly.policy.repoAllowlist, [dir], "nothing to remove");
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
  assert.equal(daemon.changes().length, 0);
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
    assert.equal(daemon.changes().length, 0);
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

test("a grant or revoke is sent as one change, so an entry added meanwhile survives", async () => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: ["/seed"] });
  // Each call takes a moment, and auto-trust (or the dashboard) adds an entry while the CLI's call is in flight.
  const slow = async (url: string, init?: Parameters<typeof daemon.fetch>[1]) => {
    await new Promise((done) => setTimeout(done, 15));
    if (init?.method === "POST" && !daemon.policy.repoAllowlist.includes("/auto/trusted")) daemon.policy.repoAllowlist.push("/auto/trusted");
    return daemon.fetch(url, init);
  };
  const deps = { env: { MISSION_API_TOKEN: TOKEN, MISSION_PORT: "7961" }, fetch: slow, exec: realExec };
  await Promise.all(["/repo/a", "/repo/b", "/repo/c"].map((repo) => grantWorkflowTrust(deps, repo, { enableLive: true })));
  assert.deepEqual([...daemon.policy.repoAllowlist].sort(), ["/auto/trusted", "/repo/a", "/repo/b", "/repo/c", "/seed"]);
  await Promise.all([revokeWorkflowTrust(deps, "/repo/a"), grantWorkflowTrust(deps, "/repo/d", { enableLive: true })]);
  assert.deepEqual([...daemon.policy.repoAllowlist].sort(), ["/auto/trusted", "/repo/b", "/repo/c", "/repo/d", "/seed"]);
  // Every request names the one repository it changes and never carries an allowlist.
  for (const call of daemon.changes()) assert.deepEqual(Object.keys(call.body as object).sort(), call.body && (call.body as { op: string }).op === "grant" ? ["enableLive", "op", "repo"] : ["op", "repo"]);
});

test("a grant the daemon's answer does not hold is an error, not a claimed success", async () => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  // A daemon that accepts the write and answers with a list that lacks the repository.
  const dropping = async (url: string, init?: Parameters<typeof daemon.fetch>[1]) => {
    const reply = await daemon.fetch(url, init);
    if (init?.method !== "POST") return reply;
    return { ok: true, status: 200, json: async () => ({ liveEnabled: true, repoAllowlist: [], liveChanged: false, repoChanged: true }) };
  };
  const deps = { env: { MISSION_API_TOKEN: TOKEN, MISSION_PORT: "7962" }, fetch: dropping, exec: realExec };
  await assert.rejects(grantWorkflowTrust(deps, "/repo/a", { enableLive: true }), /the daemon did not keep the grant for \/repo\/a/);
});

test("setup's grant leaves Live delivery as the operator set it, and mctl trust grant turns it on", withRepo(async ({ dir, repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] });
  const viaSetup = await trustStep.run({ live: false, cwd: repo, deps: stepDeps(daemon, dir) });
  assert.equal(viaSetup.status, "ok");
  assert.equal(daemon.policy.liveEnabled, false, "rerunning setup never re-enables delivery");
  assert.match(viaSetup.message, /Live delivery is off, as you set it/);
  assert.equal(await runCli(["trust", "grant"], cli(daemon, repo).io), 0);
  assert.equal(daemon.policy.liveEnabled, true, "the explicit grant does");
}));

test("mctl trust grant --repo-only trusts the repository and leaves Live delivery as it was", withRepo(async ({ repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] });
  assert.equal(await runCli(["trust", "grant", "--repo-only"], cli(daemon, repo).io), 0);
  assert.deepEqual(daemon.changes().map((c) => c.body), [{ op: "grant", repo, enableLive: false }]);
  assert.equal(daemon.policy.liveEnabled, false);
  assert.deepEqual(daemon.policy.repoAllowlist, [repo]);
  assert.equal(await runCli(["trust", "revoke", "--repo-only"], cli(daemon, repo).io), 2, "the flag belongs to grant");
}));

test("a linked worktree resolves to the main checkout however many files the main checkout tracks", withRepo(async ({ dir, repo }) => {
  // Enough long tracked paths that a full listing would pass execFile's 1 MiB default buffer.
  // Flat on purpose: the long names sit at the top level, where the check looks.
  const longName = "x".repeat(120);
  for (let i = 0; i < 9000; i++) writeFileSync(join(repo, longName + String(i) + ".txt"), "");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "bulk");
  const worktree = join(dir, "big-linked");
  git(repo, "worktree", "add", "-q", worktree, "-b", "big-linked");
  assert.equal(await resolveRepoRoot(realExec, realpathSync(worktree)), repo);
}));

test("a directory of the same name in the git directory's parent does not make it the main checkout", withRepo(async ({ dir }) => {
  // The checkout tracks only src/tracked.txt; the unrelated parent of its git directory also has a src/.
  const parent = join(dir, "unrelated-parent");
  mkdirSync(join(parent, "src", "unrelated"), { recursive: true });
  const checkout = join(dir, "checkout");
  mkdirSync(join(checkout, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", "--separate-git-dir", join(parent, ".git"), checkout], { stdio: "ignore" });
  writeFileSync(join(checkout, "src", "tracked.txt"), "x");
  git(checkout, "add", "src/tracked.txt");
  git(checkout, "commit", "-q", "-m", "init");
  const worktree = join(dir, "linked-src");
  git(checkout, "worktree", "add", "-q", worktree, "-b", "linked-src");
  assert.equal(await resolveRepoRoot(realExec, realpathSync(worktree)), realpathSync(worktree), "the parent is never trusted");
}));

test("a linked worktree whose files differ from the main checkout still resolves to it", withRepo(async ({ dir, repo }) => {
  const worktree = join(dir, "diverged");
  git(repo, "worktree", "add", "-q", worktree, "-b", "diverged");
  // The branch drops the file the main tree has and adds one the main tree lacks, sorted first.
  writeFileSync(join(worktree, "a-only-here.txt"), "y");
  git(worktree, "add", "a-only-here.txt");
  git(worktree, "rm", "-q", "tracked.txt");
  git(worktree, "commit", "-q", "-m", "diverge");
  assert.equal(await resolveRepoRoot(realExec, realpathSync(worktree)), repo, "trust is shared with the main checkout");
}));

test("git location variables in the caller's environment do not change which repository is resolved", withRepo(async ({ dir, repo }) => {
  const other = makeRepo(dir, "other");
  const saved = { GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_DIR: process.env.GIT_DIR };
  process.env.GIT_WORK_TREE = other;
  process.env.GIT_DIR = join(other, ".git");
  try {
    assert.equal(await resolveRepoRoot(realExec, repo), repo, "the named path is the one resolved");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}));

test("a refused token does not blame a stopped daemon", withRepo(async ({ repo }) => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  const { io, text } = cli(daemon, repo);
  const answering = async (url: string, init: Parameters<typeof daemon.fetch>[1]) => ({ ...(await daemon.fetch(url, init)), ok: false, status: 401 });
  io.fetch = answering as unknown as NonNullable<CliIo["fetch"]>;
  assert.equal(await runCli(["trust", "grant"], io), 1);
  assert.match(text().err, /the daemon answered HTTP 401/);
  assert.doesNotMatch(text().err, /daemon running/);
}));

test("a malformed token is named without printing it", withRepo(async ({ repo }) => {
  const secret = "leaky-token-value";
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  const { io, text } = cli(daemon, repo);
  io.env = { ...io.env, MISSION_API_TOKEN: `${secret}\nsecond line` };
  assert.notEqual(await runCli(["trust", "grant"], io), 0);
  const { out, err } = text();
  assert.ok(!(out + err).includes(secret), "the credential is never printed");
  assert.match(out + err, /token contains characters a header cannot carry/);
  assert.doesNotMatch(out + err, /daemon running/, "the daemon was never asked, so a stopped daemon is not the cause");
  assert.equal(daemon.changes().length, 0);
}));

test("a checkout whose git directory lives elsewhere resolves to the checkout, not the git directory's parent", withRepo(async ({ dir }) => {
  // `git init --separate-git-dir` leaves a `.git` file in the checkout and the real directory elsewhere,
  // here one literally named `.git` under an unrelated parent that must never be trusted.
  const parent = join(dir, "unrelated-parent");
  mkdirSync(parent);
  const checkout = join(dir, "checkout");
  mkdirSync(checkout);
  execFileSync("git", ["init", "-q", "--separate-git-dir", join(parent, ".git"), checkout], { stdio: "ignore" });
  writeFileSync(join(checkout, "tracked.txt"), "x");
  git(checkout, "add", "tracked.txt");
  git(checkout, "commit", "-q", "-m", "init");
  assert.equal(await resolveRepoRoot(realExec, checkout), realpathSync(checkout));
  const worktree = join(dir, "linked");
  git(checkout, "worktree", "add", "-q", worktree, "-b", "linked");
  assert.equal(await resolveRepoRoot(realExec, realpathSync(worktree)), realpathSync(worktree), "git records no checkout for this layout, so the worktree stands for itself rather than the unrelated parent git guesses");
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  assert.equal(await runCli(["trust", "grant"], cli(daemon, checkout).io), 0);
  assert.deepEqual(daemon.policy.repoAllowlist, [realpathSync(checkout)], "the unrelated parent is not trusted");
}));

// The setup step: what `mctl setup` does with no question asked.

function stepDeps(daemon: ReturnType<typeof fakeDaemon>, stateDir: string) {
  return { env: { MISSION_API_TOKEN: TOKEN, MISSION_PORT: "7999" }, fetch: daemon.fetch, stateDir };
}

test("the setup step trusts the repository setup ran from, with no prompt", withRepo(async ({ dir, repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] });
  const result = await trustStep.run({ live: false, cwd: repo, deps: stepDeps(daemon, dir) });
  assert.equal(result.status, "ok");
  // Live delivery is the operator's machine-wide choice: setup trusts the repository and says it is off.
  assert.match(result.message, new RegExp(`^trusted ${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} for workflows; Live delivery is off, as you set it, so workflows that deliver are still refused \\(run .mctl trust grant. to turn it on\\)$`));
  assert.deepEqual(daemon.policy, { liveEnabled: false, repoAllowlist: [repo] });
  assert.deepEqual(daemon.changes().map((c) => c.body), [{ op: "grant", repo, enableLive: false, firstSetup: true }]);

  const again = await trustStep.run({ live: false, cwd: repo, deps: stepDeps(daemon, dir) });
  assert.match(again.message, /is already trusted for workflows; Live delivery is off/);
  assert.deepEqual(daemon.policy.repoAllowlist, [repo]);
}));

test("the first setup turns Live delivery on and says so, and a rerun after an opt-out leaves it off", withRepo(async ({ dir, repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] }, { liveSet: false });
  const first = await trustStep.run({ live: false, cwd: repo, deps: stepDeps(daemon, dir) });
  assert.equal(first.status, "ok");
  assert.equal(first.message, `turned Live delivery on (first setup) and trusted ${repo} for workflows`);
  assert.equal(daemon.policy.liveEnabled, true);
  assert.equal(daemon.liveSet(), true);

  // The operator turns it off on purpose, then reruns setup to repair a plugin.
  daemon.policy.liveEnabled = false;
  const rerun = await trustStep.run({ live: false, cwd: repo, deps: stepDeps(daemon, dir) });
  assert.equal(rerun.status, "ok");
  assert.equal(daemon.policy.liveEnabled, false, "setup never changes it once it is set");
  assert.match(rerun.message, /is already trusted for workflows; Live delivery is off, as you set it/);
  assert.doesNotMatch(rerun.message, /first setup/);
}));

test("the first setup on a repository that is already trusted still reports turning Live delivery on", withRepo(async ({ dir, repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [repo] }, { liveSet: false });
  const result = await trustStep.run({ live: false, cwd: repo, deps: stepDeps(daemon, dir) });
  assert.equal(result.message, `turned Live delivery on (first setup) and ${repo} is already trusted for workflows`);
}));

test("setup against a daemon that predates the marker still trusts the repository and leaves Live delivery alone", withRepo(async ({ dir, repo }) => {
  const daemon = fakeDaemon({ liveEnabled: false, repoAllowlist: [] }, { legacy: true });
  const result = await trustStep.run({ live: false, cwd: repo, deps: stepDeps(daemon, dir) });
  assert.equal(result.status, "ok");
  assert.deepEqual(daemon.policy.repoAllowlist, [repo]);
  assert.equal(daemon.policy.liveEnabled, false);
  assert.deepEqual(daemon.changes().map((c) => c.body), [
    { op: "grant", repo, enableLive: false, firstSetup: true },
    { op: "grant", repo, enableLive: false },
  ]);
  assert.match(result.message, /Live delivery is off, as you set it/);
}));

test("setup reports Live delivery as on when it already was and this run did not turn it on", withRepo(async ({ dir, repo }) => {
  const daemon = fakeDaemon({ liveEnabled: true, repoAllowlist: [] });
  const result = await trustStep.run({ live: false, cwd: repo, deps: stepDeps(daemon, dir) });
  assert.equal(result.message, `trusted ${repo} for workflows; Live delivery is on`);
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
