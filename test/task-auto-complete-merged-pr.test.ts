import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { InspectionUpdated, InspectorPr, Task } from "../src/shared/types.ts";
import type { PrMatch } from "../src/server/registry.ts";
import type { PrSnapshot } from "../src/server/inspector/github.ts";

type PrStateMatch = {
  state: "open" | "merged" | "closed";
  mergedAt: number | null;
  mergeCommitSha?: string | null;
};
import { tempDir } from "./temp-root.mjs";
import { mkTask } from "./helpers/session-fixture.ts";
import { LADDER_SUMMARY } from "./helpers/workflow-ladder.ts";

const root = tempDir("mission-auto-complete-merged-pr-");
const binDir = join(root, "bin");
mkdirSync(binDir, { recursive: true });
const ghPath = join(binDir, "gh");
writeFileSync(
  ghPath,
  `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "api" && args.includes("PUT") && args.some((a) => a.endsWith("/merge"))) {
  process.stdout.write(JSON.stringify({ merged: true }) + "\\n");
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "view") {
  require("node:fs").appendFileSync(process.env.FAKE_PR_VIEW_LOG, args[2] + "\\n");
  process.stdout.write(JSON.stringify({ state: "OPEN", mergedAt: null }) + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected gh invocation: " + args.join(" ") + "\\n");
process.exit(1);
`,
);
chmodSync(ghPath, 0o755);

process.env.MISSION_HOME = join(root, "state");
const prViewLog = join(root, "pr-view.log");
process.env.FAKE_PR_VIEW_LOG = prViewLog;
writeFileSync(prViewLog, "");
process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
// `gh` is looked up on the login shell's PATH first, so a PATH entry alone loses to an installed CLI.
process.env.MISSION_GH_BIN = ghPath;

const { Registry } = await import("../src/server/registry.ts");
const { TaskManager, mergedPublicationCoversCheckout } = await import("../src/server/tasks.ts");
const { pollAndReconcilePrs, PrUrlPollState, startPrPoller } = await import("../src/server/pr.ts");
const { PR_POLL_MS } = await import("../src/server/config.ts");
const { setShippingConfig } = await import("../src/server/shipping/config.ts");
const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { maybeMerge } = await import("../src/server/shipping/merge.ts");
const {
  adoptInspectorPr,
  closeDb,
  getInspectorPr,
  recordWorkEpisodeRepoPr,
  replaceSessionWorkEpisode,
  taskWorkEpisodeForTask,
  updateInspectorPr,
} = await import("../src/server/db.ts");
const { StackMergeWatch } = await import("../src/server/stacking/merges.ts");
const { activeStackGitHub, replaceStackGitHub } = await import("../src/server/stacking/github.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");

after(() => {
  closeDb();
});

function makeGitRepo(name: string, options: { detached?: boolean; branch?: string } = {}): {
  dir: string;
  headSha: string;
} {
  const dir = join(root, "repos", name);
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  writeFileSync(join(dir, "README.md"), "base\n");
  git("add", "README.md");
  git("commit", "-m", "initial");
  if (options.branch) {
    git("checkout", "-b", options.branch);
    writeFileSync(join(dir, "work.txt"), `${name}\n`);
    git("add", "work.txt");
    git("commit", "-m", "feature work");
  }
  if (options.detached) {
    git("checkout", "--detach", "HEAD");
  }
  return { dir, headSha: git("rev-parse", "HEAD") };
}

function baseTask(over: Partial<Task> = {}): Task {
  return mkTask({
    id: `task-${Math.random().toString(36).slice(2, 8)}`,
    title: "Auto-complete test task",
    repoRoot: "/repo",
    worktreePath: "/repo",
    status: "running",
    sessionId: "sdk:test",
    ...over,
  });
}

function prMatch(over: Partial<PrMatch> = {}): PrMatch {
  return {
    url: "https://github.com/example/repo/pull/101",
    number: 101,
    state: "open",
    checks: null,
    branch: "feat/work",
    agentSessionId: "native-1",
    episodeId: "ep-1",
    createdAt: Date.now() - 10_000,
    mergedAt: null,
    headSha: "deadbeef",
    worktreeHeadSha: null,
    ...over,
  };
}

function urlStateLookup(
  states: Map<string, PrStateMatch>,
): (url: string) => Promise<PrStateMatch | null | "error"> {
  return async (url) => states.get(url) ?? null;
}

/** How many times the by-URL poller has asked GitHub about one pull request, per the fake `gh`. */
function prViewCalls(url: string): number {
  return readFileSync(prViewLog, "utf8").split("\n").filter((line) => line === url).length;
}

async function waitUntil(description: string, predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${description}`);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function settleTicks(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

for (const where of ["detached", "starting-branch"] as const) {
test(`${where} checkout created PR stays tracked, polls by URL, waits while working, and auto-completes when idle`, async () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false });
  setShippingConfig({ closeSessionAfterMerge: false });
  // Published from a branch the agent named only on the remote, so the checkout never left where it started.
  const gitBranch = where === "detached" ? null : "harness/auto-complete-test-task-branch";
  const { dir } = makeGitRepo(`${where}-idle`, gitBranch ? { branch: gitBranch } : { detached: true });
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const id = `sdk:${where}-idle`;
  const taskId = where === "detached" ? "task-detached-idle" : "branch-idle";
  const prUrl = `https://github.com/example/repo/pull/${where === "detached" ? 501 : 551}`;

  registry.registerSdkSession({
    id,
    agent: "claude",
    name: "Detached worker",
    cwd: dir,
    agentSessionId: `native-${where}-idle`,
    gitBranch,
  });
  registry.applyDriverEvent(id, { kind: "state", state: "working", activity: "Opening PR" });
  registry.upsertTask(baseTask({ id: taskId, sessionId: id, repoRoot: dir, worktreePath: dir }));
  registry.bindTaskToWorkEpisode(taskId, id);
  registry.applyDriverEvent(id, { kind: "pr_created", urls: [prUrl] });

  assert.equal(registry.getSession(id)?.prUrl, prUrl);
  assert.ok(registry.taskPrPollTargets().includes(prUrl), "unadopted created PR is polled by URL");
  assert.equal(taskWorkEpisodeForTask(taskId)?.prUrl, null, "open creation does not prematurely lock primary");

  const states = new Map<string, PrStateMatch>([
    [prUrl, { state: "open", mergedAt: null, mergeCommitSha: null }],
  ]);
  await pollAndReconcilePrs(
    registry,
    async () => null,
    urlStateLookup(states),
    new PrUrlPollState(),
    Date.now(),
    async () => null,
    () => [],
  );
  assert.equal(
    registry.getSession(id)?.prUrl,
    prUrl,
    "reconcilePrs preserves the session's created PR while open",
  );
  assert.equal(registry.getTask(taskId)?.status, "running");

  // Merge while the agent is still mid-turn: safeguard keeps the task running.
  const mergedAt = Date.now();
  states.set(prUrl, { state: "merged", mergedAt, mergeCommitSha: "abc1234" });
  await pollAndReconcilePrs(
    registry,
    async () => null,
    urlStateLookup(states),
    new PrUrlPollState(),
    Date.now(),
    async () => null,
    () => [],
  );
  assert.equal(registry.getSession(id)?.prState, "merged");
  assert.equal(registry.getTask(taskId)?.status, "running", "working agent is not prematurely completed");

  // Agent finishes its turn and goes idle -> task auto-completes immediately.
  registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
  assert.equal(registry.getTask(taskId)?.status, "done");
  assert.ok(registry.getTask(taskId)?.outcome?.includes(prUrl));
  await tasks.stop();
});
}

test("detached-checkout departed session auto-completes when its created PR merges later", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false });
  setShippingConfig({ closeSessionAfterMerge: false });
  const { dir } = makeGitRepo("detached-departed", { detached: true });
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const id = "sdk:detached-departed";
  const taskId = "task-detached-departed";
  const prUrl = "https://github.com/example/repo/pull/502";

  registry.registerSdkSession({
    id,
    agent: "claude",
    name: "Detached departed",
    cwd: dir,
    agentSessionId: "native-detached-departed",
    gitBranch: null,
  });
  registry.upsertTask(baseTask({ id: taskId, sessionId: id, repoRoot: dir, worktreePath: dir }));
  registry.bindTaskToWorkEpisode(taskId, id);
  registry.applyDriverEvent(id, { kind: "pr_created", urls: [prUrl] });

  // Session is gone (simulated via fresh Registry after exit/restart before the PR merges).
  await tasks.stop();
  const restarted = new Registry();
  const restartedTasks = new TaskManager(restarted);
  restarted.applyDiscovery([]);
  assert.notEqual(restarted.getTask(taskId)?.status, "done");

  const states = new Map<string, PrStateMatch>([
    [prUrl, { state: "merged", mergedAt: Date.now(), mergeCommitSha: "def5678" }],
  ]);
  await pollAndReconcilePrs(
    restarted,
    async () => null,
    urlStateLookup(states),
    new PrUrlPollState(),
    Date.now(),
    async () => null,
    () => [],
  );
  assert.equal(restarted.getTask(taskId)?.status, "done");
  assert.ok(restarted.getTask(taskId)?.outcome?.includes(prUrl));
  await restartedTasks.stop();
});

test("detached-checkout safeguards: closed unmerged PR, chat task, open stacked sibling, and stray stacked merge do not auto-complete", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false });
  setShippingConfig({ closeSessionAfterMerge: false });
  const registry = new Registry();
  const tasks = new TaskManager(registry);

  // 1. Closed unmerged PR does not complete and clears the detached chip on the next poll.
  const closedRepo = makeGitRepo("detached-closed", { detached: true });
  const closedSession = "sdk:detached-closed";
  const closedTask = "task-detached-closed";
  const closedPr = "https://github.com/example/repo/pull/503";
  registry.registerSdkSession({
    id: closedSession,
    agent: "claude",
    name: "Closed PR",
    cwd: closedRepo.dir,
    agentSessionId: "native-detached-closed",
    gitBranch: null,
  });
  registry.applyDriverEvent(closedSession, { kind: "state", state: "idle", activity: null });
  registry.upsertTask(baseTask({ id: closedTask, sessionId: closedSession, repoRoot: closedRepo.dir, worktreePath: closedRepo.dir }));
  registry.bindTaskToWorkEpisode(closedTask, closedSession);
  registry.applyDriverEvent(closedSession, { kind: "pr_created", urls: [closedPr] });

  const closedStates = new Map<string, PrStateMatch>([
    [closedPr, { state: "closed", mergedAt: null, mergeCommitSha: null }],
  ]);
  await pollAndReconcilePrs(
    registry,
    async () => null,
    urlStateLookup(closedStates),
    new PrUrlPollState(),
    Date.now(),
    async () => null,
    () => [],
  );
  assert.equal(registry.getTask(closedTask)?.status, "running");
  await pollAndReconcilePrs(
    registry,
    async () => null,
    urlStateLookup(closedStates),
    new PrUrlPollState(),
    Date.now(),
    async () => null,
    () => [],
  );
  assert.equal(registry.getSession(closedSession)?.prUrl, null);

  // 2. Chat task on detached checkout stays running after merge.
  const chatRepo = makeGitRepo("detached-chat", { detached: true });
  const chatSession = "sdk:detached-chat";
  const chatTask = "task-detached-chat";
  const chatPr = "https://github.com/example/repo/pull/504";
  registry.registerSdkSession({
    id: chatSession,
    agent: "claude",
    name: "Detached chat",
    cwd: chatRepo.dir,
    agentSessionId: "native-detached-chat",
    gitBranch: null,
  });
  registry.applyDriverEvent(chatSession, { kind: "state", state: "idle", activity: null });
  registry.upsertTask(baseTask({ id: chatTask, kind: "chat", sessionId: chatSession, repoRoot: chatRepo.dir, worktreePath: chatRepo.dir }));
  registry.bindTaskToWorkEpisode(chatTask, chatSession);
  registry.applyDriverEvent(chatSession, { kind: "pr_created", urls: [chatPr] });
  await pollAndReconcilePrs(
    registry,
    async () => null,
    urlStateLookup(new Map([[chatPr, { state: "merged", mergedAt: Date.now(), mergeCommitSha: "c1" }]])),
    new PrUrlPollState(),
    Date.now(),
    async () => null,
    () => [],
  );
  assert.equal(registry.getTask(chatTask)?.status, "running", "chat tasks never auto-complete on merge");

  // 3. Two PRs created in one detached episode: merging the first holds until the second lands.
  const stackRepo = makeGitRepo("detached-two-prs", { detached: true });
  const stackSession = "sdk:detached-two-prs";
  const stackTask = "task-detached-two-prs";
  const prA = "https://github.com/example/repo/pull/505";
  const prB = "https://github.com/example/repo/pull/506";
  registry.registerSdkSession({
    id: stackSession,
    agent: "claude",
    name: "Detached stack",
    cwd: stackRepo.dir,
    agentSessionId: "native-detached-two-prs",
    gitBranch: null,
  });
  registry.applyDriverEvent(stackSession, { kind: "state", state: "idle", activity: null });
  registry.upsertTask(baseTask({ id: stackTask, sessionId: stackSession, repoRoot: stackRepo.dir, worktreePath: stackRepo.dir }));
  registry.bindTaskToWorkEpisode(stackTask, stackSession);
  registry.applyDriverEvent(stackSession, { kind: "pr_created", urls: [prA] });
  registry.applyDriverEvent(stackSession, { kind: "pr_created", urls: [prB] });

  const stackStates = new Map<string, PrStateMatch>([
    [prA, { state: "merged", mergedAt: Date.now(), mergeCommitSha: "s1" }],
    [prB, { state: "open", mergedAt: null, mergeCommitSha: null }],
  ]);
  const restoreMainRefs = replaceStackGitHub({
    ...activeStackGitHub(),
    prRefs: async () => ({
      ok: true as const,
      value: {
        state: "MERGED",
        baseRefName: "main",
        defaultBranch: "main",
        headRefName: "feat/stack",
        headSha: "s1",
        mergeCommitSha: "s1",
        isDraft: false,
      },
    }),
  });
  try {
    await pollAndReconcilePrs(
      registry,
      async () => null,
      urlStateLookup(stackStates),
      new PrUrlPollState(),
      Date.now(),
      async () => null,
      () => [],
      new StackMergeWatch(),
    );
    assert.equal(registry.getTask(stackTask)?.status, "running", "open stacked sibling holds task completion");

    stackStates.set(prB, { state: "merged", mergedAt: Date.now() + 10, mergeCommitSha: "s2" });
    await pollAndReconcilePrs(
      registry,
      async () => null,
      urlStateLookup(stackStates),
      new PrUrlPollState(),
      Date.now(),
      async () => null,
      () => [],
      new StackMergeWatch(),
    );
    assert.equal(registry.getTask(stackTask)?.status, "done", "task completes once all stacked PRs land");
  } finally {
    restoreMainRefs();
  }

  // 4. Stacked child task on a detached checkout whose PR merges into its parent branch (not main) is held.
  const childRepo = makeGitRepo("detached-stacked-child", { detached: true });
  const childSession = "sdk:detached-stacked-child";
  const childTask = "task-detached-stacked-child";
  const childPr = "https://github.com/example/repo/pull/507";
  registry.registerSdkSession({
    id: childSession,
    agent: "claude",
    name: "Stacked child",
    cwd: childRepo.dir,
    agentSessionId: "native-detached-stacked-child",
    gitBranch: null,
  });
  registry.applyDriverEvent(childSession, { kind: "state", state: "idle", activity: null });
  registry.upsertTask(
    baseTask({
      id: childTask,
      sessionId: childSession,
      repoRoot: childRepo.dir,
      worktreePath: childRepo.dir,
      stackParentTaskId: "parent-task-1",
      stackPrUrl: "https://github.com/example/repo/pull/400",
    }),
  );
  registry.bindTaskToWorkEpisode(childTask, childSession);
  registry.applyDriverEvent(childSession, { kind: "pr_created", urls: [childPr] });
  assert.equal(registry.isStackedTaskPr(childPr, null), true, "detached unadopted PR of a stacked task is recognized as stacked");

  const restoreStrayRefs = replaceStackGitHub({
    ...activeStackGitHub(),
    prRefs: async () => ({
      ok: true as const,
      value: {
        state: "MERGED",
        baseRefName: "feat/parent",
        defaultBranch: "main",
        headRefName: "feat/child",
        headSha: "stray",
        mergeCommitSha: "stray",
        isDraft: false,
      },
    }),
  });
  try {
    await pollAndReconcilePrs(
      registry,
      async () => null,
      urlStateLookup(new Map([[childPr, { state: "merged", mergedAt: Date.now(), mergeCommitSha: "stray" }]])),
      new PrUrlPollState(),
      Date.now(),
      async () => null,
      () => [],
      new StackMergeWatch(),
    );
    assert.equal(registry.getTask(childTask)?.status, "running", "stray off-default merge of a detached stacked task stays held");
  } finally {
    restoreStrayRefs();
  }
  await tasks.stop();
});

test("retried task with delayed SDK agentSessionId rebinds from prior session and auto-completes on merge", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false });
  setShippingConfig({ closeSessionAfterMerge: false });
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const taskId = "task-retried-delayed-bind";
  const oldSession = "sdk:old-attempt";
  const newSession = "sdk:new-attempt";

  // Attempt 1 bound the task to oldSession, then disappeared.
  registry.registerSdkSession({
    id: oldSession,
    agent: "claude",
    name: "Attempt 1",
    cwd: "/repo/retry",
    agentSessionId: "native-old-attempt",
    gitBranch: "feat/attempt-1",
  });
  registry.upsertTask(baseTask({ id: taskId, sessionId: oldSession, repoRoot: "/repo/retry", worktreePath: "/repo/retry" }));
  registry.bindTaskToWorkEpisode(taskId, oldSession);
  assert.equal(taskWorkEpisodeForTask(taskId)?.sessionId, oldSession);
  registry.applyDriverEvent(oldSession, { kind: "exited", reason: "eof", resumable: false });

  // Attempt 2 starts as a new SDK session whose agentSessionId has not arrived yet.
  registry.registerSdkSession({
    id: newSession,
    agent: "claude",
    name: "Attempt 2",
    cwd: "/repo/retry",
    agentSessionId: null,
    gitBranch: "feat/attempt-2",
  });
  registry.upsertTask(baseTask({ id: taskId, status: "running", sessionId: newSession, repoRoot: "/repo/retry", worktreePath: "/repo/retry" }));
  registry.bindTaskToWorkEpisode(taskId, newSession);
  assert.equal(taskWorkEpisodeForTask(taskId)?.sessionId, oldSession, "binding still references attempt 1 until native id arrives");

  // Native session binding arrives from driver -> ensureWorkEpisode rebinds the active task.
  registry.applyDriverEvent(newSession, {
    kind: "bound",
    agentSessionId: "native-new-attempt",
    transcriptPath: null,
    modelId: null,
    pid: null,
  });
  registry.applyDriverEvent(newSession, { kind: "state", state: "idle", activity: null });
  const bound = taskWorkEpisodeForTask(taskId);
  assert.equal(bound?.sessionId, newSession, "active task rebound to new attempt's episode");
  assert.equal(bound?.agentSessionId, "native-new-attempt");

  // PR merges on attempt 2 -> task auto-completes.
  const ep = registry.workEpisodeForSession(newSession)!;
  registry.reconcilePrs(
    new Map([
      [
        newSession,
        prMatch({
          url: "https://github.com/example/repo/pull/510",
          number: 510,
          state: "merged",
          branch: "feat/attempt-2",
          agentSessionId: "native-new-attempt",
          episodeId: ep.episodeId,
          createdAt: ep.startedAt,
          mergedAt: Date.now(),
        }),
      ],
    ]),
    new Set(),
  );
  assert.equal(registry.getTask(taskId)?.status, "done");
  await tasks.stop();
});

test("SDK branch adoption after episode rollover advances lastSeen, syncs task binding branch, and auto-completes on merge", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false });
  setShippingConfig({ closeSessionAfterMerge: false });
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const id = "sdk:late-branch";
  const taskId = "task-late-branch";

  registry.registerSdkSession({
    id,
    agent: "codex",
    name: "Late branch SDK",
    cwd: "/repo/late-branch",
    agentSessionId: "native-late-branch",
    gitBranch: null,
  });
  registry.upsertTask(baseTask({ id: taskId, sessionId: id, repoRoot: "/repo/late-branch", worktreePath: "/repo/late-branch" }));
  registry.bindTaskToWorkEpisode(taskId, id);

  // Force an episode reset whose startedAt is strictly later than the initial registerSdkSession lastSeen.
  await new Promise((resolve) => setTimeout(resolve, 15));
  registry.resetWorkEpisode(id);
  registry.bindTaskToWorkEpisode(taskId, id);
  assert.equal(taskWorkEpisodeForTask(taskId)?.branch, null);

  // Driver git refresh reports the newly checked-out feature branch.
  registry.applyDriverGit(new Map([[id, { cwd: "/repo/late-branch", branch: "feat/late-branch" }]]));
  registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });

  const ep = registry.workEpisodeForSession(id)!;
  const binding = taskWorkEpisodeForTask(taskId)!;
  assert.equal(ep.branch, "feat/late-branch", "session work episode adopted the feature branch");
  assert.equal(binding.branch, "feat/late-branch", "task work episode binding stayed in sync with adopted branch");

  const prUrl = "https://github.com/example/repo/pull/511";
  registry.reconcilePrs(
    new Map([
      [
        id,
        prMatch({
          url: prUrl,
          number: 511,
          state: "merged",
          branch: "feat/late-branch",
          agentSessionId: "native-late-branch",
          episodeId: ep.episodeId,
          createdAt: ep.startedAt,
          mergedAt: Date.now(),
        }),
      ],
    ]),
    new Set(),
  );
  assert.equal(registry.getTask(taskId)?.status, "done");
  assert.ok(registry.getTask(taskId)?.outcome?.includes(prUrl));
  await tasks.stop();
});

test("Shipping YOLO merge records observedState=MERGED, PrUrlPollState.clear resets backoff, and mergedPublicationCoversCheckout handles YOLO and detached checkouts", async () => {
  const named = makeGitRepo("yolo-named", { branch: "feat/yolo" });
  const detached = makeGitRepo("yolo-detached", { detached: true });
  const now = Date.now();
  const prUrl = "https://github.com/example/repo/pull/512";
  const prKey = "example/repo#512";

  setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: [named.dir] });
  setShippingConfig({ autoMerge: true, soakMinutes: 0, repoAllowlist: [named.dir] });

  const row: InspectorPr = {
    key: prKey,
    url: prUrl,
    owner: "example",
    repo: "repo",
    number: 512,
    repoRoot: named.dir,
    cwd: named.dir,
    sessionId: "sdk:yolo",
    noteKey: null,
    source: "hook",
    state: "open",
    headSha: named.headSha,
    reviewPosture: "live",
    reviewComplete: true,
    cleanReviewHeadSha: named.headSha,
    round: 1,
    lastReviewedAt: now - 60_000,
    lastError: null,
    failCount: 0,
    lastFailKind: null,
    nextAttemptAt: null,
    lastAttemptSha: null,
    mergedAt: null,
    mergeBlock: null,
    observedHeadSha: named.headSha,
    observedState: "OPEN",
    observedAt: now - 10_000,
    headRefName: "feat/yolo",
    title: "YOLO PR",
    adoptedAt: now - 120_000,
    updatedAt: now - 10_000,
  };
  adoptInspectorPr(row);
  updateInspectorPr(prKey, { reviewedBaseRef: "main" }, now - 60_000);
  const freshRow = getInspectorPr(prKey)!;

  const snap: PrSnapshot = {
    state: "OPEN",
    isDraft: false,
    title: "YOLO PR",
    body: "",
    headSha: named.headSha,
    headRefName: "feat/yolo",
    baseRefName: "main",
    defaultBranch: "main",
    createdAt: now - 120_000,
    mergeable: "MERGEABLE",
    reviewDecision: null,
    checks: "passing",
    threads: [],
    reviews: [],
    reviewsPageInfo: { hasPreviousPage: false, startCursor: null },
  };
  const merged = await maybeMerge(
    { enabled: true, mode: "live", repoAllowlist: [named.dir], localReview: false } as Parameters<typeof maybeMerge>[0],
    freshRow,
    named.dir,
    snap,
    new Map(),
    now,
  );
  assert.equal(merged, true);
  const after = getInspectorPr(prKey)!;
  assert.equal(after.state, "closed");
  assert.equal(after.observedState, "MERGED", "YOLO merge stamps observedState=MERGED");
  assert.equal(after.mergedAt, now);

  // PrUrlPollState.clear immediately clears a backed-off URL (including canonical key differences).
  const urlState = new PrUrlPollState();
  urlState.record(prUrl, { state: "open", mergedAt: null }, now);
  assert.deepEqual(urlState.due([prUrl], now + 1000), [], "open PR is backed off before its next window");
  urlState.clear("https://github.com/EXAMPLE/REPO/pull/512");
  assert.deepEqual(urlState.due([prUrl], now + 1000), [prUrl], "clear drops backoff immediately");

  // mergedPublicationCoversCheckout accepts the YOLO-merged named branch, rejects wrong branch,
  // and accepts a clean detached checkout while rejecting a dirty detached checkout.
  const reg = new Registry();
  reg.registerSdkSession({
    id: "sdk:yolo-named",
    agent: "claude",
    name: "Named",
    cwd: named.dir,
    agentSessionId: "n1",
    gitBranch: "feat/yolo",
  });
  assert.equal(await mergedPublicationCoversCheckout(reg.getSession("sdk:yolo-named")!, prUrl), true);

  reg.registerSdkSession({
    id: "sdk:yolo-wrong",
    agent: "claude",
    name: "Wrong branch",
    cwd: named.dir,
    agentSessionId: "n2",
    gitBranch: "feat/other",
  });
  assert.equal(await mergedPublicationCoversCheckout(reg.getSession("sdk:yolo-wrong")!, prUrl), false);

  const detachedPrUrl = "https://github.com/example/repo/pull/513";
  const detachedKey = "example/repo#513";
  adoptInspectorPr({
    ...row,
    key: detachedKey,
    url: detachedPrUrl,
    number: 513,
    repoRoot: detached.dir,
    cwd: detached.dir,
    state: "closed",
    headSha: detached.headSha,
    observedHeadSha: detached.headSha,
    observedState: "OPEN", // legacy YOLO row with mergedAt set
    mergedAt: now,
    headRefName: "feat/detached-pushed",
  });
  reg.registerSdkSession({
    id: "sdk:yolo-detached",
    agent: "claude",
    name: "Detached",
    cwd: detached.dir,
    agentSessionId: "n3",
    gitBranch: null,
  });
  assert.equal(await mergedPublicationCoversCheckout(reg.getSession("sdk:yolo-detached")!, detachedPrUrl), true);

  // A checkout still on its task's starting branch published the same way, under another name.
  const starting = "harness/pushed-elsewhere-branch";
  execFileSync("git", ["switch", "-c", starting], { cwd: detached.dir, stdio: "ignore" });
  const attached = { ...reg.getSession("sdk:yolo-detached")!, gitBranch: starting };
  const task = { id: "branch-pushed" } as NonNullable<typeof attached.task>;
  assert.equal(await mergedPublicationCoversCheckout({ ...attached, task }, detachedPrUrl), true);
  assert.equal(await mergedPublicationCoversCheckout({ ...attached, task: { ...task, id: "someone-else" } }, detachedPrUrl), false,
    "another task's starting branch proves nothing");
  assert.equal(await mergedPublicationCoversCheckout({ ...attached, task, gitBranch: null }, detachedPrUrl), false,
    "the checkout must still be where the session was");
  execFileSync("git", ["switch", "--detach"], { cwd: detached.dir, stdio: "ignore" });

  writeFileSync(join(detached.dir, "dirty.txt"), "uncommitted\n");
  assert.equal(await mergedPublicationCoversCheckout(reg.getSession("sdk:yolo-detached")!, detachedPrUrl), false);
});

test("onPrMergesRecorded settles live idle sessions for both rolled-over historical PRs and secondary repo PRs", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false });
  setShippingConfig({ closeSessionAfterMerge: false });
  const registry = new Registry();
  let receipt: { episodeId: string; promptedAt: number | null } | null = null;
  const tasks = new TaskManager(registry, {
    resetWouldDestroyWork: async () => null,
    mergedPublicationCoversCheckout: async () => true,
    workflowDeliveredCurrentPrompt: (_runId, _sessionId, episodeId, promptedAt) =>
      receipt?.episodeId === episodeId && receipt.promptedAt === promptedAt,
    kill: async () => ({ ok: true }),
  });

  // 1. Live idle terminal session whose rolled-over historical PR merges after workflow completion.
  const id = "term-hist-live-settle";
  const taskId = "task-hist-live-settle";
  const prUrl = "https://github.com/example/repo/pull/514";
  const cwd = "/repo/hist-live";

  registry.applyDiscovery([
    {
      syntheticId: id,
      agent: "claude",
      name: "Rolled session",
      nameSource: "process",
      cwd,
      gitBranch: "feat/hist-live",
      gitRoot: cwd,
      repoRoot: cwd,
      pid: 4242,
      tty: null,
      terminals: [],
      startedAt: Date.now() - 10_000,
    },
  ]);
  const baseTs = Date.now();
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: "native-hist-live",
    cwd,
    transcriptPath: null,
    env: {},
    ts: baseTs,
  });
  registry.upsertTask(baseTask({ id: taskId, kind: "plan", sessionId: id, repoRoot: cwd, worktreePath: null }));
  registry.bindTaskToWorkEpisode(taskId, id);

  // Episode 1 observes the open PR.
  const ep1 = registry.workEpisodeForSession(id)!;
  registry.reconcilePrs(
    new Map([
      [
        id,
        prMatch({
          url: prUrl,
          number: 514,
          state: "open",
          branch: "feat/hist-live",
          agentSessionId: "native-hist-live",
          episodeId: ep1.episodeId,
          createdAt: ep1.startedAt,
        }),
      ],
    ]),
    new Set(),
  );

  // Roll over to episode 2 while archiving episode 1 (open PR) into historical_task_work_episode_bindings.
  const run = {
    ...LADDER_SUMMARY,
    id: "run-hist-live",
    sessionId: id,
    status: "waiting_for_action" as const,
    phase: "session_action",
  };
  registry.upsertWorkflowRun(run);
  const now = baseTs + 20;
  replaceSessionWorkEpisode({
    ...ep1,
    episodeId: "ep-hist-live-2",
    startedAt: now,
    updatedAt: now,
    prUrl: null,
    prHeadSha: null,
    prObservation: undefined,
    mergedAt: null,
    promptedAt: null,
  });
  registry.bindTaskToWorkEpisode(taskId, id);
  registry.applyHook({
    agent: "claude",
    event: "UserPromptSubmit",
    sessionId: "native-hist-live",
    cwd,
    transcriptPath: null,
    env: {},
    ts: now + 1,
    prompt: "Pull Request",
  });
  const ep2 = registry.recordedWorkEpisodeForSession(id)!;
  receipt = { episodeId: ep2.episodeId, promptedAt: ep2.promptedAt };
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: "native-hist-live",
    cwd,
    transcriptPath: null,
    env: {},
    ts: now + 5,
  });
  registry.upsertWorkflowRun({ ...run, status: "completed", phase: "done" });
  await settleTicks();
  assert.equal(registry.getTask(taskId)?.status, "running", "not done before historical PR merges");

  // Later, the by-URL poller records the historical PR's merge (fires pr_merges_recorded, not task_pr_merged).
  registry.reconcilePrMerges(new Map([[prUrl, now + 20]]));
  await settleTicks();
  assert.equal(registry.getTask(taskId)?.status, "done", "onPrMergesRecorded settles the live idle rolled-over session");

  // 2. Live idle multi-repo SDK session whose secondary repo PR merges via the by-URL poller.
  const multiId = "sdk:multi-by-url";
  const multiTaskId = "task-multi-by-url";
  const primaryPr = "https://github.com/example/repo-a/pull/601";
  const secondaryPr = "https://github.com/example/repo-b/pull/602";
  registry.registerSdkSession({
    id: multiId,
    agent: "claude",
    name: "Multi-repo live",
    cwd: "/repo-a",
    agentSessionId: "native-multi-by-url",
    gitBranch: "feat/multi",
  });
  registry.applyDriverEvent(multiId, { kind: "state", state: "idle", activity: null });
  registry.upsertTask(
    baseTask({
      id: multiTaskId,
      sessionId: multiId,
      repoRoot: "/repo-a",
      worktreePath: "/repo-a",
      extraRepos: [
        {
          repoRoot: "/repo-b",
          worktreePath: "/repo-b",
          branch: "feat/multi",
          provider: null,
          worktreeLeaseId: null,
          baseSha: null,
          prUrl: null,
          prState: null,
          mergedAt: null,
        },
      ],
    }),
  );
  registry.bindTaskToWorkEpisode(multiTaskId, multiId);
  const multiEp = registry.workEpisodeForSession(multiId)!;
  recordWorkEpisodeRepoPr(
    {
      episodeId: multiEp.episodeId,
      repoRoot: "/repo-b",
      sessionId: multiId,
      taskId: multiTaskId,
      prUrl: secondaryPr,
      prState: "open",
      prHeadSha: "sec-head",
    },
    now,
  );
  // Primary merges first; task waits because secondary repo PR is still open.
  registry.reconcilePrs(
    new Map([
      [
        multiId,
        prMatch({
          url: primaryPr,
          number: 601,
          state: "merged",
          branch: "feat/multi",
          agentSessionId: "native-multi-by-url",
          episodeId: multiEp.episodeId,
          createdAt: multiEp.startedAt,
          mergedAt: now + 10,
        }),
      ],
    ]),
    new Set(),
  );
  assert.equal(registry.getTask(multiTaskId)?.status, "running", "waits for secondary repo PR");

  // Secondary PR merges via by-URL poller (emits pr_merges_recorded only) -> live idle task completes.
  registry.reconcilePrMerges(new Map([[secondaryPr, now + 20]]));
  assert.equal(registry.getTask(multiTaskId)?.status, "done", "onPrMergesRecorded settles live idle multi-repo task");
  await tasks.stop();
});

test("detached-checkout auto-completion also transitions to done under default-on managed-session-completion", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: true });
  setShippingConfig({ closeSessionAfterMerge: false });
  const { dir } = makeGitRepo("detached-managed-on", { detached: true });
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const id = "sdk:detached-managed-on";
  const taskId = "task-detached-managed-on";
  const prUrl = "https://github.com/example/repo/pull/515";

  registry.registerSdkSession({
    id,
    agent: "claude",
    name: "Managed detached",
    cwd: dir,
    agentSessionId: "native-detached-managed-on",
    gitBranch: null,
  });
  registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
  registry.upsertTask(baseTask({ id: taskId, sessionId: id, repoRoot: dir, worktreePath: dir }));
  registry.bindTaskToWorkEpisode(taskId, id);
  registry.applyDriverEvent(id, { kind: "pr_created", urls: [prUrl] });

  await pollAndReconcilePrs(
    registry,
    async () => null,
    urlStateLookup(new Map([[prUrl, { state: "merged", mergedAt: Date.now(), mergeCommitSha: "m999" }]])),
    new PrUrlPollState(),
    Date.now(),
    async () => null,
    () => [],
  );
  assert.equal(registry.getTask(taskId)?.status, "done");
  assert.ok(registry.getTask(taskId)?.outcome?.includes(prUrl));
  await tasks.stop();
});

test("a later session's native identity rebinds only an active task's episode binding, never a finished task's", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false });
  setShippingConfig({ closeSessionAfterMerge: false });
  const cases = [
    ["running", true],
    ["dispatching", true],
    ["done", false],
    ["failed", false],
    ["cancelled", false],
  ] as const;
  for (const [status, rebinds] of cases) {
    const registry = new Registry();
    const tasks = new TaskManager(registry);
    const taskId = `task-rebind-guard-${status}`;
    const oldSession = `sdk:rebind-guard-old-${status}`;
    const newSession = `sdk:rebind-guard-new-${status}`;
    const repo = `/repo/rebind-guard-${status}`;

    registry.registerSdkSession({
      id: oldSession,
      agent: "claude",
      name: "Attempt 1",
      cwd: repo,
      agentSessionId: `native-old-${status}`,
      gitBranch: `feat/${status}-1`,
    });
    registry.upsertTask(baseTask({ id: taskId, sessionId: oldSession, repoRoot: repo, worktreePath: repo }));
    registry.bindTaskToWorkEpisode(taskId, oldSession);
    registry.applyDriverEvent(oldSession, { kind: "exited", reason: "eof", resumable: false });
    assert.equal(taskWorkEpisodeForTask(taskId)?.sessionId, oldSession);

    // The task now names a newer session, whose native identity has not arrived yet.
    registry.registerSdkSession({
      id: newSession,
      agent: "claude",
      name: "Attempt 2",
      cwd: repo,
      agentSessionId: null,
      gitBranch: `feat/${status}-2`,
    });
    registry.upsertTask(baseTask({ id: taskId, status, sessionId: newSession, repoRoot: repo, worktreePath: repo }));
    registry.applyDriverEvent(newSession, {
      kind: "bound",
      agentSessionId: `native-new-${status}`,
      transcriptPath: null,
      modelId: null,
      pid: null,
    });

    assert.equal(
      taskWorkEpisodeForTask(taskId)?.sessionId,
      rebinds ? newSession : oldSession,
      rebinds
        ? `an ${status} task follows its newer session's episode`
        : `a ${status} task keeps the binding it finished with`,
    );
    assert.equal(registry.getTask(taskId)?.status, status, "binding the episode never changes the task's status");
    await tasks.stop();
  }
});

test("the PR poller wakes on an Inspector-observed merge: it clears by-URL backoff, ignores unmerged updates, and unsubscribes on stop", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false });
  setShippingConfig({ closeSessionAfterMerge: false });
  const { dir } = makeGitRepo("poller-inspection-wake", { detached: true });
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const id = "sdk:poller-inspection-wake";
  const taskId = "task-poller-inspection-wake";
  const prUrl = "https://github.com/example/repo/pull/530";

  registry.registerSdkSession({
    id,
    agent: "claude",
    name: "Detached worker",
    cwd: dir,
    agentSessionId: "native-poller-inspection-wake",
    gitBranch: null,
  });
  registry.applyDriverEvent(id, { kind: "state", state: "working", activity: "Opening PR" });
  registry.upsertTask(baseTask({ id: taskId, sessionId: id, repoRoot: dir, worktreePath: dir }));
  registry.bindTaskToWorkEpisode(taskId, id);
  registry.applyDriverEvent(id, { kind: "pr_created", urls: [prUrl] });
  assert.ok(registry.taskPrPollTargets().includes(prUrl), "the open creation is polled by URL");

  // A tick is started when `pollAndReconcilePrs` reads its targets (synchronously, first thing)
  // and finished when the poller schedules its next one, so both are counted without a seam.
  let ticksStarted = 0;
  let ticksFinished = 0;
  const readTargets = registry.prPollTargets.bind(registry);
  registry.prPollTargets = () => {
    ticksStarted += 1;
    return readTargets();
  };
  // A finished tick reschedules the same function at the poll interval, or at once when an update
  // arrived mid-tick. The first interval-length timer names that function, so no internal name matters.
  const realSetTimeout = globalThis.setTimeout;
  let rescheduleTick: unknown = null;
  globalThis.setTimeout = ((handler: (...args: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
    if (typeof handler === "function") {
      if (rescheduleTick === null && delay === PR_POLL_MS) rescheduleTick = handler;
      if (handler === rescheduleTick) ticksFinished += 1;
    }
    return (realSetTimeout as (...args: unknown[]) => ReturnType<typeof setTimeout>)(handler, delay, ...rest);
  }) as typeof setTimeout;
  const inspection = (observedState: InspectionUpdated["observedState"], mergedAt: number | null): void => {
    registry.emit("inspection_updated", {
      prKey: "example/repo#530",
      observedHeadSha: null,
      observedState,
      observedAt: Date.now(),
      ledger: { url: prUrl, mergedAt },
    } as unknown as InspectionUpdated);
  };

  const listenersBefore = registry.listenerCount("inspection_updated");
  const callsBefore = prViewCalls(prUrl);
  const stop = startPrPoller(registry);
  try {
    assert.equal(registry.listenerCount("inspection_updated"), listenersBefore + 1, "the poller subscribes");
    // The first tick asks GitHub by URL once. The open answer then backs that URL off for minutes.
    await waitUntil("the first tick to finish", () => ticksFinished === 1);
    assert.equal(prViewCalls(prUrl), callsBefore + 1, "the first tick asked GitHub about the created PR");
    const startedAfterFirst = ticksStarted;

    // An update that observed nothing merged neither polls nor reaches past the backoff.
    inspection("OPEN", null);
    inspection(null, null);
    await sleep(100);
    assert.equal(ticksStarted, startedAfterFirst, "an unmerged Inspector update starts no tick");
    assert.equal(prViewCalls(prUrl), callsBefore + 1, "and does not query GitHub again");

    // Observed MERGED: the backoff is cleared and a tick runs now, so GitHub is asked at once.
    inspection("MERGED", null);
    assert.ok(ticksStarted > startedAfterFirst, "a merged update starts a poll tick immediately");
    await waitUntil("the merge-triggered tick to finish", () => ticksFinished === 2);
    assert.equal(prViewCalls(prUrl), callsBefore + 2, "the cleared backoff lets that tick query GitHub again");

    // A ledger that carries `mergedAt` (a Shipping merge) counts even when the state read is stale.
    inspection("OPEN", Date.now());
    await waitUntil("the ledger-stamped tick to finish", () => ticksFinished === 3);
    assert.equal(prViewCalls(prUrl), callsBefore + 3, "a `mergedAt` stamp clears the backoff too");
  } finally {
    stop();
    globalThis.setTimeout = realSetTimeout;
  }

  assert.equal(registry.listenerCount("inspection_updated"), listenersBefore, "stopping unsubscribes");
  const startedAtStop = ticksStarted;
  inspection("MERGED", Date.now());
  await sleep(100);
  assert.equal(ticksStarted, startedAtStop, "a stopped poller ignores a later merge");
  await tasks.stop();
});
