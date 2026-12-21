import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { liveLlmJobIds, type LlmJobId } from "../src/shared/llm-jobs.ts";
import type { Task } from "../src/shared/types.ts";
import {
  EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE,
  holdingCleanupIssueId,
  leftoverCleanupIssueId,
  readSweepState,
  taskCleanupIssueId,
  unknownRepoCleanupIssueId,
  type InboxWorktreeQuestionAccepted,
  type SweepState,
  type WorktreeCleanupAttentionState,
  type WorktreeCleanupIssue,
} from "../src/shared/worktree-automatic-cleanup.ts";
import type { TaskWorktreeRetentionRow } from "../src/server/db.ts";
import type { JobRunOptions, JobTextResult } from "../src/server/llm/jobs.ts";
import { llmStatus } from "../src/server/llm/status.ts";
import { QueueManager } from "../src/server/queue.ts";
import { Registry } from "../src/server/registry.ts";
import { ReviewManager } from "../src/server/reviews.ts";
import { buildApp } from "../src/server/routes.ts";
import { TaskManager } from "../src/server/tasks.ts";
import { taskResourceGeneration } from "../src/server/task-resource-generation.ts";
import { WorktreeSweep } from "../src/server/worktrees/automatic-cleanup.ts";
import { WorktreeHolding } from "../src/server/worktrees/holding.ts";
import {
  collectWorktreeCleanupQaEvidence,
  formatDeterministicQaFallback,
  isSecretBearingWorktreePath,
  prioritizeQaIssues,
  QA_DIFF_MAX_BYTES,
  QA_EVIDENCE_MAX_BYTES,
  QA_UNTRACKED_FILE_MAX_BYTES,
  renderQaEvidencePayload,
  renderQaEvidencePayloadWithIds,
  stripSecretDiffSections,
  WorktreeCleanupQaService,
} from "../src/server/worktrees/inbox-cleanup-qa.ts";
import { overrideFeatureFlag } from "./helpers/feature-flag-override.ts";
import { gitIn, mkOriginAndClone, seedGitRepo } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const LOOPBACK = {
  host: "127.0.0.1:7317",
  origin: "http://127.0.0.1:7317",
  "content-type": "application/json",
};

function makeRoot(t: TestContext, prefix: string): string {
  const dir = realpathSync(tempDir(prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTask(id: string, title: string, repoRoot: string, worktreePath: string, branch = "feat/demo"): Task {
  return {
    id,
    title,
    prompt: "test prompt",
    repoRoot,
    extraRepos: [],
    agent: "claude",
    status: "done",
    sessionId: null,
    worktreePath,
    branch,
    createdAt: 1_000,
    startedAt: 1_100,
    completedAt: 1_200,
    source: null,
    workflowId: null,
    planRef: null,
    kind: "ship",
  } as unknown as Task;
}

function makeRetentionRow(taskId: string, lastError: string | null): TaskWorktreeRetentionRow {
  return {
    taskId,
    generation: "1",
    fingerprint: "fp",
    lastChangedAt: 1_200,
    unownedSince: 1_200,
    observedAt: 1_200,
    cleanupDueAt: 1_300,
    cleanupState: "blocked",
    claimToken: null,
    claimedAt: null,
    lastAttemptAt: 1_400,
    retryAt: null,
    lastError,
    updatedAt: 1_400,
  };
}

function makeIssue(over: Partial<WorktreeCleanupIssue> & { id: string }): WorktreeCleanupIssue {
  return {
    targetKind: "task-checkout",
    sweepClass: "task-checkout",
    ownership: {
      kind: "task",
      taskId: over.id.replace(/^task:/, ""),
      taskTitle: over.label ?? over.id,
      taskStatus: "done",
      completed: true,
      active: false,
      terminal: true,
      sessionId: null,
      prUrl: null,
      prNumber: null,
      prState: null,
    },
    label: over.id,
    repoName: "app",
    repoRoot: "/tmp/app",
    branch: "feat/demo",
    path: "/tmp/worktree",
    slotOrdinal: null,
    checkoutCount: 1,
    diskBytes: 1234,
    reason: "untracked files present",
    risks: ["local-changes"],
    blockingFiles: [],
    blockingFilesTotal: 0,
    unpushedCommits: [],
    unpushedCommitsTotal: 0,
    cleanable: true,
    defaultSelected: true,
    detectedAt: 1_000,
    ...over,
  };
}

interface QaHarness {
  dir: string;
  holdingRoot: string;
  registry: Registry;
  sweep: WorktreeSweep;
  qa: WorktreeCleanupQaService;
  app: ReturnType<typeof buildApp>;
  events: WorktreeCleanupAttentionState[];
  prompts: Array<{ job: LlmJobId; prompt: string; opts?: JobRunOptions }>;
  setTasks: (next: Task[]) => void;
  setRetention: (next: TaskWorktreeRetentionRow[]) => void;
  state: () => SweepState;
}

function createHarness(
  t: TestContext,
  options: {
    recovery?: boolean;
    initialTasks?: Task[];
    initialRetention?: TaskWorktreeRetentionRow[];
    runJob?: (job: LlmJobId, prompt: string, opts?: JobRunOptions) => Promise<JobTextResult>;
    llmTimeoutMs?: number;
  } = {},
): QaHarness {
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);
  const dir = makeRoot(t, "worktree-qa-");
  const holdingRoot = join(dir, "holding");
  mkdirSync(holdingRoot, { recursive: true });
  let clock = 2_000_000;
  let stored: SweepState = readSweepState({});
  let currentTasks: Task[] = options.initialTasks ?? [];
  let currentRetention: TaskWorktreeRetentionRow[] = options.initialRetention ?? [];
  const events: WorktreeCleanupAttentionState[] = [];
  const prompts: Array<{ job: LlmJobId; prompt: string; opts?: JobRunOptions }> = [];

  const registry = new Registry();
  const stopSub = registry.subscribe((event) => {
    if (event.type === "worktree_cleanup_changed") events.push(event.state);
  });
  t.after(stopSub);

  const area = new WorktreeHolding({
    root: holdingRoot,
    now: () => clock,
    remove: async (p) => { rmSync(p, { recursive: true, force: true }); },
    measure: async () => 1024,
  });

  const sweep = new WorktreeSweep({
    recovery: () => options.recovery ?? false,
    enabled: () => true,
    config: () => ({ mode: "on", holdDays: 3, pauseRetention: null }),
    now: () => { clock += 10; return clock; },
    facts: () => ({
      tasks: currentTasks,
      retention: currentRetention,
      slots: [],
      pools: [],
      liveSessions: [],
      reportOnlyEligible: "__eligible__",
    }),
    checkRoot: join(dir, "check-worktrees"),
    leftovers: async () => null,
    runLeftover: async () => ({ kind: "skipped", reasons: [], targets: [] }),
    runRegistered: async () => ({ kind: "skipped", reasons: [], targets: [] }),
    holding: area,
    measure: async () => 2048,
    departedBlocker: () => null,
    settleDeparted: () => null,
    schedule: () => () => {},
    exclusive: (fn) => fn(),
    setAsideRoots: [],
    readState: () => stored,
    writeState: (next) => { stored = next; },
    changed: () => {},
    attentionChanged: (next) => registry.emitWorktreeCleanupChanged(next),
  });
  registry.setWorktreeCleanupAttentionReader(() => sweep.attentionState());

  const defaultFakeRunJob = async (job: LlmJobId, prompt: string, opts?: JobRunOptions): Promise<JobTextResult> => {
    prompts.push({ job, prompt, opts });
    return {
      text: "Inspected read-only: found `notes.md` and unpushed commits.",
      execution: { runner: "claude", model: "claude-haiku-4-5" },
    };
  };

  let seq = 0;
  const qa = new WorktreeCleanupQaService({
    sweep,
    holdingRoot,
    lookupTask: (taskId) => currentTasks.find((task) => task.id === taskId) ?? null,
    runJob: options.runJob
      ? async (job, prompt, opts) => {
          prompts.push({ job, prompt, opts });
          return options.runJob!(job, prompt, opts);
        }
      : defaultFakeRunJob,
    now: () => { clock += 10; return clock; },
    createId: () => `qa-${++seq}`,
    llmTimeoutMs: options.llmTimeoutMs,
  });

  const tasks = new TaskManager(registry);
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks,
    queues: new QueueManager(registry),
    worktreeSweep: sweep,
    worktreeCleanupQa: qa,
  });

  return {
    dir,
    holdingRoot,
    registry,
    sweep,
    qa,
    app,
    events,
    prompts,
    setTasks: (next) => { currentTasks = next; },
    setRetention: (next) => { currentRetention = next; },
    state: () => stored,
  };
}

test("isSecretBearingWorktreePath excludes env files, keys, certificates, and credential stores", () => {
  const secretPaths = [
    ".env",
    ".env.local",
    "apps/web/.env.production",
    "config/staging.env",
    "certs/server.pem",
    "keys/private.key",
    "keystore.p12",
    "cert.pfx",
    "truststore.jks",
    "id_rsa",
    "ssh/id_rsa.pub",
    "id_ed25519",
    "id_ecdsa",
    "putty.ppk",
    "ca.crt",
    "root.cer",
    "cert.der",
    ".npmrc",
    ".pypirc",
    ".netrc",
    "credentials.json",
    "deploy/service-account-prod.json",
    ".aws/credentials",
    "home/.kube/config",
    "config/client_secret.yaml",
    "notes/api-token.txt",
    "auth/user-credentials.json",
    ".pgpass",
    ".htpasswd",
    ".my.cnf",
    ".git-credentials",
    "signing/AuthKey_ABC123.p8",
    "infra/terraform.tfvars",
    "infra/terraform.tfstate",
    "infra/terraform.tfstate.backup",
    "keys/backup.gpg",
    "kubeconfig",
    "clusters/kubeconfig.prod",
    "clusters/staging.kubeconfig",
    ".docker/config.json",
    "home/.docker/config.json",
  ];
  for (const path of secretPaths) {
    assert.equal(isSecretBearingWorktreePath(path), true, `expected secret exclusion for ${path}`);
  }

  const safePaths = [
    "README.md",
    "src/server/app.ts",
    "notes.md",
    "scratch/debug.log",
    "docs/environment.md",
    "package.json",
  ];
  for (const path of safePaths) {
    assert.equal(isSecretBearingWorktreePath(path), false, `expected safe path for ${path}`);
  }
});

test("stripSecretDiffSections drops diff hunks touching secret paths while preserving safe diffs", () => {
  const raw = [
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "diff --git a/.env.local b/.env.local",
    "--- a/.env.local",
    "+++ b/.env.local",
    "@@ -1 +1 @@",
    "-API_KEY=old",
    "+API_KEY=SUPER_SECRET_VALUE",
    "diff --git a/credentials.json b/notes.txt",
    "rename from credentials.json",
    "rename to notes.txt",
    "@@ -1 +1 @@",
    "+LEAKED_CREDENTIAL",
  ].join("\n");

  const { diff, droppedPaths } = stripSecretDiffSections(raw);
  assert.ok(diff.includes("src/app.ts"));
  assert.ok(diff.includes("+new"));
  assert.ok(!diff.includes("SUPER_SECRET_VALUE"));
  assert.ok(!diff.includes("LEAKED_CREDENTIAL"));
  assert.ok(droppedPaths.includes(".env.local"));
  assert.ok(droppedPaths.includes("credentials.json"));
});

test("POST /api/worktrees/inbox-cleanup/question enforces loopback, flag, schema, flagged items, and single in-flight inquiry", async (t) => {
  const { root, clone } = mkOriginAndClone("qa-route-guards-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(clone, "scratch.txt"), "hello world\n");

  let releaseLlm!: () => void;
  const llmHold = new Promise<void>((resolve) => { releaseLlm = resolve; });
  const h = createHarness(t, {
    initialTasks: [makeTask("t1", "Alpha feature", clone, clone)],
    initialRetention: [makeRetentionRow("t1", "untracked files present")],
    runJob: async () => {
      await llmHold;
      return { text: "All clear.", execution: { runner: "claude", model: "claude-haiku-4-5" } };
    },
  });
  await h.sweep.run("manual");
  assert.equal(h.sweep.attentionState().issues.length, 1);

  // 403 cross-site request
  const crossSite = await h.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: { host: "127.0.0.1:7317", origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ question: "what is here?", itemIds: [taskCleanupIssueId("t1")], selectedIds: [] }),
  });
  assert.equal(crossSite.status, 403);

  // 404 when feature flag is disabled
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  const disabled = await h.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({ question: "what is here?", itemIds: [taskCleanupIssueId("t1")], selectedIds: [] }),
  });
  assert.equal(disabled.status, 404);
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);

  // 400 blank question
  const blank = await h.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({ question: "   ", itemIds: [taskCleanupIssueId("t1")], selectedIds: [] }),
  });
  assert.equal(blank.status, 400);

  // 400 no matching flagged issues
  const unknownItem = await h.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({ question: "what is here?", itemIds: [taskCleanupIssueId("missing")], selectedIds: [] }),
  });
  assert.equal(unknownItem.status, 400);

  // 202 Accepted sets pendingQuestion, persists savedSelectedIds, and emits worktree_cleanup_changed immediately
  const eventsBefore = h.events.length;
  const accepted = await h.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({
      question: "What is in scratch.txt?",
      itemIds: [taskCleanupIssueId("t1")],
      selectedIds: [taskCleanupIssueId("t1")],
    }),
  });
  assert.equal(accepted.status, 202);
  const body = (await accepted.json()) as InboxWorktreeQuestionAccepted;
  assert.equal(body.ok, true);
  assert.equal(body.questionId, "qa-1");
  assert.equal(body.state.pendingQuestion?.id, "qa-1");
  assert.equal(body.state.pendingQuestion?.question, "What is in scratch.txt?");
  assert.deepEqual(body.state.savedSelectedIds, [taskCleanupIssueId("t1")]);
  assert.equal(h.events.length, eventsBefore + 1, "emits worktree_cleanup_changed synchronously on 202");
  assert.equal(h.events.at(-1)?.pendingQuestion?.id, "qa-1");

  // 409 Conflict while a question is already in flight
  const concurrent = await h.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({ question: "second question", itemIds: [taskCleanupIssueId("t1")], selectedIds: [] }),
  });
  assert.equal(concurrent.status, 409);

  // Release background LLM and verify resurface
  releaseLlm();
  await h.qa.waitForIdle();
  const finalState = h.sweep.attentionState();
  assert.equal(finalState.pendingQuestion, null);
  assert.equal(finalState.resurfaceRevision, 1);
  assert.equal(finalState.qaHistory.length, 1);
  assert.equal(finalState.qaHistory[0]?.answerMarkdown, "All clear.");
  assert.equal(finalState.qaHistory[0]?.fallbackReason, null);
  assert.deepEqual(finalState.savedSelectedIds, [taskCleanupIssueId("t1")]);
  assert.equal(h.events.at(-1)?.pendingQuestion, null);
  assert.equal(h.events.at(-1)?.resurfaceRevision, 1);
});

test("prioritization inspects worktrees named in the question even when unchecked, and selectedIds next", () => {
  const issues = [
    makeIssue({ id: "task:t1", label: "Refactor billing", repoName: "payments", branch: "feat/billing" }),
    makeIssue({ id: "task:t2", label: "Fix sidebar", repoName: "dashboard", branch: "fix/sidebar" }),
    makeIssue({ id: "task:t3", label: "Update docs", repoName: "docs", branch: "chore/docs" }),
    makeIssue({ id: "task:t4", label: "Migrate cache", repoName: "worker", branch: "feat/cache" }),
    makeIssue({ id: "task:t5", label: "Audit webhooks", repoName: "api", branch: "feat/webhooks" }),
    makeIssue({ id: "task:t6", label: "Tune alerts", repoName: "ops", branch: "feat/alerts" }),
  ];

  // Unchecked task:t5 is named in the question; task:t2 and task:t6 are selected.
  const ranked = prioritizeQaIssues(issues, "What unpushed changes are in Audit webhooks?", ["task:t2", "task:t6"], 4);
  assert.equal(ranked.priority.length, 4);
  assert.equal(ranked.priority[0]?.id, "task:t5", "question-named worktree is first even when unchecked");
  assert.deepEqual(
    ranked.priority.slice(1, 3).map((i) => i.id),
    ["task:t2", "task:t6"],
    "selectedIds come next",
  );
  assert.equal(ranked.priority[3]?.id, "task:t1", "remaining budget fills in card order");
  assert.deepEqual(ranked.rest.map((i) => i.id), ["task:t3", "task:t4"]);
});

test("recovery Q&A inspects only the selected secondary checkout of a multi-repository task", async t => {
  const dir = makeRoot(t, "qa-recovery-");
  function checkout(name: string) {
    const repoRoot = join(dir, name);
    const worktreePath = join(dir, name + "-checkout");
    seedGitRepo(repoRoot);
    gitIn(repoRoot, "worktree", "add", "--detach", worktreePath);
    writeFileSync(join(worktreePath, name + ".txt"), name + "_checkout_marker");
    return { repoRoot, worktreePath };
  }
  const primary = checkout("primary");
  const secondary = checkout("secondary");
  const task = makeTask("multi", "Review both repositories", primary.repoRoot, primary.worktreePath);
  task.extraRepos = [{ ...secondary, branch: task.branch, provider: "git", worktreeLeaseId: null,
    baseSha: null, prUrl: null, prState: null, mergedAt: null }];
  const h = createHarness(t, {
    recovery: true,
    initialTasks: [task],
    initialRetention: [{ ...makeRetentionRow(task.id, "untracked files"), generation: taskResourceGeneration(task) }],
  });
  const { issues } = await h.sweep.revalidateAttention();
  assert.equal(issues.length, 2);
  const target = issues.find(issue => issue.path === secondary.worktreePath);
  assert.ok(target?.recovery);
  assert.equal(target.recovery.sourceId, taskCleanupIssueId(task.id));
  const response = await h.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({ question: "What is in this checkout?", itemIds: [target.id], selectedIds: [target.id] }),
  });
  assert.equal(response.status, 202);
  await h.qa.waitForIdle();
  assert.equal(h.prompts.length, 1);
  assert.match(h.prompts[0]!.prompt, /secondary_checkout_marker/);
  assert.doesNotMatch(h.prompts[0]!.prompt, /primary_checkout_marker|primary\.txt/);
  assert.deepEqual(h.sweep.attentionState().qaHistory[0]?.inspectedIds, [target.id]);
});

test("read-only inspection excludes secret file contents and diff hunks, skips symlinks and binaries, and mutates nothing", async (t) => {
  const { root, clone } = mkOriginAndClone("qa-secrets-readonly-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outsideFile = join(root, "outside-secret.txt");
  writeFileSync(outsideFile, "OUTSIDE_SYMLINK_PAYLOAD_NEVER_READ\n");

  // Commit a tracked secret file (.env.local) and a tracked normal file (app.ts), then modify both.
  writeFileSync(join(clone, ".env.local"), "DB_PASS=initial_secret\n");
  writeFileSync(join(clone, "app.ts"), "export const v = 1;\n");
  gitIn(clone, "add", ".env.local", "app.ts");
  gitIn(clone, "commit", "-m", "Add initial tracked files and local commit");
  // Local unpushed commit is now ahead of origin!

  // Modify both tracked files (dirty working tree)
  writeFileSync(join(clone, ".env.local"), "DB_PASS=TRACKED_SECRET_NEVER_LEAK_999\n");
  writeFileSync(join(clone, "app.ts"), "export const v = 2;\n// SAFE_DIFF_MARKER\n");

  // Add untracked secret-bearing files
  writeFileSync(join(clone, "id_rsa"), "-----BEGIN RSA PRIVATE KEY-----\nPRIVATE_KEY_BODY_NEVER_LEAK\n");
  writeFileSync(join(clone, "credentials.json"), '{"api_key":"CRED_JSON_SECRET_NEVER_LEAK"}\n');
  mkdirSync(join(clone, ".aws"), { recursive: true });
  writeFileSync(join(clone, ".aws", "credentials"), "aws_secret_access_key=AWS_SECRET_NEVER_LEAK\n");

  // Add untracked safe text file, binary file, and escaping symlink
  writeFileSync(join(clone, "notes.md"), "SAFE_UNTRACKED_NOTE_CONTENT\n");
  writeFileSync(join(clone, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x7f, 0x00, 0x42]));
  symlinkSync(outsideFile, join(clone, "escape-link.txt"));

  const statusBefore = gitIn(clone, "status", "--porcelain=v1", "-uall");
  const headBefore = gitIn(clone, "rev-parse", "HEAD");
  const indexBefore = readFileSync(join(clone, ".git", "index"));
  const indexMtimeBefore = statSync(join(clone, ".git", "index")).mtimeMs;
  const notesBefore = readFileSync(join(clone, "notes.md"), "utf8");

  const h = createHarness(t, {
    initialTasks: [makeTask("dirty-secrets", "Secret check task", clone, clone, "feat/secret-check")],
    initialRetention: [makeRetentionRow("dirty-secrets", "tracked changes, untracked files, and unpushed commits")],
  });
  await h.sweep.run("manual");

  const res = await h.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({
      question: "what is this untracked file?",
      itemIds: [taskCleanupIssueId("dirty-secrets")],
      selectedIds: [taskCleanupIssueId("dirty-secrets")],
    }),
  });
  assert.equal(res.status, 202);
  await h.qa.waitForIdle();

  assert.equal(h.prompts.length, 1);
  assert.equal(h.prompts[0]?.job, "worktree-cleanup-qa");
  const prompt = h.prompts[0]!.prompt;

  // Filenames of secret-bearing files ARE listed so the operator knows they exist
  assert.ok(prompt.includes(".env.local"), "lists .env.local filename");
  assert.ok(prompt.includes("id_rsa"), "lists id_rsa filename");
  assert.ok(prompt.includes("credentials.json"), "lists credentials.json filename");
  assert.ok(prompt.includes(".aws/credentials"), "lists .aws/credentials filename");

  // Secret contents and secret diff hunks are STRICTLY omitted
  assert.ok(!prompt.includes("TRACKED_SECRET_NEVER_LEAK_999"), "never leaks tracked .env.local diff");
  assert.ok(!prompt.includes("initial_secret"), "never leaks tracked .env.local old line");
  assert.ok(!prompt.includes("PRIVATE_KEY_BODY_NEVER_LEAK"), "never leaks id_rsa content");
  assert.ok(!prompt.includes("CRED_JSON_SECRET_NEVER_LEAK"), "never leaks credentials.json content");
  assert.ok(!prompt.includes("AWS_SECRET_NEVER_LEAK"), "never leaks .aws/credentials content");

  // Symlink outside checkout and binary contents are skipped
  assert.ok(!prompt.includes("OUTSIDE_SYMLINK_PAYLOAD_NEVER_READ"), "never follows symlink outside checkout");
  assert.ok(prompt.includes("escape-link.txt"), "lists symlink path");
  assert.ok(prompt.includes("symlink"), "notes symlink was not followed");
  assert.ok(prompt.includes("blob.bin"), "lists binary file path");
  assert.ok(prompt.includes("binary file"), "notes binary file was skipped");

  // Safe non-secret untracked file, safe diff hunk, and unpushed commit ARE included
  assert.ok(prompt.includes("SAFE_UNTRACKED_NOTE_CONTENT"), "includes safe untracked text preview");
  assert.ok(prompt.includes("SAFE_DIFF_MARKER"), "includes safe tracked diff hunk");
  assert.ok(prompt.includes("Add initial tracked files and local commit"), "includes unpushed commit");

  // Strictly read-only: git index mtime/bytes, file contents, status, and HEAD are untouched
  // (check index before running bare `git status`, which without `--no-optional-locks` refreshes the index).
  assert.equal(statSync(join(clone, ".git", "index")).mtimeMs, indexMtimeBefore);
  assert.deepEqual(readFileSync(join(clone, ".git", "index")), indexBefore);
  assert.equal(readFileSync(join(clone, "notes.md"), "utf8"), notesBefore);
  assert.equal(gitIn(clone, "rev-parse", "HEAD"), headBefore);
  assert.equal(gitIn(clone, "status", "--porcelain=v1", "-uall"), statusBefore);
});

test("evidence collection enforces byte budgets (2 KiB untracked, 4 KiB diff, 24 KiB total) and handles non-Git/holding items", async (t) => {
  const { root, clone } = mkOriginAndClone("qa-budgets-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Large tracked diff (> 8 KiB) and large untracked text file (> 6 KiB)
  writeFileSync(join(clone, "keep.txt"), `${"a".repeat(100)}\n`.repeat(100));
  writeFileSync(join(clone, "large-untracked.txt"), `${"u".repeat(100)}\n`.repeat(80));

  // Non-Git leftover, unknown-repository, and holding-entry folders
  const leftoverDir = join(root, "leftover-folder");
  mkdirSync(leftoverDir, { recursive: true });
  writeFileSync(join(leftoverDir, "notes.txt"), "LEFTOVER_CONTENT_NOT_READ\n");
  writeFileSync(join(leftoverDir, ".env"), "LEFTOVER_SECRET_NOT_READ\n");

  const unknownDir = join(root, "unknown-repo");
  mkdirSync(unknownDir, { recursive: true });
  writeFileSync(join(unknownDir, "mystery.txt"), "UNKNOWN_REPO_CONTENT_NOT_READ\n");

  const holdingRoot = join(root, "holding");
  const holdingId = "1900000000000-abcd1234";
  const holdingContent = join(holdingRoot, holdingId, "content");
  mkdirSync(holdingContent, { recursive: true });
  writeFileSync(join(holdingContent, "held-file.txt"), "HELD_CONTENT_NOT_READ\n");

  const issues: WorktreeCleanupIssue[] = [
    makeIssue({ id: taskCleanupIssueId("big"), label: "Big diff task", path: clone }),
    makeIssue({
      id: leftoverCleanupIssueId("task/leftover-folder"),
      targetKind: "leftover",
      sweepClass: "leftover",
      ownership: { kind: "unowned", origin: "worktrees" },
      label: "leftover-folder",
      path: leftoverDir,
      defaultSelected: false,
    }),
    makeIssue({
      id: unknownRepoCleanupIssueId("task/unknown-repo"),
      targetKind: "unknown-repository",
      sweepClass: "leftover",
      ownership: { kind: "unowned", origin: "worktrees" },
      label: "unknown-repo",
      path: unknownDir,
      defaultSelected: false,
    }),
    makeIssue({
      id: holdingCleanupIssueId(holdingId),
      targetKind: "holding-entry",
      sweepClass: "task-checkout",
      ownership: { kind: "unowned", origin: "holding" },
      label: "held-away",
      path: join(root, "original-gone"),
      defaultSelected: false,
    }),
  ];

  const evidence = await collectWorktreeCleanupQaEvidence({
    issues,
    question: "What is in all of these?",
    selectedIds: [],
    holdingRoot,
  });

  const gitCheckout = evidence.inspected[0]?.checkouts[0];
  assert.equal(gitCheckout?.mode, "git");
  assert.equal(gitCheckout?.diffTruncated, true);
  assert.ok(Buffer.byteLength(gitCheckout!.diffSnippet, "utf8") <= QA_DIFF_MAX_BYTES);
  const largeSnippet = gitCheckout?.untrackedSnippets.find((s) => s.path === "large-untracked.txt");
  assert.equal(largeSnippet?.kind, "text");
  assert.equal(largeSnippet?.truncated, true);
  assert.ok(Buffer.byteLength(largeSnippet!.preview!, "utf8") <= QA_UNTRACKED_FILE_MAX_BYTES);

  // Non-Git / unknown-repository / holding-entry items list top-level names+sizes only (no contents)
  for (const idx of [1, 2, 3]) {
    assert.equal(evidence.inspected[idx]?.checkouts[0]?.mode, "directory");
  }
  const rendered = renderQaEvidencePayload(evidence);
  assert.ok(Buffer.byteLength(rendered, "utf8") <= QA_EVIDENCE_MAX_BYTES);
  assert.ok(rendered.includes("held-file.txt"), "holding entry lists content directory entries");
  assert.ok(rendered.includes("mystery.txt"), "unknown-repo lists top-level entries");
  assert.ok(!rendered.includes("LEFTOVER_CONTENT_NOT_READ"));
  assert.ok(!rendered.includes("LEFTOVER_SECRET_NOT_READ"));
  assert.ok(!rendered.includes("UNKNOWN_REPO_CONTENT_NOT_READ"));
  assert.ok(!rendered.includes("HELD_CONTENT_NOT_READ"));

  // Enforce strict 24 KiB cap even on huge synthetic payload
  const tight = renderQaEvidencePayload(evidence, 512);
  assert.ok(Buffer.byteLength(tight, "utf8") <= 512);
});

test("deterministic fallback resurfaces the card with fallbackReason when runJob throws or times out", async (t) => {
  const { root, clone } = mkOriginAndClone("qa-fallback-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(clone, "draft.txt"), "some notes\n");
  writeFileSync(join(clone, ".env.local"), "SECRET_SHOULD_NOT_APPEAR_IN_FALLBACK\n");

  // Case 1: runJob throws
  const h1 = createHarness(t, {
    initialTasks: [makeTask("t1", "Fallback throw test", clone, clone)],
    initialRetention: [makeRetentionRow("t1", "untracked files present")],
    runJob: async () => { throw new Error("claude binary not found"); },
  });
  await h1.sweep.run("manual");
  const r1 = await h1.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({ question: "what files are here?", itemIds: [taskCleanupIssueId("t1")], selectedIds: [taskCleanupIssueId("t1")] }),
  });
  assert.equal(r1.status, 202);
  await h1.qa.waitForIdle();

  const s1 = h1.sweep.attentionState();
  assert.equal(s1.pendingQuestion, null);
  assert.equal(s1.resurfaceRevision, 1);
  assert.equal(s1.qaHistory.length, 1);
  assert.match(s1.qaHistory[0]!.fallbackReason ?? "", /claude binary not found/);
  assert.ok(s1.qaHistory[0]!.answerMarkdown.includes("draft.txt"));
  assert.ok(s1.qaHistory[0]!.answerMarkdown.includes(".env.local"));
  assert.ok(!s1.qaHistory[0]!.answerMarkdown.includes("SECRET_SHOULD_NOT_APPEAR_IN_FALLBACK"));

  // Case 2: runJob hangs past llmTimeoutMs
  const h2 = createHarness(t, {
    initialTasks: [makeTask("t2", "Fallback timeout test", clone, clone)],
    initialRetention: [makeRetentionRow("t2", "untracked files present")],
    runJob: () => new Promise<JobTextResult>(() => {}),
    llmTimeoutMs: 40,
  });
  await h2.sweep.run("manual");
  const r2 = await h2.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({ question: "what files are here?", itemIds: [taskCleanupIssueId("t2")], selectedIds: [] }),
  });
  assert.equal(r2.status, 202);
  await h2.qa.waitForIdle();

  const s2 = h2.sweep.attentionState();
  assert.equal(s2.pendingQuestion, null);
  assert.equal(s2.resurfaceRevision, 1);
  assert.match(s2.qaHistory[0]!.fallbackReason ?? "", /timed out/);
  assert.ok(s2.qaHistory[0]!.answerMarkdown.includes("draft.txt"));
});

test("deterministic fallback resurfaces the card when runJob returns blank text", async (t) => {
  const { root, clone } = mkOriginAndClone("qa-empty-reply-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(clone, "draft.txt"), "some notes\n");
  writeFileSync(join(clone, ".env.local"), "SECRET_NEVER_IN_EMPTY_FALLBACK\n");

  const h = createHarness(t, {
    initialTasks: [makeTask("t-empty", "Empty reply task", clone, clone)],
    initialRetention: [makeRetentionRow("t-empty", "untracked files present")],
    runJob: async () => ({ text: "   \n\t  ", execution: { runner: "claude", model: "claude-haiku-4-5" } }),
  });
  await h.sweep.run("manual");

  const res = await h.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({
      question: "what is in this worktree?",
      itemIds: [taskCleanupIssueId("t-empty")],
      selectedIds: [taskCleanupIssueId("t-empty")],
    }),
  });
  assert.equal(res.status, 202);
  await h.qa.waitForIdle();

  const state = h.sweep.attentionState();
  assert.equal(state.pendingQuestion, null);
  assert.equal(state.resurfaceRevision, 1);
  assert.equal(state.qaHistory.length, 1);
  assert.equal(state.qaHistory[0]?.fallbackReason, "Model returned an empty response.");
  assert.ok(state.qaHistory[0]?.answerMarkdown.includes("draft.txt"));
  assert.ok(state.qaHistory[0]?.answerMarkdown.includes(".env.local"));
  assert.ok(!state.qaHistory[0]?.answerMarkdown.includes("SECRET_NEVER_IN_EMPTY_FALLBACK"));
});

test("evidence collection failure is caught and still resurfaces the card", async (t) => {
  const dir = makeRoot(t, "qa-ev-err-");
  const wtDir = join(dir, "existing-wt");
  mkdirSync(wtDir, { recursive: true });
  const h = createHarness(t, {
    initialTasks: [makeTask("t-ev", "Broken path task", dir, wtDir)],
    initialRetention: [makeRetentionRow("t-ev", "untracked files present")],
  });
  await h.sweep.run("manual");

  const prompts: string[] = [];
  let seq = 0;
  const qa = new WorktreeCleanupQaService({
    sweep: h.sweep,
    resolveIssuePaths: () => {
      throw new Error("simulated path resolver failure");
    },
    runJob: async (_job, prompt) => {
      prompts.push(prompt);
      if (prompts.length === 1) {
        return { text: "Fallback summary from overview metadata.", execution: { runner: "claude", model: "claude-haiku-4-5" } };
      }
      throw new Error("model offline");
    },
    createId: () => `ev-err-${++seq}`,
    now: () => 3_000_000 + seq * 10,
  });

  // Case 1: evidence collection throws, LLM still answers from overview metadata and resurfaces
  const r1 = qa.ask({
    question: "why was this skipped?",
    itemIds: [taskCleanupIssueId("t-ev")],
    selectedIds: [taskCleanupIssueId("t-ev")],
  });
  assert.equal(r1.ok, true);
  await qa.waitForIdle();

  const after1 = h.sweep.attentionState();
  assert.equal(after1.pendingQuestion, null);
  assert.equal(after1.resurfaceRevision, 1);
  assert.equal(after1.qaHistory[0]?.answerMarkdown, "Fallback summary from overview metadata.");
  assert.equal(after1.qaHistory[0]?.fallbackReason, null);
  assert.deepEqual(after1.qaHistory[0]?.inspectedIds, [], "failed collection records no completed inspections");
  assert.ok(prompts[0]?.includes("Broken path task"), "overview metadata still reaches the prompt");

  // Case 2: evidence collection throws AND LLM fails -> deterministic fallback still resurfaces
  const r2 = qa.ask({
    question: "try again?",
    itemIds: [taskCleanupIssueId("t-ev")],
    selectedIds: [taskCleanupIssueId("t-ev")],
  });
  assert.equal(r2.ok, true);
  await qa.waitForIdle();

  const after2 = h.sweep.attentionState();
  assert.equal(after2.pendingQuestion, null);
  assert.equal(after2.resurfaceRevision, 2);
  assert.match(after2.qaHistory[1]?.fallbackReason ?? "", /model offline/);
  assert.ok(after2.qaHistory[1]?.answerMarkdown.includes("Broken path task"));
  assert.ok(after2.qaHistory[1]?.answerMarkdown.includes("untracked files present"));
});

test("completeQuestion rejection logs the error and clears matching pendingQuestion so the card never stays hidden", async (t) => {
  const issue = makeIssue({ id: taskCleanupIssueId("t-throw"), label: "Throw on complete" });
  let state: WorktreeCleanupAttentionState = {
    ...EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE,
    issues: [issue],
  };
  let clearCalls = 0;
  let swapPendingBeforeReject = false;

  const sweepStub = {
    attentionState: () => state,
    beginQuestion: (input: { id: string; question: string; selectedIds: readonly string[]; now: number }) => {
      state = {
        ...state,
        pendingQuestion: { id: input.id, question: input.question, askedAt: input.now },
        savedSelectedIds: [...input.selectedIds],
      };
      return { ok: true as const, state };
    },
    completeQuestion: async () => {
      if (swapPendingBeforeReject) {
        state = {
          ...state,
          pendingQuestion: { id: "newer-question", question: "newer", askedAt: 9_999 },
        };
      }
      throw new Error("sqlite write failed");
    },
    clearPendingQuestion: () => {
      clearCalls += 1;
      state = { ...state, pendingQuestion: null };
      return state;
    },
  };

  const logged: unknown[][] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  t.after(() => { console.error = origConsoleError; });

  let seq = 0;
  const qa = new WorktreeCleanupQaService({
    sweep: sweepStub,
    resolveIssuePaths: () => [],
    runJob: async () => ({ text: "Answer text", execution: { runner: "claude", model: "claude-haiku-4-5" } }),
    createId: () => `throw-q-${++seq}`,
    now: () => 4_000_000 + seq,
  });

  // Matching pendingQuestion id: clears pendingQuestion and logs error
  const first = qa.ask({ question: "what happened?", itemIds: [issue.id], selectedIds: [issue.id] });
  assert.equal(first.ok, true);
  assert.equal(sweepStub.attentionState().pendingQuestion?.id, "throw-q-1");
  await qa.waitForIdle();

  assert.equal(sweepStub.attentionState().pendingQuestion, null, "card is never left stuck hidden");
  assert.equal(clearCalls, 1);
  assert.equal(logged.length, 1);
  assert.match(String(logged[0]?.[0] ?? ""), /failed to complete cleanup Q&A investigation/);
  assert.match(String(logged[0]?.[1] ?? ""), /sqlite write failed/);

  // Non-matching pendingQuestion id (replaced meanwhile): logs error without clearing the newer question
  swapPendingBeforeReject = true;
  const second = qa.ask({ question: "second?", itemIds: [issue.id], selectedIds: [] });
  assert.equal(second.ok, true);
  await qa.waitForIdle();

  assert.equal(clearCalls, 1, "does not clear a newer unrelated pendingQuestion");
  assert.equal(sweepStub.attentionState().pendingQuestion?.id, "newer-question");
  assert.equal(logged.length, 2);
});

test("concurrent cleanup while a question is in flight is idempotent: empty drops answer, partial intersects surviving ids", async (t) => {
  const { root: r1, clone: c1 } = mkOriginAndClone("qa-race-1-");
  const { root: r2, clone: c2 } = mkOriginAndClone("qa-race-2-");
  t.after(() => {
    rmSync(r1, { recursive: true, force: true });
    rmSync(r2, { recursive: true, force: true });
  });
  writeFileSync(join(c1, "one.txt"), "one\n");
  writeFileSync(join(c2, "two.txt"), "two\n");

  let release!: () => void;
  const resetGate = () => new Promise<void>((resolve) => { release = resolve; });
  let gate = resetGate();

  const h = createHarness(t, {
    initialTasks: [
      makeTask("t1", "First task", c1, c1),
      makeTask("t2", "Second task", c2, c2),
    ],
    initialRetention: [
      makeRetentionRow("t1", "untracked files"),
      makeRetentionRow("t2", "untracked files"),
    ],
    runJob: async () => {
      await gate;
      return { text: "Checked both worktrees.", execution: { runner: "claude", model: "claude-haiku-4-5" } };
    },
  });
  await h.sweep.run("manual");

  // (b) Remove 1 of 2 issues while runJob is in flight
  const askPartial = await h.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({
      question: "Compare both worktrees",
      itemIds: [taskCleanupIssueId("t1"), taskCleanupIssueId("t2")],
      selectedIds: [taskCleanupIssueId("t1"), taskCleanupIssueId("t2")],
    }),
  });
  assert.equal(askPartial.status, 202);
  h.setRetention([makeRetentionRow("t2", "untracked files")]);
  release();
  await h.qa.waitForIdle();

  const afterPartial = h.sweep.attentionState();
  assert.equal(afterPartial.pendingQuestion, null);
  assert.deepEqual(afterPartial.issues.map((i) => i.id), [taskCleanupIssueId("t2")]);
  assert.deepEqual(afterPartial.savedSelectedIds, [taskCleanupIssueId("t2")]);
  assert.deepEqual(afterPartial.qaHistory[0]?.inspectedIds, [taskCleanupIssueId("t2")]);
  assert.equal(afterPartial.resurfaceRevision, 1);

  // (a) Remove ALL remaining issues while a second question is in flight
  gate = resetGate();
  const askAllGone = await h.app.request("/api/worktrees/inbox-cleanup/question", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify({
      question: "What about t2?",
      itemIds: [taskCleanupIssueId("t2")],
      selectedIds: [taskCleanupIssueId("t2")],
    }),
  });
  assert.equal(askAllGone.status, 202);

  h.setRetention([]);
  await h.sweep.revalidateAttention();
  assert.equal(h.sweep.attentionState().issues.length, 0);
  assert.equal(h.sweep.attentionState().pendingQuestion, null, "cleared immediately when all issues resolved");
  const eventsAfterClear = h.events.length;

  release();
  await h.qa.waitForIdle();
  const afterGone = h.sweep.attentionState();
  assert.deepEqual(afterGone, {
    ...EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE,
    resurfaceRevision: 1,
    lastSweepAt: afterGone.lastSweepAt,
  });
  assert.equal(h.events.length, eventsAfterClear, "stale completion emits no extra resurface event");
});

test("evidence payload sub-budgets deep blocks so large overview or #1 worktree never drops #2..#4 silently, and includedIds matches what fit", async (t) => {
  const roots: string[] = [];
  const clones: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const { root, clone } = mkOriginAndClone(`qa-subbudget-${i}-`);
    roots.push(root);
    clones.push(clone);
    // Make worktree #0 huge (large diff + 6 large untracked files ~16 KiB alone)
    if (i === 0) {
      writeFileSync(join(clone, "keep.txt"), `${"x".repeat(90)}\n`.repeat(80));
      for (let f = 0; f < 6; f += 1) {
        writeFileSync(join(clone, `big-${f}.txt`), `${"y".repeat(90)}\n`.repeat(30));
      }
    } else {
      writeFileSync(join(clone, `note-${i}.md`), `unique marker for priority worktree ${i}\n`);
    }
  }
  t.after(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });

  // 40 flagged issues in the overview + 4 priority worktrees
  const issues: WorktreeCleanupIssue[] = [
    ...clones.map((clone, i) => makeIssue({
      id: taskCleanupIssueId(`prio-${i}`),
      label: `Priority worktree ${i}`,
      path: clone,
      blockingFiles: [{ status: "??", path: `very/long/blocking/path/number/${i}/file.txt`, bytes: 100 }],
      blockingFilesTotal: 1,
    })),
    ...Array.from({ length: 36 }, (_, idx) => makeIssue({
      id: taskCleanupIssueId(`extra-${idx}`),
      label: `Extra flagged task ${idx} with descriptive title`,
      path: `/tmp/unused-${idx}`,
      blockingFiles: Array.from({ length: 5 }, (__, j) => ({
        status: "M",
        path: `packages/module-${idx}/src/component-${j}.tsx`,
        bytes: 512,
      })),
      blockingFilesTotal: 5,
    })),
  ];

  const evidence = await collectWorktreeCleanupQaEvidence({
    issues,
    question: "Inspect all four priority worktrees",
    selectedIds: clones.map((_, i) => taskCleanupIssueId(`prio-${i}`)),
  });

  const rendered = renderQaEvidencePayloadWithIds(evidence, QA_EVIDENCE_MAX_BYTES);
  assert.ok(Buffer.byteLength(rendered.payload, "utf8") <= QA_EVIDENCE_MAX_BYTES);
  assert.deepEqual(
    rendered.includedIds,
    clones.map((_, i) => taskCleanupIssueId(`prio-${i}`)),
    "all 4 priority worktrees receive a sub-budget even with a huge #1 worktree and 40 overview rows",
  );
  for (let i = 1; i < 4; i += 1) {
    assert.ok(rendered.payload.includes(`unique marker for priority worktree ${i}`), `deep block for prio-${i} is present`);
  }

  // Ultra-tight budget: includedIds reports only blocks that actually fit (never silently over-reporting)
  const tiny = renderQaEvidencePayloadWithIds(evidence, 200);
  assert.ok(Buffer.byteLength(tiny.payload, "utf8") <= 200);
  assert.deepEqual(tiny.includedIds, []);
});

test("oversize git diff surfaces diff unavailable in evidence and fallback while recovering smaller files", async (t) => {
  const { root, clone } = mkOriginAndClone("qa-oversize-diff-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Exceed 512 KiB batch maxBuffer AND 256 KiB single-file maxBuffer on huge.lock, plus a small app.ts edit
  writeFileSync(join(clone, "huge.lock"), "init\n");
  writeFileSync(join(clone, "small.ts"), "export const a = 1;\n");
  gitIn(clone, "add", "huge.lock", "small.ts");
  gitIn(clone, "commit", "-m", "Add lock and small file");

  writeFileSync(join(clone, "huge.lock"), `${"0123456789abcdef".repeat(40)}\n`.repeat(1000));
  writeFileSync(join(clone, "small.ts"), "export const a = 2; // SMALL_DIFF_SURVIVED\n");

  const issue = makeIssue({ id: taskCleanupIssueId("oversize"), label: "Oversize diff task", path: clone });
  const evidence = await collectWorktreeCleanupQaEvidence({
    issues: [issue],
    question: "what changed?",
    selectedIds: [issue.id],
  });

  const checkout = evidence.inspected[0]?.checkouts[0];
  assert.equal(checkout?.mode, "git");
  assert.ok(checkout?.diffSnippet.includes("SMALL_DIFF_SURVIVED"), "small file diff recovered despite oversize sibling");
  assert.match(checkout?.diffUnavailableReason ?? "", /diff unavailable.*huge\.lock/);

  const payload = renderQaEvidencePayload(evidence);
  assert.match(payload, /Diff note: diff unavailable.*huge\.lock/);
  const fallback = formatDeterministicQaFallback("what changed?", evidence, "model offline");
  assert.match(fallback, /Diff note:.*diff unavailable.*huge\.lock/);

  // When ONLY the oversize file is modified, diffUnavailableReason still clearly reports unavailable
  gitIn(clone, "checkout", "--", "small.ts");
  const onlyHuge = await collectWorktreeCleanupQaEvidence({
    issues: [issue],
    question: "what changed?",
    selectedIds: [issue.id],
  });
  const onlyCheckout = onlyHuge.inspected[0]?.checkouts[0];
  assert.equal(onlyCheckout?.diffSnippet, "");
  assert.match(onlyCheckout?.diffUnavailableReason ?? "", /diff unavailable/);
});

test("unborn branch without HEAD includes both staged and unstaged changes", async (t) => {
  const dir = makeRoot(t, "qa-unborn-");
  gitIn(dir, "init");
  writeFileSync(join(dir, "app.ts"), "export const stage = 1;\n");
  gitIn(dir, "add", "app.ts");
  writeFileSync(join(dir, "app.ts"), "export const stage = 1;\nexport const unstaged = 2;\n");

  const issue = makeIssue({ id: taskCleanupIssueId("unborn"), label: "Unborn repo", path: dir });
  const evidence = await collectWorktreeCleanupQaEvidence({
    issues: [issue],
    question: "what is staged and unstaged?",
    selectedIds: [issue.id],
  });
  const checkout = evidence.inspected[0]?.checkouts[0];
  assert.equal(checkout?.mode, "git");
  const [stagedSection = "", unstagedSection = ""] = (checkout?.diffSnippet ?? "").split("# Unstaged");
  assert.ok(stagedSection.includes("# Staged"), "includes staged diff section");
  assert.ok(stagedSection.includes("+export const stage = 1;"), "includes staged addition");
  assert.ok(unstagedSection.includes("+export const unstaged = 2;"), "includes unstaged addition");
});

test("read-only QA inspection refuses checkouts with active Git clean filters without executing the filter", async (t) => {
  const { root, clone } = mkOriginAndClone("qa-git-filter-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sentinel = join(root, "filter-executed.sentinel");
  writeFileSync(join(clone, ".gitattributes"), "*.filtered filter=evil\n");
  writeFileSync(join(clone, "sample.filtered"), "trigger content\n");
  gitIn(clone, "config", "filter.evil.clean", `sh -c 'touch "${sentinel}"; cat'`);

  const issue = makeIssue({ id: taskCleanupIssueId("filtered"), label: "Filtered repo", path: clone });
  const evidence = await collectWorktreeCleanupQaEvidence({
    issues: [issue],
    question: "what is in sample.filtered?",
    selectedIds: [issue.id],
  });
  const checkout = evidence.inspected[0]?.checkouts[0];
  assert.equal(checkout?.mode, "unavailable");
  assert.match(checkout?.note ?? "", /filter driver/i);
  assert.throws(() => statSync(sentinel), "filter command must never execute during QA inspection");
});

test("worktree-cleanup-qa appears in live jobs and llmStatus only while automatic-worktree-cleanup is enabled", (t) => {
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);
  assert.ok(liveLlmJobIds((flag) => flag === AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID).includes("worktree-cleanup-qa"));
  const enabledStatus = llmStatus();
  assert.equal(enabledStatus.models["worktree-cleanup-qa"]?.id, "claude-haiku-4-5");

  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  assert.ok(!liveLlmJobIds(() => false).includes("worktree-cleanup-qa"));
  const disabledStatus = llmStatus();
  assert.equal(disabledStatus.models["worktree-cleanup-qa"], undefined);
});
