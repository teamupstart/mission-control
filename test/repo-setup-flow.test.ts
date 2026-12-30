import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { writeMcpFixture } from "./helpers/mcp-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// One setup task, connected end to end (docs/repo-setup.md, "The setup task"): a dashboard Start
// files it, the real dispatch door and Dispatcher launch it on a fake SDK agent with the setup
// skill's invocation and the first-step check in turn one, the fake agent writes the setup files
// on its own branch, and the Pull Request stage's checks pass it to a draft pull request on that
// branch, leaving the default branch alone. GitHub is a fake `gh`; no model runs and no network is
// used. (The by-hand run against real GitHub is skipped by the operator's choice.)

const home = tempDir("mission-repo-setup-flow-");
process.env.MISSION_HOME = home;
process.env.MISSION_CLAUDE_BIN = "/bin/echo";
for (const agent of ["CLAUDE", "CODEX", "PI"]) process.env[`${agent}_SKILLS_DIR`] = join(home, agent);

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { resolveTaskBases } = await import("../src/server/dispatcher.ts");
const { closeDb, getTask } = await import("../src/server/db.ts");
const { setHarnessesConfig } = await import("../src/server/harnesses.ts");
const { run: realRun } = await import("../src/server/util/exec.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const contract = await import("../src/shared/repo-setup.ts");
const guards = await import("../src/server/repo-setup/guards.ts");
const { MISSION_MCP_TOOLS } = await import("../src/server/mission-mcp.ts");
type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;
process.env.MISSION_MCP_SERVER = writeMcpFixture(join(home, "server.mjs"), [...MISSION_MCP_TOOLS]);

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  delete process.env.MISSION_CLAUDE_BIN;
  delete process.env.MISSION_MCP_SERVER;
});

/** A repository whose origin is a local bare repository that `git` treats as GitHub's. */
function repository(): { repo: string; origin: string } {
  const repo = join(home, "widgets");
  const origin = join(home, "widgets.git");
  seedGitRepo(repo, { branch: "main", files: { "README.md": "# widgets\n" } });
  gitIn(home, "init", "-q", "--bare", "-b", "main", origin);
  gitIn(repo, "remote", "add", "origin", origin);
  gitIn(repo, "push", "-q", "origin", "main");
  return { repo, origin };
}

/** The fake GitHub: origin reads as github.com, and `gh` answers from what this test recorded. */
const gh: string[][] = [];
const run = async (bin: string, args: string[], options: { cwd: string; timeoutMs: number }) => {
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", outcomeUnknown: false, overflowed: false });
  if (bin === "git" && args.join(" ") === "remote get-url origin") return ok("https://github.com/acme/widgets.git\n");
  // Origin pushes where it fetches, its GitHub repository; the bare repository stands in for it.
  if (bin === "git" && args.join(" ") === "remote get-url --push --all origin") return ok("https://github.com/acme/widgets.git\n");
  if (bin === "gh") {
    gh.push(args);
    if (args[0] === "pr" && args[1] === "list") return ok("[]");
    // A created pull request answers with its URL; the view reports whether it was created as a draft.
    if (args[0] === "pr" && args[1] === "create") return ok("https://github.com/acme/widgets/pull/1\n");
    if (args[0] === "pr" && args[1] === "view") {
      const create = gh.find((call) => call[0] === "pr" && call[1] === "create");
      return ok(JSON.stringify({ isDraft: create?.includes("--draft") === true }));
    }
    // Every other gh call is unexpected here: refused, never sent to the real gh.
    return { code: 1, stdout: "", stderr: `fake gh: unexpected ${args.join(" ")}`, outcomeUnknown: false, overflowed: false };
  }
  return realRun(bin, args, options);
};

function fakeSupervisor(registry: InstanceType<typeof Registry>) {
  const starts: Parameters<SdkSupervisor["start"]>[0][] = [];
  const supervisor = {
    starts,
    async start(input: Parameters<SdkSupervisor["start"]>[0]) {
      starts.push(input);
      const session = registry.registerSdkSession({ id: `sdk:flow-${starts.length}`, agent: input.agent, name: input.name, cwd: input.cwd });
      return { ...session, acceptedPromptFingerprint: null };
    },
    async stop(): Promise<void> {},
    taskLiveness: () => null,
  };
  return supervisor as typeof supervisor & SdkSupervisor;
}

test("one Start files a setup task that runs the setup skill and ends in a draft pull request on its own branch", async () => {
  for (const id of ["repo-setup", "headless-mode"]) assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id, enabled: true }).ok, true);
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  const { repo, origin } = repository();
  const registry = new Registry();
  const supervisor = fakeSupervisor(registry);
  const tasks = new TaskManager(registry, {}, supervisor);
  // The two Dispatcher seams this test drives: the launch recheck's fake GitHub, and a base read
  // from the local checkout instead of a fetch.
  const dispatcherDeps = (tasks as unknown as { dispatcher: { deps: Record<string, unknown> } }).dispatcher.deps;
  dispatcherDeps.repoSetupRecheck = (task: Parameters<typeof guards.repoSetupLaunchRecheck>[0]) => guards.repoSetupLaunchRecheck(task, { run: run as never });
  dispatcherDeps.resolveBases = (repos: Parameters<typeof resolveTaskBases>[0], pinned: string | null) =>
    resolveTaskBases(repos, pinned, async (root) => gitIn(root, "rev-parse", "HEAD").trim());
  const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
  const workflows = createTestWorkflowRouter({
    facts: (id) => ({
      engine: "v1",
      name: id,
      versionId: `${id}:v1`,
      archived: false,
      acceptsEvidence: false,
      opensPullRequest: true,
      needsLiveDelivery: false,
    }),
    launchBlock: () => null,
  });
  const changed: string[] = [];
  registry.subscribe((event) => { if (event.type === "repo_setup_changed") changed.push(event.repoRoot); });
  const app = buildApp({
    registry, reviews: new ReviewManager(registry), tasks, queues: new QueueManager(registry),
    repoSetupFiler: { workflows, lookup: { run: run as never } },
  });

  // 1. Start, from the dashboard.
  const res = await app.request("/api/repos/setup", {
    method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ repoRoot: repo, choice: "start" }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = contract.RepoSetupChoiceAnswerSchema.parse(await res.json());
  assert.equal(answer.outcome, "filed", answer.receipt);
  const taskId = answer.task!.id;
  assert.equal(answer.task!.title, "Set up agent context in widgets");

  // 2. The real door and Dispatcher launch it: turn one carries the intent, the setup skill's
  //    invocation on its own line, and the first-step previous-run check.
  for (let i = 0; i < 400 && supervisor.starts.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(supervisor.starts.length, 1, getTask(taskId)?.error ?? "the agent was not started");
  const prompt = supervisor.starts[0]!.prompt;
  assert.ok(prompt.startsWith(contract.repoSetupTaskIntent({ repoName: "widgets", invocation: "/setup" })), "the intent leads");
  assert.ok(prompt.split("\n").includes("/setup"), "the setup skill's invocation, on its own line");
  assert.ok(prompt.includes(contract.repoSetupFirstStepBlock([], "acme/widgets")), "the first-step check over the recheck's candidates");
  assert.ok(gh.some((args) => args[0] === "pr" && args[1] === "list"), "the previous-run lookup asked GitHub");
  const launched = getTask(taskId)!;
  assert.ok(launched.worktreePath, "a worktree of its own");
  // A native lease is a detached checkout of its own, which names its branch when it publishes;
  // the git fallback cuts `harness/<slug>-<id>`. Either way it is not the default branch.
  assert.ok(launched.branch === null || launched.branch.startsWith(contract.REPO_SETUP_TASK_BRANCH_PREFIX), `its own setup branch: ${launched.branch}`);
  assert.notEqual(gitIn(launched.worktreePath!, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
  assert.ok(changed.length > 0, "repo_setup_changed announced the filing and the launch");

  // 3. The fake agent runs the skill: the setup files, committed on the task's branch only.
  const worktree = launched.worktreePath!;
  mkdirSync(join(worktree, ".agents/memory"), { recursive: true });
  writeFileSync(join(worktree, "AGENTS.md"), "# Agents\n");
  writeFileSync(join(worktree, ".agents/memory/MEMORY.md"), "# Memory\n");
  gitIn(worktree, "add", "-A");
  gitIn(worktree, "-c", "user.email=agent@test", "-c", "user.name=agent", "commit", "-q", "-m", "Set up agent context");

  // 4. The Pull Request stage's checks before any push: GitHub origin, and a branch that is not
  //    a default branch. The packet asks for a draft and names only the task branch, which a
  //    detached lease cuts now.
  if (!launched.branch) gitIn(worktree, "switch", "-q", "-c", `${contract.REPO_SETUP_TASK_BRANCH_PREFIX}widgets-${taskId.slice(0, 6)}`);
  const branch = gitIn(worktree, "rev-parse", "--abbrev-ref", "HEAD").trim();
  assert.ok(branch.startsWith(contract.REPO_SETUP_TASK_BRANCH_PREFIX));
  // The default branch named instead is refused before any push.
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: worktree, branch: "main" }, { run: run as never }), guards.REPO_SETUP_STAGE_DEFAULT_BRANCH);
  assert.equal(await guards.repoSetupPrePushProblem({ checkout: worktree, branch }, { run: run as never }), null);
  const packet = guards.repoSetupPacketInstruction(branch);
  assert.match(packet, /as a draft/);
  assert.ok(packet.includes(`Push only this task's branch \`${branch}\``));

  // 5. The fake worker follows the packet: pushes only its branch and opens a draft.
  gitIn(worktree, "push", "-q", "origin", branch);
  const createResult = await run("gh", ["pr", "create", "--draft", "--head", branch, "--title", answer.task!.title, "--body", contract.REPO_SETUP_PR_MARKER_LINES.join("\n")], { cwd: worktree, timeoutMs: 1000 });
  assert.equal(createResult.code, 0, "the fake GitHub created the pull request");
  const prUrl = createResult.stdout.trim();
  assert.equal(prUrl, "https://github.com/acme/widgets/pull/1");
  const created = gh.find((args) => args[0] === "pr" && args[1] === "create")!;
  assert.ok(created.includes("--draft"), "created as a draft");
  assert.ok(created.join(" ").includes(contract.REPO_SETUP_PR_MARKER), "with the marker lines");
  assert.deepEqual(gitIn(origin, "for-each-ref", "--format=%(refname)").trim().split("\n").sort(), ["refs/heads/main", `refs/heads/${branch}`].sort());
  assert.equal(gitIn(origin, "rev-parse", "main").trim(), gitIn(repo, "rev-parse", "main").trim(), "the default branch is untouched");

  // 6. After publication: a draft, and no setup work on the default branch, so the stage completes.
  assert.equal(await guards.repoSetupPrIsDraft(prUrl, worktree, { run: run as never }), true, "the created pull request reads back as a draft");
  assert.equal(await guards.repoSetupReachedDefault({ task: launched, checkout: worktree }, { run: run as never, githubRepository: async () => "acme/widgets" }), "clear");

  // 7. A second Start answers the open task instead of filing another.
  const again = contract.RepoSetupChoiceAnswerSchema.parse(await (await app.request("/api/repos/setup", {
    method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ repoRoot: repo, choice: "start" }),
  })).json());
  assert.deepEqual([again.outcome, again.task?.id], ["existing", taskId]);
});
