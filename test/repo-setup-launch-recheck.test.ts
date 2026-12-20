import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { writeMcpFixture } from "./helpers/mcp-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The setup task's launch recheck (docs/repo-setup.md, "The setup task"), through the real
// Dispatcher with a fake `gh` and a fake SDK supervisor: no agent runs and no model is called.

const home = tempDir("mission-repo-setup-recheck-");
process.env.MISSION_HOME = home;
process.env.MISSION_CLAUDE_BIN = "/bin/echo";

const { Registry } = await import("../src/server/registry.ts");
const { Dispatcher, resolveTaskBases } = await import("../src/server/dispatcher.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { setHarnessesConfig } = await import("../src/server/harnesses.ts");
const { run: realRun } = await import("../src/server/util/exec.ts");
const contract = await import("../src/shared/repo-setup.ts");
const { MISSION_MCP_TOOLS } = await import("../src/server/mission-mcp.ts");
// A complete tool bundle, so a launch that passes the recheck is not refused for an unrelated reason.
process.env.MISSION_MCP_SERVER = writeMcpFixture(join(home, "server.mjs"), [...MISSION_MCP_TOOLS]);
const { repoSetupLaunchRecheck } = await import("../src/server/repo-setup/guards.ts");
const { repoSetupKey } = await import("../src/server/repo-setup/state.ts");
type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  delete process.env.MISSION_CLAUDE_BIN;
  delete process.env.MISSION_MCP_SERVER;
});

let ghList: unknown[] | null = [];
let ghCalls = 0;
const fakeRun = async (bin: string, args: string[], options: { cwd: string; timeoutMs: number }) => {
  if (bin === "gh") {
    ghCalls++;
    return ghList === null
      ? { code: 1, stdout: "", stderr: "gh: HTTP 502", outcomeUnknown: false, overflowed: false }
      : { code: 0, stdout: JSON.stringify(ghList), stderr: "", outcomeUnknown: false, overflowed: false };
  }
  return realRun(bin, args, options);
};
const fakeSkill = () => ({ ok: true as const, command: "/setup" });
const recheck: typeof repoSetupLaunchRecheck = (task) => repoSetupLaunchRecheck(task, { run: fakeRun as never, resolveSkill: fakeSkill as never });

beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
  ghList = [];
  ghCalls = 0;
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
});

function fakeSupervisor(registry: InstanceType<typeof Registry>) {
  const starts: Parameters<SdkSupervisor["start"]>[0][] = [];
  const supervisor = {
    starts,
    async start(input: Parameters<SdkSupervisor["start"]>[0]) {
      starts.push(input);
      const session = registry.registerSdkSession({ id: `sdk:${starts.length}`, agent: input.agent, name: input.name, cwd: input.cwd });
      return { ...session, acceptedPromptFingerprint: null };
    },
    async stop(): Promise<void> {},
    taskLiveness: () => null,
  };
  return supervisor as typeof supervisor & SdkSupervisor;
}

let counter = 0;
function githubRepo(): string {
  const repo = join(home, `repo-${++counter}`);
  seedGitRepo(repo, { branch: "main", files: { "file.txt": "base\n" } });
  gitIn(repo, "remote", "add", "origin", `https://github.com/acme/repo-${counter}.git`);
  return repo;
}

const intent = contract.repoSetupTaskIntent({ repoName: "repo", invocation: "/setup" });
function setupTask(registry: InstanceType<typeof Registry>, repo: string, id: string, status: "dispatching" | "backlog" | "running" = "dispatching") {
  // The record names the repository's canonical key, as the filer writes it.
  openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(id, repoSetupKey(repo), Date.now() + counter);
  registry.upsertTask(mkTask({ id, status, repoRoot: repo, agent: "claude", kind: "ship", title: "Set up agent context in repo", intent }));
}

async function launch(registry: InstanceType<typeof Registry>, id: string) {
  const supervisor = fakeSupervisor(registry);
  // The base is the local HEAD: the fixture's GitHub origin is never fetched.
  const resolveBases: typeof resolveTaskBases = (repos, pinned) => resolveTaskBases(repos, pinned, async (root) => gitIn(root, "rev-parse", "HEAD").trim());
  await new Dispatcher(registry, async () => {}, { supervisor, repoSetupRecheck: recheck, resolveBases }).dispatch(id);
  return { supervisor, task: registry.getTask(id)! };
}

test("a setup task launched while a previous run's pull request is open lands in failed with its URL, and provisions nothing", async () => {
  const registry = new Registry();
  const repo = githubRepo();
  setupTask(registry, repo, "setup-open-pr");
  const url = "https://github.com/acme/elsewhere/pull/3";
  ghList = [{ url, headRefName: "x", body: "", files: [{ path: "AGENTS.md" }] }];
  const { supervisor, task } = await launch(registry, "setup-open-pr");
  assert.equal(supervisor.starts.length, 0);
  assert.equal(task.status, "failed");
  assert.match(task.error ?? "", new RegExp(url.replace(/[./]/g, "\\$&")));
  assert.equal(task.worktreePath, null);
});

test("a lookup that cannot answer refuses the same way, and so does another open setup task", async () => {
  const registry = new Registry();
  const repo = githubRepo();
  setupTask(registry, repo, "setup-unknown");
  ghList = null;
  const unknown = await launch(registry, "setup-unknown");
  assert.equal(unknown.task.status, "failed");
  assert.match(unknown.task.error ?? "", /GitHub could not list open pull requests/);
  assert.equal(unknown.task.worktreePath, null);

  ghList = [];
  setupTask(registry, repo, "setup-running", "running");
  setupTask(registry, repo, "setup-second");
  const second = await launch(registry, "setup-second");
  assert.equal(second.task.status, "failed");
  assert.match(second.task.error ?? "", /already open/);
  assert.equal(second.task.worktreePath, null);
});

test("without a GitHub origin the launch fails with the GitHub-origin reason, and gh is never asked", async () => {
  const registry = new Registry();
  const repo = githubRepo();
  gitIn(repo, "remote", "remove", "origin");
  setupTask(registry, repo, "setup-no-origin");
  const { task } = await launch(registry, "setup-no-origin");
  assert.equal(task.status, "failed");
  assert.match(task.error ?? "", new RegExp(contract.REPO_SETUP_GITHUB_ORIGIN_REASON));
  assert.equal(ghCalls, 0);
});

test("a retry whose own recorded pull request is open is refused on its URL alone", async () => {
  const registry = new Registry();
  const repo = githubRepo();
  setupTask(registry, repo, "setup-retry");
  const url = "https://github.com/acme/repo/pull/12";
  openDb().prepare("INSERT INTO repo_setup_prs (task_id, pr_url, recorded_at) VALUES (?, ?, ?)").run("setup-retry", url, Date.now());
  ghList = [{ url, headRefName: "feature/other", body: "", files: [{ path: "src/a.ts" }] }];
  const { task } = await launch(registry, "setup-retry");
  assert.equal(task.status, "failed");
  assert.ok(task.error?.includes(url), task.error ?? "");
});

test("with no previous run it launches, and turn one carries the first-step check over its candidates", async () => {
  const registry = new Registry();
  const repo = githubRepo();
  setupTask(registry, repo, "setup-clean");
  ghList = [{ url: "https://github.com/acme/repo/pull/1", headRefName: "feature/x", body: "", files: [{ path: "src/a.ts" }] }];
  const { supervisor, task } = await launch(registry, "setup-clean");
  assert.notEqual(task.status, "failed", task.error ?? "");
  assert.equal(supervisor.starts.length, 1);
  const prompt = supervisor.starts[0]!.prompt;
  assert.ok(prompt.startsWith(intent), "the intent leads, unchanged");
  const repository = `acme/${repo.split("/").at(-1)}`;
  assert.ok(prompt.includes(contract.repoSetupFirstStepBlock([], repository)), "the first-step block, from the recheck's own answer, naming origin's repository");
});

test("a task that is not a setup task makes no lookup", async () => {
  const registry = new Registry();
  const repo = githubRepo();
  registry.upsertTask(mkTask({ id: "plain-ship", status: "dispatching", repoRoot: repo, agent: "claude", kind: "ship" }));
  const { task } = await launch(registry, "plain-ship");
  assert.equal(ghCalls, 0);
  assert.ok(!(task.error ?? "").includes("agent setup"));
});

test("a setup task moved to another repository after filing is refused at launch, never run under the old repository's exclusion", async () => {
  const registry = new Registry();
  const filedFor = githubRepo();
  const movedTo = githubRepo();
  setupTask(registry, filedFor, "setup-moved");
  // A backlog edit moved the task's repository; its record still names the one it was filed for.
  registry.upsertTask({ ...registry.getTask("setup-moved")!, repoRoot: movedTo });
  ghCalls = 0;
  const { supervisor, task } = await launch(registry, "setup-moved");
  assert.equal(supervisor.starts.length, 0);
  assert.equal(task.status, "failed");
  assert.match(task.error ?? "", /was filed for .*but its repository is now/);
  assert.equal(task.worktreePath, null);
  assert.equal(ghCalls, 0, "no lookup ran against either repository");
});
