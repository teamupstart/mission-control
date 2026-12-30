import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { getWorkflowPolicy, harness, home, runToAction, SETTLED, setWorkflowPolicy, waitFor } from "./helpers/session-action-harness.ts";

// The setup task's Pull Request action, connected (docs/repo-setup.md, "The setup task"): the
// real filer files the task, the real workflow manager delivers its Pull Request action to the
// task's session, a fake worker follows the packet (pushes only the branch it names and opens a
// draft), and the stage completes on that draft through the real pre-push, draft and
// default-branch checks against real git. GitHub is a fake `gh`; no agent or model runs.

const { getTask } = await import("../src/server/db.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { run: realRun } = await import("../src/server/util/exec.ts");
const contract = await import("../src/shared/repo-setup.ts");
const { NO_MISTAKES_REVIEW_WORKFLOW_ID } = await import("../src/shared/builtin-workflow.ts");
const guards = await import("../src/server/repo-setup/guards.ts");
const { fileRepoSetupTask } = await import("../src/server/repo-setup/task.ts");
const { resolveRepoSetupRepoAsync } = await import("../src/server/repo-setup/state.ts");

/** The fake GitHub: origin reads as github.com, and `gh` answers from the pull requests created here. */
const created: string[][] = [];
const run = async (bin: string, args: string[], options: { cwd: string; timeoutMs: number }) => {
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", outcomeUnknown: false, overflowed: false });
  if (bin === "git" && args.join(" ") === "remote get-url origin") return ok("https://github.com/acme/gadgets.git\n");
  // Origin pushes where it fetches, its GitHub repository; the bare repository stands in for it.
  if (bin === "git" && args.join(" ") === "remote get-url --push --all origin") return ok("https://github.com/acme/gadgets.git\n");
  if (bin === "gh") {
    if (args[0] === "pr" && args[1] === "list") return ok("[]");
    if (args[0] === "pr" && args[1] === "create") {
      created.push(args);
      return ok("https://github.com/owner/repo/pull/7\n");
    }
    if (args[0] === "pr" && args[1] === "view") return ok(JSON.stringify({ isDraft: created.some((pr) => pr.includes("--draft")) }));
    if (args[0] === "api") return ok("[]");
  }
  return realRun(bin, args, options);
};

test("the workflow manager delivers a setup task's Pull Request action, and the fake worker's draft on its own branch completes the stage", async () => {
  // A real repository whose origin is a local bare repository, and the setup work on its branch.
  const repo = join(home, "gadgets");
  const origin = join(home, "gadgets.git");
  seedGitRepo(repo, { branch: "main", files: { "README.md": "# gadgets\n" } });
  gitIn(home, "init", "-q", "--bare", "-b", "main", origin);
  gitIn(repo, "remote", "add", "origin", origin);
  gitIn(repo, "push", "-q", "origin", "main");
  const base = gitIn(repo, "rev-parse", "HEAD").trim();

  // Workflows may act in this repository, as an operator grants under Settings → Trust.
  const policy = getWorkflowPolicy();
  setWorkflowPolicy({ checksEnabled: true, repoAllowlist: [...policy.repoAllowlist, repo] });
  const h = await harness("repo-setup-flow-pr-action", { pullRequest: true, checkout: repo });
  try {
    // 1. The real filer files the setup task for this repository.
    const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
    const result = await fileRepoSetupTask(
      { repo: await resolveRepoSetupRepoAsync(repo), origin: { surface: "dashboard" }, start: false },
      {
        tasks: new TaskManager(h.registry),
        workflows: createTestWorkflowRouter({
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
        }),
        lookup: { run: run as never },
        resolveSkill: (() => ({ ok: true, command: "/setup" })) as never,
        announce: () => {},
      },
    );
    assert.equal(result.kind, "filed");
    if (result.kind !== "filed") return;
    const taskId = result.task.id;
    assert.equal(result.task.title, "Set up agent context in gadgets");

    // 2. Its launch: a branch of its own from the base, the agent's setup files committed on it,
    //    and the task running on the harness's session.
    const branch = `${contract.REPO_SETUP_TASK_BRANCH_PREFIX}gadgets-${taskId.slice(0, 6)}`;
    gitIn(repo, "switch", "-q", "-c", branch);
    mkdirSync(join(repo, ".agents/memory"), { recursive: true });
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
    writeFileSync(join(repo, ".agents/memory/MEMORY.md"), "# Memory\n");
    gitIn(repo, "add", "-A");
    gitIn(repo, "-c", "user.email=agent@test", "-c", "user.name=agent", "commit", "-q", "-m", "Set up agent context");
    const head = gitIn(repo, "rev-parse", "HEAD").trim();
    const filedTask = getTask(taskId)!;
    assert.equal(filedTask.workflowId, NO_MISTAKES_REVIEW_WORKFLOW_ID, "filed with a workflow that ends in a Pull Request action");
    // The harness binds its own published workflow with the same Pull Request action to this
    // session, so the running row leaves its workflow to that binding instead of arming a second.
    h.registry.upsertTask({ ...filedTask, workflowId: null, status: "running", sessionId: h.sessionId, worktreePath: repo, branch, baseSha: base, updatedAt: Date.now() });
    h.repository.branch = branch;
    h.head.sha = head;
    h.contentTree.oid = gitIn(repo, "rev-parse", "HEAD^{tree}").trim();
    // The local bare remote stands in for the adopted PR's GitHub head.
    h.manager.pullRequestWriting.readback = async (_binding, _submission, scope, url, observed, reviewedTree) => {
      const published = gitIn(origin, "rev-parse", "refs/heads/" + branch).trim();
      const tree = gitIn(origin, "rev-parse", published + "^{tree}").trim();
      assert.equal(scope.repoSlot, "repo-01");
      assert.equal(url, "https://github.com/owner/repo/pull/7");
      assert.equal(observed, published);
      assert.equal(tree, reviewedTree);
      return { kind: "verified", state: "OPEN", observedAt: Date.now(), headOid: published, headTreeOid: tree };
    };

    // The stage's own checks, real against this checkout; only GitHub is faked.
    const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
    const prePush: Array<string | null> = [];
    options.repoSetupPrePush = async (input: { checkout: string; branch: string | null }) => {
      prePush.push(input.branch);
      return guards.repoSetupPrePushProblem({ ...input, checkout: repo }, { run: run as never });
    };
    options.repoSetupPrIsDraft = (url: string) => guards.repoSetupPrIsDraft(url, repo, { run: run as never });
    options.repoSetupReachedDefault = (input: { task: Parameters<typeof guards.repoSetupReachedDefault>[0]["task"] }) =>
      guards.repoSetupReachedDefault({ task: input.task, checkout: repo }, { run: run as never, githubRepository: async () => "acme/gadgets" });

    // 3. The workflow manager delivers the Pull Request action, checked before any push.
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.kind === "session_action" && d.state === "delivered"), "the Pull Request action was not delivered");
    assert.deepEqual(prePush, [branch], "the pre-push check read the branch the action names");
    // The delivered action recorded the push it asks for as data, the value its instruction names.
    const actionDelivery = h.store.listDeliveries(runId).find((d) => d.kind === "session_action")!;
    assert.deepEqual(h.store.sessionActionState(h.store.getAttempt(actionDelivery.nodeAttemptId!)!)?.setupPush, { branch });
    const packet = h.injected.find((payload) => payload.includes("## Agent setup pull request"));
    assert.ok(packet, "the delivered action carries the setup task's lines");
    assert.match(packet, /Create its pull request as a draft/);
    assert.ok(packet.includes(`Push only this task's branch \`${branch}\`. Never push the default branch.`));

    // 4. The fake worker follows the packet: it pushes only the branch it names and opens a draft.
    const named = /Push only this task's branch `([^`]+)`/.exec(packet)![1]!;
    gitIn(repo, "push", "-q", "origin", named);
    await run("gh", ["pr", "create", "--draft", "--head", named, "--title", result.task.title, "--body", contract.REPO_SETUP_PR_MARKER_LINES.join("\n")], { cwd: repo, timeoutMs: 1000 });
    h.runActionTurn();
    h.adoptPr({ branch: named, atHead: head });

    // 5. The stage completes on that draft: a draft, and no setup work on the default branch.
    await h.manager.sweepSessionActions(SETTLED());
    await h.settle();
    await waitFor(() => h.store.listEvents(runId).some((e) => e.kind === "session_action_completed"), "the Pull Request stage did not complete");
    assert.equal(created.length, 1);
    assert.ok(created[0]!.includes("--draft"), "created as a draft");
    assert.deepEqual(gitIn(origin, "for-each-ref", "--format=%(refname)").trim().split("\n").sort(), ["refs/heads/main", `refs/heads/${branch}`].sort());
    assert.equal(gitIn(origin, "rev-parse", "main").trim(), base, "the default branch is untouched");
    assert.ok(!h.store.listEvents(runId).some((e) => JSON.stringify(e).includes("Agent setup")), "no setup refusal on the way");
  } finally {
    await h.stop();
    setWorkflowPolicy(policy);
  }
});
