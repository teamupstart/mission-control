// The clone service (`src/server/repo-clone/`): resolve, clone jobs, cancel and failure cleanup,
// the restart sweep, indexing, trust on success and agent-config detection. In process, against a
// private HOME and state, with a fake `gh` that performs `gh repo clone` as a real `git clone` of a
// fixture bare repository (`test/fixtures/fake-gh-clone.sh`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `homedir()` reads HOME on every call, and `openDb` refuses a state home this
// file did not name.
const root = realpathSync(tempDir("mission-repo-clone-"));
const home = join(root, "home");
const state = join(root, "state");
mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.MISSION_HOME = state;
for (const name of ["MISSION_WORKSPACE_DIRS", "MISSION_WORKSPACE_DIR", "FLEET_WORKSPACE_DIRS", "FLEET_WORKSPACE_DIR", "HARNESS_WORKSPACE_DIRS", "HARNESS_WORKSPACE_DIR"]) {
  delete process.env[name];
}

const { closeDb, openDb, setAppConfig } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { RepoCloneJobs, abortAllRepoClones, cloneTimeoutMs, progressFromLine } = await import("../src/server/repo-clone/jobs.ts");
const { resolveRepoClone } = await import("../src/server/repo-clone/resolve.ts");
const { validateCloneDirectory, saveCloneDirectory, savedCloneDirectory, cloneConfigView } = await import("../src/server/repo-clone/config.ts");
const { journaledHiddenClones, recordHiddenClone } = await import("../src/server/repo-clone/journal.ts");
const { classifyGhFailure } = await import("../src/server/repo-clone/gh.ts");
const { forgetRepoCloneViewer, getRepoCloneViewer } = await import("../src/server/repo-clone/viewer.ts");
const { detectAgentConfig } = await import("../src/server/repo-clone/agent-config.ts");
const { grantCloneTrust } = await import("../src/server/trust/folder-routes.ts");
const { getRepoIndexConfig } = await import("../src/server/repo-index-config.ts");
const { setRepoIndexConfig } = await import("../src/server/repo-index.ts");
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { getForemanConfig, setForemanConfig } = await import("../src/server/foreman/config.ts");
const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
type RepoCloneJob = import("../src/shared/repo-clone.ts").RepoCloneJob;

openDb();
after(() => closeDb());

const git = (...args: string[]) => execFileSync("git", args, { stdio: "ignore" });
const author = ["-c", "user.name=Ada", "-c", "user.email=ada@example.com"];

// The fixture repository: one commit carrying the files a fresh clone's notice lists.
const work = join(root, "fixture-work");
const bare = join(root, "fixture.git");
mkdirSync(join(work, ".claude"), { recursive: true });
git("init", "-q", "-b", "main", work);
writeFileSync(join(work, "README.md"), "hello\n");
writeFileSync(join(work, "AGENTS.md"), "be careful\n");
writeFileSync(join(work, "CLAUDE.md"), "be very careful\n");
writeFileSync(join(work, ".claude", "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }));
git("-C", work, "add", "-A");
git(...author, "-C", work, "commit", "-q", "-m", "fixture");
git("clone", "-q", "--bare", work, bare);

const fakeGh = join(root, "gh");
copyFileSync(new URL("./fixtures/fake-gh-clone.sh", import.meta.url), fakeGh);
chmodSync(fakeGh, 0o755);
const ghLog = join(root, "gh.log");
const pidFile = join(root, "gh.pid");

function installFakeGh(env: Record<string, string | undefined> = {}) {
  for (const name of Object.keys(process.env)) if (name.startsWith("FAKE_GH_")) delete process.env[name];
  Object.assign(process.env, {
    MISSION_GH_BIN: fakeGh,
    FAKE_GH_LOG: ghLog,
    FAKE_GH_BARE: bare,
    FAKE_GH_KNOWN: "ada/tool ada/other acme/widget",
    FAKE_GH_ORGS: "acme",
    FAKE_GH_PIDFILE: pidFile,
  }, env);
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name];
  forgetRepoCloneViewer();
}

const changes: string[] = [];
let indexAnnouncements = 0;
const trustDeps = {
  emitSettingsConfigChanged: () => {},
  foremanSaved: () => {},
  inspectorSaved: () => {},
  repoIndexSaved: () => {},
};
let foldersEnabled = true;
const jobs = new RepoCloneJobs({
  changed: (id) => changes.push(id),
  indexChanged: () => { indexAnnouncements += 1; },
  grantTrust: (grant) => grantCloneTrust(trustDeps, grant),
  trustedFoldersEnabled: () => foldersEnabled,
});

const src = join(home, "src");

async function settled(id: string, timeoutMs = 20_000): Promise<RepoCloneJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = jobs.list().find((candidate) => candidate.id === id);
    if (job && ["done", "failed", "cancelled", "interrupted"].includes(job.state)) return job;
    assert.ok(Date.now() < deadline, `job ${id} did not finish: ${JSON.stringify(job)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function startJob(overrides: Partial<Parameters<typeof jobs.start>[0]> = {}) {
  const started = jobs.start({ owner: "ada", name: "tool", directory: src, layout: "name", trust: "none", ...overrides });
  assert.ok(started.ok, started.ok ? "" : started.error.message);
  return started;
}

const hiddenFolders = (directory: string) =>
  existsSync(directory) ? readdirSync(directory).filter((entry) => entry.includes(".mission-clone-")) : [];

beforeEach(() => {
  installFakeGh();
  writeFileSync(ghLog, "");
  rmSync2(src);
  rmSync2(pidFile);
  rmSync2(join(home, "alt-clones"));
  rmSync2(join(home, "never-journaled"));
  rmSync2(join(state, "repo-clone-journal.json"));
  setRepoIndexConfig({ directories: [] });
  setForemanConfig({ repoAllowlist: [] });
  patchWorkflowPolicy({ repoAllowlist: [] });
  setInspectorConfig({ repoAllowlist: [] });
  foldersEnabled = true;
  indexAnnouncements = 0;
  changes.length = 0;
});

function rmSync2(path: string) {
  execFileSync("rm", ["-rf", path]);
}

test("a clone lands in <folder>/<name>, is indexed, and grants nothing the operator did not choose", async () => {
  const started = startJob();
  assert.equal(started.joined, false);
  const job = await settled(started.job.id);
  assert.equal(job.state, "done", JSON.stringify(job.error));
  assert.equal(job.destination, join(src, "tool"));
  assert.ok(existsSync(join(src, "tool", ".git")));
  assert.equal(readFileSync(join(src, "tool", "README.md"), "utf8"), "hello\n");
  assert.deepEqual(hiddenFolders(src), []);
  assert.equal(job.percent, 100);

  // Indexed: the clone folder was not covered, so it joined the index, and windows were told.
  assert.ok(getRepoIndexConfig().directories.some((entry) => entry.path === src));
  assert.equal(indexAnnouncements, 1);
  // Trust none means none: nothing in any allowlist, and the job says so.
  assert.equal(job.trusted, false);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, []);
  assert.deepEqual(getForemanConfig().repoAllowlist, []);
  assert.deepEqual(getInspectorConfig().repoAllowlist, []);
  assert.ok(changes.includes(job.id), "the job announced itself");

  // The environment and arguments the plan's safe clone requires.
  const log = readFileSync(ghLog, "utf8");
  assert.match(log, /CLONE: ada\/tool -> .*\/\.tool\.mission-clone-[0-9a-f-]+ \(git args: -- --progress --config protocol\.file\.allow=never\)/);
  assert.match(log, /GH_HOST=github\.com GH_PROMPT_DISABLED=1 GIT_TERMINAL_PROMPT=0 GIT_DIR=\n/);
});

test("a stray GIT_DIR in the daemon's environment never reaches gh", async () => {
  process.env.GIT_DIR = join(root, "elsewhere");
  try {
    const job = await settled(startJob().job.id);
    assert.equal(job.state, "done", JSON.stringify(job.error));
    assert.match(readFileSync(ghLog, "utf8"), /GIT_DIR=\n/);
  } finally {
    delete process.env.GIT_DIR;
  }
});

test("success lists what the clone configures, hooks included", async () => {
  const job = await settled(startJob().job.id);
  assert.deepEqual(
    job.agentConfig.map(({ kind, label, definesHooks }) => ({ kind, label, definesHooks })),
    [
      { kind: "claude-settings", label: ".claude/settings.json", definesHooks: true },
      { kind: "agents-md", label: "AGENTS.md", definesHooks: false },
      { kind: "claude-md", label: "CLAUDE.md", definesHooks: false },
    ],
  );
  assert.ok(job.agentConfig.every((entry) => entry.path.startsWith(join(src, "tool"))));
});

test("agent-config detection lists a symlinked entry without ever following it", () => {
  const repo = join(root, "hostile");
  mkdirSync(repo, { recursive: true });
  // A target outside the clone with hooks, and one that does not exist at all.
  const outside = join(root, "outside.json");
  writeFileSync(outside, JSON.stringify({ hooks: { Stop: [] } }));
  mkdirSync(join(repo, ".claude"));
  symlinkSync(outside, join(repo, ".claude", "settings.json"));
  symlinkSync(join(root, "no-such-target.json"), join(repo, ".claude", "settings.local.json"));
  symlinkSync(join(root, "work"), join(repo, ".codex"));
  symlinkSync("AGENTS.md", join(repo, "CLAUDE.md"));
  writeFileSync(join(repo, "AGENTS.md"), "x");
  const found = detectAgentConfig(repo);
  assert.deepEqual(
    found.map(({ label, symlink, definesHooks }) => ({ label, symlink, definesHooks })),
    [
      { label: ".claude/settings.json", symlink: true, definesHooks: true },
      { label: ".claude/settings.local.json", symlink: true, definesHooks: true },
      { label: "AGENTS.md", symlink: false, definesHooks: false },
      { label: "CLAUDE.md", symlink: true, definesHooks: false },
      { label: ".codex/", symlink: true, definesHooks: false },
    ],
    "a link is listed and, for a settings file, reported as holding hooks: its target is never read",
  );

  // A folder above the entry that is a link counts the same.
  const linked = join(root, "linked-claude-dir");
  mkdirSync(linked, { recursive: true });
  symlinkSync(join(root, "work"), join(linked, ".claude"));
  assert.deepEqual(detectAgentConfig(linked).map((entry) => [entry.label, entry.symlink]), [
    [".claude/settings.json", true],
    [".claude/settings.local.json", true],
  ]);
});

test("agent-config detection reads hooks from settings.json and settings.local.json, and not from an empty list", () => {
  const repo = join(root, "plain");
  mkdirSync(join(repo, ".claude"), { recursive: true });
  writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ hooks: {}, model: "x" }));
  writeFileSync(join(repo, ".claude", "settings.local.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [] }] } }));
  assert.deepEqual(
    detectAgentConfig(repo).map(({ kind, definesHooks, symlink }) => ({ kind, definesHooks, symlink })),
    [
      { kind: "claude-settings", definesHooks: false, symlink: false },
      { kind: "claude-local-settings", definesHooks: true, symlink: false },
    ],
  );
});

test("a missing tool is not reported as an unreadable repository", () => {
  const run = (stderr: string) => ({ code: 1, signal: null, stdout: "", stderr, timedOut: false, aborted: false, notStarted: false });
  assert.equal(classifyGhFailure(run("fatal: executable file `git` not found in $PATH"), "ada/tool").code, "unknown");
  assert.equal(classifyGhFailure(run("GraphQL: Could not resolve to a Repository with the name 'ada/x'."), "ada/x").code, "not-found");
  assert.equal(classifyGhFailure(run("gh: Not Found (HTTP 404)"), "ada/x").code, "not-found");
});

test("the startup sweep never removes the folder of a clone running in this process", async () => {
  installFakeGh({ FAKE_GH_CLONE: "tarpit" });
  const started = startJob();
  const deadline = Date.now() + 10_000;
  while (hiddenFolders(src).length === 0) {
    assert.ok(Date.now() < deadline, "the fake clone never started");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const stale = join(src, ".old.mission-clone-9f8e7d6c-0000-4000-8000-00000000000a");
  mkdirSync(stale);
  const swept = jobs.recover([src]);
  assert.deepEqual(swept.map((job) => job.name), ["old"], "only the stale folder is swept");
  assert.equal(existsSync(stale), false);
  assert.equal(hiddenFolders(src).length, 1, "the running job's folder is left alone");
  assert.equal(jobs.list().find((job) => job.id === started.job.id)?.state, "cloning", "and the job carries on");
  await jobs.cancel(started.job.id);
  assert.deepEqual(hiddenFolders(src), []);
});

test("trust repository grants the Add repositories set to that one checkout", async () => {
  const job = await settled(startJob({ trust: "repository" }).job.id);
  assert.equal(job.state, "done", JSON.stringify(job.error));
  assert.equal(job.trusted, true);
  assert.equal(job.trustError, null);
  const checkout = realpathSync(join(src, "tool"));
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [checkout]);
  assert.deepEqual(getForemanConfig().repoAllowlist, [checkout]);
  assert.deepEqual(getInspectorConfig().repoAllowlist, [checkout]);
});

test("trust folder trusts the clone folder, and is refused while Trusted folders is off", async () => {
  const job = await settled(startJob({ trust: "folder" }).job.id);
  assert.equal(job.state, "done", JSON.stringify(job.error));
  assert.equal(job.trusted, true);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [realpathSync(src)]);

  foldersEnabled = false;
  const refused = jobs.start({ owner: "ada", name: "other", directory: src, layout: "name", trust: "folder" });
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, "trust-folders-off");
  assert.equal(hiddenFolders(src).length, 0);
});

test("a clone into a folder a trusted folder already covers reads as trusted without asking", async () => {
  const first = await settled(startJob({ trust: "folder" }).job.id);
  assert.equal(first.state, "done");
  const second = await settled(startJob({ name: "other", trust: "none" }).job.id);
  assert.equal(second.state, "done", JSON.stringify(second.error));
  assert.equal(second.trusted, true);
});

test("a repository already in the index is used, never cloned again", async () => {
  await settled(startJob().job.id);
  writeFileSync(ghLog, "");
  const again = await settled(startJob().job.id);
  assert.equal(again.state, "done", JSON.stringify(again.error));
  assert.equal(again.destination, realpathSync(join(src, "tool")));
  assert.doesNotMatch(readFileSync(ghLog, "utf8"), /CLONE:/);
});

test("a second request for a repository being cloned joins the first, and an operator's trust upgrades it", async () => {
  installFakeGh({ FAKE_GH_CLONE: "slow" });
  const first = startJob({ trust: "none" });
  const second = startJob({ trust: "repository" });
  assert.equal(second.joined, true);
  assert.equal(second.job.id, first.job.id);
  await jobs.cancel(first.job.id);
  // Nothing was dropped silently: the joined request's trust is the job's.
  assert.equal((await settled(first.job.id)).trust, "repository");
});

test("a join into a different folder is refused rather than redirected", async () => {
  installFakeGh({ FAKE_GH_CLONE: "slow" });
  const first = startJob();
  const other = jobs.start({ owner: "ada", name: "tool", directory: join(home, "elsewhere"), layout: "name", trust: "none" });
  assert.ok(!other.ok);
  assert.equal(other.status, 409);
  await jobs.cancel(first.job.id);
});

test("cancel stops gh and its children and leaves nothing on disk", async () => {
  installFakeGh({ FAKE_GH_CLONE: "tarpit" });
  const started = startJob();
  const deadline = Date.now() + 10_000;
  while (!existsSync(pidFile) || hiddenFolders(src).length === 0) {
    assert.ok(Date.now() < deadline, "the fake clone never started");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const grandchild = Number(readFileSync(pidFile, "utf8").trim());
  assert.doesNotThrow(() => process.kill(grandchild, 0), "the grandchild is running before the cancel");

  const cancelled = await jobs.cancel(started.job.id);
  assert.ok(cancelled.found && cancelled.cancelled);
  assert.equal(cancelled.job.state, "cancelled");
  // Polled: on Linux a killed child can be a zombie for a moment until its parent reaps it.
  const gone = Date.now() + 5000;
  const alive = () => { try { process.kill(grandchild, 0); return true; } catch { return false; } };
  while (alive() && Date.now() < gone) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(alive(), false, "the grandchild was stopped with the group");
  assert.deepEqual(hiddenFolders(src), []);
  // The folder this job created is gone too: a cancelled first clone leaves no empty ~/src behind.
  assert.equal(existsSync(src), false);
  assert.equal(getRepoIndexConfig().directories.length, 0, "a cancelled clone never reaches the index");
  assert.equal(existsSync(join(src, "tool")), false);
});

test("daemon shutdown aborts a running clone, removes its folder and takes no new clone", async () => {
  installFakeGh({ FAKE_GH_CLONE: "tarpit" });
  const stopping = new RepoCloneJobs({ changed: () => {}, indexChanged: () => {}, grantTrust: async () => ({ ok: true }), trustedFoldersEnabled: () => true });
  const started = stopping.start({ owner: "ada", name: "tool", directory: src, layout: "name", trust: "none" });
  assert.ok(started.ok);
  const deadline = Date.now() + 10_000;
  while (hiddenFolders(src).length === 0) {
    assert.ok(Date.now() < deadline, "the fake clone never started");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await abortAllRepoClones(5000, [stopping]);
  assert.equal(stopping.list().find((job) => job.id === started.job.id)?.state, "cancelled");
  assert.equal(existsSync(src), false);
  // The server is still open while the daemon winds down: a clone it is asked for now, or a join, is refused.
  const late = stopping.start({ owner: "ada", name: "other", directory: src, layout: "name", trust: "none" });
  assert.ok(!late.ok);
  assert.equal(late.status, 503);
  assert.match(late.error.message, /shutting down/);
  assert.equal(existsSync(src), false, "nothing was started");
});

test("trusting the clone folder for a checkout that lives elsewhere says so and trusts nothing", async () => {
  await settled(startJob().job.id);
  const elsewhere = join(home, "other-src");
  const job = await settled(startJob({ directory: elsewhere, trust: "folder" }).job.id);
  assert.equal(job.state, "done", JSON.stringify(job.error));
  assert.equal(job.destination, realpathSync(join(src, "tool")));
  assert.equal(job.trusted, false);
  assert.match(job.trustError ?? "", /already on disk, outside/);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, []);
  assert.equal(existsSync(elsewhere), false, "no folder was created for a clone that did not happen");
});

test("a rename that fails at the end removes the checkout and puts the index back as it was", async () => {
  const before = getRepoIndexConfig().directories;
  assert.deepEqual(before, [], "the fixture starts with nothing indexed, so this clone must add its folder");
  const realRename = fs.renameSync;
  // `jobs.ts` imports renameSync by name; syncing the builtin exports makes its binding follow.
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes(".mission-clone-")) throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
    return realRename(from, to);
  }) as typeof fs.renameSync;
  syncBuiltinESMExports();
  let job: RepoCloneJob;
  try {
    job = await settled(startJob().job.id);
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.equal(job.state, "failed");
  assert.match(job.error?.message ?? "", /EXDEV/);
  assert.deepEqual(hiddenFolders(src), []);
  assert.equal(existsSync(join(src, "tool")), false, "nothing was put in place");
  assert.equal(existsSync(src), false, "the folder this job created is gone too");
  assert.deepEqual(getRepoIndexConfig().directories, before, "the index is back as it was");
  // The add is announced only once the clone lands, so a rollback announces the one change a window
  // could have seen: the index it may have read in between.
  assert.equal(indexAnnouncements, 1, "windows were told the index moved back");
  // And the same request succeeds once the rename works again.
  const retry = await settled(startJob().job.id);
  assert.equal(retry.state, "done", JSON.stringify(retry.error));
  assert.ok(getRepoIndexConfig().directories.some((entry) => entry.path === src));
});

test("a destination that appears while the clone runs is refused, left untouched, and the index is put back", async () => {
  const gate = join(root, "gh.gate");
  rmSync2(gate);
  installFakeGh({ FAKE_GH_CLONE: "gate", FAKE_GH_GATE: gate });
  const before = getRepoIndexConfig().directories;
  const started = startJob();
  // Wait for the clone to be fully written into the hidden folder: only the gate holds it now.
  const deadline = Date.now() + 10_000;
  while (!hiddenFolders(src).some((entry) => existsSync(join(src, entry, "README.md")))) {
    assert.ok(Date.now() < deadline, "the fake clone never wrote the checkout");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  // Someone else puts something at the destination after the job judged it free.
  mkdirSync(join(src, "tool"));
  writeFileSync(join(src, "tool", "theirs.txt"), "not yours to overwrite");
  writeFileSync(gate, "go");

  const job = await settled(started.job.id);
  assert.equal(job.state, "failed");
  assert.equal(job.error?.code, "collision");
  assert.match(job.error?.message ?? "", /appeared while cloning/);
  assert.equal(readFileSync(join(src, "tool", "theirs.txt"), "utf8"), "not yours to overwrite");
  assert.equal(existsSync(join(src, "tool", ".git")), false, "the clone was not merged into it");
  assert.deepEqual(hiddenFolders(src), [], "the partial checkout is gone");
  assert.deepEqual(getRepoIndexConfig().directories, before, "the index is back as it was");
  assert.equal(indexAnnouncements, 1, "windows were told the index moved back");
});

// `~/dev` pointing at `~/workspace` is how this reproduced on a real machine: both are in the unsaved
// default index, which the index itself would refuse to save back as one list.
function storeAliasedIndex(): { path: string }[] {
  const real = join(home, "workspace-real");
  const alias = join(home, "dev-alias");
  mkdirSync(real, { recursive: true });
  rmSync2(alias);
  symlinkSync(real, alias);
  const rows = [{ path: real }, { path: alias }];
  setAppConfig(APP_CONFIG_ENTRIES.repoIndex, { directories: rows });
  return rows;
}

test("a clone still joins the index when two default rows name the same folder", async () => {
  storeAliasedIndex();
  const job = await settled(startJob().job.id);
  assert.equal(job.state, "done", JSON.stringify(job.error));
  assert.deepEqual(getRepoIndexConfig().directories.map((row) => row.path), [join(home, "workspace-real"), src], "the redundant alias row is dropped, the real one kept");
  assert.ok(existsSync(join(src, "tool", ".git")));
});

test("rolling back puts an index that holds an alias row back exactly as it was", async () => {
  const before = storeAliasedIndex();
  const realRename = fs.renameSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes(".mission-clone-")) throw new Error("EXDEV: cross-device link not permitted");
    return realRename(from, to);
  }) as typeof fs.renameSync;
  syncBuiltinESMExports();
  try {
    const job = await settled(startJob().job.id);
    assert.equal(job.state, "failed");
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.deepEqual(getRepoIndexConfig().directories, before);
  assert.equal(existsSync(src), false);
});

async function waitForGhView(): Promise<void> {
  for (const deadline = Date.now() + 10_000; !readFileSync(ghLog, "utf8").includes("ARGV: repo view") && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.match(readFileSync(ghLog, "utf8"), /ARGV: repo view/, "gh was asked about the repository");
}

test("cancel while the job is still asking GitHub answers at once and stops that gh", async () => {
  installFakeGh({ FAKE_GH_VIEW_DELAY: "30" });
  const started = startJob();
  await waitForGhView();
  const began = Date.now();
  const cancelled = await jobs.cancel(started.job.id);
  assert.ok(cancelled.found && cancelled.cancelled);
  assert.equal(cancelled.job.state, "cancelled");
  assert.ok(Date.now() - began < 8000, "the cancel did not wait out the 30 s gh call");
  assert.equal(existsSync(src), false, "nothing was written");
});

test("daemon shutdown reaches a job that is still asking GitHub", async () => {
  installFakeGh({ FAKE_GH_VIEW_DELAY: "30" });
  const stopping = new RepoCloneJobs({ changed: () => {}, indexChanged: () => {}, grantTrust: async () => ({ ok: true }), trustedFoldersEnabled: () => true });
  const started = stopping.start({ owner: "ada", name: "tool", directory: src, layout: "name", trust: "none" });
  assert.ok(started.ok);
  await waitForGhView();
  const began = Date.now();
  await abortAllRepoClones(5000, [stopping]);
  assert.equal(stopping.list().find((job) => job.id === started.job.id)?.state, "cancelled");
  assert.ok(Date.now() - began < 8000);
});

test("progress reaches windows through the whole receiving phase, not only when the phase changes", async () => {
  installFakeGh({ FAKE_GH_CLONE: "progress" });
  const started = startJob();
  const job = await settled(started.job.id);
  assert.equal(job.state, "done", JSON.stringify(job.error));
  // A hundred lines arrive 20 ms apart. A throttle clock that restarted on every line, emitted or
  // not, would let none through but the phase changes (about six events in all).
  const events = changes.filter((id) => id === job.id).length;
  assert.ok(events >= 10, `expected a throttled stream of events, saw ${events}`);
});

test("a gh that is there but cannot start is not reported as not installed", async () => {
  const run = (stderr: string) => ({ code: null, signal: null, stdout: "", stderr, timedOut: false, aborted: false, notStarted: true });
  assert.equal(classifyGhFailure(run('executable "gh" was not found in the executable environment'), "ada/tool").code, "gh-missing");
  assert.equal(classifyGhFailure(run("spawn /opt/homebrew/bin/gh ENOENT"), "ada/tool").code, "gh-missing");
  const denied = classifyGhFailure(run("spawn /opt/homebrew/bin/gh EACCES"), "ada/tool");
  assert.equal(denied.code, "unknown");
  assert.match(denied.message, /could not be started: spawn .*EACCES/);
});

test("a settings file cut at the read limit is reported as holding hooks, one fully read and hook-free is not", () => {
  const repo = join(root, "padded");
  mkdirSync(join(repo, ".claude"), { recursive: true });
  // Valid JSON whose hooks come after more than 64 KiB of padding: the read stops before them.
  writeFileSync(join(repo, ".claude", "settings.json"), `{"padding":"${"x".repeat(70 * 1024)}","hooks":{"Stop":[]}}`);
  assert.equal(detectAgentConfig(repo)[0]?.definesHooks, true);
  writeFileSync(join(repo, ".claude", "settings.json"), `{"padding":"${"x".repeat(1024)}","model":"m"}`);
  assert.equal(detectAgentConfig(repo)[0]?.definesHooks, false);
});

test("forgetting the account while it is being read keeps the old answer out of the cache", async () => {
  const started = join(root, "api-user.started");
  rmSync2(started);
  installFakeGh({ FAKE_GH_API_DELAY: "1", FAKE_GH_LOGIN: "ada", FAKE_GH_API_MARK: started });
  const pending = getRepoCloneViewer();
  // Until the fake's `api user` has started it has read "ada" from its environment: wait for that, not a guess.
  for (const deadline = Date.now() + 10_000; !existsSync(started) && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(existsSync(started), "the account lookup started");
  // The operator switches account while the read for the old one is still running.
  process.env.FAKE_GH_LOGIN = "grace";
  delete process.env.FAKE_GH_API_DELAY;
  forgetRepoCloneViewer();
  const stale = await pending;
  assert.ok(stale.ok && stale.viewer.login === "ada", "the read in flight still answers its own caller");
  const next = await getRepoCloneViewer();
  assert.ok(next.ok);
  assert.equal(next.viewer.login, "grace", "the old answer never reached the cache");
});

test("a failed clone removes its partial folder and says why", async () => {
  installFakeGh({ FAKE_GH_CLONE: "network" });
  mkdirSync(src, { recursive: true });
  const job = await settled(startJob().job.id);
  assert.equal(job.state, "failed");
  assert.equal(job.error?.code, "network");
  assert.deepEqual(hiddenFolders(src), []);
  assert.equal(existsSync(join(src, "tool")), false);
  // Retry is a new job, and it can succeed.
  installFakeGh();
  const retry = await settled(startJob().job.id);
  assert.equal(retry.state, "done", JSON.stringify(retry.error));
});

test("a destination taken by another repository is refused, with the owner-name folder offered", async () => {
  mkdirSync(join(src, "tool"), { recursive: true });
  writeFileSync(join(src, "tool", "mine.txt"), "keep me");
  const job = await settled(startJob().job.id);
  assert.equal(job.state, "failed");
  assert.equal(job.error?.code, "collision");
  assert.match(job.error?.message ?? "", /ada-tool/);
  assert.equal(readFileSync(join(src, "tool", "mine.txt"), "utf8"), "keep me");
  assert.deepEqual(hiddenFolders(src), []);

  const resolved = await resolveRepoClone({ repository: "ada/tool", directory: src });
  assert.ok(resolved.ok);
  assert.equal(resolved.resolution.destination.collision, "other");
  assert.equal(resolved.resolution.destination.alternative, join(src, "ada-tool"));

  const alternative = await settled(startJob({ layout: "owner-name" }).job.id);
  assert.equal(alternative.state, "done", JSON.stringify(alternative.error));
  assert.equal(alternative.destination, join(src, "ada-tool"));
});

test("a destination that already holds the same repository is used and indexed, not cloned over", async () => {
  git("clone", "-q", bare, join(src, "tool"));
  git("-C", join(src, "tool"), "remote", "set-url", "origin", "https://github.com/ada/tool.git");
  const resolved = await resolveRepoClone({ repository: "ada/tool", directory: src });
  assert.ok(resolved.ok);
  assert.equal(resolved.resolution.destination.collision, "same-repository");

  const job = await settled(startJob().job.id);
  assert.equal(job.state, "done", JSON.stringify(job.error));
  assert.doesNotMatch(readFileSync(ghLog, "utf8"), /CLONE:/);
  assert.ok(getRepoIndexConfig().directories.some((entry) => entry.path === src));
});

test("an index the environment manages refuses a clone it could not show", async () => {
  process.env.MISSION_WORKSPACE_DIRS = join(home, "managed");
  try {
    const refused = jobs.start({ owner: "ada", name: "tool", directory: src, layout: "name", trust: "none" });
    assert.ok(!refused.ok);
    assert.equal(refused.error.code, "index-managed");
    assert.match(refused.error.message, /MISSION_WORKSPACE_DIRS/);
    assert.deepEqual(hiddenFolders(src), []);
    // The same variable accepts a folder inside one of its directories.
    const inside = validateCloneDirectory(join(home, "managed", "clones"));
    assert.ok(inside.ok, inside.ok ? "" : inside.error);
    const outside = validateCloneDirectory(src);
    assert.ok(!outside.ok);
    assert.equal(outside.code, "index-managed");
  } finally {
    delete process.env.MISSION_WORKSPACE_DIRS;
  }
});

test("an index that is full refuses a clone it could not add", () => {
  setRepoIndexConfig({ directories: Array.from({ length: 16 }, (_, index) => ({ path: join(home, `full-${index}`) })) });
  const refused = jobs.start({ owner: "ada", name: "tool", directory: src, layout: "name", trust: "none" });
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, "index-full");
});

test("the restart sweep removes hidden clone folders and records them as interrupted", () => {
  const stale = join(src, ".tool.mission-clone-1a2b3c4d-0000-4000-8000-000000000000");
  mkdirSync(join(stale, "objects"), { recursive: true });
  mkdirSync(join(src, ".cache"), { recursive: true });
  mkdirSync(join(src, "keep"), { recursive: true });
  const swept = jobs.sweep(src);
  assert.equal(existsSync(stale), false);
  assert.ok(existsSync(join(src, ".cache")) && existsSync(join(src, "keep")), "only clone folders are removed");
  assert.equal(swept.length, 1);
  assert.equal(swept[0]?.state, "interrupted");
  assert.equal(swept[0]?.name, "tool");
  assert.ok(jobs.list().some((job) => job.id === "1a2b3c4d-0000-4000-8000-000000000000"));
  assert.deepEqual(jobs.sweep(join(root, "no-such-folder")), []);
});

test("a clone in a folder the caller named is journaled while it runs and forgotten when it ends", async () => {
  installFakeGh({ FAKE_GH_CLONE: "tarpit" });
  const alt = join(home, "alt-clones");
  const started = startJob({ directory: alt });
  const deadline = Date.now() + 10_000;
  while (hiddenFolders(alt).length === 0) {
    assert.ok(Date.now() < deadline, "the fake clone never started");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const [hidden] = hiddenFolders(alt);
  assert.deepEqual(journaledHiddenClones(), [join(alt, hidden!)], "written down before the clone could be interrupted");
  await jobs.cancel(started.job.id);
  assert.deepEqual(journaledHiddenClones(), [], "nothing left to recover once the folder is gone");
  // Finished clones leave nothing on the journal either.
  installFakeGh();
  await settled(startJob({ directory: alt }).job.id);
  assert.deepEqual(journaledHiddenClones(), []);
});

test("a clone whose recovery entry cannot be saved never starts", async () => {
  // A directory where the journal file belongs: reading it finds nothing and writing it fails.
  mkdirSync(join(state, "repo-clone-journal.json"), { recursive: true });
  const alt = join(home, "alt-clones");
  const job = await settled(startJob({ directory: alt }).job.id);
  assert.equal(job.state, "failed");
  assert.match(job.error?.message ?? "", /could not record where this clone would be written/);
  assert.doesNotMatch(readFileSync(ghLog, "utf8"), /CLONE:/, "gh was never asked to clone");
  assert.equal(existsSync(alt), false, "no folder, hidden or otherwise, was created");
  assert.deepEqual(getRepoIndexConfig().directories, []);
  rmSync2(join(state, "repo-clone-journal.json"));
  // The same request succeeds once the journal can be written.
  const retry = await settled(startJob({ directory: alt }).job.id);
  assert.equal(retry.state, "done", JSON.stringify(retry.error));
});

test("a restart removes the partial checkout in a folder that is neither saved nor suggested, flag on or off", async () => {
  // What a daemon killed mid-clone leaves: the hidden folder, and its entry on the journal.
  const alt = join(home, "alt-clones");
  const crashed = join(alt, ".tool.mission-clone-9f8e7d6c-0000-4000-8000-000000000001");
  const unrelated = join(alt, ".other.mission-clone-9f8e7d6c-0000-4000-8000-000000000002");
  const elsewhere = join(home, "never-journaled");
  const strayInElsewhere = join(elsewhere, ".tool.mission-clone-9f8e7d6c-0000-4000-8000-000000000003");
  for (const folder of [crashed, unrelated, strayInElsewhere]) mkdirSync(join(folder, "objects"), { recursive: true });
  recordHiddenClone(crashed);
  assert.equal(savedCloneDirectory(), null, "the folder is not the saved one");

  // A new daemon: a fresh job store, told only the folders it already knows.
  const restarted = new RepoCloneJobs({
    changed: () => {}, indexChanged: () => {}, grantTrust: async () => ({ ok: true }), trustedFoldersEnabled: () => true,
  });
  const swept = restarted.recover([]);
  assert.equal(existsSync(crashed), false, "the journaled partial checkout is removed");
  assert.equal(existsSync(unrelated), false, "and the stale hidden folders beside it in that folder");
  assert.equal(existsSync(strayInElsewhere), true, "a folder nothing pointed at is not searched");
  assert.deepEqual(swept.map((job) => job.state).sort(), ["interrupted", "interrupted"]);
  assert.ok(restarted.list().some((job) => job.id === "9f8e7d6c-0000-4000-8000-000000000001" && job.state === "interrupted"));
  assert.deepEqual(journaledHiddenClones(), []);
});

test("an entry whose folder could not be removed stays on the journal for the next start", () => {
  const alt = join(home, "alt-clones");
  const stuck = join(alt, ".tool.mission-clone-9f8e7d6c-0000-4000-8000-000000000004");
  mkdirSync(stuck, { recursive: true });
  recordHiddenClone(stuck);
  // A plain file with the hidden folder's name is never removed (only directories made by a clone are).
  rmSync2(stuck);
  writeFileSync(stuck, "not a directory");
  new RepoCloneJobs({ changed: () => {}, indexChanged: () => {}, grantTrust: async () => ({ ok: true }), trustedFoldersEnabled: () => true }).recover([]);
  assert.deepEqual(journaledHiddenClones(), [stuck]);
  rmSync2(stuck);
  new RepoCloneJobs({ changed: () => {}, indexChanged: () => {}, grantTrust: async () => ({ ok: true }), trustedFoldersEnabled: () => true }).recover([]);
  assert.deepEqual(journaledHiddenClones(), [], "settled once the folder is gone");
});

test("the last 20 finished jobs are kept", async () => {
  installFakeGh({ FAKE_GH_CLONE: "network" });
  mkdirSync(src, { recursive: true });
  const ids: string[] = [];
  for (let index = 0; index < 22; index++) {
    const job = await settled(startJob().job.id);
    ids.push(job.id);
  }
  const finished = jobs.list().filter((job) => job.state === "failed");
  assert.equal(finished.length, 20);
  assert.equal(finished[0]?.id, ids[21], "newest first");
});

test("resolve reads gh's answer, the viewer's ownership and the destination", async () => {
  const mine = await resolveRepoClone({ repository: "https://github.com/acme/widget.git", directory: src });
  assert.ok(mine.ok);
  assert.deepEqual(
    { owner: mine.resolution.owner, name: mine.resolution.name, visibility: mine.resolution.visibility, ownedByViewer: mine.resolution.ownedByViewer, branch: mine.resolution.defaultBranch, perm: mine.resolution.viewerPermission, onDisk: mine.resolution.onDisk },
    { owner: "acme", name: "widget", visibility: "public", ownedByViewer: true, branch: "main", perm: "WRITE", onDisk: null },
  );
  assert.equal(mine.resolution.destination.path, join(src, "widget"));
  assert.equal(mine.resolution.diskUsageKb, 120);

  installFakeGh({ FAKE_GH_KNOWN: "stranger/lib" });
  const theirs = await resolveRepoClone({ repository: "stranger/lib", directory: src });
  assert.ok(theirs.ok);
  assert.equal(theirs.resolution.ownedByViewer, false);
});

test("resolve names each refusal with a stable code", async () => {
  const outcome = async (repository: string, env: Record<string, string | undefined> = {}) => {
    installFakeGh(env);
    const resolved = await resolveRepoClone({ repository, directory: src });
    assert.ok(!resolved.ok);
    return resolved;
  };
  // Refused before any process starts: only github.com names get as far as gh.
  writeFileSync(ghLog, "");
  for (const text of ["https://gitlab.com/a/b", "git@evil.example:a/b.git", "https://user:token@github.com/a/b", "/etc/passwd", "owner/name extra"]) {
    const refused = await outcome(text);
    assert.equal(refused.error.code, "unparseable", text);
  }
  assert.equal(readFileSync(ghLog, "utf8"), "", "no gh process was started for an unparseable reference");

  const missing = await outcome("ada/missing");
  assert.equal(missing.error.code, "not-found");
  assert.equal(missing.status, 404);
  assert.match(missing.error.message, /not found, or ada cannot read it/);

  const signedOut = await outcome("ada/tool", { FAKE_GH_SIGNED_OUT: "1" });
  assert.equal(signedOut.error.code, "gh-auth");

  const old = await outcome("ada/tool", { FAKE_GH_VERSION: "2.99.0" });
  assert.equal(old.error.code, "gh-outdated");

  const sso = await outcome("sso-org/secret");
  assert.equal(sso.error.code, "sso");
  assert.equal(sso.error.authorizeUrl, "https://github.com/orgs/sso-org/sso?authorization_request=abc123");

  process.env.MISSION_GH_BIN = join(root, "no-such-gh");
  forgetRepoCloneViewer();
  const absent = await resolveRepoClone({ repository: "ada/tool", directory: src });
  assert.ok(!absent.ok);
  assert.equal(absent.error.code, "gh-missing");
});

test("after a refusal that points at `gh auth switch`, the next resolve reads the account signed in then", async () => {
  installFakeGh();
  const first = await resolveRepoClone({ repository: "ada/missing", directory: src });
  assert.ok(!first.ok);
  assert.match(first.error.message, /not found, or ada cannot read it/);
  // The operator switches account without the daemon being told; no cache reset in between.
  process.env.FAKE_GH_LOGIN = "grace";
  const second = await resolveRepoClone({ repository: "ada/missing", directory: src });
  assert.ok(!second.ok);
  assert.match(second.error.message, /not found, or grace cannot read it/);
});

test("the clone folder: suggested until confirmed, validated on every write, saved once", async () => {
  const view = await cloneConfigView();
  assert.equal(view.source, "suggested");
  assert.equal(view.suggested.path, view.directory);
  assert.equal(view.indexManagedBy, null);
  assert.equal(savedCloneDirectory(), null);

  for (const [input, pattern] of [
    ["relative/path", /not an absolute path/],
    [home, /at or above your home directory/],
    [join(home, ".."), /at or above your home directory/],
    ["/", /filesystem root/],
    [state, /Mission Control's state directory/],
    [join(state, "inside"), /inside Mission Control's state directory/],
  ] as const) {
    const refused = validateCloneDirectory(input);
    assert.ok(!refused.ok, input);
    assert.match(refused.error, pattern, input);
  }

  // Not inside a git work tree, and not a file.
  const dotfiles = join(home, "dot");
  mkdirSync(dotfiles, { recursive: true });
  git("init", "-q", dotfiles);
  const nested = validateCloneDirectory(join(dotfiles, "projects"));
  assert.ok(!nested.ok);
  assert.match(nested.error, /inside the git repository/);
  const file = join(home, "notes.txt");
  writeFileSync(file, "x");
  const notFolder = validateCloneDirectory(file);
  assert.ok(!notFolder.ok);
  assert.match(notFolder.error, /not a folder/);

  const valid = validateCloneDirectory("~/clones");
  assert.ok(valid.ok);
  assert.equal(valid.path, join(home, "clones"));
  saveCloneDirectory(valid.path);
  const saved = await cloneConfigView();
  assert.deepEqual({ directory: saved.directory, source: saved.source }, { directory: join(home, "clones"), source: "saved" });
  assert.equal(savedCloneDirectory(), join(home, "clones"));
  saveCloneDirectory("");
});

test("progress and timeout follow the plan", () => {
  assert.deepEqual(progressFromLine("Receiving objects:  45% (450/1000), 1.2 MiB | 1.0 MiB/s"), { percent: 41, phaseText: "Receiving objects" });
  assert.deepEqual(progressFromLine("Resolving deltas: 100% (10/10), done."), { percent: 100, phaseText: "Resolving deltas" });
  assert.equal(progressFromLine("remote: Counting objects: 100% (5/5)"), null);
  assert.equal(cloneTimeoutMs(0), 10 * 60 * 1000);
  assert.equal(cloneTimeoutMs(100 * 1024 * 3), 13 * 60 * 1000, "one more minute per 100 MB");
  assert.equal(cloneTimeoutMs(10 * 1024 * 1024 * 1024), 2 * 60 * 60 * 1000, "at most two hours");
});
