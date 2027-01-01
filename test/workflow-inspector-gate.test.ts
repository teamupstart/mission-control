import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, join } from "node:path";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type {
  AgentType,
  InspectorComment,
  InspectorPr,
} from "../src/shared/types.ts";
import { skillCommand } from "../src/shared/harness-capabilities.ts";
import type {
  WorkflowContextSnapshot,
  WorkflowInspectorGateState,
} from "../src/shared/workflow.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import type { InspectorReobservation } from "../src/server/inspector/worker.ts";
import {
  WORKFLOW_RUN_TERMINAL_STATUSES,
  workflowRunIsOpen,
} from "../src/shared/workflow.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { deferred } from "./helpers/deferred.ts";
import { settleRepositoryArtifacts } from "./helpers/repository-artifacts.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: a successful Persona End is not completion when the published
// version owns an Inspector gate. Every conclusion must be about an adopted PR and a
// fresh observation of the exact clean, committed head.
const home = tempDir("mission-workflow-inspector-gate-");
process.env.MISSION_HOME = home;
after(async () => {
  await settleRepositoryArtifacts();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

// Recovery reads use scripted PR and branch activity responses. Missing fixtures simulate an outage.
const ghSnapshot = join(home, "gh-pull-request.json");
const branchActivity = join(home, "branch-activity.json");
const recoveryPr = join(home, "recovery-pr.json");
const holdActivity = join(home, "hold-activity");
const activityPending = join(home, "activity-pending");
const holdRecoveryPull = join(home, "hold-recovery-pull");
const pullPending = join(home, "recovery-pull-pending");
const recoveryPrReads = join(home, "recovery-pr-reads");
const fakeGh = join(home, "gh");
writeFileSync(fakeGh, `#!${process.execPath}
const fs = require("node:fs");
const target = process.argv.find(arg => arg.startsWith("repos/"));
const recoveryGraph = process.argv.some(arg => arg.startsWith("query=query RecoveryPull("));
const activityQuery = "repos/author/fork/activity?ref=refs%2Fheads%2Ffeature&direction=desc&per_page=";
if (target?.includes("/activity?") && ![activityQuery + "1", activityQuery + "100"].includes(target)) process.exit(1);
const fixture = target?.includes("/activity?") ? ${JSON.stringify(branchActivity)}
  : target?.includes("/pulls/") || recoveryGraph ? ${JSON.stringify(recoveryPr)} : ${JSON.stringify(ghSnapshot)};
try {
  if (fixture === ${JSON.stringify(recoveryPr)} && fs.existsSync(${JSON.stringify(recoveryPrReads)})) {
    fs.appendFileSync(${JSON.stringify(recoveryPrReads)}, recoveryGraph ? "timeline\\n" : "pull\\n");
  }
  if (fixture === ${JSON.stringify(recoveryPr)} && fs.existsSync(${JSON.stringify(holdRecoveryPull)})) {
    if (fs.readFileSync(${JSON.stringify(holdRecoveryPull)}, "utf8") === "hold second read") {
      fs.writeFileSync(${JSON.stringify(holdRecoveryPull)}, "");
    } else {
      fs.writeFileSync(${JSON.stringify(pullPending)}, "");
      while (fs.existsSync(${JSON.stringify(holdRecoveryPull)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  const contents = fs.readFileSync(fixture, "utf8");
  if (recoveryGraph) {
    const pull = JSON.parse(contents);
    if (pull.graphExitCode) process.exitCode = pull.graphExitCode;
    const query = process.argv.find(arg => arg.startsWith("query=query RecoveryPull("));
    if (!["HEAD_REF_FORCE_PUSHED_EVENT","HEAD_REF_DELETED_EVENT","HEAD_REF_RESTORED_EVENT","CLOSED_EVENT","REOPENED_EVENT"].every(type => query.includes(type))
        || !process.argv.some(arg => arg.startsWith("since="))) process.exit(1);
    process.stdout.write(JSON.stringify({ errors: pull.graphErrors, data: { repository: { nameWithOwner: pull.base.repo.full_name,
      pullRequest: { number: pull.number, state: pull.state.toUpperCase(), headRefName: pull.head.ref, headRefOid: pull.head.sha,
        headRepository: pull.head.repo ? { nameWithOwner: pull.head.repo.full_name } : null, timelineItems: { nodes: (pull.rewrites ?? []).slice(0, 1),
          pageInfo: { hasNextPage: (pull.rewrites ?? []).length > 1 } } } } } }), () => {
      if (pull.graphInterrupted) process.kill(process.pid, "SIGTERM");
    });
    return;
  }
  const response = target === activityQuery + "1" ? JSON.stringify(JSON.parse(contents).slice(0, 1)) : contents;
  if (fixture === ${JSON.stringify(branchActivity)} && fs.existsSync(${JSON.stringify(holdActivity)})) {
    if (fs.readFileSync(${JSON.stringify(holdActivity)}, "utf8") === "hold second read") {
      fs.writeFileSync(${JSON.stringify(holdActivity)}, "");
      process.stdout.write(response);
      return;
    }
    fs.writeFileSync(${JSON.stringify(activityPending)}, "");
    const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(holdActivity)})) return;
      clearInterval(timer);
      process.stdout.write(response);
    }, 10);
  } else process.stdout.write(response);
}
catch { process.stderr.write("gh: scripted outage\\n"); process.exit(1); }
`);
chmodSync(fakeGh, 0o755);
process.env.MISSION_GH_BIN = fakeGh;

const {
  closeDb,
  adoptInspectorPr,
  getInspectorPr,
  markWorkEpisodeMerged,
  recordWorkEpisodeRepoPr,
  workEpisodeRepoPr,
  readCodeRabbit,
  recordCodeRabbit,
  claimCodeRabbit,
  openDb,
  retargetInspectorPrCheckout,
  updateInspectorPr,
  loadInspectorComments,
  upsertInspectorComment,
} = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { WorkflowManager: RuntimeWorkflowManager } = await import("../src/server/workflows/manager.ts");
const { parsePrUrl } = await import("../src/server/inspector/github.ts");
const { reobserveInspectorPr } = await import("../src/server/inspector/worker.ts");
const { renderInspectorFeedback } = await import("../src/server/workflows/feedback.ts");
const {
  WORKFLOW_RETENTION_BATCH_SIZE,
  WorkflowStore,
  clearWorkflowTables,
  workflowJson } = await import("../src/server/workflows/store.ts");

const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { setShippingConfig } = await import("../src/server/shipping/config.ts");
const { localReviewBaseBranch } = await import("../src/shared/workflow.ts");

const db = openDb();
let serial = 0;

// The gate fixtures use /repo and synthetic heads. Simulate the provider confirming
// an adopted PR on that head, including after a manager restart. Checkout-backed
// tests in workflow-pull-request-writing exercise the Git and GitHub read-back.
class WorkflowManager extends RuntimeWorkflowManager {
  constructor(...args: ConstructorParameters<typeof RuntimeWorkflowManager>) {
    super(...args);
    this.pullRequestWriting.readback = async (_binding, _submission, _scope, url, head) => {
      const identity = parsePrUrl(url);
      const pr = identity && getInspectorPr(identity.key);
      if (!head || !pr || pr.url !== url) return { kind: "unavailable", detail: "Missing fixture publication" };
      return { kind: "verified", headOid: head, state: "OPEN", observedAt: Date.now() };
    };
  }
}

/** The gate fixture uses symbolic commit names and a synthetic clean checkout. */
function publicationCheckout(head: string) {
  const tree = "a".repeat(40);
  return {
    resolveCommit: async (_root: string, value: string) => value,
    resolveCommitTree: async () => tree,
    readPublishedCheckout: async () => ({
      treeOid: tree, headOid: head, publicationTreeOid: tree, unpublishedPaths: [],
    }),
  };
}

function context(
  headSha: string,
  workingTreeDirty = false,
  agent: AgentType = "claude",
): WorkflowContextSnapshot {
  return {
    primaryGoal: { rawPrompt: "Ship the reviewed change", refined: null, sourceNoteKey: "note" },
    humanDecisions: [],
    constraints: [],
    acceptanceCriteria: [],
    priorPersonaFeedback: [],
    session: { agent, name: "work", cwd: "/repo", branch: "feature" },
    evidence: {
      headSha,
      diffFingerprint: `diff-${headSha}`,
      diff: "diff",
      diffTruncated: false,
      workingTreeDirty,
      workingTreeStatus: workingTreeDirty ? [" M src/file.ts"] : [],
      workingTreeStatusTruncated: false,
      transcript: [],
      transcriptAnchor: null,
      transcriptTruncated: false,
      standards: [],
      standardsTruncated: false,
    },
    compaction: { status: "fallback", runner: null, model: null, error: null },
  };
}

function inspectorPr(key: string, url: string, sessionId: string, now: number): InspectorPr {
  const [repoKey, numberText] = key.split("#");
  const [owner, repo] = repoKey!.split("/");
  return {
    key,
    url,
    owner: owner!,
    repo: repo!,
    number: Number(numberText),
    repoRoot: "/repo",
    cwd: "/repo",
    sessionId,
    source: "hook",
    state: "open",
    headSha: null,
    reviewPosture: null,
    round: 0,
    lastReviewedAt: null,
    lastError: null,
    failCount: 0,
    lastFailKind: null,
    nextAttemptAt: null,
    lastAttemptSha: null,
    mergedAt: null,
    mergeBlock: null,
    observedHeadSha: null,
    observedState: null,
    observedAt: null,
    headRefName: null,
    title: null,
    adoptedAt: now,
    updatedAt: now,
  };
}

interface SeedOptions {
  /** Enter the gate from the last affordable full-workflow repair. */
  lastFullRepair?: boolean;
  captureHead?: () => string;
  policy?: "none" | "restart_workflow" | "inspector_only";
  missingPrAction?: "wait" | "offer_prepare_pr" | "prepare_pr";
  deliveryMode?: "preview" | "live";
  adopted?: boolean;
  withHint?: boolean;
  mixedCaseHint?: boolean;
  hintRepository?: string;
  hintPrNumber?: number;
  dirty?: boolean;
  evidence?: Partial<WorkflowContextSnapshot["evidence"]>;
  resolveCommitTree?: (root: string, commit: string) => Promise<string>;
  enabled?: boolean;
  head?: string;
  skillAvailable?: boolean;
  agent?: AgentType;
  startBeforeGate?: boolean;
  startManager?: boolean;
  skipGateEntry?: boolean;
  beforeGate?: (registry: InstanceType<typeof Registry>, sessionId: string, now: number) => void;
  resolveCommit?: (root: string, head: string) => Promise<string>;
  bindingRepoRoot?: string | null;
  scopedRepoRoot?: string;
  inspectorRepoRoot?: string | null;
  /** Replaces the real GitHub re-read a closed-PR recheck makes. */
  reobservePullRequest?: (prKey: string) => Promise<InspectorReobservation>;
  snapshotCheckout?: string;
  completedPublication?: {
    observedHead: string;
    receiptBranch?: string | null;
    observedBranch?: string;
    observedState?: "OPEN" | "CLOSED";
  };
  /** Pins a Local Inspector node and records its attempt on the submission. */
  localInspector?: LocalInspectorSeed;
  /** Several Local Inspector nodes, in graph order; wins over `localInspector`. */
  localInspectors?: LocalInspectorSeed[];
}

type LocalInspectorSeed = { status: "passed" | "failed" | "skipped"; publicationTree: string; baseRef: string };
/** The first node and attempt keep their single-stage ids; later ones are numbered from 2. */
const localNodeId = (index: number) => index === 0 ? "local-inspector" : `local-inspector-${index + 1}`;
const localAttemptId = (suffix: string, index: number) =>
  index === 0 ? `local-attempt-${suffix}` : `local-attempt-${suffix}-${index + 1}`;

async function seed(over: SeedOptions = {}) {
  clearWorkflowTables(db);
  serial += 1;
  const suffix = String(serial);
  const ids = {
    workflow: `w-${suffix}`,
    version: `v-${suffix}`,
    binding: `b-${suffix}`,
    run: `run-${suffix}`,
    submission: `sub-${suffix}`,
    session: `session-${suffix}`,
  };
  const head = over.head ?? `head-${suffix}`;
  const agent = over.agent ?? "claude";
  const key = `owner/repo#${100 + serial}`;
  const url = `https://github.com/owner/repo/pull/${100 + serial}`;
  const policy = over.policy ?? "restart_workflow";
  const completionPolicy = policy === "none"
    ? { kind: "none" as const }
    : {
        kind: "inspector" as const,
        onFindings: policy,
        missingPrAction: over.missingPrAction ?? "offer_prepare_pr",
      };
  const defaults = {
    triggerMode: "manual" as const,
    deliveryMode: over.deliveryMode ?? "preview",
    maxRepairRounds: over.lastFullRepair ? 1 : 3,
  };
  const locals = over.localInspectors ?? (over.localInspector ? [over.localInspector] : []);
  const graph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      ...locals.map((_, index) => ({ id: localNodeId(index), kind: "check", slot: "inspector", position: { x: 100, y: index * 50 } })),
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [],
  };
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       resumption_policy, binding_defaults_json, draft_revision, current_version_id,
       archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, '', ?, ?, 'auto', ?, 1, ?, NULL, 1, 1)`,
  ).run(
    ids.workflow,
    `Workflow ${suffix}`,
    `workflow ${suffix}`,
    JSON.stringify(graph),
    JSON.stringify(completionPolicy),
    JSON.stringify(defaults),
    ids.version,
  );
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, resumption_policy, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, ?, 'auto', ?, 1)`,
  ).run(
    ids.version,
    ids.workflow,
    JSON.stringify(graph),
    JSON.stringify(completionPolicy),
    JSON.stringify(defaults),
  );

  setInspectorConfig({
    enabled: over.enabled ?? true,
    mode: "live",
    repoAllowlist: ["/repo"],
  });
  const registry = new Registry();
  const checkout = over.scopedRepoRoot ?? "/repo";
  registry.applyDiscovery([{
    syntheticId: ids.session,
    agent,
    name: "work",
    nameSource: "process",
    cwd: checkout,
    gitBranch: "feature",
    gitRoot: checkout,
    repoRoot: checkout,
    pid: 10 + serial,
    tty: `ttys${serial}`,
    terminals: [mkMuxHandle({ paneId: `%${serial}` })],
    startedAt: 1,
  } as DiscoveredSession]);
  if (over.withHint ?? true) {
    const hintRepository = over.hintRepository ?? (over.mixedCaseHint ? "Owner/Repo" : "owner/repo");
    registry.applyHook({
      agent: "claude",
      event: "PostToolUse",
      sessionId: `agent-${suffix}`,
      cwd: checkout,
      transcriptPath: null,
      env: { tmuxPane: `%${serial}` },
      prUrl: `https://github.com/${hintRepository}/pull/${over.hintPrNumber ?? 100 + serial}`,
      prCreated: true,
    });
  } else if (over.deliveryMode === "live") {
    // Pin the episode that will receive the handoff, even when no PR exists yet.
    registry.applyHook({
      agent,
      event: "Stop",
      sessionId: ids.session,
      cwd: checkout,
      transcriptPath: null,
      env: { tmuxPane: `%${serial}` },
      prCreated: false,
    });
  }
  const now = Date.now() - 1_000;
  if (over.adopted ?? true) adoptInspectorPr({
    ...inspectorPr(key, url, ids.session, now),
    repoRoot: over.inspectorRepoRoot === undefined ? "/repo" : over.inspectorRepoRoot,
  });

  const store = new WorkflowStore(db);
  const binding = store.insertBinding({
    id: ids.binding,
    workflowVersionId: ids.version,
    noteKey: (over.withHint ?? true) ? `agent-${suffix}` : ids.session,
    sessionId: ids.session,
    sessionAgent: agent,
    sessionName: "work",
    repoRoot: over.scopedRepoRoot,
    sessionCwd: over.scopedRepoRoot ?? "/repo",
    sessionRepoRoot: over.scopedRepoRoot ?? (over.bindingRepoRoot === undefined ? "/repo" : over.bindingRepoRoot),
    triggerMode: "manual",
    deliveryMode: over.deliveryMode ?? "preview",
    maxRepairRounds: defaults.maxRepairRounds,
    now,
  });
  const initialId = over.lastFullRepair || over.completedPublication ? `initial-${suffix}` : ids.submission;
  store.createInitialSubmission(
    {
      id: ids.run,
      binding,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual",
      triggerKey: `manual:${ids.binding}:request`,
      now,
    },
    {
      id: initialId,
      triggerSource: "manual",
      triggerKey: `manual:${ids.binding}:request`,
      context: {},
      evidence: {},
      now,
    },
  );
  if (over.lastFullRepair) {
    store.setSubmissionState(initialId, "completed", now);
    store.createRepairSubmission({
      id: ids.submission, runId: ids.run, round: 2, triggerSource: "manual",
      triggerKey: `manual:${ids.binding}:repair`, context: {}, evidence: {}, now,
    });
  }
  if (over.completedPublication) {
    const actionId = `pr-action-${suffix}`;
    store.insertAttempt({ id: actionId, submissionId: initialId, nodeId: "pull-request",
      attempt: 1, state: "waiting", persona: null, inputFingerprint: "publication", now,
      sessionAction: { sourceSessionActionId: "pr", sourceRevision: 1, name: "Pull Request",
        description: "Publish the reviewed change", promptMarkdown: "Open or update the pull request",
        requiredSkillId: null, completion: { kind: "pull_request" } } });
    assert.equal(store.reserveSessionActionContinuation({ attemptId: actionId,
      submissionId: ids.submission, triggerKey: `continue:${actionId}`, now }).ok, true);
    store.finishAttempt(actionId, { state: "completed", output: workflowJson({
      outcome: "complete", continuationSubmissionId: ids.submission,
      expectation: { kind: "pull_request", pullRequestKey: key, pullRequestUrl: url,
        pullRequestNumber: 100 + serial, repositoryRoot: "/repo/.git",
        branch: over.completedPublication.receiptBranch === undefined ? "feature" : over.completedPublication.receiptBranch,
        expectedHeadOid: null, observedAt: now - 1 },
    }) }, now);
    updateInspectorPr(key, {
      observedHeadSha: over.completedPublication.observedHead,
      observedState: over.completedPublication.observedState ?? "OPEN",
      headRefName: over.completedPublication.observedBranch ?? "feature", observedAt: now - 1,
      baseRefName: "stack-parent",
    }, now - 1);
    db.prepare("UPDATE inspector_prs SET session_id = ?, adopted_at = ? WHERE key = ?")
      .run("original-session", now - 5_000, key);
  }
  const captured = context(head, over.dirty ?? false, agent);
  captured.session.cwd = checkout;
  if (completionPolicy.kind === "inspector" && completionPolicy.missingPrAction !== "wait") {
    captured.pullRequestScope = {
      checkout, repoRoot: checkout, repoSlot: "repo-01",
      episode: registry.workEpisodeForSession(ids.session)?.episodeId ?? ids.session,
    };
  }
  Object.assign(captured.evidence, over.evidence);
  store.updateSubmissionCapture(ids.submission, {
    context: workflowJson(captured),
    evidence: workflowJson(captured.evidence),
    fingerprint: `fingerprint-${suffix}`,
    status: "running",
  }, now);
  let snapshotPath: string | undefined;
  if (over.snapshotCheckout) {
    const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
    const service = WorkflowRepositoryArtifactService.forRoot(store);
    store.setSubmissionState(ids.submission, "capturing");
    const candidate = await service.prepare({ checkout: over.snapshotCheckout, sourceBase: null }, new AbortController().signal);
    const claim = await service.promote(candidate, ids.submission);
    store.commitRepositoryCaptureActivation({ ...claim, capture: { context: workflowJson(captured),
      evidence: workflowJson(captured.evidence), fingerprint: head, repositoryFingerprint: head, readiness: null } });
    snapshotPath = join(home, "workflow-repositories", "digests", claim.digest);
    assert.ok(existsSync(snapshotPath));
  }
  for (const [index, local] of locals.entries()) {
    const attemptId = localAttemptId(suffix, index);
    store.insertAttempt({ id: attemptId, submissionId: ids.submission, nodeId: localNodeId(index),
      attempt: 1, state: "running", persona: null, inputFingerprint: `local-${suffix}-${index}`, now });
    store.finishAttempt(attemptId, { state: "completed", output: workflowJson({
      slot: "inspector", status: local.status, command: null, exitCode: null, output: "", truncatedBytes: 0,
      artifacts: [], timeoutMs: null, note: `Local Inspector ${local.status}.`,
      localInspector: { status: local.status, publicationTree: local.publicationTree, baseRef: local.baseRef,
        mergeBase: "m".repeat(40), blockingSeverity: "major", findingCount: 0 },
    }) }, now);
  }
  store.setRunState(ids.run, "running", "persona_review", null, now);
  const injected: string[] = [];
  if (over.deliveryMode === "live") {
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
  }
  const manager = new WorkflowManager(registry, store, {
    ...(over.captureHead ? {
      readContextRaw: async () => {
        const next = context(over.captureHead!());
        return {
          raw: next, context: next,
          boundary: { noteKey: binding.noteKey, sessionId: ids.session,
            headSha: next.evidence.headSha, transcriptPath: null, transcriptSize: 0,
            repositoryFingerprint: `repo-${next.evidence.headSha}` },
        };
      },
      boundaryChanged: async () => false,
      compactContext: async () => context(over.captureHead!()),
    } : {}),
    readPublishedCheckout: publicationCheckout(head).readPublishedCheckout,
    resolveCommit: over.resolveCommit ?? (async (_root, head) => head),
    ...(over.completedPublication ? { readRepositoryId: async (root: string | null) =>
      root ? `${root}/.git` : null } : {}),
    resolveCommitTree: over.resolveCommitTree ?? (over.withHint === false && over.adopted === false
      ? publicationCheckout(head).resolveCommitTree : undefined),
    reobservePullRequest: over.reobservePullRequest
      ?? ((prKey) => reobserveInspectorPr(registry, prKey)),
    inject: async (_session, payload) => {
      injected.push(payload);
      return { ok: true, pasted: true, submitVerified: true };
    },
    recordInjection: () => {},
    requireSkill: (session, id) => over.skillAvailable === false
      ? { ok: false, message: `${id} is not ready` }
      : { ok: true, command: skillCommand(session.agent, id)! },
    readEvidenceProbe: async () => ({
      headSha: over.captureHead?.() ?? head,
      workingTreeStatus: over.dirty ? [" M src/file.ts"] : [],
      diffFingerprint: `diff-${head}`,
    }),
    resumptionSettleMs: 0,
  });
  if (over.startBeforeGate) manager.start();
  over.beforeGate?.(registry, ids.session, now);
  const claim = !over.skipGateEntry && (manager as unknown as {
    enterInspectorGate(id: string, at: number, isCurrent: () => boolean): boolean | Promise<boolean>;
  }).enterInspectorGate(ids.submission, now, () => true);
  const claimed = typeof claim === "boolean" ? claim : await claim;
  if (!over.startBeforeGate && over.startManager !== false) manager.start();
  return { ids, head, key, url, manager, registry, store, claimed, now, injected, snapshotPath };
}

/**
 * Polls until `check` holds, so a healthy run returns as soon as the gate moves. The bound is
 * generous on purpose: the abbreviated-commit cases resolve heads through real `git rev-parse`
 * subprocesses, several per gate evaluation, and under the full suite's file concurrency one
 * evaluation took over two seconds while the same case settles in a few hundred milliseconds on
 * its own. The bound only decides how long a genuinely stuck gate takes to report.
 */
const WAIT_FOR_MS = 15_000;

async function waitFor(check: () => boolean, message: string): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > WAIT_FOR_MS) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForSnapshotRemoval(path: string) {
  // The public name disappears when the digest is detached. Its charge is
  // released only after removal from the private slot has finished.
  const charge = db.prepare("SELECT 1 FROM workflow_repository_artifacts WHERE digest=?");
  await waitFor(() => !existsSync(path) && !charge.get(basename(path)), "the reviewed snapshot was retained");
}

function signal(
  seeded: Awaited<ReturnType<typeof seed>>,
  observedHead: string,
  at = Date.now(),
): void {
  seeded.registry.inspectionUpdated(seeded.key, observedHead, "OPEN", at);
}

for (const rootSource of ["binding", "empty-binding", "null-binding"] as const) {
  test(`an abbreviated captured commit recovers after restart and waits for clean publication: ${rootSource}`, async () => {
    const { execFileSync } = await import("node:child_process");
    const { resolveCapturedCommit } = await import("../src/server/workflows/commit-id.ts");
    const repo = tempDir("mission-inspector-head-");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "test commit");
    const full = git("rev-parse", "HEAD");
    const abbreviated = git("rev-parse", "--short", "HEAD");
    const seeded = await seed({ head: abbreviated, resolveCommit: resolveCapturedCommit,
      bindingRepoRoot: rootSource === "binding" ? repo : rootSource === "empty-binding" ? "" : null,
      inspectorRepoRoot: repo });
    try {
      updateInspectorPr(seeded.key, { headSha: full, reviewPosture: "live", round: 1,
        lastAttemptSha: full, reviewComplete: true, cleanReviewHeadSha: null }, Date.now());
      signal(seeded, full);
      await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_clean_review",
        "an equivalent full head did not reach the publication wait");
      assert.equal((seeded.store.getRun(seeded.ids.run)!.gateState as unknown as WorkflowInspectorGateState).targetHeadSha, full);
      assert.equal(seeded.store.latestSubmission(seeded.ids.run)?.prHeadSha, abbreviated,
        "normalization must not rewrite immutable submission evidence");
      await seeded.manager.stop();
      seeded.manager.start();
      updateInspectorPr(seeded.key, { cleanReviewHeadSha: full }, Date.now());
      signal(seeded, full);
      await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed",
        "publication confirmation did not release the recovered gate");
    } finally {
      await seeded.manager.stop();
      rmSync(repo, { recursive: true, force: true });
    }
  });
}

test("commit recovery still fails closed when neither binding nor adopted PR has a repository root", async () => {
  const seeded = await seed({ head: "1234abcd", bindingRepoRoot: null, inspectorRepoRoot: null,
    resolveCommit: async () => { assert.fail("resolution without repository provenance"); } });
  try {
    signal(seeded, "1234abcd" + "0".repeat(32));
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "blocked", "missing provenance was accepted");
    assert.equal(seeded.store.getRun(seeded.ids.run)?.currentPhase, "inspector_gate_context_invalid");
  } finally { await seeded.manager.stop(); }
});

test("an unresolvable captured commit fails closed instead of accepting its prefix", async () => {
  const seeded = await seed({ head: "1234abcd", resolveCommit: async () => { throw new Error("ambiguous commit"); } });
  try {
    signal(seeded, "1234abcd" + "0".repeat(32));
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "blocked", "ambiguous commit was accepted");
    assert.equal(seeded.store.getRun(seeded.ids.run)?.currentPhase, "inspector_gate_context_invalid");
    assert.deepEqual(seeded.store.listDeliveries(seeded.ids.run), []);
  } finally { await seeded.manager.stop(); }
});

test("Inspector withdrawing its last finding completes an Inspector-only repair without another commit", async () => {
  const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
  const now = Date.now();
  const finding: InspectorComment = {
    id: "withdrawn-finding", prKey: seeded.key, fingerprint: "withdrawn", path: "src/file.ts",
    line: 1, title: "Questioned finding", body: "The author explains why this is already handled.",
    severity: "minor", round: 1, status: "open", replies: 0, answeredCommentId: null,
    createdAt: now, updatedAt: now,
  };
  try {
    updateInspectorPr(seeded.key, { headSha: seeded.head, lastAttemptSha: seeded.head,
      reviewPosture: "live", reviewComplete: true, round: 1 }, now);
    upsertInspectorComment(finding);
    signal(seeded, seeded.head);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "waiting_for_new_head", "repair was not delivered");
    const count = seeded.store.listSubmissions(seeded.ids.run).length;
    upsertInspectorComment({ ...finding, status: "resolved" });
    updateInspectorPr(seeded.key, { cleanReviewHeadSha: seeded.head }, Date.now());
    signal(seeded, seeded.head);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "withdrawn finding required an empty commit");
    assert.equal(seeded.store.listSubmissions(seeded.ids.run).length, count);
    assert.equal(seeded.store.listDeliveries(seeded.ids.run).length, 1);
  } finally { await seeded.manager.stop(); }
});

test("no final-gate policy keeps the Phase 4 completion path unclaimed", async () => {
  const seeded = await seed({ policy: "none" });
  assert.equal(seeded.claimed, false);
  assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "running");
  assert.equal(seeded.store.getRun(seeded.ids.run)?.gateState, null);
  await seeded.manager.stop();
});

test("a `wait` policy neither prepares a handoff nor offers to, and still waits honestly", async () => {
  // The version 8 posture. Its own last stage opens the pull request before End, so a gate
  // that finds none has met a state its own preparation would not fix - typing a handoff would
  // ask for a pull request the run already has, and the operator's remedy is to look at why
  // the action's proof went missing rather than to open a second one.
  //
  // The run still parks in `waiting_for_pr` rather than blocking: the Inspector poller may
  // simply not have looked yet, and a gate that gave up on a race would end a run for it.
  const waiting = await seed({ withHint: false, adopted: false, missingPrAction: "wait" });
  try {
    assert.equal(waiting.store.getRun(waiting.ids.run)?.status, "waiting_for_pr");
    assert.equal(
      (waiting.store.getRun(waiting.ids.run)?.gateState as { waitReason?: string })?.waitReason,
      "missing_pr",
    );
    // Nothing was typed, and nothing offers to. `preparePr` is the route the Prepare PR button
    // calls, and it refuses for this published policy rather than 500-ing behind a lit control.
    const refused = await waiting.manager.preparePr(waiting.ids.run, "prepare-request");
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.reason, "run_not_waiting");
    assert.deepEqual(waiting.store.listDeliveries(waiting.ids.run), []);
  } finally {
    await waiting.manager.stop();
  }
});

test("missing and unadopted PR hints wait without creating Inspector provenance", async () => {
  const missing = await seed({ withHint: false, adopted: false });
  assert.equal(missing.store.getRun(missing.ids.run)?.status, "waiting_for_pr");
  assert.equal((missing.store.getRun(missing.ids.run)?.gateState as { waitReason?: string })?.waitReason, "missing_pr");
  const handoff = await missing.manager.preparePr(missing.ids.run, "prepare-request");
  assert.equal(handoff.ok, true);
  if (handoff.ok) {
    assert.equal(handoff.value.kind, "pr_handoff");
    assert.match(handoff.value.payload, /^\/pull-request\n/);
    assert.match(handoff.value.payload, /Use the invoked pull-request skill/);
  }
  const repeatedHandoff = await missing.manager.preparePr(missing.ids.run, "prepare-request");
  assert.equal(repeatedHandoff.ok && repeatedHandoff.idempotent, true);
  assert.equal(missing.store.getRun(missing.ids.run)?.status, "waiting_for_session");
  await missing.manager.stop();

  const unadopted = await seed({ withHint: true, adopted: false });
  assert.equal(unadopted.store.getRun(unadopted.ids.run)?.status, "waiting_for_pr");
  assert.equal((unadopted.store.getRun(unadopted.ids.run)?.gateState as { waitReason?: string })?.waitReason, "unadopted_pr");
  assert.equal(
    (openDb().prepare(`SELECT COUNT(*) AS n FROM inspector_prs WHERE key = ?`).get(unadopted.key) as { n: number }).n,
    0,
    "session.prUrl is a lookup hint and cannot adopt",
  );
  await unadopted.manager.stop();
});

test("the Inspector gate pins the completed PR action's open, exact-head adoption without a session PR hint", async () => {
  const head = "a".repeat(40);
  const seeded = await seed({ head: head.slice(0, 7), withHint: false, missingPrAction: "prepare_pr",
    deliveryMode: "live", resolveCommit: async () => head,
    completedPublication: { observedHead: head, receiptBranch: null } });
  try {
    assert.equal(seeded.registry.getSession(seeded.ids.session)?.prUrl ?? null, null);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "waiting_for_inspector",
      "the completed publication did not pin the gate");
    const run = seeded.store.getRun(seeded.ids.run);
    assert.deepEqual(run?.gateState, {
      prKey: seeded.key, prUrl: seeded.url, waitReason: "awaiting_fresh_observation",
      enteredAt: seeded.now, targetHeadSha: null, failedHeadSha: null,
      lastObservedAt: null, observedHeadSha: null, reviewPosture: null, findingFingerprints: [],
    });
    assert.equal(getInspectorPr(seeded.key)?.sessionId, "original-session");
    assert.equal(seeded.store.listDeliveries(seeded.ids.run).some(delivery => delivery.kind === "pr_handoff"), false);
  } finally { await seeded.manager.stop(); }
});

test("recheck recovers an unpinned gate from the action and still needs a fresh Inspector observation", async () => {
  const head = "a".repeat(40);
  const seeded = await seed({ head, withHint: false, missingPrAction: "wait",
    completedPublication: { observedHead: "b".repeat(40) } });
  try {
    assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_pr");
    await seeded.manager.stop();
    updateInspectorPr(seeded.key, { observedHeadSha: head }, Date.now());
    seeded.manager.start();
    assert.equal(seeded.manager.recheckInspector(seeded.ids.run, "recheck-existing-pr").ok, true);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.inspectorPrKey === seeded.key,
      "recheck did not pin the completed action's current open PR");
    const run = seeded.store.getRun(seeded.ids.run);
    assert.equal(run?.status, "waiting_for_inspector");
    const gate = run.gateState as unknown as WorkflowInspectorGateState;
    assert.equal(gate.lastObservedAt, null);
  } finally { await seeded.manager.stop(); }
});

for (const recover of [false, true]) {
  test(`mixed-case PR hint ${recover ? "recovers a stranded" : "pins a new"} Inspector gate`, async () => {
    const head = "a".repeat(40);
    const seeded = await seed({ head, mixedCaseHint: true, skipGateEntry: recover, missingPrAction: "wait",
      completedPublication: { observedHead: head, observedBranch: "feature" } });
    const { ids, key, manager, now, registry, store } = seeded;
    try {
      const prUrl = registry.getSession(ids.session)?.prUrl;
      assert.equal(prUrl, seeded.url.replace("/owner/repo/", "/Owner/Repo/"));
      if (recover) {
        assert.ok(store.enterInspectorGate({ runId: ids.run, submissionId: ids.submission, headSha: head, now,
          status: "waiting_for_pr", phase: "inspector_unadopted_pr", state: {
            prKey: null, prUrl: prUrl!, targetHeadSha: null, failedHeadSha: null, enteredAt: now,
            lastObservedAt: null, observedHeadSha: null, reviewPosture: null,
            waitReason: "unadopted_pr", findingFingerprints: [],
          } }));
        assert.equal(manager.recheckInspector(ids.run, "recheck-mixed-case-pr").ok, true);
      }
      await waitFor(() => store.getRun(ids.run)?.inspectorPrKey === key, "the gate did not pin the existing ledger key");
      assert.equal(store.getRun(ids.run)?.status, "waiting_for_inspector");
      assert.equal(gateOf(seeded).lastObservedAt, null);
      const at = Date.now();
      updateInspectorPr(key, { headSha: head, observedHeadSha: head, observedAt: at,
        reviewPosture: "live", round: 1, lastAttemptSha: head,
        reviewComplete: true, cleanReviewHeadSha: head }, at);
      signal(seeded, head, at);
      await waitFor(() => store.getRun(ids.run)?.status === "completed", "the verified head did not complete the gate");
      assert.equal(store.listDeliveries(ids.run).some(delivery => delivery.kind === "pr_handoff"), false);
    } finally { await manager.stop(); }
  });
}

for (const [reason, hintRepository, hintPrNumber] of [
  ["a different number", "Owner/Repo", 999],
  ["the same number in a different repository", "Owner/OtherRepo", undefined],
  ["the same number and repository name under a different owner", "OtherOwner/Repo", undefined],
] as const) {
  test(`a mixed-case PR recheck evaluates and rejects an unrelated Inspector record with ${reason}`, async t => {
    const head = "a".repeat(40);
    const seeded = await seed({ head, hintRepository, hintPrNumber, missingPrAction: "wait",
      completedPublication: { observedHead: head } });
    const { ids, key, manager, store } = seeded;
    try {
      const unrelated = getInspectorPr(key);
      assert.ok(unrelated);
      assert.equal(unrelated.observedHeadSha, head, "an unrelated Inspector record exists for the same head");
      const hintUrl = `https://github.com/${hintRepository}/pull/${hintPrNumber ?? unrelated.number}`;
      await manager.settleBackgroundWork();
      const updates = t.mock.method(store, "updateInspectorGate");
      assert.equal(manager.recheckInspector(ids.run, "recheck-unrelated-pr").ok, true);
      await manager.settleBackgroundWork();
      const decision = updates.mock.calls.find(call => call.arguments[0].runId === ids.run);
      assert.ok(decision?.result, "recheck must evaluate and persist its matching decision before shutdown");
      assert.equal(decision.result.currentPhase, "inspector_unadopted_pr");
      assert.equal(store.getRun(ids.run)?.status, "waiting_for_pr");
      assert.equal(store.getRun(ids.run)?.inspectorPrKey, null);
      assert.equal(gateOf(seeded).waitReason, "unadopted_pr");
      assert.equal(gateOf(seeded).prUrl, hintUrl);
    } finally { await manager.stop(); }
  });
}

test("a mixed-case PR hint for a retired pull request enters the closed-PR block", async () => {
  const head = "a".repeat(40);
  const seeded = await seed({
    head, mixedCaseHint: true, missingPrAction: "prepare_pr", deliveryMode: "live",
    beforeGate(registry, sessionId) {
      const session = registry.getSession(sessionId)!;
      const episode = registry.workEpisodeForSession(sessionId)!;
      const observedAt = Date.now() - 500;
      registry.reconcilePrs(new Map([[sessionId, {
        url: session.prUrl!, number: session.prNumber, state: "open", checks: null, branch: session.gitBranch!,
        agentSessionId: session.agentSessionId, episodeId: episode.episodeId, createdAt: episode.startedAt,
        mergedAt: null, headSha: head, worktreeHeadSha: head, observedAt,
      }]]), new Set());
      assert.equal(registry.prObservationFor(sessionId)?.observedAt, observedAt);
      const key = parsePrUrl(session.prUrl!)!.key.toLowerCase();
      updateInspectorPr(key, { state: "closed", observedState: "CLOSED", observedAt: observedAt + 1 }, observedAt + 1);
    },
  });
  const { ids, key, manager, store, url } = seeded;
  try {
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_pr_closed");
    assert.equal(store.getRun(ids.run)?.inspectorPrKey, key);
    assert.equal(gateOf(seeded).prUrl, url);
    assert.equal(store.listDeliveries(ids.run).some(delivery => delivery.kind === "pr_handoff"), false);
  } finally { await manager.stop(); }
});

test("a later Inspector observation wakes the missing-PR gate for the completed action", async () => {
  const head = "a".repeat(40);
  const seeded = await seed({ head, withHint: false, missingPrAction: "wait",
    completedPublication: { observedHead: "b".repeat(40) } });
  try {
    assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_pr");
    const at = Date.now();
    updateInspectorPr(seeded.key, { observedHeadSha: head, observedAt: at }, at);
    signal(seeded, head, at);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.inspectorPrKey === seeded.key,
      "the new observation did not wake the completed publication's gate");
  } finally { await seeded.manager.stop(); }
});

test("the Inspector gate leaves the action's PR unpinned when its repository, head, branch or open state differs", async () => {
  const head = "a".repeat(40);
  const cases: SeedOptions[] = [
    { inspectorRepoRoot: "/elsewhere", completedPublication: { observedHead: head } },
    { completedPublication: { observedHead: "b".repeat(40) } },
    { completedPublication: { observedHead: head, observedBranch: "other" } },
    { completedPublication: { observedHead: head, observedState: "CLOSED" } },
  ];
  for (const options of cases) {
    const seeded = await seed({ head, withHint: false, missingPrAction: "wait", ...options });
    try {
      assert.equal(seeded.manager.recheckInspector(seeded.ids.run, "mismatched-pr").ok, true);
      await seeded.manager.stop();
      const run = seeded.store.getRun(seeded.ids.run);
      assert.equal(run?.status, "waiting_for_pr");
      assert.equal(run?.inspectorPrKey, null);
    } finally { await seeded.manager.stop(); }
  }
});

test("preparePr emits each harness's native pull-request invocation in the real handoff", async () => {
  const expected: Partial<Record<AgentType, string>> = {
    claude: "/pull-request",
    codex: "$pull-request - run this skill now.",
    pi: "/skill:pull-request",
  };

  for (const agent of Object.keys(expected) as Array<keyof typeof expected>) {
    const seeded = await seed({
      agent,
      withHint: false,
      adopted: false,
    });
    const handoff = await seeded.manager.preparePr(
      seeded.ids.run,
      `prepare-${agent}`,
    );
    assert.equal(handoff.ok, true, agent);
    if (handoff.ok) {
      assert.equal(handoff.value.kind, "pr_handoff", agent);
      assert.match(
        handoff.value.payload,
        new RegExp(`^${expected[agent]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`),
        agent,
      );
      assert.equal(
        seeded.store.getDelivery(handoff.value.id)?.payload,
        handoff.value.payload,
        `${agent} persisted a different handoff`,
      );
    }
    await seeded.manager.stop();
  }
});

test("PR preparation refuses an unavailable skill without advancing or creating a delivery", async () => {
  const seeded = await seed({ withHint: false, adopted: false, skillAvailable: false });
  const before = seeded.store.getRun(seeded.ids.run);
  const handoff = await seeded.manager.preparePr(seeded.ids.run, "skill-not-ready");

  assert.equal(handoff.ok, false);
  if (!handoff.ok) {
    assert.equal(handoff.reason, "unsupported_mode");
    assert.match(handoff.message, /pull-request is not ready/);
  }
  assert.equal(seeded.store.listDeliveries(seeded.ids.run).length, 0);
  assert.equal(seeded.store.getRun(seeded.ids.run)?.status, before?.status);
  assert.equal(seeded.store.getRun(seeded.ids.run)?.currentPhase, before?.currentPhase);
  await seeded.manager.stop();
});

test("a persisted PR handoff rechecks the required skill before replay", async () => {
  const parked = await seed({ withHint: false, adopted: false });
  const handoff = await parked.manager.preparePr(parked.ids.run, "prepare-before-restart");
  assert.equal(handoff.ok, true);
  if (!handoff.ok) {
    await parked.manager.stop();
    return;
  }
  assert.equal(handoff.value.state, "prepared");
  await parked.manager.stop();

  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
  const injected: string[] = [];
  const recovered = new WorkflowManager(parked.registry, parked.store, {
    inject: async (_session, payload) => {
      injected.push(payload);
      return { ok: true, pasted: true, submitVerified: true };
    },
    recordInjection: () => {},
    requireSkill: () => ({ ok: false, message: "pull-request is no longer ready" }),
  });
  try {
    await (recovered as unknown as {
      deliverPrepared(deliveryId: string, explicitRetry: boolean): Promise<void>;
    }).deliverPrepared(handoff.value.id, false);
    assert.equal(injected.length, 0);
    assert.equal(parked.store.getDelivery(handoff.value.id)?.state, "refused");
    assert.equal(parked.store.getDelivery(handoff.value.id)?.error, "required_skill_unavailable");
    assert.equal(parked.store.getRun(parked.ids.run)?.status, "blocked");
  } finally {
    await recovered.stop();
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
  }
});

test("the automatic missing-PR policy sends one shipping handoff after a passed review", async () => {
  const automatic = await seed({
    withHint: false,
    adopted: false,
    missingPrAction: "prepare_pr",
    deliveryMode: "live",
    startBeforeGate: true,
  });
  try {
    await waitFor(
      () => automatic.store.listDeliveries(automatic.ids.run)
        .some((delivery) =>
          delivery.kind === "pr_handoff"
          && ["delivered", "refused", "uncertain"].includes(delivery.state)),
      "the passed review did not automatically attempt its PR handoff",
    );
    const handoff = automatic.store.listDeliveries(automatic.ids.run)
      .find((delivery) => delivery.kind === "pr_handoff");
    assert.equal(handoff?.state, "delivered", handoff?.error ?? "PR handoff was not delivered");
    assert.equal(automatic.store.getRun(automatic.ids.run)?.status, "waiting_for_session");
    assert.equal(automatic.store.getRun(automatic.ids.run)?.currentPhase, "pr_handoff");
    assert.equal(
      automatic.store.listDeliveries(automatic.ids.run)
        .filter((delivery) => delivery.kind === "pr_handoff").length,
      1,
    );
    assert.equal(automatic.injected.length, 1);
    assert.match(automatic.injected[0]!, /^\/pull-request\n/);
    assert.match(automatic.injected[0]!, /commit all reviewed work, push it, and create or update the pull request/);
  } finally {
    await automatic.manager.stop();
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
  }
});

test("a settings wake pins a matching adoption for an unpinned gate without observing its head", async () => {
  const seeded = await seed({ withHint: false, adopted: false });
  try {
    adoptInspectorPr(inspectorPr(seeded.key, seeded.url, seeded.ids.session, Date.now()));
    seeded.registry.inspectorConfigChanged();
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.inspectorPrKey === seeded.key,
      "the settings wake did not find the session's adopted PR");
    const state = seeded.store.getRun(seeded.ids.run)?.gateState as unknown as WorkflowInspectorGateState;
    assert.equal(state.lastObservedAt, null);
    assert.equal(state.observedHeadSha, null);
  } finally {
    await seeded.manager.stop();
  }
});

test("durable PR adoption advances a clean handoff without another workflow round", async () => {
  const seeded = await seed({
    withHint: false,
    adopted: false,
    deliveryMode: "live",
  });
  try {
    const handoff = await seeded.manager.preparePr(seeded.ids.run, "clean-handoff");
    assert.equal(handoff.ok, true);
    await waitFor(
      () => seeded.store.listDeliveries(seeded.ids.run)
        .some((delivery) => delivery.kind === "pr_handoff" && delivery.state === "delivered"),
      "the clean PR handoff was not delivered",
    );
    assert.equal(seeded.store.getRun(seeded.ids.run)?.currentPhase, "pr_handoff");

    // Opening an already-committed PR changes no repository evidence. The durable Inspector
    // row, not a new Git commit or a transient Session.prUrl, completes the handoff's job.
    const adoptedAt = Date.now();
    adoptInspectorPr(inspectorPr(seeded.key, seeded.url, seeded.ids.session, adoptedAt));
    seeded.registry.inspectionUpdated(seeded.key, null, null, adoptedAt);
    await waitFor(
      () => (seeded.store.getRun(seeded.ids.run)?.gateState as { prKey?: string | null })?.prKey
        === seeded.key,
      "durable adoption did not pin the handed-off PR",
    );
    assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_session");
    assert.equal(seeded.store.getRun(seeded.ids.run)?.currentPhase, "pr_handoff");

    updateInspectorPr(seeded.key, {
      headSha: seeded.head,
    cleanReviewHeadSha: seeded.head,
      lastAttemptSha: seeded.head,
      reviewPosture: "live",
      round: 1,
      lastReviewedAt: adoptedAt + 1,
    }, adoptedAt + 1);
    seeded.registry.inspectionUpdated(seeded.key, seeded.head, "OPEN", adoptedAt + 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      seeded.store.getRun(seeded.ids.run)?.status,
      "waiting_for_session",
      "Inspector completed the gate before the PR handoff turn settled",
    );

    seeded.registry.applyHook({
      agent: "claude",
      event: "Stop",
      sessionId: seeded.ids.session,
      cwd: "/repo",
      transcriptPath: null,
      env: { tmuxPane: `%${serial}` },
      prCreated: false,
    });
    await seeded.manager.sweepResumptions(Date.now() + 1);
    await waitFor(
      () => seeded.store.getRun(seeded.ids.run)?.status === "waiting_for_inspector",
      "the unchanged settled handoff did not advance to Inspector",
    );
    const afterSettle = seeded.store.getRun(seeded.ids.run)?.gateState as {
      lastObservedAt?: number | null;
    };
    assert.equal(afterSettle.lastObservedAt, null, "a pre-settle observation was reused");

    seeded.registry.inspectionUpdated(seeded.key, seeded.head, "OPEN", Date.now() + 2);
    await waitFor(
      () => seeded.store.getRun(seeded.ids.run)?.status === "completed",
      "a fresh clean observation did not complete the adopted handoff",
    );
    assert.equal(
      seeded.store.listSubmissions(seeded.ids.run).length,
      1,
      "opening the PR reran Personas despite unchanged reviewed work",
    );
  } finally {
    await seeded.manager.stop();
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
  }
});

test("a PR handoff that changes the remote head still requires a workflow resubmission", async () => {
  const seeded = await seed({
    withHint: false,
    adopted: false,
    deliveryMode: "live",
  });
  try {
    const handoff = await seeded.manager.preparePr(seeded.ids.run, "changed-head-handoff");
    assert.equal(handoff.ok, true);
    await waitFor(
      () => seeded.store.listDeliveries(seeded.ids.run)
        .some((delivery) => delivery.kind === "pr_handoff" && delivery.state === "delivered"),
      "the changed-head PR handoff was not delivered",
    );

    const adoptedAt = Date.now();
    adoptInspectorPr(inspectorPr(seeded.key, seeded.url, seeded.ids.session, adoptedAt));
    seeded.registry.inspectionUpdated(seeded.key, null, null, adoptedAt);
    await waitFor(
      () => (seeded.store.getRun(seeded.ids.run)?.gateState as { prKey?: string | null })?.prKey
        === seeded.key,
      "durable adoption did not pin the changed-head PR",
    );
    assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_session");

    const changedHead = `${seeded.head}-after-handoff`;
    updateInspectorPr(seeded.key, {
      headSha: changedHead,
      lastAttemptSha: changedHead,
      reviewPosture: "live",
      round: 1,
      lastReviewedAt: adoptedAt + 1,
    }, adoptedAt + 1);
    seeded.registry.inspectionUpdated(seeded.key, changedHead, "OPEN", adoptedAt + 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(seeded.store.getRun(seeded.ids.run)?.currentPhase, "pr_handoff");

    seeded.registry.applyHook({
      agent: "claude",
      event: "Stop",
      sessionId: seeded.ids.session,
      cwd: "/repo",
      transcriptPath: null,
      env: { tmuxPane: `%${serial}` },
      prCreated: false,
    });
    await seeded.manager.sweepResumptions(Date.now() + 1);
    await waitFor(
      () => seeded.store.getRun(seeded.ids.run)?.status === "waiting_for_inspector",
      "the settled handoff did not request a fresh Inspector observation",
    );
    seeded.registry.inspectionUpdated(seeded.key, changedHead, "OPEN", Date.now() + 2);
    await waitFor(
      () => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_head_mismatch",
      "the changed handoff head was not rejected",
    );
    assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_session");
    assert.equal(seeded.store.listSubmissions(seeded.ids.run).length, 1);
  } finally {
    await seeded.manager.stop();
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
  }
});

test("an unpinned durable handoff keeps vetoing Shipping across restart", async () => {
  const seeded = await seed({
    withHint: false,
    adopted: false,
    deliveryMode: "live",
  });
  try {
    const staleKey = `owner/repo#${900 + serial}`;
    const staleUrl = `https://github.com/owner/repo/pull/${900 + serial}`;
    adoptInspectorPr(inspectorPr(staleKey, staleUrl, seeded.ids.session, seeded.now - 1));
    assert.equal(
      await seeded.manager.mergeGate(staleKey),
      "none",
      "an older PR from the same long-lived session was claimed by the new gate",
    );

    const handoff = await seeded.manager.preparePr(seeded.ids.run, "restart-handoff");
    assert.equal(handoff.ok, true);
    await waitFor(
      () => seeded.store.listDeliveries(seeded.ids.run)
        .some((delivery) => delivery.kind === "pr_handoff" && delivery.state === "delivered"),
      "the restart PR handoff was not delivered",
    );
    const adoptedAt = Date.now();
    adoptInspectorPr(inspectorPr(seeded.key, seeded.url, seeded.ids.session, adoptedAt));
    assert.equal(
      (seeded.store.getRun(seeded.ids.run)?.gateState as { prKey?: string | null })?.prKey,
      null,
      "the test requires the restart window before the gate pins its PR",
    );
    assert.equal(await seeded.manager.mergeGate(seeded.key), "pending");

    await seeded.manager.stop();
    const recovered = new WorkflowManager(seeded.registry, seeded.store);
    try {
      // No Inspector event and no Session.prUrl has been restored. The persisted adoption row
      // alone must fail closed until normal Inspector reconciliation pins and evaluates it.
      assert.equal(await recovered.mergeGate(seeded.key), "pending");
    } finally {
      await recovered.stop();
    }
  } finally {
    await seeded.manager.stop();
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
  }
});

test("durable handoff provenance requires an exact known repository identity", async () => {
  for (const [label, repoRoot] of [
    ["nested", "/repo/nested"],
    ["missing", null],
  ] as const) {
    const seeded = await seed({
      withHint: false,
      adopted: false,
      deliveryMode: "live",
    });
    try {
      const handoff = await seeded.manager.preparePr(seeded.ids.run, `${label}-repo-handoff`);
      assert.equal(handoff.ok, true);
      await waitFor(
        () => seeded.store.listDeliveries(seeded.ids.run)
          .some((delivery) => delivery.kind === "pr_handoff" && delivery.state === "delivered"),
        `the ${label} repository handoff was not delivered`,
      );

      const adoptedAt = Date.now();
      adoptInspectorPr({
        ...inspectorPr(seeded.key, seeded.url, seeded.ids.session, adoptedAt),
        cwd: repoRoot ?? "/repo",
        repoRoot,
      });
      assert.equal(await seeded.manager.mergeGate(seeded.key), "none");

      seeded.registry.applyHook({
        agent: "claude",
        event: "PostToolUse",
        sessionId: seeded.ids.session,
        cwd: repoRoot ?? "/repo",
        transcriptPath: null,
        env: { tmuxPane: `%${serial}` },
        prUrl: seeded.url,
        prCreated: true,
      });
      seeded.registry.inspectionUpdated(seeded.key, null, null, adoptedAt);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        (seeded.store.getRun(seeded.ids.run)?.gateState as { prKey?: string | null })?.prKey,
        null,
      );
    } finally {
      await seeded.manager.stop();
      setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
    }
  }
});

test("a Preview binding RECORDS the automatic PR handoff it withheld", async () => {
  // Automatic PR preparation is Live-only and stays that way: preparing a pull request is
  // done by TYPING the skill into the pane, which is the terminal write Preview exists to
  // withhold. Silently doing nothing left a run sitting in `waiting_for_pr` under a published
  // policy that says `prepare_pr`, with no trace of why - which reads as a wedged daemon
  // rather than as the consent boundary working.
  const deferred = await seed({
    withHint: false,
    adopted: false,
    missingPrAction: "prepare_pr",
    deliveryMode: "preview",
    startBeforeGate: true,
  });
  try {
    await waitFor(
      () => deferred.store.listEvents(deferred.ids.run)
        .some((event) => event.kind === "pr_handoff_automatic_deferred"),
      "the withheld PR handoff was not recorded",
    );
    const event = deferred.store.listEvents(deferred.ids.run)
      .find((item) => item.kind === "pr_handoff_automatic_deferred");
    const payload = event?.payload as { reason?: string; message?: string } | null;
    assert.equal(payload?.reason, "preview_delivery");
    assert.match(payload?.message ?? "", /Switch it to Live/);
    assert.equal(deferred.injected.length, 0, "Preview delivery typed into the pane");
    assert.equal(
      deferred.store.listDeliveries(deferred.ids.run)
        .filter((delivery) => delivery.kind === "pr_handoff").length,
      0,
    );
    assert.equal(deferred.store.getRun(deferred.ids.run)?.status, "waiting_for_pr");
  } finally {
    await deferred.manager.stop();
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
  }
});

test("restart recovers an automatic PR handoff that was still parked at its gate", async () => {
  const parked = await seed({
    withHint: false,
    adopted: false,
    missingPrAction: "prepare_pr",
  });
  await parked.manager.stop();
  parked.store.updateBinding(parked.ids.binding, { deliveryMode: "live" }, parked.now + 1);
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
  const injected: string[] = [];
  const recovered = new WorkflowManager(parked.registry, parked.store, {
    ...publicationCheckout(parked.head),
    inject: async (_session, payload) => {
      injected.push(payload);
      return { ok: true, pasted: true, submitVerified: true };
    },
    recordInjection: () => {},
    requireSkill: (session, id) => ({
      ok: true,
      command: skillCommand(session.agent, id)!,
    }),
  });
  recovered.start();
  try {
    await waitFor(
      () => parked.store.listDeliveries(parked.ids.run)
        .some((delivery) => delivery.kind === "pr_handoff" && delivery.state === "delivered"),
      "restart did not recover the automatic PR handoff",
    );
    assert.equal(injected.length, 1);
    assert.equal(
      parked.store.listDeliveries(parked.ids.run)
        .filter((delivery) => delivery.kind === "pr_handoff").length,
      1,
    );
  } finally {
    await recovered.stop();
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
  }
});

function pollSessionPr(seeded: Awaited<ReturnType<typeof seed>>, state: "open" | "closed") {
  const { registry, ids, url } = seeded;
  const session = registry.getSession(ids.session)!;
  const episode = registry.workEpisodeForSession(ids.session)!;
  registry.reconcilePrs(new Map([[ids.session, {
    url, number: session.prNumber, state, checks: null, branch: session.gitBranch!,
    agentSessionId: session.agentSessionId, episodeId: episode.episodeId,
    createdAt: episode.startedAt, mergedAt: null, headSha: seeded.head, worktreeHeadSha: seeded.head,
  }]]), new Set());
  assert.equal(registry.getSession(ids.session)?.prState, state);
}

test("repeated unscoped mergeGate hits and misses reuse decoded gates across 128 active owners", async t => {
  const { freezeWorkflowRunIntent } = await import("../src/server/workflows/intent-fingerprint.ts");
  const { WorkflowJsonSchema, WorkflowRunIntentSnapshotSchema } = await import("../src/shared/protocol.ts");
  const seeded = await seed({ enabled: false });
  await seeded.manager.stop();
  const { store, registry, ids, key } = seeded;
  const gate = { ...gateOf(seeded), findingFingerprints: Array.from({ length: 1024 },
    (_, i) => createHash("sha256").update(String(i)).digest("hex")) };
  const intent = JSON.stringify(freezeWorkflowRunIntent({
    ...FIXTURE_RUN_INTENT,
    decisions: Array.from({ length: 128 }, (_, i) => ({
      decision: `Review decision ${i}`, rationale: "context ".repeat(90), source: { kind: "review", id: String(i) },
    })),
  }));
  // Shipping pages by rowid. Keep the seeded owner after both sets of peers.
  const moveMatchLast = db.prepare(`UPDATE workflow_bindings
    SET rowid = (SELECT max(rowid) + 1 FROM workflow_bindings) WHERE id = ?`);
  db.prepare("UPDATE workflow_runs SET gate_state_json = ?, intent_json = ? WHERE id = ?")
    .run(JSON.stringify(gate), intent, ids.run);
  const binding = db.prepare(`INSERT INTO workflow_bindings
    (id, workflow_version_id, note_key, session_agent, session_name, trigger_mode, delivery_mode,
     state, max_repair_rounds, created_at, updated_at)
    VALUES (?, ?, ?, 'codex', 'Worker', 'manual', 'preview', 'active', 3, 1, 2)`);
  const run = db.prepare(`INSERT INTO workflow_runs
    (id, binding_id, workflow_version_id, status, current_phase, gate_state_json, intent_json,
     max_repair_rounds, trigger_source, trigger_key, started_at, updated_at)
    VALUES (?, ?, ?, 'blocked', 'round_limit', ?, ?, 3, 'manual', ?, 1, 1)`);
  for (let i = 1; i < 128; i++) {
    const id = "poll-" + i;
    binding.run(id, ids.version, id);
    run.run(id, id, ids.version, JSON.stringify({ ...gate, prKey: "other/repo#" + i,
      prUrl: "https://github.com/other/repo/pull/" + i }), intent, id);
  }
  moveMatchLast.run(ids.binding);
  assert.equal(store.getRun("poll-1")?.intent?.decisions.length, 128);
  const manager = new WorkflowManager(registry, store);
  t.after(() => manager.stop());
  const intents = t.mock.method(WorkflowRunIntentSnapshotSchema, "safeParse");
  const payloads = t.mock.method(WorkflowJsonSchema, "safeParse");
  const miss = "missing/repo#1";
  assert.equal(await manager.mergeGate(miss), "none");
  const cold = payloads.mock.callCount();
  const start = performance.now();
  for (let i = 0; i < 5; i++) {
    assert.equal(await manager.mergeGate(key), "pending");
    assert.equal(await manager.mergeGate(miss), "none");
  }
  const elapsed = performance.now() - start;
  const warm = payloads.mock.callCount() - cold;
  t.diagnostic(`128 active owners, ${intent.length} intent chars each, ${JSON.stringify(gate).length} gate chars each. Daemon gate validations: cold ${cold}, 5 hits + 5 misses ${warm}, intent validations ${intents.mock.callCount()}, polling ${elapsed.toFixed(1)} ms`);
  assert.equal(intents.mock.callCount(), 0);
  assert.equal(cold, 0);
  assert.equal(warm, 0);

  // Every owner past the old 1,024-entry limit has a full fingerprint list,
  // including the matching owner (last in binding order).
  for (let i = 0; i < 1024; i++) {
    const id = "tail-" + i;
    binding.run(id, ids.version, id);
    run.run(id, id, ids.version, JSON.stringify({ ...gate, prKey: "other/repo#" + (i + 128),
      prUrl: "https://github.com/other/repo/pull/" + (i + 128) }), null, id);
  }
  moveMatchLast.run(ids.binding);
  // Simulate a daemon restart. No TEMP projections or warm reader survive.
  const fresh = new DatabaseSync(db.location()!);
  const freshStore = new WorkflowStore(fresh);
  const restarted = new WorkflowManager(registry, freshStore);
  t.after(async () => {
    await restarted.stop();
    fresh.close();
  });
  fresh.exec("PRAGMA temp.cache_size=4");
  const reads = t.mock.method(restarted["reader"], "read");
  const validations = payloads.mock.callCount();
  const coldStart = performance.now();
  let last = coldStart;
  let maxGap = 0;
  let ticks = 0;
  const heartbeat = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    ticks++;
  }, 5);
  try {
    assert.equal(await restarted.mergeGate(miss), "none");
  } finally {
    clearInterval(heartbeat);
  }
  maxGap = Math.max(maxGap, performance.now() - last);
  const daemonValidations = payloads.mock.callCount() - validations;
  t.diagnostic(`1152 active owners with 1024 fingerprints each, first miss on a fresh connection: ${daemonValidations} daemon validations, ${ticks} timer ticks, max gap ${maxGap.toFixed(1)} ms`);
  assert.equal(daemonValidations, 0);
  const batches = reads.mock.calls.map(call => call.arguments[0]).filter(request => request.kind === "shipping");
  assert.equal(batches.reduce((sum, request) => sum + request.batch.length, 0), 1152);
  assert.ok(batches.every(request => request.batch.length <= 128));
  assert.ok(ticks > 0);
  assert.ok(maxGap < 1500);
  assert.ok(Number(fresh.prepare("PRAGMA temp.page_count").get()!.page_count) > 4);
  const before = payloads.mock.callCount();
  last = performance.now();
  let gap = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
  }, 1);
  try {
    for (let i = 0; i < 5; i++) assert.equal(await restarted.mergeGate(miss), "none");
  } finally { clearInterval(timer); }
  gap = Math.max(gap, performance.now() - last);
  const overflow = payloads.mock.callCount() - before;
  t.diagnostic(`1152 active owners with 1024 fingerprints each, 5 warm misses validated ${overflow} of 5760 gates, max timer gap ${gap.toFixed(1)} ms`);
  const pages = t.mock.method(freshStore, "shippingOwnerPage");
  assert.equal(await restarted.mergeGate(key), "pending");
  const visited = pages.mock.calls.flatMap(call => call.result!.owners);
  assert.equal(pages.mock.callCount(), 9);
  assert.equal(visited.length, 1152);
  assert.equal(visited.at(-1)!.bindingId, ids.binding);
  pages.mock.restore();
  assert.equal(payloads.mock.callCount(), before);
  assert.equal(reads.mock.callCount(), batches.length, "warm misses and hits need no more worker validation");
  t.diagnostic("1152-owner warm hit reached the last owner on page 9 with no additional worker reads or daemon validations");
  assert.equal(overflow, 0);
  assert.ok(gap < 1500, `Shipping delayed timer by ${gap} ms`);
  const change = fresh.prepare("UPDATE workflow_runs SET gate_state_json = ? WHERE id = ?");
  fresh.exec("BEGIN");
  try {
    change.run(JSON.stringify({ ...gate, prKey: "other/repo#888" }), ids.run);
    assert.equal([...freshStore.mergeGateOwners(ids.binding)][0]?.gate?.prKey, "other/repo#888");
  } finally {
    fresh.exec("ROLLBACK");
  }
  assert.equal(await restarted.mergeGate(key), "pending");
  assert.equal(payloads.mock.callCount(), before + 1);
  change.run(JSON.stringify({ ...gate, prKey: "other/repo#888" }), ids.run);
  assert.equal(await restarted.mergeGate(key), "none");
  change.run(JSON.stringify(gate), ids.run);
  assert.equal(await restarted.mergeGate(key), "pending");
});

test("Shipping yields on warm misses with unpinned live observations and rechecks earlier owners", async t => {
  const seeded = await seed({ enabled: false, adopted: false });
  await seeded.manager.stop();
  const { store, registry, ids, key, url } = seeded;
  const gate = gateOf(seeded);
  assert.equal(gate.prKey, null);
  const session = registry.getSession(ids.session)!;
  const observed = registry["sessions"];
  const binding = db.prepare(`INSERT INTO workflow_bindings
    (id, workflow_version_id, note_key, session_id, session_repo_root, session_agent, session_name, trigger_mode,
      delivery_mode, state, max_repair_rounds, created_at, updated_at)
    VALUES (?, ?, ?, ?, '/repo', 'codex', 'Worker', 'manual', 'preview', 'active', 3, 1, 1)`);
  const run = db.prepare(`INSERT INTO workflow_runs
    (id, binding_id, workflow_version_id, status, current_phase, gate_state_json,
      max_repair_rounds, trigger_source, trigger_key, started_at, updated_at)
    VALUES (?, ?, ?, 'blocked', 'round_limit', ?, 3, 'manual', ?, 1, 1)`);
  for (let i = 1; i < 1152; i++) {
    const id = "live-" + i;
    binding.run(id, ids.version, id, id);
    run.run(id, id, ids.version, JSON.stringify(gate), id);
    observed.set(id, { ...session, id, prUrl: "https://github.com/other/repo/pull/" + i, prState: "open" });
  }

  const manager = new WorkflowManager(registry, store);
  t.after(() => manager.stop());
  const miss = "missing/repo#1";
  assert.equal(await manager.mergeGate(miss), "none");
  assert.equal(await manager.mergeGate(key), "pending");
  const reads = t.mock.method(manager["reader"], "read");
  const live = t.mock.method(registry, "prObservationFor");
  // The final veto check must cost the same for one or thousands of sessions.
  const revisions = t.mock.getter(registry, "shippingObservationRevision");
  const lookups = t.mock.method(registry, "getSession");
  let last = performance.now();
  let gap = 0;
  let ticks = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
    ticks++;
  }, 1);
  try {
    assert.equal(await manager.mergeGate(miss), "none");
  } finally { clearInterval(timer); }
  gap = Math.max(gap, performance.now() - last);
  t.diagnostic(`1152 unpinned live owners, warm miss: ${ticks} timer ticks, max gap ${gap.toFixed(1)} ms, ${reads.mock.callCount()} worker reads`);
  assert.equal(live.mock.callCount(), 1152);
  assert.equal(lookups.mock.callCount(), 1152);
  assert.equal(revisions.mock.callCount(), 2);
  t.diagnostic("Shipping freshness used two revision reads and no second session traversal");

  const beforePoll = registry.shippingObservationRevision;
  registry["prObservations"].set(ids.session, null);
  assert.ok(registry.shippingObservationRevision > beforePoll, "first negative poll changes episode fallback");
  assert.equal(reads.mock.callCount(), 0);
  assert.ok(ticks > 0);
  assert.ok(gap < 1500);

  // A previously checked session acquires the target PR during a yield.
  observed.set(ids.session, { ...session, prUrl: "https://github.com/other/repo/pull/1" });
  setImmediate(() => observed.set(ids.session, { ...session, prUrl: url, prState: "open" }));
  assert.equal(await manager.mergeGate(key), "pending");
  // An adoption recorded after the first page can also establish the veto.
  observed.set(ids.session, { ...session, prUrl: null, prState: null });
  assert.equal(await manager.mergeGate(miss), "none");
  setImmediate(() => adoptInspectorPr(inspectorPr(miss, "https://github.com/missing/repo/pull/1", ids.session, Date.now())));
  assert.equal(await manager.mergeGate(miss), "pending");
});

test("Shipping bounds overlapping polls when a gate changes on every worker reply", async t => {
  const seeded = await seed({ enabled: false });
  await seeded.manager.stop();
  const { store, registry, ids, key } = seeded;
  const gate = gateOf(seeded);
  const update = db.prepare("UPDATE workflow_runs SET gate_state_json=? WHERE id=?");
  const manager = new WorkflowManager(registry, store);
  t.after(() => manager.stop());
  const reader = manager["reader"];
  const read = reader.read.bind(reader);
  let snapshots = 0;
  const changing = t.mock.method(reader, "read", async (request: Parameters<typeof read>[0]) => {
    const result = await read(request);
    if (request.kind === "shipping") {
      assert.ok(++snapshots <= 3, "poll retried an unstable projection indefinitely");
      update.run(JSON.stringify({ ...gate, lastObservedAt: seeded.now + snapshots }), ids.run);
    }
    return result;
  });
  const other = "other/repo#888";
  assert.deepEqual(await Promise.all([manager.mergeGate(key), manager.mergeGate(other)]), ["pending", "pending"]);
  assert.equal(snapshots, 3);
  changing.mock.restore();
  assert.equal(await manager.mergeGate(other), "none");
  assert.equal(await manager.mergeGate(key), "pending");
});

test("Shipping discards a stale cold projection after a same-timestamp gate edit", async t => {
  const seeded = await seed({ enabled: false });
  await seeded.manager.stop();
  const { store, registry, ids, key } = seeded;
  const gate = gateOf(seeded);
  const update = db.prepare("UPDATE workflow_runs SET gate_state_json=? WHERE id=?");
  update.run(JSON.stringify({ ...gate, prKey: "other/repo#888" }), ids.run);
  const manager = new WorkflowManager(registry, store);
  t.after(() => manager.stop());
  const reader = manager["reader"];
  const read = reader.read.bind(reader);
  let snapshots = 0;
  t.mock.method(reader, "read", async (request: Parameters<typeof read>[0]) => {
    const result = await read(request);
    if (request.kind === "shipping" && ++snapshots === 1) update.run(JSON.stringify(gate), ids.run);
    return result;
  });
  assert.deepEqual(await Promise.all([manager.mergeGate(key), manager.mergeGate("other/repo#888")]), ["pending", "none"]);
  assert.equal(snapshots, 2, "overlapping polls share each batch and re-read the edited gate");
  assert.equal(await manager.mergeGate(key), "pending");
  assert.equal(snapshots, 2);
});

test("retention yields between binding checks and advances past a full page of Shipping holds", async t => {
  const seeded = await seed({ enabled: false });
  await seeded.manager.stop();
  const { registry, store, ids, key } = seeded;
  const gate = gateOf(seeded);
  assert.equal(gate.prKey, key);
  const binding = db.prepare(`INSERT INTO workflow_bindings
    (id, workflow_version_id, note_key, session_agent, session_name, trigger_mode, delivery_mode,
     state, max_repair_rounds, created_at, updated_at)
    VALUES (?, ?, ?, 'codex', 'Worker', 'manual', 'preview', 'active', 3, 1, 1)`);
  const blocked = db.prepare(`INSERT INTO workflow_runs
    (id, binding_id, workflow_version_id, status, current_phase, gate_state_json,
     max_repair_rounds, trigger_source, trigger_key, started_at, updated_at)
    VALUES (?, ?, ?, 'blocked', ?, ?, 3, 'manual', ?, 1, 1)`);
  for (let i = 0; i <= WORKFLOW_RETENTION_BATCH_SIZE; i++) {
    const held = i < WORKFLOW_RETENTION_BATCH_SIZE;
    const id = held ? `held-${i}` : "z-expired";
    binding.run(id, ids.version, id);
    blocked.run(id, id, ids.version, held ? "round_limit" : "capture_interrupted",
      held ? JSON.stringify(gate) : null, id);
  }
  const manager = new WorkflowManager(registry, store);
  t.after(() => manager.stop());
  const owners = store.mergeGateOwners.bind(store);
  const checked: Array<string | undefined> = [];
  let firstTurn = 0;
  t.mock.method(store, "mergeGateOwners", (id: string) => {
    if (!checked.length) setImmediate(() => { firstTurn = checked.length; });
    checked.push(id);
    return owners(id);
  });
  await manager["sweepRunHistory"]();
  assert.equal(firstTurn, 4);
  assert.equal(checked.length, WORKFLOW_RETENTION_BATCH_SIZE);
  assert.ok(checked.every(id => id?.startsWith("held-")));
  assert.equal(store.getRun("z-expired")?.status, "blocked");
  await manager["sweepRunHistory"]();
  assert.equal(checked[WORKFLOW_RETENTION_BATCH_SIZE], "z-expired");
  assert.equal(store.getRun("z-expired")?.status, "cancelled");
  assert.equal(store.staleBlockedRuns(Date.now() - 30 * 86_400_000).length, WORKFLOW_RETENTION_BATCH_SIZE);
});

for (const source of ["pinned gate", "unpinned adoption", "live session URL", "unadopted live session URL"] as const) {
  test(`history retention preserves a blocked run holding an open pull request's Shipping veto via ${source}`, async t => {
    const seeded = await seed({
      enabled: false, adopted: source === "pinned gate", withHint: source !== "unpinned adoption",
    });
    await seeded.manager.stop();
    const { registry, store, ids, key, url } = seeded;
    if (source !== "pinned gate") {
      const gate = gateOf(seeded);
      const hintOnly = source !== "unpinned adoption";
      assert.equal(gate.prKey, null);
      assert.equal(gate.waitReason, hintOnly ? "unadopted_pr" : "missing_pr");
      assert.equal(registry.getSession(ids.session)?.prUrl ?? null, hintOnly ? url : null);
      assert.equal(store.getBinding(ids.binding)?.repoRoot, "");
      store.setRunState(ids.run, "blocked", "round_limit", workflowJson(gate));
      // Another session's adoption puts the PR on the open list without linking it
      // to this binding. Only the live URL can hold that case.
      if (source === "unadopted live session URL") assert.equal(getInspectorPr(key), null);
      else adoptInspectorPr(inspectorPr(key, url, hintOnly ? "other-session" : ids.session, Date.now()));
    }
    if (source === "unpinned adoption") {
      const closed = "owner/repo#100";
      adoptInspectorPr(inspectorPr(closed, "https://github.com/owner/repo/pull/100", ids.session, Date.now() + 1));
      updateInspectorPr(closed, { observedState: "CLOSED" }, Date.now() + 2);
      assert.equal(await seeded.manager.mergeGate(closed), "none");
    }
    if (source !== "unpinned adoption") pollSessionPr(seeded, "open");
    const day = 86_400_000;
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 31 * day });
    const manager = new WorkflowManager(registry, store);
    try {
      assert.equal(await manager.mergeGate(key), "pending");
      assert.ok(store.staleBlockedRuns(Date.now() - 30 * day).some(row => row.id === ids.run));
      manager.start();
      await manager.settleBackgroundWork();
      assert.equal(store.getRun(ids.run)?.status, "blocked");
      assert.equal(await manager.mergeGate(key), "pending");
      if (source !== "pinned gate") assert.equal(gateOf(seeded).prKey, null);
    } finally { await manager.stop(); }

    if (source === "unadopted live session URL") {
      pollSessionPr(seeded, "closed");
      assert.equal(getInspectorPr(key), null);
    } else updateInspectorPr(key, { state: "closed", observedState: "CLOSED", observedAt: Date.now() }, Date.now());
    const restarted = new WorkflowManager(registry, store);
    try {
      restarted.start();
      await restarted.settleBackgroundWork();
      assert.equal(store.getRun(ids.run)?.status, "cancelled");
      assert.equal(await restarted.mergeGate(key), "none");
    } finally { await restarted.stop(); }
  });
}

test("startup protects an unadopted primary PR from its durable episode until discovery", async t => {
  const seeded = await seed({ enabled: false, adopted: false });
  await seeded.manager.stop();
  const { registry, ids, store, key } = seeded;
  pollSessionPr(seeded, "open");
  assert.equal(registry.recordedWorkEpisodeForSession(ids.session)?.prUrl, seeded.url);
  store.setRunState(ids.run, "blocked", "round_limit", workflowJson(gateOf(seeded)));
  // The restarted registry has no PR chip or successful poll yet.
  const restarted = new Registry();
  const manager = new WorkflowManager(restarted, store);
  t.after(() => manager.stop());
  assert.equal(restarted.getSession(ids.session), undefined);
  assert.equal(await manager.mergeGate(key), "pending");
  const session = { ...registry.getSession(ids.session)!, prUrl: null, prState: null };
  t.mock.method(restarted, "getSession", (id: string) => id === ids.session ? session : undefined);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 31 * 86_400_000 });
  restarted.applyDiscovery([]);
  manager.start();
  await manager.settleBackgroundWork();
  assert.equal(store.getRun(ids.run)?.status, "blocked");
});

test("a delayed poll reconciliation preserves the branch read time across an Inspector reopening", async t => {
  const seeded = await seed({ enabled: false, adopted: false });
  t.after(() => seeded.manager.stop());
  const { registry, ids, key, url, head } = seeded;
  const episode = registry.workEpisodeForSession(ids.session)!;
  const readAt = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: readAt });
  const { pollAndReconcilePrs } = await import("../src/server/pr.ts");
  await pollAndReconcilePrs(registry, async () => ({
    url, number: 43, state: "closed", checks: null, headSha: head, worktreeHeadSha: head,
    createdAt: episode.startedAt, mergedAt: null,
  }), async () => {
    t.mock.timers.setTime(readAt + 1);
    adoptInspectorPr(inspectorPr(key, url, ids.session, readAt));
    updateInspectorPr(key, { state: "open", observedState: "OPEN", observedAt: Date.now() }, Date.now());
    t.mock.timers.setTime(readAt + 2);
    return null;
  }, undefined, readAt, async () => head, () => ["https://github.com/other/repo/pull/999"]);
  assert.equal(Date.now(), readAt + 2);
  assert.equal(registry.prObservationFor(ids.session)?.observedAt, readAt);
  assert.deepEqual(registry.recordedWorkEpisodeForSession(ids.session)?.prObservation,
    { state: "closed", observedAt: readAt });
  assert.equal(await seeded.manager.mergeGate(key), "pending");
});

test("a rejected primary PR observation preserves the episode hold until a successful negative poll", async t => {
  const seeded = await seed({ enabled: false, adopted: false });
  t.after(() => seeded.manager.stop());
  const { registry, ids, key } = seeded;
  pollSessionPr(seeded, "open");
  const episode = registry.recordedWorkEpisodeForSession(ids.session)!;
  const session = registry.getSession(ids.session)!;
  registry.reconcilePrs(new Map([[ids.session, {
    url: "https://github.com/owner/repo/pull/999", number: 999, state: "open", checks: null,
    branch: session.gitBranch!, agentSessionId: session.agentSessionId, episodeId: episode.episodeId,
    createdAt: episode.startedAt, mergedAt: null, headSha: seeded.head, worktreeHeadSha: seeded.head,
  }]]), new Set());
  assert.equal(registry.getSession(ids.session)?.prUrl, null);
  assert.equal(await seeded.manager.mergeGate(key), "pending");
  registry.reconcilePrs(new Map(), new Set());
  assert.equal(await seeded.manager.mergeGate(key), "none");
});

for (const localState of ["open", "closed"] as const) {
  test(`startup reconciles a persisted primary PR poll reporting ${localState} against an older Inspector observation`, async t => {
    const seeded = await seed({ enabled: false, adopted: false });
    await seeded.manager.stop();
    const { store, ids, key, url } = seeded;
    const gate = gateOf(seeded);
    store.setRunState(ids.run, "blocked", "round_limit", workflowJson(gate));
    const now = Date.now() + 31 * 86_400_000;
    t.mock.timers.enable({ apis: ["Date"], now });
    adoptInspectorPr(inspectorPr(key, url, ids.session, gate.enteredAt + 1));
    const reopened = localState === "open";
    updateInspectorPr(key, { state: reopened ? "closed" : "open",
      observedState: reopened ? "CLOSED" : "OPEN", observedAt: now - 1 }, now);
    pollSessionPr(seeded, localState);
    const registry = new Registry();
    const session = { ...seeded.registry.getSession(ids.session)!, prUrl: null, prState: null };
    t.mock.method(registry, "getSession", (id: string) => id === ids.session ? session : undefined);
    registry.applyDiscovery([]);
    const restarted = new WorkflowManager(registry, store);
    t.after(() => restarted.stop());
    assert.equal(await restarted.mergeGate(key), reopened ? "pending" : "none");
    restarted.start();
    await restarted.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, reopened ? "blocked" : "cancelled");
  });
}

test("retention preserves a repository-scoped Shipping veto on its unadopted PR until closure", async t => {
  const repoRoot = "/other";
  const seeded = await seed({ adopted: false, enabled: false, scopedRepoRoot: repoRoot });
  await seeded.manager.stop();
  const { registry, ids, store } = seeded;
  const episode = registry.workEpisodeForSession(ids.session)!;
  const key = "owner/other#42";
  const observed = {
    episodeId: episode.episodeId, repoRoot, sessionId: ids.session, taskId: null,
    prUrl: "https://github.com/owner/other/pull/42", prHeadSha: seeded.head,
  };
  assert.equal(getInspectorPr(key), null);
  assert.equal(store.getBinding(ids.binding)?.repoRoot, repoRoot);
  assert.ok(recordWorkEpisodeRepoPr({ ...observed, prState: "open" }, Date.now()));
  store.setRunState(ids.run, "blocked", "round_limit", workflowJson(gateOf(seeded)));
  const day = 86_400_000;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 31 * day });
  const manager = new WorkflowManager(registry, store);
  try {
    assert.ok(store.staleBlockedRuns(Date.now() - 30 * day).some(row => row.id === ids.run));
    assert.equal(await manager.mergeGate(seeded.key), "none");
    assert.equal(await manager.mergeGate(key), "pending");
    manager.start();
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, "blocked");
    assert.equal(await manager.mergeGate(key), "pending");
  } finally { await manager.stop(); }
  assert.ok(recordWorkEpisodeRepoPr({ ...observed, prState: "closed" }, Date.now()));
  const restarted = new WorkflowManager(registry, store);
  try {
    restarted.start();
    await restarted.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, "cancelled");
    assert.equal(await restarted.mergeGate(key), "none");
  } finally { await restarted.stop(); }
});

async function seedCompetingEpisodePr(repo: string, prState: "open" | "closed") {
  const repoRoot = `/${repo}`;
  const currentKey = `owner/${repo}#43`;
  const currentUrl = `https://github.com/owner/${repo}/pull/43`;
  const seeded = await seed({
    enabled: false, adopted: false, scopedRepoRoot: repoRoot,
    beforeGate(registry, sessionId, now) {
      adoptInspectorPr({
        ...inspectorPr(`owner/${repo}#40`, `https://github.com/owner/${repo}/pull/40`, sessionId, now - 2),
        repoRoot, cwd: repoRoot,
      });
      assert.ok(recordWorkEpisodeRepoPr({
        episodeId: registry.workEpisodeForSession(sessionId)!.episodeId, repoRoot, sessionId,
        taskId: null, prUrl: currentUrl, prHeadSha: null, prState,
      }, now - 1));
    },
  });
  return { seeded, repoRoot, currentKey, currentUrl };
}

test("repository gate entry and unpinned rechecks follow the newer open episode PR until adoption", async () => {
  const { seeded, repoRoot, currentKey, currentUrl } = await seedCompetingEpisodePr("episode-gate", "open");
  const { manager, ids } = seeded;
  try {
    assert.equal(gateOf(seeded).prUrl, currentUrl);
    assert.equal(gateOf(seeded).prKey, null);
    assert.ok(manager.recheckInspector(ids.run, "before-current-adoption").ok);
    await manager.settleBackgroundWork();
    assert.equal(gateOf(seeded).prUrl, currentUrl);
    assert.equal(gateOf(seeded).waitReason, "unadopted_pr");
    assert.equal(gateOf(seeded).prKey, null);

    adoptInspectorPr({ ...inspectorPr(currentKey, currentUrl, ids.session, Date.now()), repoRoot, cwd: repoRoot });
    assert.ok(manager.recheckInspector(ids.run, "after-current-adoption").ok);
    await manager.settleBackgroundWork();
    assert.equal(gateOf(seeded).prKey, currentKey);
  } finally { await manager.stop(); }
});

for (const timing of ["before entry", "while waiting for adoption"] as const) {
  test(`an older open adoption stays out of the gate when the episode PR closes ${timing}`, async () => {
    const alreadyClosed = timing === "before entry";
    const repo = alreadyClosed ? "closed-at-entry" : "closed-at-recheck";
    const { seeded, repoRoot, currentKey, currentUrl } = await seedCompetingEpisodePr(repo, alreadyClosed ? "closed" : "open");
    const { manager, registry, ids } = seeded;
    try {
      assert.equal(getInspectorPr(currentKey), null);
      assert.equal(getInspectorPr(`owner/${repo}#40`)?.state, "open");
      assert.equal(gateOf(seeded).prKey, null);
      assert.equal(gateOf(seeded).prUrl, alreadyClosed ? null : currentUrl);
      if (!alreadyClosed) {
        assert.ok(recordWorkEpisodeRepoPr({
          episodeId: registry.workEpisodeForSession(ids.session)!.episodeId, repoRoot, sessionId: ids.session,
          taskId: null, prUrl: currentUrl, prHeadSha: null, prState: "closed",
        }, Date.now()));
      }
      assert.ok(manager.recheckInspector(ids.run, "closed-before-adoption").ok);
      await manager.settleBackgroundWork();
      assert.equal(gateOf(seeded).prKey, null);
      assert.equal(gateOf(seeded).prUrl, null);
      assert.equal(gateOf(seeded).waitReason, "missing_pr");
    } finally { await manager.stop(); }
  });
}

for (const disposition of ["closed", "missing", "open with a persisted merge timestamp"] as const) {
  test(`a pinned primary gate holds only its own open PR and expires when its adoption is ${disposition}`, async t => {
    const seeded = await seed({ enabled: false });
    await seeded.manager.stop();
    const { registry, ids, key, store } = seeded;
    const gate = gateOf(seeded);
    assert.equal(gate.prKey, key);
    assert.equal(store.getBinding(ids.binding)?.repoRoot, "");
    const activity = Date.now();
    store.setRunState(ids.run, "blocked", "round_limit", workflowJson(gate), activity);

    const otherUrl = "https://github.com/owner/repo/pull/44";
    const otherKey = "owner/repo#44";
    registry.applyHook({
      agent: "claude", event: "PostToolUse", sessionId: registry.getSession(ids.session)!.agentSessionId!,
      cwd: "/repo", transcriptPath: null, env: { tmuxPane: `%${serial}` }, prUrl: otherUrl, prCreated: true,
    });
    assert.equal(registry.getSession(ids.session)?.prUrl, otherUrl);
    assert.equal(registry.getSession(ids.session)?.prState, "open");
    const cutoff = activity + 30 * 86_400_000;
    t.mock.timers.enable({ apis: ["Date"], now: cutoff });
    const manager = new WorkflowManager(registry, store);
    try {
      assert.equal(await manager.mergeGate(key), "pending");
      assert.equal(await manager.mergeGate(otherKey), "none");
      manager.start();
      await manager.settleBackgroundWork();
      assert.equal(store.getRun(ids.run)?.status, "blocked");
      registry.reconcilePrs(new Map(), new Set());
      assert.equal(registry.getSession(ids.session)?.prUrl, null);
      assert.equal(await manager.mergeGate(key), "pending");
    } finally { await manager.stop(); }

    if (disposition === "closed") {
      updateInspectorPr(key, { state: "closed", observedState: "CLOSED", observedAt: cutoff }, cutoff);
    } else if (disposition === "missing") {
      db.prepare("DELETE FROM inspector_prs WHERE key = ?").run(key);
    } else {
      assert.equal(getInspectorPr(key)?.mergedAt, null);
      updateInspectorPr(key, { mergedAt: cutoff }, cutoff);
      const pin = getInspectorPr(key);
      assert.equal(pin?.state, "open");
      assert.notEqual(pin?.observedState, "MERGED");
      assert.equal(pin?.mergedAt, cutoff);
    }
    const restarted = new WorkflowManager(registry, store);
    try {
      assert.equal(await restarted.mergeGate(key), "none");
      assert.equal(await restarted.mergeGate(otherKey), "none");
      restarted.start();
      await restarted.settleBackgroundWork();
      assert.equal(store.getRun(ids.run)?.status, "cancelled");
      assert.equal(store.getRun(ids.run)?.completedAt, cutoff);
    } finally { await restarted.stop(); }
  });
}

test("a pinned repository gate holds only its pinned PR when the episode observes another open PR", async t => {
  const repoRoot = "/pinned-owner";
  const seeded = await seed({ enabled: false, scopedRepoRoot: repoRoot, inspectorRepoRoot: repoRoot });
  await seeded.manager.stop();
  const { registry, ids, key, store } = seeded;
  const gate = gateOf(seeded);
  assert.equal(gate.prKey, key);
  const activity = Date.now();
  store.setRunState(ids.run, "blocked", "round_limit", workflowJson(gate), activity);
  const otherKey = "owner/pinned-owner#44";
  const episodePr = {
    episodeId: registry.workEpisodeForSession(ids.session)!.episodeId, repoRoot, sessionId: ids.session,
    taskId: null, prHeadSha: seeded.head,
  };
  assert.equal(getInspectorPr(otherKey), null);
  const cutoff = activity + 30 * 86_400_000;
  t.mock.timers.enable({ apis: ["Date"], now: cutoff });
  const manager = new WorkflowManager(registry, store);
  try {
    assert.ok(recordWorkEpisodeRepoPr({
      ...episodePr, prUrl: "https://github.com/owner/pinned-owner/pull/44", prState: "open",
    }, activity + 2));
    assert.equal(await manager.mergeGate(key), "pending");
    assert.equal(await manager.mergeGate(otherKey), "none");
    manager.start();
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, "blocked");
  } finally { await manager.stop(); }

  updateInspectorPr(key, { state: "closed", observedState: "CLOSED", observedAt: cutoff }, cutoff);
  const restarted = new WorkflowManager(registry, store);
  try {
    assert.equal(await restarted.mergeGate(key), "none");
    assert.equal(await restarted.mergeGate(otherKey), "none");
    restarted.start();
    await restarted.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.completedAt, cutoff);
    assert.equal(store.getRun(ids.run)?.status, "cancelled");
  } finally { await restarted.stop(); }
});

test("a pinned repository gate reconciles episode observations of closure and reopening for its own PR", async () => {
  const repoRoot = "/same-pin";
  const seeded = await seed({ enabled: false, scopedRepoRoot: repoRoot, inspectorRepoRoot: repoRoot });
  const { manager, registry, ids, key, url } = seeded;
  try {
    assert.equal(gateOf(seeded).prKey, key);
    const pr = {
      episodeId: registry.workEpisodeForSession(ids.session)!.episodeId, repoRoot, sessionId: ids.session,
      taskId: null, prUrl: url, prHeadSha: seeded.head,
    };
    const at = Date.now();
    assert.ok(recordWorkEpisodeRepoPr({ ...pr, prState: "closed" }, at));
    assert.equal(await manager.mergeGate(key), "none");
    assert.ok(recordWorkEpisodeRepoPr({ ...pr, prState: "open" }, at + 1));
    assert.equal(await manager.mergeGate(key), "pending");
  } finally { await manager.stop(); }
});

test("a repository gate recheck keeps its observed open pin over an older competing adoption", async () => {
  const repoRoot = "/other";
  const seeded = await seed({ enabled: false, scopedRepoRoot: repoRoot, inspectorRepoRoot: repoRoot });
  const { manager, registry, ids, key, url, store } = seeded;
  try {
    const gate = gateOf(seeded);
    assert.equal(gate.prKey, key);
    const oldKey = "owner/repo#40";
    adoptInspectorPr({
      ...inspectorPr(oldKey, "https://github.com/owner/repo/pull/40", ids.session, gate.enteredAt + 1),
      repoRoot, cwd: repoRoot,
    });
    assert.ok(recordWorkEpisodeRepoPr({
      episodeId: registry.workEpisodeForSession(ids.session)!.episodeId, repoRoot, sessionId: ids.session,
      taskId: null, prUrl: url, prHeadSha: seeded.head, prState: "open",
    }, gate.enteredAt + 2));
    assert.equal(getInspectorPr(oldKey)?.state, "open");
    assert.equal(getInspectorPr(key)?.state, "open");
    assert.ok(manager.recheckInspector(ids.run, "recheck-pinned-pr").ok);
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_disabled");
    assert.equal(gateOf(seeded).prKey, key);

    adoptInspectorPr({
      ...inspectorPr("owner/repo#41", "https://github.com/owner/repo/pull/41", ids.session, gate.enteredAt + 3),
      repoRoot, cwd: repoRoot,
    });
    assert.ok(manager.recheckInspector(ids.run, "recheck-new-adoption").ok);
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_pr_switch_refused");
    assert.equal(gateOf(seeded).prKey, key);
  } finally { await manager.stop(); }
});

test("a Persona round-limit block before Inspector gives one PR the Shipping hold through the retention cutoff", async t => {
  const repoRoot = "/pre-gate-review";
  const seeded = await seed({ adopted: false, scopedRepoRoot: repoRoot, skipGateEntry: true, lastFullRepair: true });
  await seeded.manager.stop();
  const { registry, store, ids } = seeded;
  const now = Date.now();
  const review = store.getRun(ids.run)!;
  assert.equal(review.gateState, null);
  store.blockForRoundLimit(review, now);
  const oldKey = "owner/pre-gate-review#40";
  adoptInspectorPr({
    ...inspectorPr(oldKey, "https://github.com/owner/pre-gate-review/pull/40", ids.session, now - 1),
    repoRoot, cwd: repoRoot,
  });
  const currentKey = "owner/pre-gate-review#43";
  const laterKey = "owner/pre-gate-review#44";
  const current = {
    episodeId: registry.workEpisodeForSession(ids.session)!.episodeId, repoRoot, sessionId: ids.session,
    taskId: null, prUrl: "https://github.com/owner/pre-gate-review/pull/43", prHeadSha: seeded.head,
  };
  const cutoff = now + 30 * 86_400_000;
  t.mock.timers.enable({ apis: ["Date"], now: cutoff });
  const manager = new WorkflowManager(registry, store);
  try {
    assert.equal(await manager.mergeGate(oldKey), "spent");
    assert.ok(recordWorkEpisodeRepoPr({ ...current, prState: "open" }, now));
    assert.equal(await manager.mergeGate(currentKey), "spent");
    assert.equal(await manager.mergeGate(oldKey), "none");
    adoptInspectorPr({
      ...inspectorPr(laterKey, "https://github.com/owner/pre-gate-review/pull/44", ids.session, now + 1),
      repoRoot, cwd: repoRoot,
    });
    assert.equal(await manager.mergeGate(laterKey), "spent");
    assert.equal(await manager.mergeGate(currentKey), "none");
    assert.equal(await manager.mergeGate(oldKey), "none");
    manager.start();
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, "blocked");
  } finally { await manager.stop(); }
  assert.ok(recordWorkEpisodeRepoPr({ ...current, prState: "closed" }, cutoff));
  const restarted = new WorkflowManager(registry, store);
  try {
    assert.equal(getInspectorPr(oldKey)?.state, "open");
    assert.equal(await restarted.mergeGate(oldKey), "none");
    assert.equal(await restarted.mergeGate(currentKey), "none");
    assert.equal(await restarted.mergeGate(laterKey), "none");
    restarted.start();
    await restarted.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, "cancelled");
    assert.equal(store.getRun(ids.run)?.completedAt, cutoff);
  } finally { await restarted.stop(); }
});

test("a delayed Inspector event pins the same newest repository adoption selected by Shipping", async () => {
  const repoRoot = "/delayed-adoption";
  const seeded = await seed({ adopted: false, scopedRepoRoot: repoRoot });
  const { manager, registry, ids } = seeded;
  try {
    const gate = gateOf(seeded);
    assert.equal(gate.prKey, null);
    assert.equal(gate.prUrl, null);
    const older = inspectorPr("owner/delayed-adoption#40", "https://github.com/owner/delayed-adoption/pull/40", ids.session, gate.enteredAt + 1);
    const newer = inspectorPr("owner/delayed-adoption#43", "https://github.com/owner/delayed-adoption/pull/43", ids.session, gate.enteredAt + 2);
    for (const pr of [older, newer]) adoptInspectorPr({ ...pr, repoRoot, cwd: repoRoot });
    assert.equal(await manager.mergeGate(older.key), "none");
    assert.equal(await manager.mergeGate(newer.key), "pending");
    registry.inspectionUpdated(older.key, "older-head", "OPEN", gate.enteredAt + 3);
    await manager.settleBackgroundWork();
    assert.equal(gateOf(seeded).prKey, newer.key);
    assert.equal(gateOf(seeded).observedHeadSha, null);
    assert.equal(await manager.mergeGate(older.key), "none");
    assert.equal(await manager.mergeGate(newer.key), "pending");
  } finally { await manager.stop(); }
});

test("an unpinned repository gate and Shipping reject a pre-entry fallback and accept a later adoption", async () => {
  const repoRoot = "/unpinned-fallback";
  const seeded = await seed({ adopted: false, enabled: false, scopedRepoRoot: repoRoot });
  const { manager, ids } = seeded;
  try {
    const { enteredAt } = gateOf(seeded);
    const oldKey = "owner/unpinned-fallback#40";
    adoptInspectorPr({ ...inspectorPr(oldKey, "https://github.com/owner/unpinned-fallback/pull/40", ids.session, enteredAt - 1), repoRoot });
    assert.equal(await manager.mergeGate(oldKey), "none");
    assert.ok(manager.recheckInspector(ids.run, "older-fallback").ok);
    await manager.settleBackgroundWork();
    assert.equal(gateOf(seeded).waitReason, "missing_pr");
    assert.equal(gateOf(seeded).prUrl, null);

    const eligible = "owner/unpinned-fallback#43";
    adoptInspectorPr({ ...inspectorPr(eligible, "https://github.com/owner/unpinned-fallback/pull/43", ids.session, enteredAt + 1), repoRoot });
    const merged = "owner/unpinned-fallback#44";
    adoptInspectorPr({ ...inspectorPr(merged, "https://github.com/owner/unpinned-fallback/pull/44", ids.session, enteredAt + 2), repoRoot });
    updateInspectorPr(merged, { mergedAt: enteredAt + 3 }, enteredAt + 3);
    assert.equal(await manager.mergeGate(merged), "none");
    assert.equal(await manager.mergeGate(eligible), "pending");
    assert.ok(manager.recheckInspector(ids.run, "eligible-fallback").ok);
    await manager.settleBackgroundWork();
    assert.equal(gateOf(seeded).prKey, eligible);
  } finally { await manager.stop(); }
});

test("an adoption after gate entry cannot hold Shipping or prevent expiry after a newer episode PR closes", async t => {
  const repoRoot = "/other";
  const seeded = await seed({ adopted: false, enabled: false, scopedRepoRoot: repoRoot });
  await seeded.manager.stop();
  const { registry, store, ids } = seeded;
  const gate = gateOf(seeded);
  assert.equal(gate.prKey, null);
  const lastActivity = Date.now();
  store.setRunState(ids.run, "blocked", "round_limit", workflowJson(gate), lastActivity);

  const oldKey = "owner/other#40";
  adoptInspectorPr({
    ...inspectorPr(oldKey, "https://github.com/owner/other/pull/40", ids.session, gate.enteredAt + 1),
    repoRoot, cwd: repoRoot,
  });
  const episode = registry.workEpisodeForSession(ids.session)!;
  const current = {
    episodeId: episode.episodeId, repoRoot, sessionId: ids.session, taskId: null,
    prUrl: "https://github.com/owner/other/pull/43", prHeadSha: seeded.head, prState: "open",
  };
  assert.ok(recordWorkEpisodeRepoPr(current, gate.enteredAt + 2));
  assert.ok(recordWorkEpisodeRepoPr({
    ...current, repoRoot: "/sibling", prUrl: "https://github.com/owner/sibling/pull/12",
  }, Date.now()));
  const currentKey = "owner/other#43";
  assert.equal(getInspectorPr(currentKey), null);
  const cutoff = lastActivity + 30 * 86_400_000;
  t.mock.timers.enable({ apis: ["Date"], now: cutoff });
  const manager = new WorkflowManager(registry, store);
  try {
    assert.equal(await manager.mergeGate(currentKey), "pending");
    assert.equal(await manager.mergeGate(oldKey), "none");
    assert.equal(await manager.mergeGate("owner/sibling#12"), "none");
    manager.start();
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, "blocked");
    assert.equal(await manager.mergeGate(currentKey), "pending");
  } finally { await manager.stop(); }

  assert.ok(recordWorkEpisodeRepoPr({ ...current, prState: "closed" }, cutoff));
  const restarted = new WorkflowManager(registry, store);
  try {
    assert.equal(getInspectorPr(oldKey)?.state, "open");
    assert.equal(await restarted.mergeGate(oldKey), "none");
    assert.equal(await restarted.mergeGate(currentKey), "none");
    restarted.start();
    await restarted.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, "cancelled");
    assert.equal(store.getRun(ids.run)?.completedAt, cutoff);
    assert.equal(getInspectorPr(oldKey)?.state, "open");
  } finally { await restarted.stop(); }
});

test("an unpinned repository gate holds only the selected adoption when it is newer than the observed PR", async () => {
  const { seeded, repoRoot, currentKey } = await seedCompetingEpisodePr("later-gate-adoption", "open");
  const { manager, ids } = seeded;
  try {
    const latestKey = "owner/later-gate-adoption#44";
    adoptInspectorPr({
      ...inspectorPr(latestKey, "https://github.com/owner/later-gate-adoption/pull/44", ids.session, gateOf(seeded).enteredAt + 1),
      repoRoot, cwd: repoRoot,
    });
    assert.equal(gateOf(seeded).prKey, null);
    assert.equal(await manager.mergeGate(latestKey), "pending");
    assert.equal(await manager.mergeGate(currentKey), "none");
    assert.ok(manager.recheckInspector(ids.run, "select-later-adoption").ok);
    await manager.settleBackgroundWork();
    assert.equal(gateOf(seeded).prKey, latestKey);
  } finally { await manager.stop(); }
});

for (const source of ["primary session", "repository episode"] as const) {
  for (const [name, local, inspector, inspectorOffset, held, mergedAtOffset, episodeMerged] of [
    ["newer reopening", "open", "CLOSED", -1, true],
    ["persisted merge timestamp followed by a later open observation", "open", "CLOSED", -1, false, -2],
    ["confirmed merge followed by a later open observation", "open", "MERGED", -1, false],
    ["newer closure", "closed", "OPEN", -1, false],
    ["Inspector saw a later closure", "open", "CLOSED", 1, false],
    ["Inspector saw a later reopening", "closed", "OPEN", 1, true],
    ["simultaneous conflicting reads", "open", "CLOSED", 0, true],
    ["simultaneous closure and Inspector opening", "closed", "OPEN", 0, true],
    ["undated conflicting read", "open", "CLOSED", null, true],
    ...(source === "repository episode" ? [
      ["episode merge timestamp with Inspector still open", "open", "OPEN", 1, false, undefined, true],
    ] as const : []),
  ] as const) {
    test(`Shipping and retention reconcile conflicting PR observations: ${source}, ${name}`, async t => {
      const scoped = source === "repository episode";
      const root = scoped ? "/other" : "/repo";
      const seeded = await seed({ adopted: false, enabled: false, scopedRepoRoot: scoped ? root : undefined });
      await seeded.manager.stop();
      const { registry, store, ids, key, url } = seeded;
      const gate = gateOf(seeded);
      assert.equal(gate.prKey, null);
      store.setRunState(ids.run, "blocked", "round_limit", workflowJson(gate));
      const now = Date.now() + 31 * 86_400_000;
      t.mock.timers.enable({ apis: ["Date"], now });
      const episode = registry.workEpisodeForSession(ids.session)!;
      if (scoped) {
        const observation = {
          episodeId: episode.episodeId, repoRoot: root, sessionId: ids.session, taskId: null,
          prUrl: url, prHeadSha: seeded.head, prState: local,
        };
        if (episodeMerged) {
          assert.ok(recordWorkEpisodeRepoPr(observation, now - 2));
          assert.ok(markWorkEpisodeMerged(ids.session, episode.episodeId, url, now - 1));
        }
        assert.ok(recordWorkEpisodeRepoPr(observation, now));
        if (episodeMerged) {
          const persisted = workEpisodeRepoPr(episode.episodeId, root);
          assert.equal(persisted?.prState, "open");
          assert.equal(persisted?.mergedAt, now - 1);
        }
      } else {
        pollSessionPr(seeded, local);
      }
      adoptInspectorPr({ ...inspectorPr(key, url, ids.session, gate.enteredAt + 1), repoRoot: root });
      updateInspectorPr(key, {
        state: inspector === "OPEN" ? "open" : "closed", observedState: inspector,
        observedAt: inspectorOffset === null ? null : now + inspectorOffset,
        mergedAt: mergedAtOffset === undefined ? null : now + mergedAtOffset,
      }, now + 100); // A later ledger write does not refresh its PR observation.
      const manager = new WorkflowManager(registry, store);
      try {
        assert.equal(await manager.mergeGate(key), held ? "pending" : "none");
        manager.start();
        await manager.settleBackgroundWork();
        assert.equal(store.getRun(ids.run)?.status, held ? "blocked" : "cancelled");
      } finally { await manager.stop(); }
    });
  }
}

for (const source of ["primary", "repository"] as const) {
  for (const inspectorNewer of [false, true]) {
    test(`an unpinned ${source} gate recheck uses the newer ${inspectorNewer ? "Inspector reopening" : "observed closure"} for the same PR`, async () => {
      const scoped = source === "repository";
      const repoRoot = scoped ? "/other" : "/repo";
      const seeded = await seed({ adopted: false, enabled: false, scopedRepoRoot: scoped ? repoRoot : undefined });
      const { manager, registry, ids, key, url } = seeded;
      try {
        const gate = gateOf(seeded);
        assert.equal(gate.prKey, null);
        let observedAt = Date.now();
        if (scoped) {
          const episode = registry.workEpisodeForSession(ids.session)!;
          assert.ok(recordWorkEpisodeRepoPr({
            episodeId: episode.episodeId, repoRoot, sessionId: ids.session, taskId: null,
            prUrl: url, prHeadSha: seeded.head, prState: "closed",
          }, observedAt));
        } else {
          pollSessionPr(seeded, "closed");
          observedAt = registry.prObservationFor(ids.session)!.observedAt;
        }
        const inspectorAt = observedAt + (inspectorNewer ? 1 : -1);
        adoptInspectorPr({ ...inspectorPr(key, url, ids.session, gate.enteredAt), repoRoot });
        updateInspectorPr(key, { observedState: "OPEN", observedAt: inspectorAt }, observedAt + 10);
        seeded.store.setRunState(ids.run, "waiting_for_pr", "inspector_unadopted_pr",
          workflowJson({ ...gate, prUrl: url, waitReason: "unadopted_pr" }));
        assert.ok(manager.recheckInspector(ids.run, "conflicting-pr").ok);
        await waitFor(() => gateOf(seeded).waitReason !== "unadopted_pr", "gate recheck did not evaluate its hint");
        assert.equal(gateOf(seeded).prKey, inspectorNewer ? key : null);
        assert.equal(gateOf(seeded).waitReason, inspectorNewer ? "inspector_disabled" : "missing_pr");
      } finally { await manager.stop(); }
    });
  }
}

test("disabled Inspector blocks honestly and a post-entry observation is required", async () => {
  const disabled = await seed({ enabled: false });
  assert.equal(disabled.store.getRun(disabled.ids.run)?.status, "blocked");
  assert.equal((disabled.store.getRun(disabled.ids.run)?.gateState as { waitReason?: string })?.waitReason, "inspector_disabled");
  await disabled.manager.stop();

  const waiting = await seed();
  assert.equal(waiting.store.getRun(waiting.ids.run)?.status, "waiting_for_inspector");
  assert.equal(
    (waiting.store.getRun(waiting.ids.run)?.gateState as { lastObservedAt?: number | null })
      ?.lastObservedAt,
    null,
  );
  await waiting.manager.stop();
});

test("dirty work, head mismatch, pending review, and error/backoff never read as clean", async () => {
  const dirty = await seed({ dirty: true });
  signal(dirty, dirty.head);
  await waitFor(
    () => (dirty.store.getRun(dirty.ids.run)?.gateState as { waitReason?: string })?.waitReason === "working_tree_not_pushed",
    "dirty worktree did not block head pinning",
  );
  assert.equal(dirty.store.getRun(dirty.ids.run)?.status, "waiting_for_session");
  await dirty.manager.stop();

  const mismatch = await seed();
  signal(mismatch, "different-head");
  await waitFor(
    () => (mismatch.store.getRun(mismatch.ids.run)?.gateState as { waitReason?: string })?.waitReason === "head_mismatch",
    "mismatched head did not remain waiting",
  );
  assert.equal(mismatch.store.getRun(mismatch.ids.run)?.status, "waiting_for_session");
  await mismatch.manager.stop();

  const pending = await seed();
  updateInspectorPr(pending.key, { lastAttemptSha: pending.head }, Date.now());
  signal(pending, pending.head);
  await waitFor(
    () => (pending.store.getRun(pending.ids.run)?.gateState as { waitReason?: string })?.waitReason === "review_pending",
    "unreviewed current head did not remain pending",
  );
  signal(pending, "pushed-after-pin");
  await waitFor(
    () => pending.store.getRun(pending.ids.run)?.status === "waiting_for_session",
    "a changed pinned head did not require a fresh full submission",
  );
  await pending.manager.stop();

  const error = await seed();
  updateInspectorPr(error.key, {
    lastAttemptSha: error.head,
    lastError: "provider unavailable",
    failCount: 2,
    nextAttemptAt: Date.now() + 60_000,
  }, Date.now());
  signal(error, error.head);
  await waitFor(
    () => (error.store.getRun(error.ids.run)?.gateState as { waitReason?: string })?.waitReason === "review_backoff",
    "backed-off failure did not remain waiting",
  );
  assert.equal(error.store.runSummary(error.ids.run)?.wakeAt, getInspectorPr(error.key)?.nextAttemptAt);
  await error.manager.stop();
});

test("current-head findings prepare one frozen packet and zero findings complete", async () => {
  const findings = await seed();
  updateInspectorPr(findings.key, {
    headSha: findings.head,
    cleanReviewHeadSha: findings.head,
    lastAttemptSha: findings.head,
    reviewPosture: "live",
    round: 1,
    lastReviewedAt: Date.now(),
  }, Date.now());
  const row: InspectorComment = {
    id: `comment-${serial}`,
    prKey: findings.key,
    fingerprint: `finding-${serial}`,
    path: "src/file.ts",
    line: 10,
    title: "Fix the edge",
    body: "The edge loses the durable state.",
    severity: "major",
    round: 1,
    status: "open",
    replies: 0,
    answeredCommentId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  upsertInspectorComment(row);
  signal(findings, findings.head);
  await waitFor(
    () => findings.store.getRun(findings.ids.run)?.status === "waiting_for_session",
    "findings did not enter the published repair policy",
  );
  assert.equal(findings.store.listDeliveries(findings.ids.run).length, 1);
  assert.match(findings.store.listDeliveries(findings.ids.run)[0]!.payload, /Fix the edge/);
  await findings.manager.stop();

  const clean = await seed();
  updateInspectorPr(clean.key, {
    headSha: clean.head,
    cleanReviewHeadSha: clean.head,
    lastAttemptSha: clean.head,
    reviewPosture: "live",
    round: 1,
    lastReviewedAt: Date.now(),
  }, Date.now());
  signal(clean, clean.head);
  await waitFor(
    () => clean.store.getRun(clean.ids.run)?.status === "completed",
    "clean current head did not complete",
  );
  const state = clean.store.getRun(clean.ids.run)?.gateState as unknown as WorkflowInspectorGateState;
  assert.equal(state.targetHeadSha, clean.head);
  assert.equal(state.observedHeadSha, clean.head);
  assert.equal(state.waitReason, null);
  await clean.manager.stop();
});

test("a clean Inspector head waits for fresh Persona evaluation after a late decision", async () => {
  const seeded = await seed();
  try {
    assert.equal(seeded.store.getSubmission(seeded.ids.submission)?.status, "completed");
    const recorded = seeded.manager.recordOperatorDecision(seeded.ids.run, {
      requestId: "f2345678-1234-4234-8234-123456789abc", decision: "Evaluate the recovery exception before completing.",
    });
    assert.ok(recorded.ok);
    updateInspectorPr(seeded.key, {
      headSha: seeded.head, cleanReviewHeadSha: seeded.head, lastAttemptSha: seeded.head,
      reviewPosture: "live", round: 1, lastReviewedAt: Date.now(),
    }, Date.now());
    signal(seeded, seeded.head);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "operator_decision_refresh_required",
      "the clean Inspector head completed a stale review");
    assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_session");
    assert.ok(seeded.store.submissionRequiresOperatorDecisionRefresh(seeded.ids.run, seeded.ids.submission));
  } finally {
    await seeded.manager.stop();
  }
});

test("every unresolved Inspector ledger status blocks completion, including older findings", async () => {
  for (const status of ["drafted", "posting", "open", "resolved"] as const) {
    const seeded = await seed();
    try {
      updateInspectorPr(seeded.key, {
        headSha: seeded.head,
    cleanReviewHeadSha: seeded.head,
        lastAttemptSha: seeded.head,
        reviewPosture: "live",
        round: 2,
        lastReviewedAt: Date.now(),
      }, Date.now());
      for (const [index, findingStatus] of (["resolved", status] as const).entries()) {
        upsertInspectorComment({
          id: `all-findings-${serial}-${index}`,
          prKey: seeded.key,
          fingerprint: `all-findings-${serial}-${index}`,
          path: "src/file.ts",
          line: index + 1,
          title: `Finding ${index + 1}`,
          body: "A prior review's finding still needs resolution.",
          severity: "nit",
          round: 1,
          status: findingStatus,
          replies: 0,
          answeredCommentId: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
      signal(seeded, seeded.head);
      await waitFor(
        () => seeded.store.getRun(seeded.ids.run)?.status === (
          status === "resolved" ? "completed" : "waiting_for_session"
        ),
        `${status}: the gate did not account for every finding on the PR`,
      );
      const gate = seeded.store.getRun(seeded.ids.run)?.gateState as unknown as WorkflowInspectorGateState;
      assert.equal(gate.waitReason, status === "resolved" ? null : "findings");
      assert.equal(gate.findingFingerprints.length, status === "resolved" ? 0 : 1);
    } finally {
      await seeded.manager.stop();
    }
  }
});

test("sessionless Inspector-only findings still wait for a new head", async () => {
  const seeded = await seed({ policy: "inspector_only" });
  updateInspectorPr(seeded.key, {
    headSha: seeded.head,
    cleanReviewHeadSha: seeded.head,
    lastAttemptSha: seeded.head,
    reviewPosture: "live",
    round: 1,
    lastReviewedAt: Date.now(),
  }, Date.now());
  upsertInspectorComment({
    id: `sessionless-comment-${serial}`,
    prKey: seeded.key,
    fingerprint: `sessionless-finding-${serial}`,
    path: "src/file.ts",
    line: 10,
    title: "Wait for the repair head",
    body: "The bound session is no longer available.",
    severity: "major",
    round: 1,
    status: "open",
    replies: 0,
    answeredCommentId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  db.prepare(`UPDATE workflow_bindings SET session_id = NULL WHERE id = ?`).run(seeded.ids.binding);

  signal(seeded, seeded.head);
  await waitFor(
    () => seeded.store.getRun(seeded.ids.run)?.status === "waiting_for_new_head",
    "sessionless Inspector-only findings did not preserve the new-head policy",
  );
  const state = seeded.store.getRun(seeded.ids.run)?.gateState as unknown as WorkflowInspectorGateState;
  assert.equal(state.waitReason, "findings");
  assert.deepEqual(state.findingFingerprints, [`sessionless-finding-${serial}`]);
  assert.equal(seeded.store.listDeliveries(seeded.ids.run).length, 0);
  assert.equal(
    seeded.store.listEvents(seeded.ids.run).filter((event) => event.kind === "inspector_findings").length,
    1,
  );
  await seeded.manager.stop();
});

// Editable intent, phase 3: an intent the operator applies while a run waits for its Inspector-only
// repair head is new work for every judge. The head it was waiting for opens a full round, so the
// Personas that reviewed the old intent run again; with no adoption the bypass is unchanged.
for (const when of ["never", "before", "during"] as const) {
  const adopted = when !== "never";
  test(`a new head after Inspector-only findings opens ${adopted ? `a full round when an intent was applied ${when} the gate's Git read` : "an Inspector-only round"}`, async () => {
    const seeded = await seed({ policy: "inspector_only" });
    try {
      updateInspectorPr(seeded.key, {
        headSha: seeded.head, lastAttemptSha: seeded.head, reviewPosture: "live", round: 1, lastReviewedAt: Date.now(),
      }, Date.now());
      upsertInspectorComment({
        id: `adopted-wait-comment-${serial}-${when}`, prKey: seeded.key, fingerprint: `adopted-wait-${serial}-${when}`,
        path: "src/file.ts", line: 10, title: "Fix it", body: "Repair this.", severity: "major", round: 1,
        status: "open", replies: 0, answeredCommentId: null, createdAt: Date.now(), updatedAt: Date.now(),
      });
      db.prepare(`UPDATE workflow_bindings SET session_id = NULL WHERE id = ?`).run(seeded.ids.binding);
      signal(seeded, seeded.head);
      await waitFor(
        () => seeded.store.getRun(seeded.ids.run)?.status === "waiting_for_new_head",
        "the findings did not park on a new head",
      );
      const adopt = (): void => {
        const run = seeded.store.getRun(seeded.ids.run)!;
        assert.equal(run.intentState, "frozen");
        const adoption = seeded.store.adoptRunIntent(seeded.ids.run, {
          intent: { ...run.intent!, rawGoal: "The intent the operator applied", frozenAt: Date.now() },
          changeId: null, actor: "human", surface: "desktop",
        });
        assert.equal(adoption.ok, true);
      };
      if (when === "before") adopt();
      if (when === "during") {
        // The gate read the run before this await: the adoption lands while it reads Git.
        const gate = seeded.manager as unknown as { priorInspectorHeads(runId: string, root: string | null): Promise<Set<string>> };
        const read = gate.priorInspectorHeads.bind(seeded.manager);
        let applied = false;
        gate.priorInspectorHeads = async (runId, root) => {
          const heads = await read(runId, root);
          if (!applied) { applied = true; adopt(); }
          return heads;
        };
      }
      signal(seeded, `head-${serial}-adopted-${when}`);
      await waitFor(
        () => seeded.store.latestSubmission(seeded.ids.run)?.round === 2,
        "the new head did not open round 2",
      );
      const round2 = seeded.store.latestSubmission(seeded.ids.run)!;
      const abandoned = seeded.store.listEvents(seeded.ids.run)
        .filter((event) => event.kind === "inspector_only_abandoned_for_adopted_intent");
      if (adopted) {
        assert.notEqual(round2.mode, "inspector_only", "the applied intent was settled by Inspector alone");
        assert.equal(abandoned.length, 1);
        assert.equal(round2.triggerKey, `adoption:${seeded.ids.run}:1:restart-full`);
      } else {
        assert.equal(round2.mode, "inspector_only");
        assert.equal(abandoned.length, 0);
      }
    } finally {
      await seeded.manager.stop();
    }
  });
}

// The decision recorded beside `WORKFLOW_RUN_TERMINAL_STATUSES`, asserted rather than
// only written down. Making `blocked` terminal is the one-line change that would end the
// permanent veto by turning "the reviewer gave up" into "the reviewer approved it", and
// both halves of the codebase have to keep refusing it: the shared predicate the browser
// reads, and the SQL literal the Shipping veto actually runs.
test("a blocked run stays open on both sides of the wire, so its gate keeps vetoing", () => {
  assert.equal(
    WORKFLOW_RUN_TERMINAL_STATUSES.includes("blocked" as never),
    false,
    "blocked became terminal - a gate that gave up would now auto-merge",
  );
  assert.equal(workflowRunIsOpen("blocked"), true);
  const store = readFileSync(new URL("../src/server/workflows/store.ts", import.meta.url), "utf8");
  assert.doesNotMatch(
    store,
    /status NOT IN \('completed', 'cancelled', 'failed', 'blocked'\)/,
    "the store stopped counting a blocked run as active, which silently releases the veto",
  );
});

test("a live Inspector wait accepts an idempotent recheck request", async () => {
  const seeded = await seed({ policy: "inspector_only" });
  try {
    assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_inspector");
    const requestId = `recheck-live-${serial}`;
    const first = seeded.manager.recheckInspector(seeded.ids.run, requestId);
    assert.equal(first.ok, true);
    const replay = seeded.manager.recheckInspector(seeded.ids.run, requestId);
    assert.equal(replay.ok, true);
    assert.equal(replay.ok && replay.idempotent, true);
    assert.equal(
      seeded.store.listEvents(seeded.ids.run)
        .filter((event) => event.kind === "inspector_recheck_requested").length,
      1,
      "an idempotent recheck wrote more than one audit event",
    );
  } finally {
    await seeded.manager.stop();
  }
});

// A run that exhausts its repair budget vetoes its pull request FOREVER, and until this
// test existed nothing pinned any part of that story. The veto itself is correct and stays
// - a gate that gave up did not pass, and auto-merging it is the bypass the veto exists to
// stop - so what is pinned here is that the daemon says WHICH veto it is, that the remedy
// the dashboard used to advertise genuinely does not work, that no amount of pushing clears
// it, and that the grant does.
test("a spent repair budget vetoes under its own reason, survives new heads, and clears only on a grant", async () => {
  const seeded = await seed({ policy: "inspector_only" });
  // One round, so the second new head exhausts the budget through the real gate path
  // rather than a hand-written `blocked` row.
  db.prepare(`UPDATE workflow_runs SET max_repair_rounds = 1 WHERE id = ?`).run(seeded.ids.run);
  db.prepare(`UPDATE workflow_bindings SET session_id = NULL WHERE id = ?`).run(seeded.ids.binding);

  const findOn = (round: number, head: string): void => {
    updateInspectorPr(seeded.key, {
      headSha: head,
      lastAttemptSha: head,
      reviewPosture: "live",
      round,
      lastReviewedAt: Date.now(),
    }, Date.now());
    upsertInspectorComment({
      id: `round-limit-comment-${serial}-${round}`,
      prKey: seeded.key,
      fingerprint: `round-limit-finding-${serial}-${round}`,
      path: "src/file.ts",
      line: 10,
      title: "Still not fixed",
      body: "The repair did not land.",
      severity: "major",
      round,
      status: "open",
      replies: 0,
      answeredCommentId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  };
  const parkOnFindings = async (round: number, head: string, why: string): Promise<void> => {
    findOn(round, head);
    signal(seeded, head);
    await waitFor(
      () => seeded.store.getRun(seeded.ids.run)?.status === "waiting_for_new_head",
      why,
    );
  };

  // Round 1 fails, the operator pushes a fix, round 2 fails too. That second push is what
  // spends the budget: the gate re-tests it on the NEXT head, not on this one.
  await parkOnFindings(1, seeded.head, "the first findings did not park on a new head");
  const secondHead = `head-${serial}-two`;
  signal(seeded, secondHead);
  await waitFor(
    () => seeded.store.latestSubmission(seeded.ids.run)?.round === 2,
    "the new head did not open the second repair round",
  );
  assert.equal(
    await seeded.manager.mergeGate(seeded.key),
    "pending",
    "a run still inside its budget is not a run that gave up",
  );

  await parkOnFindings(2, secondHead, "the second findings did not park on a new head");
  const acceptedRecheckId = `recheck-before-spent-${serial}`;
  const acceptedRecheck = seeded.manager.recheckInspector(
    seeded.ids.run,
    acceptedRecheckId,
  );
  assert.equal(acceptedRecheck.ok, true);
  signal(seeded, `head-${serial}-three`);
  await waitFor(
    () => seeded.store.getRun(seeded.ids.run)?.currentPhase === "round_limit",
    "the exhausted budget did not block the run",
  );

  // 1. The veto stands, and now it names itself. `pending` here would be the daemon
  //    telling the operator to wait for a review that will never run again.
  assert.equal(await seeded.manager.mergeGate(seeded.key), "spent");
  const acceptedReplay = seeded.manager.recheckInspector(
    seeded.ids.run,
    acceptedRecheckId,
  );
  assert.equal(acceptedReplay.ok, true);
  assert.equal(acceptedReplay.ok && acceptedReplay.idempotent, true);
  const recheckEventsBeforeDeadRequest = seeded.store.listEvents(seeded.ids.run)
    .filter((event) => event.kind === "inspector_recheck_requested").length;
  assert.equal(
    recheckEventsBeforeDeadRequest,
    1,
    "replaying an accepted recheck after the run changed state wrote another audit event",
  );
  const deadRecheck = seeded.manager.recheckInspector(
    seeded.ids.run,
    `recheck-spent-${serial}`,
  );
  assert.equal(deadRecheck.ok, false);
  if (!deadRecheck.ok) assert.equal(deadRecheck.reason, "run_not_waiting");
  assert.equal(
    seeded.store.listEvents(seeded.ids.run)
      .filter((event) => event.kind === "inspector_recheck_requested").length,
    recheckEventsBeforeDeadRequest,
    "a spent recheck left an audit event even though the evaluator cannot advance it",
  );

  // 2. The remedy run detail used to advertise - "a larger repair budget is a change to
  //    the binding" - does not work, because every guard reads the RUN's snapshot and
  //    `updateBinding` never touched it. Pinned as a fact so nobody re-advertises it.
  seeded.store.updateBinding(seeded.ids.binding, { maxRepairRounds: 10 });
  assert.equal(
    seeded.store.getRun(seeded.ids.run)?.maxRepairRounds,
    1,
    "raising the binding budget silently rewrote the run's snapshot",
  );
  assert.equal(
    await seeded.manager.mergeGate(seeded.key),
    "spent",
    "raising the binding budget appeared to revive a run it cannot reach",
  );

  // 3. The operator cannot push their way out: the gate re-tests the budget on every new
  //    head, so more commits re-enter the same refusal.
  signal(seeded, `head-${serial}-four`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(seeded.store.getRun(seeded.ids.run)?.currentPhase, "round_limit");
  assert.equal(await seeded.manager.mergeGate(seeded.key), "spent");

  // 4. The grant is the way out, and it reaches the number the guards actually read.
  const granted = seeded.manager.grantRepairRounds(seeded.ids.run, { requestId: `grant-${serial}`, rounds: 2 });
  assert.equal(granted.ok, true);
  assert.equal(seeded.store.getRun(seeded.ids.run)?.maxRepairRounds, 3);
  assert.equal(
    await seeded.manager.mergeGate(seeded.key),
    "pending",
    "the grant did not lift the permanent veto",
  );
  assert.equal(
    seeded.store.listEvents(seeded.ids.run).filter((event) => event.kind === "repair_rounds_granted").length,
    1,
    "the grant left no audit trail",
  );

  /*
   * 5. And the run is actually GOING again, which the budget alone does not achieve here.
   *
   * Nothing polls a blocked run - `evaluateInspectorGate` returns early on one - so a grant
   * that moved only the number would leave this gate exactly as stopped as it was while
   * reporting `pending` to Shipping. That trade, a true "gave up" for a false "still
   * working", is worse than the dead end. So the grant restores the state its own gate
   * re-enters, and the proof is that the next head opens a round instead of being ignored.
   */
  assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_new_head");
  signal(seeded, `head-${serial}-five`);
  await waitFor(
    () => seeded.store.latestSubmission(seeded.ids.run)?.round === 3,
    "the granted gate ignored the next head, so the grant revived nothing",
  );

  /*
   * 6. And a replay of the same intent is that grant, not a second one.
   *
   * The run-action store retains its request id across a failed response, so a network error
   * on a grant that actually committed comes back with the same id. Answered as the refusal
   * below it, that would tell the operator their run could not be granted rounds it already
   * holds - and the budget would read one grant short of what the timeline says.
   */
  const replay = seeded.manager.grantRepairRounds(seeded.ids.run, {
    requestId: `grant-${serial}`,
    rounds: 2,
  });
  assert.equal(replay.ok, true, "a retried grant was refused as a new one");
  assert.equal(seeded.store.getRun(seeded.ids.run)?.maxRepairRounds, 3, "the replay granted twice");
  assert.equal(
    seeded.store.listEvents(seeded.ids.run).filter((event) => event.kind === "repair_rounds_granted").length,
    1,
    "the replay wrote a second grant into the run's history",
  );

  /*
   * 7. The granted path can adopt a clean exact current head, but only after the daemon's
   * ordinary evaluator sees the current Inspector ledger. Granting did not complete the run,
   * rewrite its historical gate observation, or create a browser-owned shortcut.
   */
  const currentHead = `head-${serial}-five`;
  const resolvedAt = Date.now();
  db.prepare(
    `UPDATE inspector_comments SET status = 'resolved', updated_at = ? WHERE pr_key = ?`,
  ).run(resolvedAt, seeded.key);
  updateInspectorPr(seeded.key, {
    state: "open",
    headSha: currentHead,
    cleanReviewHeadSha: currentHead,
    lastAttemptSha: currentHead,
    observedHeadSha: currentHead,
    observedState: "OPEN",
    observedAt: resolvedAt,
    reviewPosture: "live",
    round: 3,
    lastReviewedAt: resolvedAt,
    lastError: null,
    nextAttemptAt: null,
  }, resolvedAt);
  signal(seeded, currentHead, resolvedAt);
  await waitFor(
    () => seeded.store.getRun(seeded.ids.run)?.status === "completed",
    "the granted evaluator path did not adopt the clean exact Inspector head",
  );
  const adoptedSubmission = seeded.store.latestSubmission(seeded.ids.run);
  assert.equal(adoptedSubmission?.mode, "inspector_only");
  assert.equal(adoptedSubmission?.prHeadSha, currentHead);
  const adoptedContext = adoptedSubmission?.context as
    | { priorFindingFingerprints?: string[] }
    | undefined;
  assert.deepEqual(
    adoptedContext?.priorFindingFingerprints,
    [
      `round-limit-finding-${serial}-1`,
      `round-limit-finding-${serial}-2`,
    ],
    "the immutable Inspector-only submission lost its prior finding audit",
  );
  assert.equal(
    seeded.store.listEvents(seeded.ids.run).filter((event) => event.kind === "inspector_gate_clean").length,
    1,
  );
  assert.equal(
    await seeded.manager.mergeGate(seeded.key),
    "none",
    "the completed workflow still held a Shipping veto",
  );
  await seeded.manager.stop();
});

/*
 * The grant refuses a run that is not stuck, which is what keeps it from becoming a general
 * "raise the budget" control. The budget is a BINDING setting; this route exists only to
 * open the one dead end the binding cannot reach, so a run with rounds left is told no.
 */
test("a grant is refused for a run that has not spent its budget", async () => {
  const seeded = await seed({ policy: "inspector_only" });
  const refused = seeded.manager.grantRepairRounds(seeded.ids.run, {
    requestId: `grant-live-${serial}`,
    rounds: 2,
  });
  assert.equal(refused.ok, false);
  assert.equal(seeded.store.getRun(seeded.ids.run)?.maxRepairRounds, 3, "a live run took a grant");
  await seeded.manager.stop();
});

test("sessionless full-workflow findings remain visible and blocked", async () => {
  const seeded = await seed();
  updateInspectorPr(seeded.key, {
    headSha: seeded.head,
    cleanReviewHeadSha: seeded.head,
    lastAttemptSha: seeded.head,
    reviewPosture: "live",
    round: 1,
    lastReviewedAt: Date.now(),
  }, Date.now());
  upsertInspectorComment({
    id: `sessionless-full-comment-${serial}`,
    prKey: seeded.key,
    fingerprint: `sessionless-full-finding-${serial}`,
    path: "src/file.ts",
    line: 10,
    title: "Keep the finding visible",
    body: "The normal repair path has no bound session.",
    severity: "major",
    round: 1,
    status: "open",
    replies: 0,
    answeredCommentId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  db.prepare(`UPDATE workflow_bindings SET session_id = NULL WHERE id = ?`).run(seeded.ids.binding);

  signal(seeded, seeded.head);
  await waitFor(
    () => seeded.store.getRun(seeded.ids.run)?.status === "blocked",
    "sessionless full-workflow findings did not block visibly",
  );
  const state = seeded.store.getRun(seeded.ids.run)?.gateState as unknown as WorkflowInspectorGateState;
  assert.equal(state.waitReason, "findings");
  assert.deepEqual(state.findingFingerprints, [`sessionless-full-finding-${serial}`]);
  assert.equal(seeded.store.listDeliveries(seeded.ids.run).length, 0);
  assert.equal(
    seeded.store.listEvents(seeded.ids.run).filter((event) => event.kind === "inspector_findings").length,
    1,
  );
  await seeded.manager.stop();
});

test("atomic repair-packet failure leaves the manager's prior gate untouched", async () => {
  const seeded = await seed();
  updateInspectorPr(seeded.key, {
    headSha: seeded.head,
    cleanReviewHeadSha: seeded.head,
    lastAttemptSha: seeded.head,
    reviewPosture: "live",
    round: 1,
    lastReviewedAt: Date.now(),
  }, Date.now());
  upsertInspectorComment({
    id: `atomic-manager-comment-${serial}`,
    prKey: seeded.key,
    fingerprint: `atomic-manager-finding-${serial}`,
    path: "src/file.ts",
    line: 10,
    title: "Keep the prior gate",
    body: "Packet insertion failed.",
    severity: "major",
    round: 1,
    status: "open",
    replies: 0,
    answeredCommentId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  const collisionId = `atomic-manager-collision-${serial}`;
  seeded.store.prepareDelivery({
    id: collisionId,
    runId: seeded.ids.run,
    submissionId: seeded.ids.submission,
    kind: "persona_feedback",
    sessionId: seeded.ids.session,
    noteKey: `agent-${serial}`,
    payload: "existing packet",
    payloadSha256: `existing-manager-packet-${serial}`,
  }, seeded.now);

  const transition = seeded.store.transitionInspectorFindingsWithDelivery.bind(seeded.store);
  let attempted = false;
  let prior = seeded.store.getRun(seeded.ids.run)!;
  seeded.store.transitionInspectorFindingsWithDelivery = (input) => {
    attempted = true;
    prior = seeded.store.getRun(seeded.ids.run)!;
    return transition({
      ...input,
      delivery: { ...input.delivery, id: collisionId },
    });
  };

  signal(seeded, seeded.head);
  await waitFor(() => attempted, "the manager never attempted atomic finding delivery");
  await new Promise((resolve) => setImmediate(resolve));
  const after = seeded.store.getRun(seeded.ids.run)!;
  assert.equal(after.status, prior.status);
  assert.equal(after.currentPhase, prior.currentPhase);
  assert.deepEqual(after.gateState, prior.gateState);
  assert.equal(
    seeded.store.listEvents(seeded.ids.run).some((event) =>
      ["inspector_findings", "inspector_feedback_prepared", "inspector_adapter_error"].includes(event.kind)),
    false,
  );
  assert.equal(
    seeded.store.listDeliveries(seeded.ids.run).some((delivery) => delivery.kind === "inspector_feedback"),
    false,
  );
  await seeded.manager.stop();
});

test("finding state and its immutable repair packet survive insertion failure and restart", async () => {
  const seeded = await seed();
  await seeded.manager.stop();
  const before = seeded.store.getRun(seeded.ids.run)!;
  const state = before.gateState as unknown as WorkflowInspectorGateState;
  const nextState: WorkflowInspectorGateState = {
    ...state,
    targetHeadSha: seeded.head,
    failedHeadSha: seeded.head,
    waitReason: "findings",
    findingFingerprints: ["atomic-finding"],
  };
  seeded.store.prepareDelivery({
    id: "atomic-delivery-collision",
    runId: seeded.ids.run,
    submissionId: seeded.ids.submission,
    kind: "persona_feedback",
    sessionId: seeded.ids.session,
    noteKey: `agent-${serial}`,
    payload: "existing packet",
    payloadSha256: "existing-packet",
  }, seeded.now);

  assert.throws(() => seeded.store.transitionInspectorFindingsWithDelivery({
    runId: seeded.ids.run,
    expectedState: state,
    state: nextState,
    status: "waiting_for_session",
    findingEvent: { findingFingerprints: ["atomic-finding"] },
    delivery: {
      id: "atomic-delivery-collision",
      runId: seeded.ids.run,
      submissionId: seeded.ids.submission,
      kind: "inspector_feedback",
      sessionId: seeded.ids.session,
      noteKey: `agent-${serial}`,
      payload: "repair packet",
      payloadSha256: "repair-packet",
    },
    deliveryEvent: {
      deliveryId: "atomic-delivery-collision",
      payloadSha256: "repair-packet",
    },
    now: seeded.now + 1,
  }), /UNIQUE constraint failed/);
  assert.equal(seeded.store.getRun(seeded.ids.run)?.status, before.status);
  assert.deepEqual(seeded.store.getRun(seeded.ids.run)?.gateState, before.gateState);
  assert.equal(
    seeded.store.listEvents(seeded.ids.run).some((event) => event.kind === "inspector_findings"),
    false,
  );
  assert.equal(
    seeded.store.listDeliveries(seeded.ids.run).some((delivery) => delivery.kind === "inspector_feedback"),
    false,
  );

  const committed = seeded.store.transitionInspectorFindingsWithDelivery({
    runId: seeded.ids.run,
    expectedState: state,
    state: nextState,
    status: "waiting_for_session",
    findingEvent: { findingFingerprints: ["atomic-finding"] },
    delivery: {
      id: "atomic-inspector-delivery",
      runId: seeded.ids.run,
      submissionId: seeded.ids.submission,
      kind: "inspector_feedback",
      sessionId: seeded.ids.session,
      noteKey: `agent-${serial}`,
      payload: "repair packet",
      payloadSha256: "repair-packet",
    },
    deliveryEvent: {
      deliveryId: "atomic-inspector-delivery",
      payloadSha256: "repair-packet",
    },
    now: seeded.now + 2,
  });
  assert.ok(committed);
  assert.equal(committed.run.status, "waiting_for_session");
  assert.equal(committed.delivery.kind, "inspector_feedback");
  assert.deepEqual(committed.run.gateState, nextState);
  assert.deepEqual(
    seeded.store.listEvents(seeded.ids.run)
      .filter((event) => event.kind.startsWith("inspector_"))
      .slice(-2)
      .map((event) => event.kind),
    ["inspector_findings", "inspector_feedback_prepared"],
  );

  seeded.store.updateBinding(seeded.ids.binding, { deliveryMode: "live" }, seeded.now + 3);
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
  const injected: string[] = [];
  const recoveredManager = new WorkflowManager(seeded.registry, seeded.store, {
    inject: async (_session, payload) => {
      injected.push(payload);
      return { ok: true, pasted: true, submitVerified: true };
    },
    recordInjection: () => {},
  });
  recoveredManager.start();
  await waitFor(
    () => seeded.store.getDelivery(committed.delivery.id)?.state === "delivered",
    "prepared Inspector feedback did not resume after restart",
  );
  const recovered = seeded.store.getDelivery(committed.delivery.id);
  assert.equal(recovered?.payload, "repair packet");
  assert.equal(recovered?.payloadSha256, "repair-packet");
  assert.equal(
    injected.filter((payload) => payload === "repair packet").length,
    1,
    "the immutable Inspector repair packet was not recovered exactly once",
  );
  await recoveredManager.stop();
  setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
});

// The findings text changes between builds (posted markers, whole-finding truncation). A
// delivery is keyed on its payload hash, so a build that rendered a prepared packet again
// would mint a second delivery beside the frozen one, or type different bytes than the hash
// the run recorded. Neither restart recovery nor a fresh observation of the same head may
// render it: the stored bytes are what reach the pane.
for (const policy of ["restart_workflow", "inspector_only"] as const) {
  test(`a packet frozen by an older build is delivered as stored and never rendered again: ${policy}`, async () => {
    const seeded = await seed({ policy });
    await seeded.manager.stop();
    updateInspectorPr(seeded.key, {
      headSha: seeded.head,
      lastAttemptSha: seeded.head,
      reviewPosture: "live",
      round: 1,
      lastReviewedAt: Date.now(),
    }, Date.now());
    const row: InspectorComment = {
      id: `frozen-comment-${serial}`,
      prKey: seeded.key,
      fingerprint: `frozen-finding-${serial}`,
      path: "src/file.ts",
      line: 10,
      title: "Fix the edge",
      body: "The edge loses the durable state.",
      severity: "major",
      round: 1,
      status: "open",
      replies: 0,
      answeredCommentId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    upsertInspectorComment(row);
    const state = seeded.store.getRun(seeded.ids.run)!.gateState as unknown as WorkflowInspectorGateState;
    const findingsState: WorkflowInspectorGateState = {
      ...state,
      targetHeadSha: seeded.head,
      failedHeadSha: seeded.head,
      waitReason: "findings",
      findingFingerprints: [row.fingerprint],
    };
    // What the previous build typed: the same finding, without a posted marker.
    const frozen = [
      "GitHub Inspector reviewed the pinned pull request head and found changes that are required.",
      "",
      "## MAJOR - Fix the edge",
      "Location: src/file.ts:10",
      "The edge loses the durable state.",
      `Fingerprint: ${row.fingerprint}`,
    ].join("\n");
    const frozenSha = createHash("sha256").update(frozen).digest("hex");
    const current = renderInspectorFeedback({
      workflowName: `Workflow ${serial}`,
      workflowVersion: 1,
      runId: seeded.ids.run,
      submissionRound: 1,
      originalGoal: "Ship the reviewed change",
      prUrl: seeded.url,
      targetHeadSha: seeded.head,
      inspectorRound: 1,
      reviewPosture: "live",
      policy,
      findings: [row],
      workflowEvidence: false,
    });
    assert.notEqual(current.payloadSha256, frozenSha, "this build would render different bytes");
    const prepared = seeded.store.transitionInspectorFindingsWithDelivery({
      runId: seeded.ids.run,
      expectedState: state,
      state: findingsState,
      status: policy === "inspector_only" ? "waiting_for_new_head" : "waiting_for_session",
      findingEvent: { findingFingerprints: [row.fingerprint] },
      delivery: {
        id: `frozen-delivery-${serial}`,
        runId: seeded.ids.run,
        submissionId: seeded.ids.submission,
        kind: "inspector_feedback",
        sessionId: seeded.ids.session,
        noteKey: `agent-${serial}`,
        payload: frozen,
        payloadSha256: frozenSha,
      },
      deliveryEvent: { deliveryId: `frozen-delivery-${serial}`, payloadSha256: frozenSha },
      now: seeded.now + 1,
    });
    assert.ok(prepared);

    seeded.store.updateBinding(seeded.ids.binding, { deliveryMode: "live" }, seeded.now + 2);
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
    const injected: string[] = [];
    const recovered = new WorkflowManager(seeded.registry, seeded.store, {
      resolveCommit: async (_root, head) => head,
      inject: async (_session, payload) => {
        injected.push(payload);
        return { ok: true, pasted: true, submitVerified: true };
      },
      recordInjection: () => {},
      resumptionSettleMs: 0,
    });
    // Count gate evaluations of an observation as they FINISH. Under `restart_workflow` the
    // gate records nothing when it re-enters (the run is parked in `waiting_for_session`), so
    // there is no state to wait on; waiting for the evaluation itself is what makes the
    // delivery count below an assertion about this observation rather than about a timer.
    const gate = recovered as unknown as {
      evaluateInspectorGate(runId: string, event: unknown): Promise<void>;
    };
    const evaluate = gate.evaluateInspectorGate.bind(recovered);
    let observationsEvaluated = 0;
    gate.evaluateInspectorGate = async (runId, event) => {
      await evaluate(runId, event);
      if (event && runId === seeded.ids.run) observationsEvaluated += 1;
    };
    try {
      recovered.start();
      await waitFor(
        () => seeded.store.getDelivery(prepared.delivery.id)?.state === "delivered",
        "the frozen Inspector packet did not resume after restart",
      );
      // The same head observed again, findings still open: the gate re-enters and must
      // leave the prepared packet alone.
      const before = observationsEvaluated;
      const observedAt = Date.now();
      signal(seeded, seeded.head, observedAt);
      await waitFor(
        () => observationsEvaluated > before,
        "the gate never evaluated the fresh observation",
      );
      if (policy === "inspector_only") {
        const state = seeded.store.getRun(seeded.ids.run)?.gateState as unknown as WorkflowInspectorGateState;
        assert.ok((state.lastObservedAt ?? 0) >= observedAt, "the Inspector-only gate did not take the observation");
      }
      const packets = seeded.store.listDeliveries(seeded.ids.run)
        .filter((delivery) => delivery.kind === "inspector_feedback");
      assert.equal(packets.length, 1, "a second Inspector packet was prepared for the same submission");
      assert.equal(packets[0]!.payload, frozen);
      assert.equal(packets[0]!.payloadSha256, frozenSha);
      assert.deepEqual(injected, [frozen]);
    } finally {
      await recovered.stop();
      setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
    }
  });
}

test("restart recovery never sends a prepared packet from an older submission", async () => {
  const seeded = await seed({ policy: "inspector_only" });
  await seeded.manager.stop();
  const before = seeded.store.getRun(seeded.ids.run)!;
  const state = before.gateState as unknown as WorkflowInspectorGateState;
  const findingsState: WorkflowInspectorGateState = {
    ...state,
    targetHeadSha: seeded.head,
    failedHeadSha: seeded.head,
    observedHeadSha: seeded.head,
    waitReason: "findings",
    findingFingerprints: ["stale-finding"],
  };
  const prepared = seeded.store.transitionInspectorFindingsWithDelivery({
    runId: seeded.ids.run,
    expectedState: state,
    state: findingsState,
    status: "waiting_for_new_head",
    findingEvent: { findingFingerprints: ["stale-finding"] },
    delivery: {
      id: `stale-inspector-delivery-${serial}`,
      runId: seeded.ids.run,
      submissionId: seeded.ids.submission,
      kind: "inspector_feedback",
      sessionId: seeded.ids.session,
      noteKey: `agent-${serial}`,
      payload: "stale repair packet",
      payloadSha256: `stale-repair-packet-${serial}`,
    },
    deliveryEvent: {
      deliveryId: `stale-inspector-delivery-${serial}`,
      payloadSha256: `stale-repair-packet-${serial}`,
    },
    now: seeded.now + 1,
  });
  assert.ok(prepared);
  const newerHead = `newer-head-${serial}`;
  const currentState: WorkflowInspectorGateState = {
    ...findingsState,
    targetHeadSha: newerHead,
    observedHeadSha: newerHead,
    waitReason: "review_pending",
  };
  const newer = seeded.store.createInspectorOnlySubmission({
    id: `newer-inspector-submission-${serial}`,
    runId: seeded.ids.run,
    triggerKey: `inspector-head:${seeded.ids.run}:${newerHead}`,
    newHeadSha: newerHead,
    failedHeadSha: seeded.head,
    priorFindingFingerprints: findingsState.findingFingerprints,
    bypassReason: "Published Inspector-only findings policy",
    expectedState: findingsState,
    state: currentState,
    now: seeded.now + 2,
  });
  assert.ok(newer);

  seeded.store.updateBinding(seeded.ids.binding, { deliveryMode: "live" }, seeded.now + 3);
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
  const injected: string[] = [];
  const recoveredManager = new WorkflowManager(seeded.registry, seeded.store, {
    inject: async (_session, payload) => {
      injected.push(payload);
      return { ok: true, pasted: true, submitVerified: true };
    },
    recordInjection: () => {},
  });
  recoveredManager.start();
  await recoveredManager.stop();
  assert.equal(seeded.store.getDelivery(prepared.delivery.id)?.state, "prepared");
  assert.deepEqual(injected, []);
  setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
});

test("restart recovery skips packets after the current submission advances past its findings", async () => {
  const seeded = await seed();
  await seeded.manager.stop();
  const before = seeded.store.getRun(seeded.ids.run)!;
  const state = before.gateState as unknown as WorkflowInspectorGateState;
  const findingsState: WorkflowInspectorGateState = {
    ...state,
    targetHeadSha: seeded.head,
    failedHeadSha: seeded.head,
    observedHeadSha: seeded.head,
    waitReason: "findings",
    findingFingerprints: ["superseded-finding"],
  };
  const prepared = seeded.store.transitionInspectorFindingsWithDelivery({
    runId: seeded.ids.run,
    expectedState: state,
    state: findingsState,
    status: "waiting_for_session",
    findingEvent: { findingFingerprints: ["superseded-finding"] },
    delivery: {
      id: `superseded-inspector-delivery-${serial}`,
      runId: seeded.ids.run,
      submissionId: seeded.ids.submission,
      kind: "inspector_feedback",
      sessionId: seeded.ids.session,
      noteKey: `agent-${serial}`,
      payload: "superseded repair packet",
      payloadSha256: `superseded-repair-packet-${serial}`,
    },
    deliveryEvent: {
      deliveryId: `superseded-inspector-delivery-${serial}`,
      payloadSha256: `superseded-repair-packet-${serial}`,
    },
    now: seeded.now + 1,
  });
  assert.ok(prepared);
  const newerHead = `same-submission-head-${serial}`;
  const advancedState: WorkflowInspectorGateState = {
    ...findingsState,
    targetHeadSha: newerHead,
    observedHeadSha: newerHead,
    waitReason: "review_pending",
  };
  assert.ok(seeded.store.updateInspectorGate({
    runId: seeded.ids.run,
    expectedState: findingsState,
    state: advancedState,
    status: "waiting_for_inspector",
    phase: "inspector_review",
    now: seeded.now + 2,
  }));
  const handoff = seeded.store.prepareDelivery({
    id: `unrelated-handoff-${serial}`,
    runId: seeded.ids.run,
    submissionId: seeded.ids.submission,
    kind: "pr_handoff",
    sessionId: seeded.ids.session,
    noteKey: `agent-${serial}`,
    payload: "unrelated handoff",
    payloadSha256: `unrelated-handoff-packet-${serial}`,
  }, seeded.now + 2);

  seeded.store.updateBinding(seeded.ids.binding, { deliveryMode: "live" }, seeded.now + 3);
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
  const injected: string[] = [];
  const recoveredManager = new WorkflowManager(seeded.registry, seeded.store, {
    inject: async (_session, payload) => {
      injected.push(payload);
      return { ok: true, pasted: true, submitVerified: true };
    },
    recordInjection: () => {},
  });
  recoveredManager.start();
  await recoveredManager.stop();
  assert.equal(seeded.store.getDelivery(prepared.delivery.id)?.state, "prepared");
  assert.equal(seeded.store.getDelivery(handoff.delivery.id)?.state, "prepared");
  assert.deepEqual(injected, []);
  setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
});

test("Inspector completes with retained local artifacts but refuses missing or extra publication", async () => {
  const treeOid = "a".repeat(40);
  const path = "docs/reports/result/report.html";
  const sha256 = "b".repeat(64);
  for (const scenario of ["retained", "missing-receipt", "uncommitted-source", "extra-published", "unreadable-tree", "missing-root"] as const) {
    const seeded = await seed({
      dirty: true,
      ...(scenario === "missing-root" ? { bindingRepoRoot: null, inspectorRepoRoot: null } : {}),
      evidence: {
        contentTreeOid: "c".repeat(40),
        publication: {
          version: 1, treeOid, pathsTruncated: false,
          unpublishedPaths: scenario === "uncommitted-source" ? ["src/required.ts"] : [],
          localArtifacts: [{ path, sha256, bytes: 6 }],
        },
        artifacts: scenario === "missing-receipt" ? [] : [{
          id: "report", ordinal: 0, displayName: path, caption: "Local report",
          repositoryScope: "all", mimeType: "text/plain", bytes: 6, sha256,
          content: "report", availability: "retained", prunedAt: null, createdAt: Date.now(),
        }],
      },
      resolveCommitTree: async () => {
        assert.notEqual(scenario, "missing-root", "a missing root must be refused before tree resolution");
        if (scenario === "unreadable-tree") throw new Error("missing commit");
        return scenario === "extra-published" ? "d".repeat(40) : treeOid;
      },
    });
    try {
      updateInspectorPr(seeded.key, {
        headSha: seeded.head, cleanReviewHeadSha: seeded.head, lastAttemptSha: seeded.head,
        reviewPosture: "live", round: 1, lastReviewedAt: Date.now(),
      }, Date.now());
      signal(seeded, seeded.head);
      await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status ===
        (scenario === "retained" ? "completed" : scenario === "missing-root" ? "blocked" : "waiting_for_session"), scenario);
      if (scenario !== "retained") assert.equal(
        (seeded.store.getRun(seeded.ids.run)?.gateState as unknown as WorkflowInspectorGateState | undefined)?.waitReason,
        scenario === "missing-root" ? "head_mismatch" : "working_tree_not_pushed",
      );
    } finally {
      await seeded.manager.stop();
    }
  }
});

// ---- An open pull request is never blocked as closed on a signal that observed nothing ----
//
// Reported three times in one day: a run waiting on the session's repair push flipped to
// `blocked`/`inspector_pr_closed` while the pull request stayed open with an unchanged head.
// Every Inspector signal that reads nothing from GitHub - a failed or rate-limited poll, a
// settings save, an adoption - carries a null state, and the gate read `null !== "OPEN"` as
// closed. The block then offered only cancel and a full restart, and refused a recheck.

type Seeded = Awaited<ReturnType<typeof seed>>;

/** Wait until every gate evaluation the manager has scheduled has finished. */
async function settleGate(seeded: Seeded): Promise<void> {
  const tasks = (seeded.manager as unknown as { backgroundTasks: Set<Promise<void>> }).backgroundTasks;
  while (tasks.size > 0) await Promise.allSettled(tasks);
}

/** Drive an Inspector-only run to where the reports found it: waiting on a repair push. */
async function awaitRepairPush(seeded: Seeded): Promise<void> {
  const now = Date.now();
  updateInspectorPr(seeded.key, { headSha: seeded.head, lastAttemptSha: seeded.head,
    reviewPosture: "live", reviewComplete: true, round: 1 }, now);
  upsertInspectorComment({
    id: `repair-finding-${serial}`, prKey: seeded.key, fingerprint: `repair-${serial}`,
    path: "src/file.ts", line: 1, title: "Repair the edge", body: "The edge drops durable state.",
    severity: "major", round: 1, status: "open", replies: 0, answeredCommentId: null,
    createdAt: now, updatedAt: now,
  });
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "waiting_for_new_head",
    "the findings did not leave the run waiting on a repair push");
}

/** Put the run exactly where the earlier build stranded it. */
function strandAsClosed(seeded: Seeded): void {
  const run = seeded.store.getRun(seeded.ids.run)!;
  const gate = run.gateState as unknown as WorkflowInspectorGateState;
  const blocked = seeded.store.updateInspectorGate({
    runId: run.id,
    expectedState: gate,
    state: { ...gate, waitReason: "pr_closed" },
    status: "blocked",
    phase: "inspector_pr_closed",
    now: Date.now(),
  });
  assert.ok(blocked, "the fixture could not strand the run");
}

const phaseOf = (seeded: Seeded) => {
  const run = seeded.store.getRun(seeded.ids.run)!;
  return `${run.status}/${run.currentPhase}`;
};
const eventCount = (seeded: Seeded, kind: string) =>
  seeded.store.listEvents(seeded.ids.run).filter((event) => event.kind === kind).length;
const inspectorOnlyRounds = (seeded: Seeded) =>
  seeded.store.listSubmissions(seeded.ids.run).filter((item) => item.mode === "inspector_only").length;

test("a signal that observed nothing never blocks an open pull request as closed", async () => {
  const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
  try {
    await awaitRepairPush(seeded);
    // What the poller sends after a GitHub read that failed or was rate limited...
    seeded.registry.inspectionUpdated(seeded.key, null, null);
    await settleGate(seeded);
    assert.equal(phaseOf(seeded), "waiting_for_new_head/inspector_findings", "a failed read");
    // ...and the settings wake for this gate also carries no fresh observation.
    seeded.registry.inspectorConfigChanged();
    await settleGate(seeded);
    assert.equal(phaseOf(seeded), "waiting_for_new_head/inspector_findings", "a settings save");
    assert.equal(eventCount(seeded, "inspector_pr_closed"), 0);

    // The repair push the run was waiting for is still seen and still costs no full round.
    signal(seeded, "repair-head");
    await waitFor(() => inspectorOnlyRounds(seeded) === 1, "the repair push was not seen");

    // A read that DID say closed still blocks.
    seeded.registry.inspectionUpdated(seeded.key, "repair-head", "CLOSED");
    await waitFor(() => phaseOf(seeded) === "blocked/inspector_pr_closed",
      "a pull request GitHub reported closed did not block the gate");
  } finally {
    await seeded.manager.stop();
  }
});

test("after a restart, a repair wait stays a repair wait until GitHub is actually read", async () => {
  const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
  try {
    await awaitRepairPush(seeded);
    // Restart recovery clears the observation and deliberately keeps the repair wait.
    (seeded.manager as unknown as { resetRecoveredGateObservations(): void })
      .resetRecoveredGateObservations();
    assert.equal(phaseOf(seeded), "waiting_for_new_head/inspector_findings");
    // A failed first read used to demote the run to `waiting_for_inspector`, from which the
    // session's repair push was refused as a head mismatch instead of reviewed.
    seeded.registry.inspectionUpdated(seeded.key, null, null);
    await settleGate(seeded);
    assert.equal(phaseOf(seeded), "waiting_for_new_head/inspector_findings");

    signal(seeded, "repair-head");
    await waitFor(() => inspectorOnlyRounds(seeded) === 1, "the repair push was not seen after restart");
    assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_inspector");
  } finally {
    await seeded.manager.stop();
  }
});

/** Script what GitHub answers for the pull request read. `null` scripts an outage. */
function scriptGitHub(state: "OPEN" | "CLOSED" | "MERGED" | null, headRefOid = "head"): void {
  if (state === null) {
    rmSync(ghSnapshot, { force: true });
    return;
  }
  writeFileSync(ghSnapshot, JSON.stringify({ data: { repository: { pullRequest: {
    state, headRefOid, headRefName: "feature", isDraft: false, title: "Gate fixture",
    reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
  } } } }));
}

/** The ledger row as the sweep leaves it once it read the pull request closed. */
function retireAsClosed(seeded: Seeded): void {
  updateInspectorPr(seeded.key, {
    state: "closed", observedState: "CLOSED", observedHeadSha: seeded.head, observedAt: Date.now(),
  }, Date.now());
}

function recheck(seeded: Seeded, requestId: string): void {
  const result = seeded.manager.recheckInspector(seeded.ids.run, `${requestId}-${serial}`);
  assert.equal(result.ok, true, result.ok ? "" : result.message);
}

// The sweep stops reading a row the moment it reads it closed, so a recheck that consulted only
// the stored row could never lift a block whose row was retired - whatever GitHub says now.
test("a recheck reads GitHub again, so a block on a retired row lifts once the pull request is open", async () => {
  scriptGitHub(null);
  const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
  try {
    await awaitRepairPush(seeded);
    strandAsClosed(seeded);
    retireAsClosed(seeded);
    const recovery = seeded.store.runSummary(seeded.ids.run)?.recovery;
    assert.ok(recovery?.operations.includes("recheck-inspector"), "recheck was not offered");
    assert.equal(recovery?.primary, "recheck-inspector");

    // GitHub unreachable: the block stays, and the run says why.
    recheck(seeded, "outage");
    await settleGate(seeded);
    assert.equal(phaseOf(seeded), "blocked/inspector_pr_closed");
    assert.equal(eventCount(seeded, "inspector_pr_reobserve_failed"), 1);

    // GitHub says closed: still blocked, the row stays retired, and a stray signal claiming
    // OPEN cannot reopen a row GitHub's own answer retired.
    scriptGitHub("CLOSED", seeded.head);
    recheck(seeded, "closed");
    await settleGate(seeded);
    signal(seeded, seeded.head);
    seeded.registry.inspectionUpdated(seeded.key, null, null);
    await settleGate(seeded);
    assert.equal(phaseOf(seeded), "blocked/inspector_pr_closed");
    assert.equal(getInspectorPr(seeded.key)?.state, "closed");
    assert.equal(eventCount(seeded, "inspector_pr_seen_open"), 0);

    // GitHub says open: the row is the sweep's again, and the repair wait the block
    // interrupted comes back without a restart.
    scriptGitHub("OPEN", seeded.head);
    recheck(seeded, "open");
    await waitFor(() => phaseOf(seeded) === "waiting_for_new_head/inspector_findings",
      "an open pull request on GitHub did not lift the closed block");
    const row = getInspectorPr(seeded.key);
    assert.equal(row?.state, "open");
    assert.equal(row?.observedState, "OPEN");
    assert.equal(
      (seeded.store.getRun(seeded.ids.run)!.gateState as unknown as WorkflowInspectorGateState).waitReason,
      "findings",
    );
    assert.equal(eventCount(seeded, "inspector_pr_seen_open"), 1);

    // And the repair push it was waiting for goes through as an Inspector-only round.
    signal(seeded, "repair-head");
    await waitFor(() => inspectorOnlyRounds(seeded) === 1, "the repair push was not seen after recovery");
  } finally {
    scriptGitHub(null);
    await seeded.manager.stop();
  }
});

test("with GitHub unreachable, a recheck still lifts a block whose row last read the pull request open", async () => {
  scriptGitHub(null);
  const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
  try {
    await awaitRepairPush(seeded);
    strandAsClosed(seeded);
    // Nothing that observed nothing lifts it, and a recheck with no recorded read changes nothing.
    seeded.registry.inspectionUpdated(seeded.key, null, null);
    recheck(seeded, "unread");
    await settleGate(seeded);
    assert.equal(phaseOf(seeded), "blocked/inspector_pr_closed");

    // The sweep's last read said OPEN - the false close this issue reported. The stored read
    // is enough, even while GitHub cannot be reached for a fresh one.
    updateInspectorPr(seeded.key, {
      observedState: "OPEN", observedHeadSha: seeded.head, observedAt: Date.now(),
    }, Date.now());
    recheck(seeded, "ledger-open");
    await waitFor(() => phaseOf(seeded) === "waiting_for_new_head/inspector_findings",
      "an open ledger read did not lift the closed block");
    await settleGate(seeded);
    assert.equal(eventCount(seeded, "inspector_pr_reobserve_failed"), 2);
  } finally {
    await seeded.manager.stop();
  }
});

test("the poller's next open read lifts a stranded block without anyone pressing recheck", async () => {
  const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
  try {
    await awaitRepairPush(seeded);
    strandAsClosed(seeded);
    updateInspectorPr(seeded.key, {
      observedState: "OPEN", observedHeadSha: seeded.head, observedAt: Date.now(),
    }, Date.now());
    signal(seeded, seeded.head);
    await waitFor(() => phaseOf(seeded) === "waiting_for_new_head/inspector_findings",
      "the poller's open read did not lift the closed block");
  } finally {
    await seeded.manager.stop();
  }
});

// The reported correlation: the bound sessions had been frozen by the operator about thirty
// minutes before their runs flipped, and Mission Control had restarted around the pause. A
// freeze and a restart each wake the gate without reading GitHub, and so does a poll that fails
// afterwards - none of them is evidence the pull request closed.
test("a frozen bound session, across a Mission Control restart, never gets its open pull request reported closed", async () => {
  const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
  const frozen = (at: number) => ({
    reason: "operator" as const, phase: "frozen" as const, mode: "now" as const,
    since: at, frozenAt: at, interrupted: null, stopped: true,
  });
  try {
    await awaitRepairPush(seeded);
    // The operator freezes the bound session: its upsert re-evaluates the gate.
    assert.equal(seeded.registry.setSessionPause(seeded.ids.session, frozen(Date.now())), true);
    await settleGate(seeded);
    assert.equal(phaseOf(seeded), "waiting_for_new_head/inspector_findings", "the freeze");

    // Mission Control restarts with the session still frozen: a fresh manager over the same
    // store runs restart recovery, and the pause is adopted again.
    await seeded.manager.stop();
    seeded.manager = new WorkflowManager(seeded.registry, seeded.store, {
      resolveCommit: async (_root, head) => head,
      reobservePullRequest: (prKey) => reobserveInspectorPr(seeded.registry, prKey),
      inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
      recordInjection: () => {},
      requireSkill: (session, id) => ({ ok: true, command: skillCommand(session.agent, id)! }),
      readEvidenceProbe: async () => ({
        headSha: seeded.head, workingTreeStatus: [], diffFingerprint: `diff-${seeded.head}`,
      }),
      resumptionSettleMs: 0,
    });
    seeded.manager.start();
    assert.equal(seeded.registry.setSessionPause(seeded.ids.session, frozen(Date.now())), true);
    await settleGate(seeded);
    assert.equal(phaseOf(seeded), "waiting_for_new_head/inspector_findings", "the restart");

    // The first poll after the restart reads the open pull request at its unchanged head...
    signal(seeded, seeded.head);
    await settleGate(seeded);
    assert.equal(phaseOf(seeded), "waiting_for_new_head/inspector_findings", "an open read");
    // ...and a later poll fails, while the session is still frozen.
    seeded.registry.inspectionUpdated(seeded.key, null, null);
    seeded.registry.inspectorConfigChanged();
    await settleGate(seeded);
    assert.equal(phaseOf(seeded), "waiting_for_new_head/inspector_findings", "a failed read");
    assert.equal(eventCount(seeded, "inspector_pr_closed"), 0);

    // Unfrozen, the session's repair push is still seen as an Inspector-only round.
    assert.equal(seeded.registry.setSessionPause(seeded.ids.session, null), true);
    signal(seeded, "repair-head");
    await waitFor(() => inspectorOnlyRounds(seeded) === 1, "the repair push was not seen after the freeze");
  } finally {
    await seeded.manager.stop();
  }
});

// The closed predicate takes both of GitHub's finished states as evidence. A merged pull request
// is as gone as a closed one, and a predicate that knew only CLOSED would leave a merged run
// waiting for a push that can never land.
test("a read that says CLOSED or MERGED still blocks the gate as closed", async () => {
  for (const state of ["CLOSED", "MERGED"] as const) {
    const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
    try {
      await awaitRepairPush(seeded);
      seeded.registry.inspectionUpdated(seeded.key, seeded.head, state);
      await waitFor(() => phaseOf(seeded) === "blocked/inspector_pr_closed",
        `a ${state} read did not block the gate`);
      assert.equal(eventCount(seeded, "inspector_pr_closed"), 1, state);
      assert.equal(
        (seeded.store.getRun(seeded.ids.run)!.gateState as unknown as WorkflowInspectorGateState).waitReason,
        "pr_closed",
        state,
      );
    } finally {
      await seeded.manager.stop();
    }
  }
});

// A re-read that throws rather than answering - a broken `gh` spawn, a ledger write that fails -
// takes its own path through the recheck. It must end where a failed answer ends: blocked, with
// the reason on the run, and never as an unhandled rejection that leaves no trace.
test("a GitHub re-read that rejects leaves the closed block in place and records why", async () => {
  const seeded = await seed({
    policy: "inspector_only",
    deliveryMode: "live",
    reobservePullRequest: async () => {
      throw new Error("gh could not be started");
    },
  });
  try {
    await awaitRepairPush(seeded);
    strandAsClosed(seeded);
    retireAsClosed(seeded);
    recheck(seeded, "rejected");
    await settleGate(seeded);
    assert.equal(phaseOf(seeded), "blocked/inspector_pr_closed");
    const failures = seeded.store.listEvents(seeded.ids.run)
      .filter((event) => event.kind === "inspector_pr_reobserve_failed");
    assert.equal(failures.length, 1);
    assert.deepEqual(failures[0]!.payload, { prKey: seeded.key, error: "gh could not be started" });
    assert.equal(eventCount(seeded, "inspector_pr_seen_open"), 0);
  } finally {
    await seeded.manager.stop();
  }
});

// Recovery rebuilds the wait the block overwrote, and the repair-push wait is only one of them.
// A run blocked while its head was still waiting for Inspector's review has no failed head, and
// must come back to that review - not to waiting for a push nobody owes it.
test("a recovered closed block that was not waiting on a repair push resumes the Inspector wait", async () => {
  scriptGitHub(null);
  const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
  try {
    // Pinned and under review: no findings yet, so no failed head.
    signal(seeded, seeded.head);
    await waitFor(() => phaseOf(seeded) === "waiting_for_inspector/inspector_review",
      "the head was not pinned for review");
    const pinned = seeded.store.getRun(seeded.ids.run)!.gateState as unknown as WorkflowInspectorGateState;
    assert.equal(pinned.failedHeadSha, null);
    assert.equal(pinned.targetHeadSha, seeded.head);

    strandAsClosed(seeded);
    retireAsClosed(seeded);
    scriptGitHub("OPEN", seeded.head);
    recheck(seeded, "review-wait");
    await waitFor(() => phaseOf(seeded) === "waiting_for_inspector/inspector_review",
      "the review wait was not restored");
    await settleGate(seeded);

    const reopened = seeded.store.listEvents(seeded.ids.run)
      .filter((event) => event.kind === "inspector_pr_seen_open");
    assert.equal(reopened.length, 1);
    assert.deepEqual(reopened[0]!.payload, { prKey: seeded.key, status: "waiting_for_inspector" });
    const gate = seeded.store.getRun(seeded.ids.run)!.gateState as unknown as WorkflowInspectorGateState;
    assert.equal(gate.failedHeadSha, null);
    assert.equal(gate.targetHeadSha, seeded.head);
    assert.equal(gate.waitReason, "review_pending");
    assert.equal(phaseOf(seeded), "waiting_for_inspector/inspector_review");
  } finally {
    scriptGitHub(null);
    await seeded.manager.stop();
  }
});

async function blockUnsentFeedback(seeded: Seeded) {
  await settleGate(seeded);
  const session = seeded.registry.getSession(seeded.ids.session)!;
  session.state = "exited";
  const now = Date.now();
  updateInspectorPr(seeded.key, { headSha: seeded.head, reviewPosture: "live",
    reviewComplete: true, round: 1 }, now);
  signal(seeded, seeded.head);
  // Seed the finding before the scheduled evaluation executes.
  upsertInspectorComment({
    id: `unavailable-${serial}`, prKey: seeded.key, fingerprint: `unavailable-${serial}`,
    path: "src/file.ts", line: 1, title: "Repair", body: "Repair the edge",
    severity: "major", round: 1, status: "open", replies: 0, answeredCommentId: null,
    createdAt: now, updatedAt: now,
  });
  await settleGate(seeded);
  assert.equal(phaseOf(seeded), "blocked/delivery_blocked");
  const packet = seeded.store.listDeliveries(seeded.ids.run)[0]!;
  assert.equal(packet.state, "prepared");
  assert.equal(packet.deliveredAt, null);
  assert.deepEqual(seeded.injected, []);
  return { packet, session };
}

for (const policy of ["inspector_only", "restart_workflow"] as const) {
  for (const current of ["unchanged", "clean", "pending"] as const) {
    test(`session return refreshes unsent Inspector feedback: ${policy}, ${current}`, async () => {
      let captureHead = "before-session-return";
      let reads = 0;
      const seeded = await seed({ policy, deliveryMode: "live", head: captureHead,
        captureHead: () => captureHead,
        reobservePullRequest: async (prKey) => {
          reads += 1;
          return reobserveInspectorPr(seeded.registry, prKey);
        },
      });
      try {
        const { packet, session } = await blockUnsentFeedback(seeded);
        captureHead = current === "unchanged" ? seeded.head : "after-session-return";
        if (current === "clean") {
          db.prepare("UPDATE inspector_comments SET status = 'resolved' WHERE pr_key = ?").run(seeded.key);
        }
        updateInspectorPr(seeded.key, {
          observedHeadSha: seeded.head, observedState: "OPEN", observedAt: seeded.now - 1,
          headSha: current === "clean" ? captureHead : seeded.head,
          cleanReviewHeadSha: current === "clean" ? captureHead : null,
        }, Date.now());
        scriptGitHub("OPEN", captureHead);
        session.state = "idle";
        seeded.registry.setSessionPause(session.id, null);
        await settleGate(seeded);
        assert.equal(reads, 1, "session return must request a fresh observation without a manual recheck");
        assert.equal(eventCount(seeded, "inspector_recheck_requested"), 0);
        assert.ok(getInspectorPr(seeded.key)!.observedAt! >= seeded.now);
        const recovered = seeded.store.getDelivery(packet.id)!;
        if (current === "unchanged") {
          assert.equal(recovered.state, "delivered");
          assert.deepEqual(seeded.injected, [packet.payload]);
        } else {
          assert.equal(recovered.state, "cancelled");
          assert.equal(recovered.deliveredAt, null);
          assert.deepEqual(seeded.injected, []);
          const latest = seeded.store.latestSubmission(seeded.ids.run)!;
          if (policy === "restart_workflow") {
            assert.equal(latest.mode, "full_workflow");
            assert.equal((latest.context as unknown as WorkflowContextSnapshot).evidence.headSha, captureHead);
            assert.equal(inspectorOnlyRounds(seeded), 0);
            assert.notEqual(seeded.store.getRun(seeded.ids.run)!.status, "completed");
          } else {
            assert.equal(latest.prHeadSha, captureHead);
            assert.equal(phaseOf(seeded), current === "clean"
              ? "completed/complete" : "waiting_for_inspector/inspector_review");
          }
        }
      } finally {
        scriptGitHub(null);
        await seeded.manager.stop();
      }
    });
  }
}

for (const answer of [null, "CLOSED", "MERGED"] as const) {
  test(`session return refreshes unsent Inspector feedback safely on ${answer ?? "outage"}`, async () => {
    const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
    try {
      const { packet, session } = await blockUnsentFeedback(seeded);
      updateInspectorPr(seeded.key, {
        observedHeadSha: seeded.head, observedState: "OPEN", observedAt: seeded.now - 1,
      }, Date.now());
      scriptGitHub(answer, seeded.head);
      session.state = "idle";
      seeded.registry.setSessionPause(session.id, null);
      await settleGate(seeded);
      assert.equal(phaseOf(seeded), "blocked/delivery_blocked");
      assert.equal(seeded.store.getDelivery(packet.id)!.state, "prepared");
      assert.equal(seeded.store.getDelivery(packet.id)!.deliveredAt, null);
      assert.deepEqual(seeded.injected, []);
      if (answer === null) assert.equal(eventCount(seeded, "inspector_pr_reobserve_failed"), 1);
      else assert.equal(getInspectorPr(seeded.key)!.observedState, answer);
    } finally {
      scriptGitHub(null);
      await seeded.manager.stop();
    }
  });
}

test("session return refreshes unsent Inspector feedback once and holds queued signals while reading", async () => {
  let release!: () => void;
  const reading = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  const seeded = await seed({ policy: "inspector_only", deliveryMode: "live",
    reobservePullRequest: async (prKey) => {
      reads += 1;
      if (reads === 1) await reading;
      return reobserveInspectorPr(seeded.registry, prKey);
    },
  });
  try {
    const { packet, session } = await blockUnsentFeedback(seeded);
    db.prepare("UPDATE inspector_comments SET status = 'resolved' WHERE pr_key = ?").run(seeded.key);
    updateInspectorPr(seeded.key, {
      observedHeadSha: seeded.head, observedState: "OPEN", observedAt: Date.now(),
      headSha: "fresh-return-head", cleanReviewHeadSha: "fresh-return-head",
    }, Date.now());
    scriptGitHub("OPEN", "fresh-return-head");
    // Even a previously fresh queued signal must not send A while the return reads B.
    signal(seeded, seeded.head);
    session.state = "idle";
    for (let i = 0; i < 3; i += 1) seeded.registry.setSessionPause(session.id, null);
    await waitFor(() => reads === 1, "session return did not begin its observation");
    assert.equal(seeded.store.getDelivery(packet.id)!.state, "prepared");
    assert.deepEqual(seeded.injected, []);
    seeded.registry.setSessionPause(session.id, {
      phase: "frozen", reason: "operator", since: Date.now(), frozenAt: Date.now(),
      interrupted: null, stopped: true,
    });
    release();
    await settleGate(seeded);
    assert.equal(reads, 1, "concurrent session updates must share one refresh");
    assert.equal(phaseOf(seeded), "blocked/delivery_blocked", "a pause during the read must be respected");
    assert.deepEqual(seeded.injected, []);
    seeded.registry.setSessionPause(session.id, null);
    await settleGate(seeded);
    assert.equal(reads, 2);
    assert.equal(phaseOf(seeded), "completed/complete");
    assert.equal(seeded.store.getDelivery(packet.id)!.state, "cancelled");
    assert.equal(seeded.store.getDelivery(packet.id)!.deliveredAt, null);
  } finally {
    release();
    scriptGitHub(null);
    await seeded.manager.stop();
  }
});

for (const ending of ["cancelled", "completed", "failed", "reset"] as const) {
  test(`failed feedback refresh releases its hold when the run is ${ending}`, async () => {
    const seeded = await seed({ policy: "inspector_only", deliveryMode: "live",
      reobservePullRequest: async () => ({ ok: false, error: "scripted failure" }),
    });
    try {
      const { session } = await blockUnsentFeedback(seeded);
      session.state = "idle";
      recheck(seeded, "failed-refresh-cleanup");
      await settleGate(seeded);
      const manager = seeded.manager as unknown as {
        inspectorFeedbackRefreshes: Map<string, { pending: boolean }>;
        publishRun(id: string): void;
      };
      assert.equal(manager.inspectorFeedbackRefreshes.get(seeded.ids.run)?.pending, false);
      manager.publishRun(seeded.ids.run);
      assert.equal(manager.inspectorFeedbackRefreshes.has(seeded.ids.run), true,
        "publishing a blocked run must retain the failed-read hold");
      if (ending === "cancelled") {
        assert.equal(seeded.manager.cancel(seeded.ids.run, "cancel-held-refresh").ok, true);
      } else if (ending === "reset") {
        const noteKey = seeded.store.getBinding(seeded.ids.binding)!.noteKey;
        seeded.registry.clearWorkflowState(noteKey);
        assert.equal(seeded.store.getRun(seeded.ids.run), null);
      } else {
        seeded.store.setRunState(seeded.ids.run, ending,
          ending === "completed" ? "complete" : "missing_workflow_version", null);
        manager.publishRun(seeded.ids.run);
      }
      assert.equal(manager.inspectorFeedbackRefreshes.has(seeded.ids.run), false);
    } finally {
      await seeded.manager.stop();
    }
  });
}

for (const failedFirst of [false, true]) {
  for (const newerHead of [false, true]) {
    test(`successful feedback refresh accepts the same millisecond: failedFirst=${failedFirst}, newer=${newerHead}`, async (t) => {
      let reads = 0;
      let observedAt = 0;
      const seeded = await seed({ policy: "inspector_only", deliveryMode: "live",
        reobservePullRequest: async (prKey) => {
          reads += 1;
          if (failedFirst && reads === 1) return { ok: false, error: "scripted failure" };
          return reobserveInspectorPr(seeded.registry, prKey, observedAt);
        },
      });
      try {
        const { packet, session } = await blockUnsentFeedback(seeded);
        observedAt = Date.now();
        // The request boundary, cached observation and successful read share one tick.
        t.mock.method(Date, "now", () => observedAt);
        const head = newerHead ? "same-tick-new-head" : seeded.head;
        if (newerHead) {
          db.prepare("UPDATE inspector_comments SET status = 'resolved' WHERE pr_key = ?").run(seeded.key);
        }
        updateInspectorPr(seeded.key, {
          observedHeadSha: seeded.head, observedState: "OPEN", observedAt,
          headSha: head, cleanReviewHeadSha: newerHead ? head : null,
        }, observedAt);
        scriptGitHub("OPEN", head);
        session.state = "idle";
        if (failedFirst) {
          recheck(seeded, "same-tick-failure");
          await settleGate(seeded);
          signal(seeded, seeded.head, observedAt);
          await settleGate(seeded);
          assert.equal(phaseOf(seeded), "blocked/delivery_blocked");
          assert.equal(seeded.store.getDelivery(packet.id)!.state, "prepared");
          assert.deepEqual(seeded.injected, []);
        }
        recheck(seeded, "same-tick-success");
        await settleGate(seeded);
        assert.equal(reads, failedFirst ? 2 : 1);
        assert.equal(getInspectorPr(seeded.key)!.observedAt, observedAt);
        if (newerHead) {
          assert.equal(phaseOf(seeded), "completed/complete");
          assert.equal(seeded.store.getDelivery(packet.id)!.state, "cancelled");
          assert.equal(seeded.store.getDelivery(packet.id)!.deliveredAt, null);
          assert.deepEqual(seeded.injected, []);
        } else {
          assert.equal(seeded.store.getDelivery(packet.id)!.state, "delivered");
          assert.deepEqual(seeded.injected, [packet.payload]);
        }
      } finally {
        t.mock.restoreAll();
        scriptGitHub(null);
        await seeded.manager.stop();
      }
    });
  }
}

for (const trigger of ["session", "recheck"] as const) {
  for (const recovery of ["retry-same-head", "poll-new-head"] as const) {
    test(`failed feedback refresh holds queued signals: ${trigger}, ${recovery}`, async () => {
      let release!: () => void;
      const reading = new Promise<void>((resolve) => { release = resolve; });
      let reads = 0;
      const seeded = await seed({ policy: "inspector_only", deliveryMode: "live",
        reobservePullRequest: async (prKey) => {
          reads += 1;
          if (reads === 1) {
            await reading;
            return { ok: false, error: "scripted read failure" };
          }
          return reobserveInspectorPr(seeded.registry, prKey);
        },
      });
      try {
        const { packet, session } = await blockUnsentFeedback(seeded);
        const oldAt = Date.now();
        updateInspectorPr(seeded.key, {
          observedHeadSha: seeded.head, observedState: "OPEN", observedAt: oldAt,
        }, oldAt);
        session.state = "idle";
        if (trigger === "session") seeded.registry.setSessionPause(session.id, null);
        else recheck(seeded, "hold-on-failure");
        await waitFor(() => reads === 1, "fresh read did not start");
        signal(seeded, seeded.head, oldAt);
        release();
        await settleGate(seeded);
        assert.equal(phaseOf(seeded), "blocked/delivery_blocked");
        assert.equal(seeded.store.getDelivery(packet.id)!.state, "prepared");
        assert.equal(seeded.store.getDelivery(packet.id)!.deliveredAt, null);
        assert.deepEqual(seeded.injected, []);
        // Clearing the scheduling marker must not authorize another cached observation.
        signal(seeded, seeded.head, oldAt);
        await settleGate(seeded);
        assert.equal(phaseOf(seeded), "blocked/delivery_blocked");
        if (recovery === "retry-same-head") {
          scriptGitHub("OPEN", seeded.head);
          recheck(seeded, "retry-success");
          await settleGate(seeded);
          assert.equal(reads, 2, "failure must still allow another refresh");
          assert.equal(seeded.store.getDelivery(packet.id)!.state, "delivered");
          assert.deepEqual(seeded.injected, [packet.payload]);
        } else {
          db.prepare("UPDATE inspector_comments SET status = 'resolved' WHERE pr_key = ?").run(seeded.key);
          const freshAt = Date.now() + 1;
          updateInspectorPr(seeded.key, {
            observedHeadSha: "polled-new-head", observedState: "OPEN", observedAt: freshAt,
            headSha: "polled-new-head", cleanReviewHeadSha: "polled-new-head",
          }, freshAt);
          signal(seeded, "polled-new-head", freshAt);
          await settleGate(seeded);
          assert.equal(phaseOf(seeded), "completed/complete");
          assert.equal(seeded.store.getDelivery(packet.id)!.state, "cancelled");
          assert.equal(seeded.store.getDelivery(packet.id)!.deliveredAt, null);
          assert.deepEqual(seeded.injected, []);
        }
      } finally {
        release();
        scriptGitHub(null);
        await seeded.manager.stop();
      }
    });
  }
}

for (const policy of ["inspector_only", "restart_workflow"] as const) {
  for (const answer of ["unchanged", "clean", "pending", "outage"] as const) {
    test(`explicit feedback recheck waits for fresh facts: ${policy}, ${answer}`, async () => {
      let release!: () => void;
      const reading = new Promise<void>((resolve) => { release = resolve; });
      let reads = 0;
      let captureHead = "explicit-recheck-old-head";
      const seeded = await seed({ policy, deliveryMode: "live", head: captureHead,
        captureHead: () => captureHead,
        reobservePullRequest: async (prKey) => {
          reads += 1;
          await reading;
          return reobserveInspectorPr(seeded.registry, prKey);
        },
      });
      try {
        const { packet, session } = await blockUnsentFeedback(seeded);
        captureHead = answer === "unchanged" ? seeded.head : "explicit-recheck-new-head";
        if (answer === "clean") {
          db.prepare("UPDATE inspector_comments SET status = 'resolved' WHERE pr_key = ?").run(seeded.key);
        }
        updateInspectorPr(seeded.key, {
          observedHeadSha: seeded.head, observedState: "OPEN", observedAt: Date.now(),
          headSha: answer === "clean" ? captureHead : seeded.head,
          cleanReviewHeadSha: answer === "clean" ? captureHead : null,
        }, Date.now());
        scriptGitHub(answer === "outage" ? null : "OPEN", captureHead);
        // Reachable already, with no session-upsert wakeup: Check again owns this recovery.
        session.state = "idle";
        recheck(seeded, "fresh-feedback");
        await waitFor(() => reads === 1, "explicit recheck did not begin its observation");
        assert.equal(seeded.store.getDelivery(packet.id)!.state, "prepared");
        assert.deepEqual(seeded.injected, []);
        // Repeated clicks share the read and never release the cached old-head bytes.
        recheck(seeded, "fresh-feedback-again");
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(seeded.store.getDelivery(packet.id)!.state, "prepared");
        assert.deepEqual(seeded.injected, []);
        release();
        await settleGate(seeded);
        assert.equal(reads, 1);
        const recovered = seeded.store.getDelivery(packet.id)!;
        if (answer === "unchanged") {
          assert.equal(recovered.state, "delivered");
          assert.deepEqual(seeded.injected, [packet.payload]);
        } else if (answer === "outage") {
          assert.equal(recovered.state, "prepared");
          assert.equal(recovered.deliveredAt, null);
          assert.equal(phaseOf(seeded), "blocked/delivery_blocked");
          assert.deepEqual(seeded.injected, []);
        } else {
          assert.equal(recovered.state, "cancelled");
          assert.equal(recovered.deliveredAt, null);
          assert.deepEqual(seeded.injected, []);
          const latest = seeded.store.latestSubmission(seeded.ids.run)!;
          if (policy === "restart_workflow") {
            assert.equal(latest.mode, "full_workflow");
            assert.equal((latest.context as unknown as WorkflowContextSnapshot).evidence.headSha, captureHead);
            assert.equal(inspectorOnlyRounds(seeded), 0);
            assert.notEqual(seeded.store.getRun(seeded.ids.run)!.status, "completed");
          } else {
            assert.equal(latest.prHeadSha, captureHead);
            assert.equal(phaseOf(seeded), answer === "clean"
              ? "completed/complete" : "waiting_for_inspector/inspector_review");
          }
        }
      } finally {
        release();
        scriptGitHub(null);
        await seeded.manager.stop();
      }
    });
  }
}

for (const policy of ["inspector_only", "restart_workflow"] as const) {
  for (const newerHead of [false, true]) {
    test(`unsent Inspector feedback recovers after session return: ${policy}, newer=${newerHead}`, async () => {
      let captureHead = "initial-head";
      const seeded = await seed({ policy, deliveryMode: "live", head: captureHead, captureHead: () => captureHead });
      try {
        const { packet, session } = await blockUnsentFeedback(seeded);
        const head = newerHead ? "repaired-head" : seeded.head;
        if (newerHead) {
          db.prepare("UPDATE inspector_comments SET status = 'resolved' WHERE pr_key = ?").run(seeded.key);
          updateInspectorPr(seeded.key, { headSha: head, cleanReviewHeadSha: head,
            reviewComplete: true, observedHeadSha: head, observedState: "OPEN",
            observedAt: Date.now() }, Date.now());
        }
        session.state = "idle";
        captureHead = head;
        scriptGitHub("OPEN", head);
        if (newerHead) seeded.registry.setSessionPause(session.id, null);
        else {
          updateInspectorPr(seeded.key, { observedHeadSha: head, observedState: "OPEN", observedAt: Date.now() }, Date.now());
          assert.ok(seeded.store.runSummary(seeded.ids.run)?.recovery?.operations.includes("recheck-inspector"));
          assert.equal(seeded.manager.recheckInspector(seeded.ids.run, "recover-unsent").ok, true);
        }
        await settleGate(seeded);
        const recovered = seeded.store.getDelivery(packet.id)!;
        if (!newerHead) {
          assert.equal(recovered.state, "delivered");
          assert.deepEqual(seeded.injected, [packet.payload]);
        } else {
          assert.equal(recovered.state, "cancelled");
          assert.equal(recovered.deliveredAt, null);
          assert.deepEqual(seeded.injected, []);
          if (policy === "inspector_only") {
            assert.equal(phaseOf(seeded), "completed/complete");
            assert.equal(inspectorOnlyRounds(seeded), 1);
          } else {
            const submissions = seeded.store.listSubmissions(seeded.ids.run);
            assert.equal(submissions.length, 2);
            assert.equal(submissions[1]!.mode, "full_workflow");
            assert.equal((submissions[1]!.context as unknown as WorkflowContextSnapshot).evidence.headSha, head);
            assert.equal(inspectorOnlyRounds(seeded), 0);
            assert.notEqual(seeded.store.getRun(seeded.ids.run)?.status, "completed");
          }
        }
        signal(seeded, head);
        await settleGate(seeded);
        assert.equal(seeded.injected.length, newerHead ? 0 : 1);
      } finally {
        scriptGitHub(null);
        await seeded.manager.stop();
      }
    });
  }
}

for (const policy of ["restart_workflow", "inspector_only"] as const) {
  for (const review of ["pending", "open-findings", "publication-pending"] as const) {
    test(`unsent Inspector recovery does not approve a newer non-clean head: ${policy}, ${review}`, async () => {
      let captureHead = "non-clean-initial-head";
      const seeded = await seed({ policy, deliveryMode: "live", head: captureHead, captureHead: () => captureHead });
      try {
        const { packet, session } = await blockUnsentFeedback(seeded);
        captureHead = "non-clean-new-head";
        if (review === "publication-pending") {
          db.prepare("UPDATE inspector_comments SET status = 'resolved' WHERE pr_key = ?").run(seeded.key);
        }
        updateInspectorPr(seeded.key, {
          observedHeadSha: captureHead, observedState: "OPEN", observedAt: Date.now(),
          headSha: review === "pending" ? seeded.head : captureHead,
          lastAttemptSha: captureHead, reviewComplete: review !== "pending",
          cleanReviewHeadSha: null, round: review === "pending" ? 1 : 2,
        }, Date.now());
        scriptGitHub("OPEN", captureHead);
        session.state = "idle";
        seeded.registry.setSessionPause(session.id, null);
        await settleGate(seeded);

        const recovered = seeded.store.getDelivery(packet.id)!;
        assert.equal(recovered.state, "cancelled");
        assert.equal(recovered.deliveredAt, null);
        assert.equal(seeded.injected.includes(packet.payload), false, "obsolete findings must never be sent");
        assert.notEqual(seeded.store.getRun(seeded.ids.run)?.status, "completed");
        assert.equal(eventCount(seeded, "inspector_gate_clean"), 0);
        const latest = seeded.store.latestSubmission(seeded.ids.run)!;
        if (policy === "restart_workflow") {
          assert.equal(latest.mode, "full_workflow");
          assert.equal((latest.context as unknown as WorkflowContextSnapshot).evidence.headSha, captureHead);
          assert.equal(inspectorOnlyRounds(seeded), 0, "recovery must not bypass the published full review");
          assert.equal(eventCount(seeded, "inspector_persona_bypass_used"), 0);
          assert.deepEqual(seeded.injected, []);
        } else {
          // This policy expressly permits skipping Personas, never skipping Inspector's
          // current-head review. Its audited submission is a review target, not approval.
          assert.equal(latest.mode, "inspector_only");
          assert.equal(latest.prHeadSha, captureHead);
          assert.equal(inspectorOnlyRounds(seeded), 1);
          const gate = seeded.store.getRun(seeded.ids.run)!.gateState as unknown as WorkflowInspectorGateState;
          assert.equal(gate.targetHeadSha, captureHead);
          assert.equal(gate.waitReason, review === "pending" ? "review_pending"
            : review === "open-findings" ? "findings" : "clean_review_pending");
          if (review === "open-findings") {
            const replacement = seeded.store.listDeliveries(seeded.ids.run).find((item) => item.id !== packet.id)!;
            assert.equal(replacement.submissionId, latest.id);
            assert.equal(replacement.state, "delivered");
            assert.match(replacement.payload, /Pinned head: non-clean-new-head/);
            assert.deepEqual(seeded.injected, [replacement.payload]);
          } else {
            assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_inspector");
            assert.deepEqual(seeded.injected, []);
          }
        }
        // Repeated observations must not turn either an unfinished review or open findings
        // into approval, nor resurrect the cancelled packet.
        signal(seeded, captureHead);
        await settleGate(seeded);
        assert.notEqual(seeded.store.getRun(seeded.ids.run)?.status, "completed");
        assert.equal(eventCount(seeded, "inspector_gate_clean"), 0);
        assert.equal(seeded.store.getDelivery(packet.id)?.deliveredAt, null);
      } finally {
        scriptGitHub(null);
        await seeded.manager.stop();
      }
    });
  }
}

for (const policy of ["restart_workflow", "inspector_only"] as const) {
  for (const newest of ["ledger", "event", "ledger-tie"] as const) {
    test(`unsent Inspector recovery uses the newest remote observation: ${policy}, ${newest}`, async () => {
      let captureHead = "queued-head-a";
      const seeded = await seed({ policy, deliveryMode: "live", head: captureHead, captureHead: () => captureHead });
      try {
        const { packet, session } = await blockUnsentFeedback(seeded);
        const olderAt = Date.now();
        const newerAt = newest === "ledger-tie" ? olderAt : olderAt + 1;
        captureHead = "current-head-b";
        // Queue an update with A's old ledger snapshot. Before the per-run evaluator gets
        // the turn, Inspector records B. The converse proves a newer event also wins.
        updateInspectorPr(seeded.key, {
          observedHeadSha: seeded.head, observedState: "OPEN", observedAt: olderAt,
        }, olderAt);
        signal(seeded, newest === "event" ? captureHead : seeded.head,
          newest === "event" ? newerAt : olderAt);
        if (newest !== "event") {
          updateInspectorPr(seeded.key, {
            observedHeadSha: captureHead, observedState: "OPEN", observedAt: newerAt,
          }, newerAt);
        }
        session.state = "idle";
        await settleGate(seeded);
        const recovered = seeded.store.getDelivery(packet.id)!;
        assert.equal(recovered.state, "cancelled", "head A feedback must not cross the send boundary");
        assert.equal(recovered.deliveredAt, null);
        assert.deepEqual(seeded.injected, []);
        assert.equal(eventCount(seeded, "delivery_sending"), 0);
        assert.equal(eventCount(seeded, "inspector_gate_clean"), 0);
        const latest = seeded.store.latestSubmission(seeded.ids.run)!;
        if (policy === "restart_workflow") {
          assert.equal(latest.mode, "full_workflow");
          assert.equal((latest.context as unknown as WorkflowContextSnapshot).evidence.headSha, captureHead);
          assert.equal(inspectorOnlyRounds(seeded), 0);
        } else {
          assert.equal(latest.prHeadSha, captureHead, "the same newest observation must reach gate evaluation");
          const gate = seeded.store.getRun(seeded.ids.run)!.gateState as unknown as WorkflowInspectorGateState;
          assert.equal(gate.observedHeadSha, captureHead);
          assert.equal(gate.lastObservedAt, newerAt);
          assert.equal(gate.targetHeadSha, captureHead);
          assert.equal(gate.waitReason, "review_pending");
          assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_inspector");
        }
      } finally {
        await seeded.manager.stop();
      }
    });
  }
}

for (const source of ["ledger", "event"] as const) {
  for (const staleState of ["OPEN", "CLOSED", "MERGED"] as const) {
    test(`stale Inspector signals cannot regress a recovered head: ${staleState}, ${source}`, async () => {
      const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
      try {
        const { packet, session } = await blockUnsentFeedback(seeded);
        const repairedHead = "recovered-head-b";
        const observedAt = Date.now() + 1_000;
        updateInspectorPr(seeded.key, {
          observedHeadSha: source === "ledger" ? repairedHead : seeded.head,
          observedState: "OPEN", observedAt: source === "ledger" ? observedAt : observedAt - 1,
        }, observedAt);
        session.state = "idle";
        signal(seeded, repairedHead, observedAt);
        await settleGate(seeded);
        assert.equal(phaseOf(seeded), "waiting_for_inspector/inspector_review");
        const accepted = seeded.store.getRun(seeded.ids.run)!.gateState as unknown as WorkflowInspectorGateState;
        const submission = seeded.store.latestSubmission(seeded.ids.run)!;
        assert.equal(submission.mode, "inspector_only");
        assert.equal(submission.prHeadSha, repairedHead);
        assert.equal(accepted.lastObservedAt, observedAt);
        assert.ok(observedAt - 1 >= accepted.enteredAt, "the stale signal must pass the entry-time guard");

        // A delayed signal arrives after delivery recovery has already recorded B. Both an
        // older head and an older closed state must leave the newer review wait untouched.
        for (const queuedAt of [observedAt - 1, observedAt]) {
          seeded.registry.inspectionUpdated(seeded.key,
            staleState === "OPEN" ? seeded.head : repairedHead, staleState, queuedAt);
          await settleGate(seeded);
          assert.equal(phaseOf(seeded), "waiting_for_inspector/inspector_review",
            `a conflicting signal at ${queuedAt} must not replace the accepted observation at ${observedAt}`);
          assert.deepEqual(seeded.store.getRun(seeded.ids.run)!.gateState, accepted);
          assert.equal(seeded.store.latestSubmission(seeded.ids.run)!.id, submission.id);
          assert.equal(seeded.store.getDelivery(packet.id)!.state, "cancelled");
          assert.equal(seeded.store.getDelivery(packet.id)!.deliveredAt, null);
          assert.deepEqual(seeded.injected, []);
        }

        // Equal observation times remain usable when Inspector finishes the current review.
        db.prepare("UPDATE inspector_comments SET status = 'resolved' WHERE pr_key = ?").run(seeded.key);
        updateInspectorPr(seeded.key, {
          headSha: repairedHead, cleanReviewHeadSha: repairedHead, reviewComplete: true,
        }, observedAt);
        signal(seeded, repairedHead, observedAt);
        await settleGate(seeded);
        assert.equal(phaseOf(seeded), "completed/complete");
      } finally {
        await seeded.manager.stop();
      }
    });
  }
}

for (const guard of ["uncertain", "sending", "delivered", "refused", "preview", "retargeted",
  "paused", "unauthorized", "unavailable", "stale", "closed", "switched-pr", "switched-closed-pr", "old-submission"] as const) {
  test(`unsent Inspector recovery preserves the ${guard} guard`, async () => {
    const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
    try {
      const { packet, session } = await blockUnsentFeedback(seeded);
      session.state = "idle";
      updateInspectorPr(seeded.key, { observedHeadSha: guard === "switched-closed-pr" ? seeded.head : "new-head", observedState: "OPEN",
        observedAt: guard === "stale" ? seeded.now - 1 : Date.now(),
        state: guard === "closed" ? "closed" : "open" }, Date.now());
      if (["uncertain", "sending", "delivered", "refused"].includes(guard)) {
        seeded.store.setDeliveryState(packet.id, guard as "uncertain" | "sending" | "delivered" | "refused", null);
      }
      if (guard === "preview") seeded.store.updateBinding(seeded.ids.binding, { deliveryMode: "preview" });
      if (guard === "retargeted") db.prepare("UPDATE workflow_bindings SET session_id = 'other' WHERE id = ?").run(seeded.ids.binding);
      if (guard === "paused") seeded.registry.setSessionPause(session.id, {
        phase: "frozen", reason: "operator", since: Date.now(), frozenAt: Date.now(),
        interrupted: null, stopped: true,
      });
      if (guard === "unauthorized") setWorkflowPolicy({ liveEnabled: false });
      if (guard === "unavailable") session.state = "exited";
      if (guard === "switched-pr" || guard === "switched-closed-pr") {
        session.prUrl = "https://github.com/owner/repo/pull/9999";
        if (guard === "switched-closed-pr") session.prState = "closed";
      }
      if (guard === "old-submission") db.prepare("UPDATE workflow_deliveries SET submission_id = 'older' WHERE id = ?").run(packet.id);
      const before = seeded.store.getDelivery(packet.id);
      await (seeded.manager as unknown as {
        evaluateInspectorGate(id: string, observation: null): Promise<void>;
      }).evaluateInspectorGate(seeded.ids.run, null);
      await settleGate(seeded);
      assert.equal(phaseOf(seeded), "blocked/delivery_blocked");
      assert.deepEqual(seeded.store.getDelivery(packet.id), before);
      assert.deepEqual(seeded.injected, []);
      assert.equal(eventCount(seeded, "inspector_feedback_recovered"), 0);
    } finally {
      await seeded.manager.stop();
    }
  });
}

for (const answer of ["unchanged", "newer", "outage"] as const) {
test(`startup refreshes a blocked unsent packet before recovery: ${answer}`, async () => {
  const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
  const { packet, session } = await blockUnsentFeedback(seeded);
  await seeded.manager.stop();
  session.state = "idle";
  if (answer === "newer") {
    db.prepare("UPDATE inspector_comments SET status = 'resolved' WHERE pr_key = ?").run(seeded.key);
  }
  updateInspectorPr(seeded.key, { observedHeadSha: seeded.head, observedState: "OPEN",
    observedAt: Date.now(), headSha: answer === "newer" ? "restart-head" : seeded.head,
    cleanReviewHeadSha: answer === "newer" ? "restart-head" : null }, Date.now());
  let release!: () => void;
  const reading = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  scriptGitHub(answer === "outage" ? null : "OPEN", answer === "newer" ? "restart-head" : seeded.head);
  const manager = new WorkflowManager(seeded.registry, seeded.store, {
    resolveCommit: async (_root, head) => head,
    reobservePullRequest: async (prKey) => {
      reads += 1;
      await reading;
      return reobserveInspectorPr(seeded.registry, prKey);
    },
    inject: async (_session, payload) => {
      seeded.injected.push(payload);
      return { ok: true, pasted: true, submitVerified: true };
    },
    recordInjection: () => {},
  });
  seeded.manager = manager;
  try {
    manager.start();
    await waitFor(() => reads === 1, "startup did not request fresh PR facts");
    assert.equal(seeded.store.getDelivery(packet.id)?.state, "prepared");
    assert.deepEqual(seeded.injected, []);
    release();
    await settleGate(seeded);
    if (answer === "newer") {
      assert.equal(phaseOf(seeded), "completed/complete");
      assert.equal(seeded.store.getDelivery(packet.id)?.state, "cancelled");
      assert.equal(seeded.store.getDelivery(packet.id)?.deliveredAt, null);
      assert.equal(inspectorOnlyRounds(seeded), 1);
      assert.deepEqual(seeded.injected, []);
    } else if (answer === "unchanged") {
      assert.equal(seeded.store.getDelivery(packet.id)?.state, "delivered");
      assert.deepEqual(seeded.injected, [packet.payload]);
    } else {
      assert.equal(phaseOf(seeded), "blocked/delivery_blocked");
      assert.equal(seeded.store.getDelivery(packet.id)?.state, "prepared");
      assert.equal(seeded.store.getDelivery(packet.id)?.deliveredAt, null);
      assert.deepEqual(seeded.injected, []);
    }
  } finally {
    release();
    scriptGitHub(null);
    await manager.stop();
  }
});
}

for (const kind of ["evidence_capture_repair", "persona_feedback", "pr_handoff", "inspector_feedback"] as const) {
  test(`Inspector recheck is limited to the recoverable blocked packet: ${kind}`, async () => {
    const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
    try {
      const { packet } = await blockUnsentFeedback(seeded);
      db.prepare("UPDATE workflow_deliveries SET kind = ? WHERE id = ?").run(kind, packet.id);
      const expected = kind === "inspector_feedback";
      const recovery = seeded.store.runSummary(seeded.ids.run)!.recovery!;
      assert.equal(recovery.operations.includes("recheck-inspector"), expected);
      assert.equal(recovery.primary === "recheck-inspector", expected);
      assert.equal(seeded.manager.recheckInspector(seeded.ids.run, "packet-kind").ok, expected);
      await settleGate(seeded);
      assert.equal(phaseOf(seeded), "blocked/delivery_blocked");
      assert.equal(seeded.store.getDelivery(packet.id)?.state, "prepared");
      assert.deepEqual(seeded.injected, []);
      if (expected) {
        for (const state of ["refused", "uncertain", "delivered", "cancelled"] as const) {
          seeded.store.setDeliveryState(packet.id, state, null);
          assert.equal(seeded.store.runSummary(seeded.ids.run)!.recovery!.operations.includes("recheck-inspector"), false, state);
          assert.equal(seeded.manager.recheckInspector(seeded.ids.run, `packet-${state}`).ok, false, state);
        }
      }
    } finally {
      await seeded.manager.stop();
    }
  });
}

for (const recovery of ["session return", "operator acknowledgement"] as const) {
  test(`published-tree review obligation survives Inspector feedback ${recovery}`, async () => {
    const seeded = await seed({ policy: "inspector_only", deliveryMode: "live" });
    try {
      const { packet, session } = await blockUnsentFeedback(seeded);
      const run = seeded.store.getRun(seeded.ids.run)!;
      const gate = run.gateState as unknown as WorkflowInspectorGateState;
      const reviewedContent = { submissionId: seeded.ids.submission, headSha: "reviewed-head",
        treeOid: "a".repeat(40), publishedTreeOid: "b".repeat(40) };
      seeded.store.setRunState(run.id, run.status, "delivery_blocked", {
        ...gate, reviewedContent,
      }, Date.now());
      session.state = "idle";
      if (recovery === "session return") {
        scriptGitHub("OPEN", seeded.head);
        seeded.registry.setSessionPause(session.id, null);
        await waitFor(() => seeded.store.getDelivery(packet.id)?.state === "delivered", "feedback was not recovered");
        assert.deepEqual(seeded.injected, [packet.payload]);
      } else {
        seeded.store.setDeliveryState(packet.id, "uncertain", "lost acknowledgement");
        const result = await seeded.manager.resolveDelivery(packet.id, {
          requestId: "ack-published-feedback", resolution: "mark_delivered",
        });
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(seeded.injected, []);
      }
      assert.equal(seeded.store.getRun(run.id)?.status, "waiting_for_session",
        "recovery must not restore Inspector-only bypass when full review is owed");
      assert.deepEqual((seeded.store.getRun(run.id)?.gateState as unknown as WorkflowInspectorGateState)?.reviewedContent,
        reviewedContent);
    } finally {
      scriptGitHub(null);
      await seeded.manager.stop();
    }
  });
}
const verifiedRecoveryOid = "b".repeat(40);
const priorRefOid = "d".repeat(40);
const laterRefOid = "a".repeat(40);

async function spentInspectorGrant(options: SeedOptions = {}) {
  const seeded = await seed({ ...options, policy: "inspector_only" });
  const { manager, ids, store, now, key, url } = seeded;
  await manager.settleBackgroundWork();
  const initial: WorkflowInspectorGateState = {
    prKey: key, prUrl: url, targetHeadSha: seeded.head, failedHeadSha: seeded.head,
    enteredAt: now, lastObservedAt: now + 1, observedHeadSha: seeded.head,
    reviewPosture: "live", waitReason: "findings", findingFingerprints: ["initial-finding"],
  };
  store.setRunState(ids.run, "waiting_for_new_head", "inspector_findings", workflowJson(initial), now + 1);
  const failed = { ...initial, targetHeadSha: "failed", observedHeadSha: "failed" };
  assert.ok(store.createInspectorOnlySubmission({
    id: "failed-sub", runId: ids.run, triggerKey: `inspector-head:${ids.run}:failed`,
    newHeadSha: "failed", failedHeadSha: seeded.head, priorFindingFingerprints: initial.findingFingerprints,
    bypassReason: "Published GitHub Inspector-only findings policy", expectedState: initial, state: failed, now: now + 2,
  }));
  const stale = { ...failed, failedHeadSha: "failed", observedHeadSha: priorRefOid,
    lastObservedAt: now + 3, findingFingerprints: ["prior-finding"] };
  db.prepare("UPDATE workflow_runs SET max_repair_rounds = 1 WHERE id = ?").run(ids.run);
  store.setRunState(ids.run, "blocked", "round_limit", workflowJson(stale), now + 4);
  store.appendEvent(ids.run, "inspector_round_limit", { maxRepairRounds: 1 }, now + 4);
  const grant = () => manager.grantRepairRounds(ids.run, { requestId: "buy-two", rounds: 2 }, now + 10);
  return { ...seeded, stale, grant };
}

async function spentFullWorkflowGate() {
  const seeded = await seed({ policy: "inspector_only", lastFullRepair: true, captureHead: () => "repaired" });
  const { manager, ids, store, key, head } = seeded;
  updateInspectorPr(key, { headSha: head, lastAttemptSha: head, reviewPosture: "live",
    lastReviewedAt: Date.now() }, Date.now());
  upsertInspectorComment({ id: `full-finding-${key}`, prKey: key, fingerprint: "full-finding", path: "src/file.ts",
    line: 1, title: "Fix needed", body: "Still open", severity: "major", round: 1,
    status: "open", replies: 0, answeredCommentId: null, createdAt: Date.now(), updatedAt: Date.now() });
  signal(seeded, head, seeded.now + 10);
  await manager.settleBackgroundWork();
  assert.equal(store.getRun(ids.run)?.status, "waiting_for_new_head");
  signal(seeded, "repaired", seeded.now + 11);
  await manager.settleBackgroundWork();
  assert.equal(store.getRun(ids.run)?.currentPhase, "round_limit");
  return seeded;
}

function applyHistoricalGrant(seeded: Awaited<ReturnType<typeof spentFullWorkflowGate>>) {
  const request = { requestId: "two-rounds", rounds: 2 };
  seeded.store.grantRunRepairRounds(seeded.ids.run, 3, null, 3, { kind: "repair_rounds_granted",
    payload: { requestId: request.requestId, from: 1, to: 3, round: 2, resumed: null } });
  return request;
}

for (const legacy of [false, true]) {
  test(`full workflow Inspector gate resumes after ${legacy ? "replaying an applied" : "a new"} grant`, async () => {
    const seeded = await spentFullWorkflowGate();
    const { manager, store, ids, head, key } = seeded;
    try {
      const request = legacy ? applyHistoricalGrant(seeded) : { requestId: "new-grant", rounds: 2 };
      const parent = store.latestSubmission(ids.run);
      if (legacy) {
        await manager.stop();
        manager.start();
        await manager.settleBackgroundWork();
        assert.equal(manager.grantRepairRounds(ids.run, { ...request, requestId: "unrelated" }).ok, false);
      }
      scriptGitHub("OPEN", head);
      const result = manager.grantRepairRounds(ids.run, request);
      assert.ok(result.ok);
      assert.equal(result.value.status, "waiting_for_new_head");
      assert.equal(result.idempotent ?? false, legacy);
      assert.ok(manager.grantRepairRounds(ids.run, request).ok);
      await manager.settleBackgroundWork();
      assert.deepEqual(store.latestSubmission(ids.run), parent, "unchanged head keeps the granted round");
      assert.equal(store.getRun(ids.run)?.status, "waiting_for_new_head");
      const observedAt = Date.now() + 1;
      updateInspectorPr(key, { headSha: "repaired", cleanReviewHeadSha: "repaired" }, observedAt);
      signal(seeded, "repaired", observedAt);
      await manager.settleBackgroundWork();
      const repair = store.latestSubmission(ids.run)!;
      assert.deepEqual([repair.mode, repair.round, repair.prHeadSha], ["inspector_only", 3, "repaired"]);
      assert.deepEqual(store.getSubmission(ids.submission), parent);
      assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_findings");
      db.prepare("UPDATE inspector_comments SET status = 'resolved' WHERE pr_key = ?").run(key);
      signal(seeded, "repaired", observedAt + 1);
      await manager.settleBackgroundWork();
      assert.equal(store.getRun(ids.run)?.status, "completed");
      assert.equal(store.getRun(ids.run)?.maxRepairRounds, 3);
      assert.equal(store.getRun(ids.run)?.checkBudgetEpochRound, 3);
      assert.equal(eventCount(seeded, "repair_rounds_granted"), 1);
      assert.equal(eventCount(seeded, "inspector_grant_resumed"), Number(legacy));
    } finally { scriptGitHub(null); await manager.stop(); }
  });
}

for (const [phase, deliveryMode, restored] of [
  ["persona_feedback", "preview", false],
  ["persona_feedback", "live", true],
  ["capture_error", "live", false],
  ["resumption_failed", "live", false],
] as const) {
  test(`a grant from ${phase} preserves Inspector findings and the ${deliveryMode} resumption policy`, async () => {
    const { workflowInspectorGate } = await import("../src/shared/workflow-lifecycle.ts");
    const seeded = await spentFullWorkflowGate();
    const { manager, store, ids } = seeded;
    try {
      const gate = (run: NonNullable<ReturnType<typeof store.getRun>>) =>
        workflowInspectorGate({ status: run.status, phase: run.currentPhase, gateState: run.gateState });
      const before = gate(store.getRun(ids.run)!);
      assert.equal(before?.prKey, seeded.key);
      const parked = store.setRunState(ids.run, phase === "persona_feedback" ? "waiting_for_session" : "blocked",
        phase, workflowJson(before));
      store.blockForRoundLimit(parked);
      store.updateBinding(ids.binding, { deliveryMode });
      const result = manager.grantRepairRounds(ids.run, { requestId: "parked", rounds: 2 });
      assert.ok(result.ok);
      const persisted = store.getRun(ids.run)!;
      assert.equal(persisted.status, restored ? "waiting_for_session" : "blocked");
      assert.equal(persisted.currentPhase, restored ? phase : "round_limit");
      assert.equal(persisted.maxRepairRounds, 3);
      if (!restored) assert.partialDeepStrictEqual(persisted.gateState, { parkedPhase: phase });
      assert.deepEqual(gate(persisted), before);
    } finally { await manager.stop(); }
  });
}

test("a committed Inspector grant observes the current PR even when publishing the run throws", async (t) => {
  const seeded = await spentFullWorkflowGate();
  const { manager, registry, store, ids } = seeded;
  try {
    scriptGitHub("OPEN", "current-after-publication-error");
    t.mock.method(registry, "upsertWorkflowRun", () => { throw new Error("publication failed"); }, { times: 1 });
    const request = { requestId: "grant-with-publication-error", rounds: 2 };
    assert.throws(() => manager.grantRepairRounds(ids.run, request), /publication failed/);
    await manager.settleBackgroundWork();
    const repair = store.latestSubmission(ids.run)!;
    assert.deepEqual([repair.round, repair.mode, repair.prHeadSha], [3, "inspector_only", "current-after-publication-error"]);
    const replay = manager.grantRepairRounds(ids.run, request);
    assert.ok(replay.ok && replay.idempotent);
    assert.equal(eventCount(seeded, "repair_rounds_granted"), 1);
  } finally { scriptGitHub(null); await manager.stop(); }
});

test("ordinary Resubmit opens a full review from the already-granted blocked gate", async () => {
  const seeded = await spentFullWorkflowGate();
  const { manager, store, ids } = seeded;
  try {
    const grant = applyHistoricalGrant(seeded);
    const recovery = store.runSummary(ids.run)?.recovery;
    assert.ok(recovery?.operations.includes("resubmit"));
    const resumed = await manager.resubmit(ids.run, { requestId: "ordinary-repair", evidence: [] });
    assert.ok(resumed.ok, JSON.stringify(resumed));
    assert.equal(resumed.value.submission.mode, "full_workflow");
    assert.equal(resumed.value.submission.round, 3);
    const retry = manager.grantRepairRounds(ids.run, grant);
    assert.ok(retry.ok && retry.idempotent);
    assert.equal(eventCount(seeded, "inspector_grant_resumed"), 0);
  } finally { await manager.stop(); }
});

for (const hold of ["terminal", "different block", "published tree changed", "superseded receipt", "different epoch"] as const) {
  test(`an already-applied grant replay leaves the run unchanged: ${hold}`, async () => {
    const seeded = await spentFullWorkflowGate();
    const { manager, store, ids } = seeded;
    try {
      const request = applyHistoricalGrant(seeded);
      const gate = store.getRun(ids.run)!.gateState as unknown as WorkflowInspectorGateState;
      switch (hold) {
        case "terminal":
          store.cancelRun(ids.run, "cancelled:test");
          break;
        case "different block":
          store.setRunState(ids.run, "blocked", "inspector_head_mismatch", workflowJson(gate));
          break;
        case "published tree changed":
          store.setRunState(ids.run, "blocked", "round_limit", workflowJson({ ...gate,
            reviewedContent: { submissionId: ids.submission, headSha: gate.failedHeadSha,
              treeOid: "a".repeat(40), publishedTreeOid: "b".repeat(40) } }));
          break;
        case "superseded receipt":
          store.appendEvent(ids.run, "inspector_round_limit", { maxRepairRounds: 3 });
          break;
        case "different epoch":
          store.setRunCheckBudgetEpoch(ids.run, 2);
          break;
      }
      const before = store.getRun(ids.run);
      const retry = manager.grantRepairRounds(ids.run, request);
      assert.ok(retry.ok && retry.idempotent);
      assert.deepEqual(store.getRun(ids.run), before);
      assert.equal(eventCount(seeded, "inspector_grant_resumed"), 0);
    } finally { await manager.stop(); }
  });
}

test("grant reobserves the pinned PR after an unobserved push before spending the round", async () => {
  const { manager, store, ids, key, now } = await spentInspectorGrant();
  try {
    updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: "pre-grant", observedAt: now + 9,
      cleanReviewHeadSha: "pre-grant" }, now + 9);
    scriptGitHub("OPEN", "already-pushed");
    assert.ok(manager.grantRepairRounds(ids.run, { requestId: "confirm-live", rounds: 2 }).ok);
    await manager.settleBackgroundWork();
    assert.deepEqual(store.listSubmissions(ids.run).slice(2).map(s => [s.round, s.prHeadSha]), [[3, "already-pushed"]]);
    assert.equal(store.getRun(ids.run)?.status, "waiting_for_inspector");
  } finally { scriptGitHub(null); await manager.stop(); }
});

test("grant preserves the round after a failed post-grant read even with a positive read tied to the grant", async () => {
  const { manager, store, ids, key, now, grant, registry } = await spentInspectorGrant();
  try {
    scriptGitHub(null);
    updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: "same-millisecond", observedAt: now + 10 }, now + 10);
    assert.ok(grant().ok);
    registry.inspectionUpdated(key, "same-millisecond", "OPEN", now + 10);
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, "waiting_for_new_head");
    assert.equal(store.latestSubmission(ids.run)?.round, 2);
    scriptGitHub("OPEN", "confirmed");
    assert.ok(manager.recheckInspector(ids.run, "read-again").ok);
    await manager.settleBackgroundWork();
    assert.deepEqual(store.listSubmissions(ids.run).slice(2).map(s => [s.round, s.prHeadSha]), [[3, "confirmed"]]);
  } finally { scriptGitHub(null); await manager.stop(); }
});

test("grant confirms a newer pre-grant durable head and waits for its own clean review", async () => {
  const seeded = await spentInspectorGrant({ reobservePullRequest: (prKey) => reobserveInspectorPr(seeded.registry, prKey, seeded.now + 11) });
  const { manager, store, ids, key, now, grant, registry } = seeded;
  try {
    scriptGitHub("OPEN", "current");
    updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: "current", observedAt: now + 9,
      headSha: "current", cleanReviewHeadSha: priorRefOid, reviewPosture: "live" }, now + 9);
    assert.ok(grant().ok);
    const replay = grant();
    assert.ok(replay.ok && replay.idempotent);
    await manager.settleBackgroundWork();
    const child = store.latestSubmission(ids.run)!;
    assert.equal(child.prHeadSha, "current");
    assert.equal(child.round, 3);
    assert.deepEqual(child.context, { newHeadSha: "current", failedHeadSha: "failed",
      priorFindingFingerprints: ["prior-finding"], bypassReason: "Published GitHub Inspector-only findings policy" });
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_clean_review");
    registry.inspectionUpdated(key, priorRefOid, "OPEN", now + 5);
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_clean_review");
    upsertInspectorComment({ id: "still-open", prKey: key, fingerprint: "prior-finding", path: "src/file.ts",
      line: 1, title: "Unresolved", body: "Repair still needed", severity: "major", round: 1,
      status: "open", replies: 0, answeredCommentId: null, createdAt: now, updatedAt: now });
    updateInspectorPr(key, { cleanReviewHeadSha: "current" }, now + 12);
    registry.inspectionUpdated(key, "current", "OPEN", now + 12);
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_findings");
    db.prepare("UPDATE inspector_comments SET status = 'resolved' WHERE pr_key = ?").run(key);
    registry.inspectionUpdated(key, "current", "OPEN", now + 13);
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, "completed");
    assert.equal(store.listEvents(ids.run).filter(e => e.kind === "repair_rounds_granted").length, 1);
  } finally { scriptGitHub(null); await manager.stop(); }
});

test("a grant retains the superseding head across restart without sending failed-head feedback or spending a round", async () => {
  const { manager, store, ids, injected, now, grant } = await spentInspectorGrant({ deliveryMode: "live" });
  try {
    const { delivery } = store.prepareDelivery({
      id: "old-feedback", runId: ids.run, submissionId: "failed-sub", kind: "inspector_feedback",
      sessionId: ids.session, noteKey: `agent-${serial}`, payload: "repair failed head",
      payloadSha256: "old-feedback-digest",
    }, now + 2);
    assert.ok(grant().ok);
    await manager.settleBackgroundWork();
    const gate = () => store.getRun(ids.run)?.gateState as unknown as WorkflowInspectorGateState;
    assert.equal(gate().observedHeadSha, priorRefOid);
    assert.equal(gate().lastObservedAt, null);
    await manager.stop();
    manager.start();
    await manager.settleBackgroundWork();
    assert.equal(gate().observedHeadSha, priorRefOid);
    assert.equal(gate().lastObservedAt, null);
    assert.equal(store.latestSubmission(ids.run)?.round, 2);
    assert.equal(store.getDelivery(delivery.id)?.state, "prepared");
    assert.deepEqual(injected, []);
  } finally { await manager.stop(); }
});

test("after restart a grant selects the newer durable PR head on a recheck without a new observation", async () => {
  const { manager, store, ids, key, now, grant, registry } = await spentInspectorGrant();
  try {
    assert.ok(grant().ok);
    await manager.settleBackgroundWork();
    // The post-grant read reaches the ledger before shutdown, but its notification is lost.
    updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: "current", observedAt: now + 11,
      headSha: "current", cleanReviewHeadSha: priorRefOid, reviewPosture: "live" }, now + 11);
  } finally { await manager.stop(); }

  const gate = store.getRun(ids.run)?.gateState as unknown as WorkflowInspectorGateState;
  assert.equal(gate.observedHeadSha, priorRefOid);
  assert.equal(store.latestSubmission(ids.run)?.round, 2);

  const restarted = new WorkflowManager(registry, new WorkflowStore(db), {
    resolveCommit: async (_root, head) => head,
  });
  try {
    restarted.start();
    assert.ok(restarted.recheckInspector(ids.run, "after-restart").ok);
    await restarted.settleBackgroundWork();
    assert.deepEqual(store.listSubmissions(ids.run).slice(2).map(s => [s.round, s.mode, s.prHeadSha]),
      [[3, "inspector_only", "current"]]);
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_clean_review");
  } finally { await restarted.stop(); }
});

test("grant waits through absent, failed, foreign and old observations and a closed PR before accepting a new head", async () => {
  const { manager, store, ids, key, now, grant, registry } = await spentInspectorGrant();
  try {
    assert.ok(grant().ok);
    await manager.settleBackgroundWork();
    registry.inspectionUpdated(key, null, null, now + 12);
    registry.inspectionUpdated(key, priorRefOid, "OPEN", now + 3);
    registry.inspectionUpdated("other/repo#1", "foreign", "OPEN", now + 13);
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, "waiting_for_new_head");
    assert.equal(store.latestSubmission(ids.run)?.round, 2);
    registry.inspectionUpdated(key, "failed", "OPEN", now + 14);
    registry.inspectionUpdated(key, "closed", "CLOSED", now + 15);
    await manager.settleBackgroundWork();
    assert.equal(store.latestSubmission(ids.run)?.round, 2);
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_pr_closed");
    registry.inspectionUpdated(key, "repair", "OPEN", now + 16);
    await manager.settleBackgroundWork();
    assert.equal(store.latestSubmission(ids.run)?.prHeadSha, "repair");
    assert.equal(store.getRun(ids.run)?.status, "waiting_for_inspector");
  } finally { await manager.stop(); }
});

test("a grant waits for a positive observation newer than the last durable null read", async () => {
  const { manager, store, ids, key, now, grant, registry } = await spentInspectorGrant();
  try {
    assert.ok(grant().ok);
    await manager.settleBackgroundWork();
    updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: "queued", observedAt: now + 11 }, now + 11);
    registry.inspectionUpdated(key, "queued", "OPEN", now + 11);
    // The queued evaluation will read the ledger after this unsuccessful read.
    updateInspectorPr(key, { observedState: null, observedHeadSha: null, observedAt: now + 12 }, now + 12);
    await manager.settleBackgroundWork();
    assert.equal(store.latestSubmission(ids.run)?.round, 2);
    assert.equal(store.getRun(ids.run)?.status, "waiting_for_new_head");

    registry.inspectionUpdated(key, "tied", "OPEN", now + 12);
    await manager.settleBackgroundWork();
    assert.equal(store.latestSubmission(ids.run)?.round, 2);

    registry.inspectionUpdated(key, "confirmed", "OPEN", now + 13);
    await manager.settleBackgroundWork();
    assert.deepEqual(store.listSubmissions(ids.run).slice(2).map(s => [s.round, s.prHeadSha]), [[3, "confirmed"]]);
    assert.equal(store.getRun(ids.run)?.status, "waiting_for_inspector");
  } finally { await manager.stop(); }
});

test("a durable observation arriving during commit resolution wins over a delayed grant notification", async () => {
  let entered!: () => void;
  let release!: () => void;
  const resolving = new Promise<void>((resolve) => { entered = resolve; });
  const resume = new Promise<void>((resolve) => { release = resolve; });
  const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
    if (head === "failed") {
      entered();
      await resume;
    }
    return head;
  } });
  const { key, ids, manager, store, now, registry } = seeded;
  try {
    updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: "delayed", observedAt: now + 9 }, now + 9);
    assert.ok(seeded.grant().ok);
    await resolving;
    registry.inspectionUpdated(key, "delayed", "OPEN", now + 11);
    updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: "newest", observedAt: now + 12 }, now + 12);
    registry.inspectionUpdated(key, "newest", "OPEN", now + 12);
    release();
    await manager.settleBackgroundWork();
    assert.deepEqual(store.listSubmissions(ids.run).slice(2).map(s => s.prHeadSha), ["newest"]);
    assert.equal(store.getRun(ids.run)?.status, "waiting_for_inspector");
  } finally { release(); await manager.stop(); }
});

test("a clean granted head superseded during verification cannot approve the run", async () => {
  const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
    if (head === "clean") {
      // The bypass has already pinned its immutable identity. GitHub advances before
      // commit resolution finishes and before its next notification reaches the gate.
      updateInspectorPr(seeded.key, { observedHeadSha: "pushed", observedState: "OPEN",
        observedAt: seeded.now + 12 }, seeded.now + 12);
    }
    return head;
  } });
  try {
    updateInspectorPr(seeded.key, { headSha: "clean", cleanReviewHeadSha: "clean", reviewPosture: "live",
      observedState: "OPEN", observedHeadSha: "clean", observedAt: seeded.now + 9 }, seeded.now + 9);
    assert.ok(seeded.grant().ok);
    seeded.registry.inspectionUpdated(seeded.key, "clean", "OPEN", seeded.now + 11);
    await seeded.manager.settleBackgroundWork();
    assert.equal(seeded.store.latestSubmission(seeded.ids.run)?.prHeadSha, "clean");
    assert.equal(seeded.store.getRun(seeded.ids.run)?.currentPhase, "inspector_head_mismatch");
    assert.equal(seeded.store.listEvents(seeded.ids.run).some(e => e.kind === "inspector_gate_clean"), false);
  } finally { await seeded.manager.stop(); }
});

test("later clean recheck rereads the durable head after resolving the immutable Inspector submission", async () => {
  let pushDuringRecheck = false;
  const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
    if (head === "repair" && pushDuringRecheck) {
      updateInspectorPr(seeded.key, { observedState: "OPEN", observedHeadSha: "pushed",
        observedAt: seeded.now + 14 }, seeded.now + 14);
    }
    return head;
  } });
  const { store, manager, ids, key, now } = seeded;
  try {
    updateInspectorPr(key, { headSha: "repair", cleanReviewHeadSha: null, reviewPosture: "live",
      observedState: "OPEN", observedHeadSha: "repair", observedAt: now + 9 }, now + 9);
    assert.ok(seeded.grant().ok);
    seeded.registry.inspectionUpdated(key, "repair", "OPEN", now + 11);
    await manager.settleBackgroundWork();
    const child = store.latestSubmission(ids.run);
    assert.equal(child?.prHeadSha, "repair");
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_clean_review");
    updateInspectorPr(key, { cleanReviewHeadSha: "repair" }, now + 12);
    pushDuringRecheck = true;
    assert.ok(manager.recheckInspector(ids.run, "recheck-clean").ok);
    await manager.settleBackgroundWork();
    assert.deepEqual(store.latestSubmission(ids.run), child);
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
    assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_gate_clean"), false);
  } finally { await manager.stop(); }
});

for (const timing of ["tied", "newer"] as const) {
  test(`clean Inspector submission waits after a ${timing} failed read during commit resolution`, async () => {
    let failRead = true;
    const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
      if (head === "clean" && failRead) {
        failRead = false;
        const at = seeded.now + (timing === "tied" ? 11 : 12);
        updateInspectorPr(seeded.key, { observedState: null, observedHeadSha: null, observedAt: at }, at);
      }
      return head;
    } });
    const { store, manager, ids, key, now, registry } = seeded;
    try {
      updateInspectorPr(key, { headSha: "clean", cleanReviewHeadSha: "clean", reviewPosture: "live",
        observedState: "OPEN", observedHeadSha: "clean", observedAt: now + 9 }, now + 9);
      assert.ok(seeded.grant().ok);
      registry.inspectionUpdated(key, "clean", "OPEN", now + 11);
      await manager.settleBackgroundWork();
      assert.equal(failRead, false);
      const child = store.latestSubmission(ids.run)!;
      assert.equal(child.prHeadSha, "clean");
      assert.equal(store.getRun(ids.run)?.status, "waiting_for_inspector");
      assert.equal(eventCount(seeded, "inspector_gate_clean"), 0);

      updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: "clean", observedAt: now + 13 }, now + 13);
      registry.inspectionUpdated(key, "clean", "OPEN", now + 13);
      await manager.settleBackgroundWork();
      assert.equal(store.getRun(ids.run)?.status, "completed");
      assert.equal(store.latestSubmission(ids.run)?.id, child.id);
      assert.equal(eventCount(seeded, "inspector_gate_clean"), 1);
    } finally { await manager.stop(); }
  });
}

test("a later push after a current-head grant remains an ordinary nonrecoverable mismatch", async () => {
  const { manager, store, ids, key, now, grant, registry } = await spentInspectorGrant();
  try {
    assert.ok(grant().ok);
    registry.inspectionUpdated(key, "first-repair", "OPEN", now + 11);
    await manager.settleBackgroundWork();
    const child = store.latestSubmission(ids.run)!;
    assert.equal(child.prHeadSha, "first-repair");
    updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: "later", observedAt: now + 20 }, now + 20);
    registry.inspectionUpdated(key, "later", "OPEN", now + 20);
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
    assert.equal((await manager.recoverStaleInspectorGrant(ids.run, "refuse", {
      grantRequestId: "buy-two", submissionId: child.id, staleHeadSha: "first-repair", currentHeadSha: "later",
    })).ok, false);
    assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
  } finally { await manager.stop(); }
});

async function strandLegacyGrant(
  seeded: Awaited<ReturnType<typeof spentInspectorGrant>>,
  preGrantHead: string,
  { delayedObservation = false, returnedToPinnedHead = false, maxRepairRounds = 4 } = {},
) {
  const { key, ids, manager, store, now, stale, registry } = seeded;
  // The old daemon restored the saved gate, which still names the historical head.
  // Only the actual Inspector facts leading up to that grant differ between cases.
  updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: preGrantHead, observedAt: now + 8,
    reviewPosture: "live", ...(delayedObservation ? {} : { headSha: preGrantHead, lastReviewedAt: now + 8 }) }, now + 8);
  recordCodeRabbit(key, { headSha: preGrantHead, state: "OPEN", draft: false, findings: [] }, now + 8);
  if (returnedToPinnedHead) {
    updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: priorRefOid, observedAt: now + 9 }, now + 9);
  }
  store.grantRunRepairRounds(ids.run, maxRepairRounds, { status: "waiting_for_new_head", phase: "inspector_findings",
    gateState: workflowJson(stale) }, 3, { kind: "repair_rounds_granted", payload: {
      requestId: "legacy", from: 1, to: maxRepairRounds, round: 2, resumed: "waiting_for_new_head",
    } }, now + 1010);
  const stranded = store.createInspectorOnlySubmission({
    id: "stranded", runId: ids.run, triggerKey: `inspector-head:${ids.run}:${priorRefOid}`,
    newHeadSha: priorRefOid, failedHeadSha: "failed", priorFindingFingerprints: ["prior-finding"],
    bypassReason: "Published GitHub Inspector-only findings policy", expectedState: stale,
    state: { ...stale, targetHeadSha: priorRefOid, waitReason: "review_pending" }, now: now + 1011,
  });
  assert.ok(stranded);
  updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: verifiedRecoveryOid, observedAt: now + 1012,
    ...(preGrantHead === verifiedRecoveryOid ? {} : { headSha: verifiedRecoveryOid, lastReviewedAt: now + 1012 }),
    cleanReviewHeadSha: null }, now + 1012);
  const number = Number(key.split("#")[1]);
  writeFileSync(recoveryPr, JSON.stringify({ number, state: "open", created_at: new Date(now - 10_000).toISOString(), base: { repo: { full_name: "owner/repo" } },
    head: { repo: { full_name: "author/fork" }, ref: "feature", sha: verifiedRecoveryOid } }));
  writeFileSync(branchActivity, JSON.stringify([
    { id: 101, ref: "refs/heads/feature", before: priorRefOid, after: verifiedRecoveryOid,
      timestamp: new Date(now + (returnedToPinnedHead || preGrantHead !== verifiedRecoveryOid ? 1012 : 6)).toISOString() },
    { id: 99, ref: "refs/heads/feature", before: "c".repeat(40), after: priorRefOid,
      timestamp: new Date(now - 12_000).toISOString() },
  ]));
  registry.inspectionUpdated(key, verifiedRecoveryOid, "OPEN", delayedObservation ? now + 8 : now + 1012);
  await manager.settleBackgroundWork();
  assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
  return stranded;
}

async function legacyRecoveryRoute({ registry, manager, ids }: Awaited<ReturnType<typeof spentInspectorGrant>>) {
  const { buildApp } = await import("../src/server/routes.ts");
  const { ReviewManager } = await import("../src/server/reviews.ts");
  const { TaskManager } = await import("../src/server/tasks.ts");
  const { QueueManager } = await import("../src/server/queue.ts");
  const app = buildApp({ registry, workflows: manager, reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry), queues: new QueueManager(registry) });
  return (currentHeadSha = verifiedRecoveryOid, requestId = "recover") => app.request(`/api/workflow-runs/${ids.run}/recheck-inspector`, {
    method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ requestId, recoverStaleGrant: { grantRequestId: "legacy", submissionId: "stranded", staleHeadSha: priorRefOid, currentHeadSha } }),
  });
}

// The fake gh has already captured the first response when it creates activityPending.
async function duringActivityRead(start: () => Response | Promise<Response>, change: () => void) {
  writeFileSync(holdActivity, "");
  const pending = start();
  let response: Response;
  try {
    await waitFor(() => existsSync(activityPending), "the branch activity read never reached the fixture");
    change();
  } finally {
    rmSync(holdActivity, { force: true });
    rmSync(activityPending, { force: true });
    response = await pending;
  }
  return response;
}

test("legacy recovery rechecks the durable head after a concurrent change during branch activity verification", async () => {
  const seeded = await spentInspectorGrant();
  const { key, ids, manager, store, now } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const before = store.getRun(ids.run);
    const submissions = store.listSubmissions(ids.run);
    const recover = await legacyRecoveryRoute(seeded);
    const response = await duringActivityRead(recover, () => {
      updateInspectorPr(key, {
        observedState: "OPEN", observedHeadSha: "newer-repair", observedAt: now + 1013,
      }, now + 1013);
    });
    assert.equal(response.status, 409);
    await manager.settleBackgroundWork();
    assert.equal(getInspectorPr(key)?.observedHeadSha, "newer-repair");
    assert.deepEqual(store.getRun(ids.run), before);
    assert.deepEqual(store.listSubmissions(ids.run), submissions);
    assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
  } finally { await manager.stop(); }
});

test("legacy recovery rechecks the open PR and its source after GitHub snapshots branch activity", async () => {
  const seeded = await spentInspectorGrant();
  const { store, manager, ids, key } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const before = store.getRun(ids.run);
    const submissions = store.listSubmissions(ids.run);
    const recover = await legacyRecoveryRoute(seeded);
    const pull = JSON.parse(readFileSync(recoveryPr, "utf8"));
    for (const changed of [null, { ...pull, state: "closed" }, { ...pull, number: pull.number + 1 },
      { ...pull, head: { ...pull.head, sha: laterRefOid } }, { ...pull, head: { ...pull.head, ref: "another-branch" } },
      { ...pull, head: { ...pull.head, repo: { full_name: "another/fork" } } }]) {
      writeFileSync(recoveryPr, JSON.stringify(pull));
      const response = await duringActivityRead(recover, () => {
        if (changed) writeFileSync(recoveryPr, JSON.stringify(changed));
        else rmSync(recoveryPr);
      });
      assert.equal(response.status, 409);
      await manager.settleBackgroundWork();
      assert.equal(getInspectorPr(key)?.observedHeadSha, verifiedRecoveryOid);
      assert.deepEqual(store.getRun(ids.run), before);
      assert.deepEqual(store.listSubmissions(ids.run), submissions);
      assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
    }
  } finally { await manager.stop(); }
});

test("legacy recovery rejects a changed latest ref update even when the PR returns to the verified head", async () => {
  const seeded = await spentInspectorGrant();
  const { store, manager, ids, key, now } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const before = store.getRun(ids.run);
    const submissions = store.listSubmissions(ids.run);
    const recover = await legacyRecoveryRoute(seeded);
    const [activity, ...history] = JSON.parse(readFileSync(branchActivity, "utf8"));
    const pull = readFileSync(recoveryPr, "utf8");
    // Include a second update in the same timestamp bucket. A time comparison
    // alone cannot distinguish it from the activity that preceded the grant.
    for (const latest of [null, { ...activity, id: activity.id + 1 },
      { ...activity, id: activity.id + 2, timestamp: new Date(now + 1014).toISOString() },
      { ...activity, timestamp: new Date(now + 7).toISOString() }]) {
      writeFileSync(branchActivity, JSON.stringify([activity, ...history]));
      const response = await duringActivityRead(recover, () => {
        if (latest) writeFileSync(branchActivity, JSON.stringify([latest, ...history]));
        else rmSync(branchActivity);
      });
      assert.equal(response.status, 409);
      await manager.settleBackgroundWork();
      assert.equal(readFileSync(recoveryPr, "utf8"), pull);
      assert.equal(getInspectorPr(key)?.observedHeadSha, verifiedRecoveryOid);
      assert.deepEqual(store.getRun(ids.run), before);
      assert.deepEqual(store.listSubmissions(ids.run), submissions);
      assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
    }
  } finally { await manager.stop(); }
});

test("a push after the legacy recovery receipt cannot spend the replacement on an unverified head", async () => {
  let advanceBranch = false;
  const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
    if (head === priorRefOid && advanceBranch) {
      advanceBranch = false;
      updateInspectorPr(seeded.key, { observedState: "OPEN", observedHeadSha: "later",
        observedAt: seeded.now + 1013 }, seeded.now + 1013);
    }
    return head;
  } });
  const { store, manager, ids } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const submissions = store.listSubmissions(ids.run);
    const recover = await legacyRecoveryRoute(seeded);
    advanceBranch = true;
    assert.equal((await recover()).status, 200);
    await manager.settleBackgroundWork();
    const receipts = store.listEvents(ids.run).filter(e => e.kind === "inspector_stale_grant_recovered");
    assert.deepEqual(receipts.map(e => (e.payload as { currentHeadSha: string }).currentHeadSha), [verifiedRecoveryOid]);
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
    const gate = store.getRun(ids.run)?.gateState as unknown as WorkflowInspectorGateState;
    assert.equal(gate.targetHeadSha, priorRefOid);
    assert.equal(gate.observedHeadSha, "later");
    assert.deepEqual(store.listSubmissions(ids.run), submissions);
  } finally { await manager.stop(); }
});

test("a GitHub-only push during commit resolution cannot spend the recovered round", async () => {
  let pushDuringResolution = false;
  const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
    if (head === priorRefOid && pushDuringResolution) {
      pushDuringResolution = false;
      const pull = JSON.parse(readFileSync(recoveryPr, "utf8"));
      writeFileSync(recoveryPr, JSON.stringify({ ...pull, head: { ...pull.head, sha: laterRefOid } }));
    }
    return head;
  } });
  const { manager, store, ids, key } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const submissions = store.listSubmissions(ids.run);
    const recover = await legacyRecoveryRoute(seeded);
    pushDuringResolution = true;
    assert.equal((await recover()).status, 200);
    await manager.settleBackgroundWork();
    assert.equal(pushDuringResolution, false);
    assert.equal(getInspectorPr(key)?.observedHeadSha, verifiedRecoveryOid);
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
    assert.deepEqual(store.listSubmissions(ids.run), submissions);
    assert.equal(store.listEvents(ids.run).filter(e => e.kind === "inspector_stale_grant_recovered").length, 1);
  } finally { await manager.stop(); }
});

for (const change of ["new ref update on the same SHA", "PR closes during the final activity read", "unavailable final PR read"] as const) {
  test(`legacy replacement selection waits for live confirmation: ${change}`, async () => {
    let applyChange = false;
    const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
      if (head === priorRefOid && applyChange) {
        applyChange = false;
        if (change === "unavailable final PR read") rmSync(recoveryPr);
        else writeFileSync(holdActivity, change === "PR closes during the final activity read" ? "hold second read" : "");
      }
      return head;
    } });
    const { store, manager, ids, key } = seeded;
    try {
      await strandLegacyGrant(seeded, verifiedRecoveryOid);
      const pull = readFileSync(recoveryPr);
      const submissions = store.listSubmissions(ids.run);
      const recover = await legacyRecoveryRoute(seeded);
      applyChange = true;
      assert.equal((await recover()).status, 200);
      if (change !== "unavailable final PR read") {
        await waitFor(() => existsSync(activityPending), "the final ref read did not start");
        if (change === "PR closes during the final activity read") {
          writeFileSync(recoveryPr, JSON.stringify({ ...JSON.parse(pull.toString()), state: "closed" }));
        } else {
          // The first tip response is in flight; the PR returns to the same head.
          const [previous, ...rest] = JSON.parse(readFileSync(branchActivity, "utf8"));
          writeFileSync(branchActivity, JSON.stringify([{ ...previous, id: previous.id + 1 }, ...rest]));
        }
        rmSync(holdActivity);
      }
      await manager.settleBackgroundWork();
      assert.equal(applyChange, false);
      assert.deepEqual(store.listSubmissions(ids.run), submissions);
      if (change !== "unavailable final PR read") {
        assert.equal(getInspectorPr(key)?.observedState, "OPEN");
        assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
      } else {
        assert.equal(store.getRun(ids.run)?.status, "waiting_for_new_head");
        writeFileSync(recoveryPr, pull);
        assert.equal((await recover(laterRefOid)).status, 409);
        await manager.settleBackgroundWork();
        assert.deepEqual(store.listSubmissions(ids.run), submissions);
        // No Inspector notification follows the outage. The original request retries
        // the pending receipt even when its caller sends two copies together.
        for (const replay of await Promise.all([recover(), recover()])) {
          assert.equal(replay.status, 200);
          assert.equal((await replay.json()).idempotent, true);
        }
        await manager.settleBackgroundWork();
        assert.equal(store.listSubmissions(ids.run).length, submissions.length + 1);
        assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
      }
      assert.equal(store.listEvents(ids.run).filter(e => e.kind === "inspector_stale_grant_recovered").length, 1);
    } finally {
      rmSync(holdActivity, { force: true });
      rmSync(activityPending, { force: true });
      await manager.stop();
    }
  });
}

for (const outage of [false, true]) {
  test(`concurrent requests share initial legacy recovery verification when GitHub ${outage ? "is unavailable" : "confirms the head"}`, async () => {
    const seeded = await spentInspectorGrant();
    const { manager, store, ids } = seeded;
    try {
      await strandLegacyGrant(seeded, verifiedRecoveryOid);
      const submissions = store.listSubmissions(ids.run);
      const pull = readFileSync(recoveryPr);
      const input = { grantRequestId: "legacy", submissionId: "stranded", staleHeadSha: priorRefOid, currentHeadSha: verifiedRecoveryOid };
      const recover = () => manager.recoverStaleInspectorGrant(ids.run, "recover", input);
      writeFileSync(recoveryPrReads, "");
      writeFileSync(holdRecoveryPull, "");
      const first = recover();
      await waitFor(() => existsSync(pullPending), "the initial read did not reach GitHub");
      if (outage) rmSync(recoveryPr);
      const pending = [first, recover(), recover()];
      rmSync(holdRecoveryPull);
      const results = await Promise.all(pending);
      await manager.settleBackgroundWork();
      const reads = readFileSync(recoveryPrReads, "utf8").trim().split("\n");
      assert.equal(reads.filter(read => read === "pull").length, outage ? 1 : 2);
      if (outage) {
        assert.ok(results.every(result => !result.ok && result.reason === "conflict"));
        assert.deepEqual(store.listSubmissions(ids.run), submissions);
        assert.equal(eventCount(seeded, "inspector_stale_grant_recovered"), 0);
        writeFileSync(recoveryPr, pull);
        assert.ok((await recover()).ok);
        await manager.settleBackgroundWork();
      } else {
        assert.ok(results.every(result => result.ok));
        assert.equal(results.filter(result => result.ok && result.idempotent).length, 2);
      }
      assert.equal(store.listSubmissions(ids.run).length, submissions.length + 1);
      assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
      assert.equal(eventCount(seeded, "inspector_stale_grant_recovered"), 1);
    } finally {
      rmSync(holdRecoveryPull, { force: true });
      rmSync(pullPending, { force: true });
      await manager.stop();
      rmSync(recoveryPrReads, { force: true });
    }
  });
}

test("concurrent replays share a pending recovery check and a later replay retries after an outage", async () => {
  let pause = false;
  const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
    if (pause && head === priorRefOid) {
      pause = false;
      writeFileSync(holdRecoveryPull, "");
    }
    return head;
  } });
  const { manager, store, ids } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const recover = await legacyRecoveryRoute(seeded);
    const submissions = store.listSubmissions(ids.run);
    const pull = readFileSync(recoveryPr);
    writeFileSync(recoveryPrReads, "");
    pause = true;
    assert.equal((await recover()).status, 200);
    await waitFor(() => existsSync(pullPending), "the pending receipt never reached its PR check");
    rmSync(recoveryPr);
    const observedAt = Date.now();
    updateInspectorPr(seeded.key, { observedState: "OPEN", observedHeadSha: verifiedRecoveryOid, observedAt }, observedAt);
    seeded.registry.inspectionUpdated(seeded.key, verifiedRecoveryOid, "OPEN", observedAt);
    seeded.registry.inspectionUpdated(seeded.key, null, null);
    for (const replay of await Promise.all([recover(), recover(), recover()])) {
      assert.equal(replay.status, 200);
      assert.equal((await replay.json()).idempotent, true);
    }
    rmSync(holdRecoveryPull);
    await manager.settleBackgroundWork();
    assert.equal(readFileSync(recoveryPrReads, "utf8").trim().split("\n").filter(read => read === "timeline").length, 1);
    assert.equal(store.getRun(ids.run)?.status, "waiting_for_new_head");
    assert.deepEqual(store.listSubmissions(ids.run), submissions);

    writeFileSync(recoveryPr, pull);
    const retry = await recover();
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).idempotent, true);
    await manager.settleBackgroundWork();
    assert.equal(store.listSubmissions(ids.run).length, submissions.length + 1);
    assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
    assert.equal(store.listEvents(ids.run).filter(e => e.kind === "inspector_stale_grant_recovered").length, 1);
  } finally {
    rmSync(holdRecoveryPull, { force: true });
    rmSync(pullPending, { force: true });
    await manager.stop();
    rmSync(recoveryPrReads, { force: true });
  }
});

for (const changed of ["ledger", "notification"] as const) {
  test(`an observation starts one recovery check and a newer ${changed} head vetoes the replacement`, async () => {
    let loseRead = false;
    const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
      if (loseRead && head === priorRefOid) {
        loseRead = false;
        rmSync(recoveryPr);
      }
      return head;
    } });
    const { manager, store, ids, key, registry } = seeded;
    try {
      await strandLegacyGrant(seeded, verifiedRecoveryOid);
      const recover = await legacyRecoveryRoute(seeded);
      const pull = readFileSync(recoveryPr);
      const submissions = store.listSubmissions(ids.run);
      loseRead = true;
      assert.equal((await recover()).status, 200);
      await manager.settleBackgroundWork();
      assert.equal(store.getRun(ids.run)?.status, "waiting_for_new_head");

      writeFileSync(recoveryPr, pull);
      writeFileSync(holdRecoveryPull, "");
      writeFileSync(recoveryPrReads, "");
      const at = Date.now() + 20;
      registry.inspectionUpdated(key, null, null, at + 3);
      await waitFor(() => existsSync(pullPending), "the Inspector observation did not start a recovery check");
      assert.equal((await (await recover()).json()).idempotent, true);
      if (changed === "ledger") {
        updateInspectorPr(key, { observedState: "OPEN", observedHeadSha: laterRefOid, observedAt: at + 2 }, at + 2);
      } else {
        registry.inspectionUpdated(key, laterRefOid, "OPEN", at + 2);
      }
      registry.inspectionUpdated(key, verifiedRecoveryOid, "OPEN", at + 1);
      rmSync(holdRecoveryPull);
      await manager.settleBackgroundWork();
      // One successful verification samples the timeline twice.
      assert.deepEqual(readFileSync(recoveryPrReads, "utf8").trim().split("\n"), ["timeline", "timeline"]);
      assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
      assert.deepEqual(store.listSubmissions(ids.run), submissions);
      assert.equal(eventCount(seeded, "inspector_stale_grant_recovered"), 1);
    } finally {
      rmSync(holdRecoveryPull, { force: true });
      rmSync(pullPending, { force: true });
      await manager.stop();
      rmSync(recoveryPrReads, { force: true });
    }
  });
}

test("an older recovery request cannot wake a different pending receipt for the same submission and head", async () => {
  let change: "mismatch" | "outage" | undefined;
  const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
    if (head === priorRefOid && change) {
      if (change === "mismatch") {
        const pull = JSON.parse(readFileSync(recoveryPr, "utf8"));
        writeFileSync(recoveryPr, JSON.stringify({ ...pull, head: { ...pull.head, sha: laterRefOid } }));
      } else rmSync(recoveryPr);
      change = undefined;
    }
    return head;
  } });
  const { manager, store, ids } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const recover = await legacyRecoveryRoute(seeded);
    const pull = readFileSync(recoveryPr);
    const submissions = store.listSubmissions(ids.run);
    change = "mismatch";
    assert.equal((await recover()).status, 200);
    await manager.settleBackgroundWork();
    assert.equal(phaseOf(seeded), "blocked/inspector_head_mismatch");
    writeFileSync(recoveryPr, pull);
    change = "outage";
    assert.equal((await recover(verifiedRecoveryOid, "second")).status, 200);
    await manager.settleBackgroundWork();
    writeFileSync(recoveryPr, pull);

    assert.equal((await (await recover()).json()).idempotent, true);
    await manager.settleBackgroundWork();
    assert.equal(phaseOf(seeded), "waiting_for_new_head/inspector_findings");
    assert.deepEqual(store.listSubmissions(ids.run), submissions);
    assert.equal((await (await recover(verifiedRecoveryOid, "second")).json()).idempotent, true);
    await manager.settleBackgroundWork();
    assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
    assert.equal(store.listSubmissions(ids.run).length, submissions.length + 1);
    assert.equal(eventCount(seeded, "inspector_stale_grant_recovered"), 2);
  } finally { await manager.stop(); }
});

for (const race of ["return to the verified SHA", "conversation transfer hold"] as const) {
  test(`legacy recovery preserves the round during the final PR read: ${race}`, async () => {
    let pause = false;
    const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
      if (pause && head === priorRefOid) {
        pause = false;
        writeFileSync(holdRecoveryPull, "hold second read");
      }
      return head;
    } });
    const { manager, store, ids, key } = seeded;
    try {
      await strandLegacyGrant(seeded, verifiedRecoveryOid);
      const submissions = store.listSubmissions(ids.run);
      const recover = await legacyRecoveryRoute(seeded);
      pause = true;
      assert.equal((await recover()).status, 200);
      await waitFor(() => existsSync(pullPending), "the final PR read did not start");
      if (race === "return to the verified SHA") {
        const pull = JSON.parse(readFileSync(recoveryPr, "utf8"));
        const [previous, ...history] = JSON.parse(readFileSync(branchActivity, "utf8"));
        writeFileSync(branchActivity, JSON.stringify([{ ...previous, id: previous.id + 2, before: laterRefOid },
          { ...previous, id: previous.id + 1, before: verifiedRecoveryOid, after: laterRefOid }, previous, ...history]));
        writeFileSync(recoveryPr, JSON.stringify({ ...pull, rewrites: [{ __typename: "HeadRefForcePushedEvent", id: "later-force" }] }));
      } else {
        const { reserveSessionTransfer } = await import("../src/server/session-transfers/store.ts");
        const binding = store.getBinding(store.getRun(ids.run)!.bindingId)!;
        reserveSessionTransfer({ sourceSessionId: ids.session, noteKey: binding.noteKey, taskId: null, facts: {
          agent: "claude", nativeId: binding.noteKey, sourceName: "Transfer", sourceRuntime: "sdk", sourceEpisodeId: null,
          cwd: home, repoRoot: home, taskIdentity: null, taskEpisodeId: null, pinnedBindings: [], leaseRoot: home,
          leaseId: "lease", backend: null, home: null, sourceStopped: false, stopStarted: false, sourceProcess: null,
          launchAt: null, launchOutcome: "not_started", canEnd: false,
        } });
      }
      rmSync(holdRecoveryPull);
      await manager.settleBackgroundWork();
      assert.equal(getInspectorPr(key)?.observedHeadSha, verifiedRecoveryOid);
      assert.deepEqual(store.listSubmissions(ids.run), submissions);
      assert.equal(store.getRun(ids.run)?.status, race === "conversation transfer hold" ? "waiting_for_new_head" : "blocked");
      assert.equal(store.listEvents(ids.run).filter(e => e.kind === "inspector_stale_grant_recovered").length, 1);
    } finally {
      rmSync(holdRecoveryPull, { force: true });
      rmSync(pullPending, { force: true });
      db.prepare("DELETE FROM session_runtime_transfers WHERE source_session_id = ?").run(ids.session);
      await manager.stop();
    }
  });
}

for (const liveResult of ["closed PR", "changed ref", "matching tip"] as const) {
  test(`legacy recovery with a failed ledger read respects the live result: ${liveResult}`, async () => {
    let selecting = false;
    const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
      if (head === priorRefOid && selecting) {
        selecting = false;
        const at = seeded.now + 1013;
        updateInspectorPr(seeded.key, { observedState: null, observedHeadSha: null, observedAt: at }, at);
        if (liveResult === "closed PR") {
          const pull = JSON.parse(readFileSync(recoveryPr, "utf8"));
          writeFileSync(recoveryPr, JSON.stringify({ ...pull, state: "closed" }));
        } else if (liveResult === "changed ref") {
          const [tip, ...history] = JSON.parse(readFileSync(branchActivity, "utf8"));
          writeFileSync(branchActivity, JSON.stringify([{ ...tip, id: tip.id + 1 }, ...history]));
        }
      }
      return head;
    } });
    const { manager, store, ids } = seeded;
    try {
      await strandLegacyGrant(seeded, verifiedRecoveryOid);
      const submissions = store.listSubmissions(ids.run);
      const recover = await legacyRecoveryRoute(seeded);
      selecting = true;
      assert.equal((await recover()).status, 200);
      await manager.settleBackgroundWork();
      assert.equal(selecting, false);
      assert.deepEqual(store.listSubmissions(ids.run), submissions);
      assert.equal(eventCount(seeded, "inspector_stale_grant_recovered"), 1);
      const run = store.getRun(ids.run)!;
      const gate = run.gateState as unknown as WorkflowInspectorGateState;
      if (liveResult === "matching tip") {
        assert.equal(run.status, "waiting_for_new_head");
        assert.equal(gate.grantObservation?.verifiedHeadSha, verifiedRecoveryOid);
      } else {
        assert.equal(run.currentPhase, "inspector_head_mismatch");
        assert.equal(gate.targetHeadSha, priorRefOid);
        assert.equal(gate.grantObservation, undefined);
      }
    } finally { await manager.stop(); }
  });
}

test("a confirmed ref mismatch still blocks recovery when the final PR read is unavailable", async () => {
  let changeRef = false;
  const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
    if (changeRef && head === priorRefOid) {
      changeRef = false;
      const [tip, ...history] = JSON.parse(readFileSync(branchActivity, "utf8"));
      writeFileSync(branchActivity, JSON.stringify([{ ...tip, id: tip.id + 1 }, ...history]));
      rmSync(recoveryPr);
    }
    return head;
  } });
  const { manager, store, ids } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const submissions = store.listSubmissions(ids.run);
    const recover = await legacyRecoveryRoute(seeded);
    changeRef = true;
    assert.equal((await recover()).status, 200);
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
    assert.deepEqual(store.listSubmissions(ids.run), submissions);
  } finally { await manager.stop(); }
});

for (const scenario of [
  { name: "closed", state: "closed", blocked: true },
  { name: "merged", state: "merged", blocked: true },
  { name: "open", state: "open", blocked: false },
  { name: "partial closed response", state: "closed", errors: true, exit: 1, blocked: true },
  { name: "partial merged response", state: "merged", errors: true, exit: 1, blocked: true },
  { name: "partial open response", state: "open", errors: true, exit: 1, blocked: false },
  { name: "failed read without GraphQL errors", state: "closed", exit: 1, blocked: false },
  { name: "partial closure for a different PR", state: "closed", errors: true, exit: 1, wrongPr: true, blocked: false },
  { name: "partial response with a PR state error", state: "closed", errors: true, errorField: "state", exit: 1, blocked: false },
  { name: "interrupted partial response", state: "closed", errors: true, interrupted: true, blocked: false },
]) {
  test(`recovery checks the PR state before requiring the fork repository: ${scenario.name}`, async () => {
    let deleteFork = false;
    const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
      if (deleteFork && head === priorRefOid) {
        deleteFork = false;
        const pull = JSON.parse(readFileSync(recoveryPr, "utf8"));
        writeFileSync(recoveryPr, JSON.stringify({ ...pull, state: scenario.state,
          number: scenario.wrongPr ? pull.number + 1 : pull.number,
          head: { ...pull.head, repo: scenario.name === "partial open response" ? pull.head.repo : null },
          graphExitCode: scenario.exit, graphInterrupted: scenario.interrupted, graphErrors: scenario.errors ? [
            { message: "Field unavailable", path: ["repository", "pullRequest", scenario.errorField ?? "headRepository"] },
          ] : undefined }));
      }
      return head;
    } });
    const { manager, store, ids, key } = seeded;
    try {
      await strandLegacyGrant(seeded, verifiedRecoveryOid);
      const submissions = store.listSubmissions(ids.run);
      const recover = await legacyRecoveryRoute(seeded);
      deleteFork = true;
      assert.equal((await recover()).status, 200);
      await manager.settleBackgroundWork();
      assert.equal(deleteFork, false);
      assert.equal(getInspectorPr(key)?.observedState, "OPEN");
      assert.equal(store.getRun(ids.run)?.status, scenario.blocked ? "blocked" : "waiting_for_new_head");
      assert.deepEqual(store.listSubmissions(ids.run), submissions);
      assert.equal(store.listEvents(ids.run).filter(e => e.kind === "inspector_stale_grant_recovered").length, 1);
    } finally { await manager.stop(); }
  });
}

for (const partial of [
  { name: "changed head", head: laterRefOid, errors: ["timelineItems"], blocked: true },
  { name: "changed SHA-256 head", head: "a".repeat(64), errors: ["timelineItems"], blocked: true },
  { name: "matching head", head: verifiedRecoveryOid, errors: ["timelineItems"], blocked: false },
  { name: "matching head and ref activity", head: verifiedRecoveryOid, errors: ["timelineItems"], keepActivity: true, blocked: false },
  { name: "missing head", head: null, errors: ["timelineItems"], blocked: false },
  { name: "invalid OID", head: "unavailable", errors: ["timelineItems"], blocked: false },
  { name: "head field also failed", head: laterRefOid, errors: ["timelineItems", "headRefOid"], blocked: false },
  { name: "different PR", head: laterRefOid, errors: ["timelineItems"], wrongPr: true, blocked: false },
  { name: "renamed branch", head: verifiedRecoveryOid, branch: "other", errors: ["timelineItems"], blocked: true },
  { name: "changed fork", head: verifiedRecoveryOid, fork: "another/fork", errors: ["timelineItems"], blocked: true },
  { name: "malformed branch", head: verifiedRecoveryOid, branch: "bad..ref", errors: ["timelineItems"], blocked: false },
  { name: "malformed fork", head: verifiedRecoveryOid, fork: "unavailable", errors: ["timelineItems"], blocked: false },
  { name: "branch field also failed", head: verifiedRecoveryOid, branch: "other", errors: ["headRefName", "timelineItems"], blocked: false },
  { name: "fork field also failed", head: verifiedRecoveryOid, fork: "another/fork", errors: ["headRepository", "timelineItems"], blocked: false },
  { name: "changed fork with unavailable head", head: null, fork: "another/fork", errors: ["headRefOid"], blocked: true },
  { name: "confirmed rewrite with unavailable fork", head: verifiedRecoveryOid, rewrite: true, errors: ["headRepository"], blocked: true },
  { name: "rewrite field also failed", head: verifiedRecoveryOid, rewrite: true, errors: ["timelineItems"], blocked: false },
]) {
  test(`recovery checks the head in a partial PR response: ${partial.name}`, async () => {
    let selecting = false;
    const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
      if (selecting && head === priorRefOid) {
        selecting = false;
        if (!partial.keepActivity) rmSync(branchActivity);
        const pull = JSON.parse(readFileSync(recoveryPr, "utf8"));
        writeFileSync(recoveryPr, JSON.stringify({ ...pull, number: pull.number + (partial.wrongPr ? 1 : 0),
          head: { ...pull.head, sha: partial.head, ref: partial.branch ?? pull.head.ref,
            repo: partial.fork ? { full_name: partial.fork } : pull.head.repo },
          rewrites: partial.rewrite ? [{ __typename: "HeadRefForcePushedEvent", id: "later-rewrite" }] : [],
          graphExitCode: 1,
          graphErrors: partial.errors.map(field => ({ message: "Field unavailable", path: ["repository", "pullRequest", field] })),
        }));
      }
      return head;
    } });
    const { manager, store, ids } = seeded;
    try {
      await strandLegacyGrant(seeded, verifiedRecoveryOid);
      const submissions = store.listSubmissions(ids.run);
      const recover = await legacyRecoveryRoute(seeded);
      selecting = true;
      assert.equal((await recover(verifiedRecoveryOid)).status, 200);
      await manager.settleBackgroundWork();
      assert.equal(selecting, false);
      assert.equal(phaseOf(seeded), partial.blocked ? "blocked/inspector_head_mismatch" : "waiting_for_new_head/inspector_findings");
      assert.deepEqual(store.listSubmissions(ids.run), submissions);
    } finally { await manager.stop(); }
  });
}

for (const other of ["PR number", "base repository", "activity ref"] as const) {
  test(`final recovery ignores a successful response for a different ${other} and retries the same receipt`, async () => {
    let substitute = false;
    const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
      if (substitute && head === priorRefOid) {
        substitute = false;
        if (other === "activity ref") {
          const [tip, ...history] = JSON.parse(readFileSync(branchActivity, "utf8"));
          writeFileSync(branchActivity, JSON.stringify([{ ...tip, ref: "refs/heads/other", after: laterRefOid }, ...history]));
        } else {
          const pull = JSON.parse(readFileSync(recoveryPr, "utf8"));
          if (other === "PR number") pull.number += 1;
          else pull.base.repo.full_name = "owner/other";
          pull.state = "closed";
          pull.head.sha = laterRefOid;
          writeFileSync(recoveryPr, JSON.stringify(pull));
        }
      }
      return head;
    } });
    const { manager, store, ids, registry, key, now } = seeded;
    try {
      await strandLegacyGrant(seeded, verifiedRecoveryOid);
      const submissions = store.listSubmissions(ids.run);
      const recover = await legacyRecoveryRoute(seeded);
      const path = other === "activity ref" ? branchActivity : recoveryPr;
      const valid = readFileSync(path);
      substitute = true;
      assert.equal((await recover()).status, 200);
      await manager.settleBackgroundWork();
      assert.equal(substitute, false);
      assert.equal(phaseOf(seeded), "waiting_for_new_head/inspector_findings");
      assert.deepEqual(store.listSubmissions(ids.run), submissions);

      writeFileSync(path, valid);
      registry.inspectionUpdated(key, verifiedRecoveryOid, "OPEN", now + 1014);
      await manager.settleBackgroundWork();
      assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
      assert.equal(store.listSubmissions(ids.run).length, submissions.length + 1);
      assert.equal(eventCount(seeded, "inspector_stale_grant_recovered"), 1);
    } finally { await manager.stop(); }
  });
}

for (const source of ["PR snapshot", "ref activity"] as const) {
  test(`successful ${source} reads with invalid head OIDs keep the receipt available for a valid retry`, async () => {
    let invalidOid: string | undefined;
    const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
      if (head === priorRefOid && invalidOid !== undefined) {
        if (source === "PR snapshot") {
          const pull = JSON.parse(readFileSync(recoveryPr, "utf8"));
          writeFileSync(recoveryPr, JSON.stringify({ ...pull, head: { ...pull.head, sha: invalidOid } }));
        } else {
          const [tip, ...history] = JSON.parse(readFileSync(branchActivity, "utf8"));
          writeFileSync(branchActivity, JSON.stringify([{ ...tip, after: invalidOid }, ...history]));
        }
      }
      return head;
    } });
    const { manager, store, ids, registry, key, now } = seeded;
    try {
      await strandLegacyGrant(seeded, verifiedRecoveryOid);
      const submissions = store.listSubmissions(ids.run);
      const recover = await legacyRecoveryRoute(seeded);
      const path = source === "PR snapshot" ? recoveryPr : branchActivity;
      const valid = readFileSync(path);
      invalidOid = "";
      assert.equal((await recover()).status, 200);
      const invalidOids = ["", "not-an-oid", "a".repeat(39)];
      if (source === "PR snapshot") invalidOids.push("0".repeat(40));
      for (const oid of invalidOids) {
        invalidOid = oid;
        registry.inspectionUpdated(key, verifiedRecoveryOid, "OPEN", now + 1013);
        await manager.settleBackgroundWork();
        assert.equal(phaseOf(seeded), "waiting_for_new_head/inspector_findings");
        assert.deepEqual(store.listSubmissions(ids.run), submissions);
      }
      invalidOid = undefined;
      writeFileSync(path, valid);
      registry.inspectionUpdated(key, verifiedRecoveryOid, "OPEN", now + 1014);
      await manager.settleBackgroundWork();
      assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
      assert.equal(store.listSubmissions(ids.run).length, submissions.length + 1);
      assert.equal(eventCount(seeded, "inspector_stale_grant_recovered"), 1);
    } finally { await manager.stop(); }
  });
}

for (const later of ["none", "same-bucket rewrite", "different event ID"] as const) {
  test(`legacy recovery recognizes only the verified pre-grant force push: ${later}`, async () => {
    let selection = false;
    const seeded = await spentInspectorGrant({ resolveCommit: async (_root, head) => {
      if (selection && head === priorRefOid) {
        selection = false;
        const pull = JSON.parse(readFileSync(recoveryPr, "utf8"));
        const [verified] = pull.rewrites;
        const other = { ...verified, id: "subsequent-event" };
        if (later !== "none") writeFileSync(recoveryPr, JSON.stringify({ ...pull,
          rewrites: later === "different event ID" ? [other] : [verified, other] }));
      }
      return head;
    } });
    const { manager, store, ids } = seeded;
    try {
      await strandLegacyGrant(seeded, verifiedRecoveryOid);
      const [tip, ...history] = JSON.parse(readFileSync(branchActivity, "utf8"));
      const pull = JSON.parse(readFileSync(recoveryPr, "utf8"));
      const force = { __typename: "HeadRefForcePushedEvent", id: "verified-event", createdAt: tip.timestamp,
        beforeCommit: { oid: tip.before }, afterCommit: { oid: tip.after },
        ref: { prefix: "refs/heads/", name: pull.head.ref, repository: { nameWithOwner: pull.head.repo.full_name } } };
      writeFileSync(branchActivity, JSON.stringify([{ ...tip, activity_type: "force_push" }, ...history]));
      const submissions = store.listSubmissions(ids.run);
      const recover = await legacyRecoveryRoute(seeded);
      if (later === "none") {
        for (const rewrites of [[], [force, force], [{ ...force, beforeCommit: { oid: "different" } }],
          [{ ...force, afterCommit: { oid: "different" } }], [{ ...force, ref: { ...force.ref, name: "other" } }],
          [{ ...force, createdAt: new Date(Date.parse(force.createdAt) + 1_000).toISOString() }]]) {
          writeFileSync(recoveryPr, JSON.stringify({ ...pull, rewrites }));
          assert.equal((await recover()).status, 409);
        }
        assert.equal(store.listEvents(ids.run).some(event => event.kind === "inspector_stale_grant_recovered"), false);
        assert.deepEqual(store.listSubmissions(ids.run), submissions);
      }
      writeFileSync(recoveryPr, JSON.stringify({ ...pull, rewrites: [force] }));
      selection = true;
      assert.equal((await recover()).status, 200);
      await manager.settleBackgroundWork();
      if (later === "none") {
        assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
        assert.equal(store.listSubmissions(ids.run).length, submissions.length + 1);
      } else {
        assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
        assert.deepEqual(store.listSubmissions(ids.run), submissions);
      }
      const receipt = store.listEvents(ids.run).find(event => event.kind === "inspector_stale_grant_recovered");
      assert.ok(receipt);
      assert.equal((receipt.payload as { branchActivity: { verifiedForcePushId: string } }).branchActivity.verifiedForcePushId, force.id);
    } finally { await manager.stop(); }
  });
}

test("legacy recovery reads eligibility from the workflow store's own database", async () => {
  const seeded = await spentInspectorGrant();
  const { manager, store, ids, key, now, url } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const path = join(home, "isolated-workflow-store.db");
    db.prepare("VACUUM INTO ?").run(path);
    const isolated = new DatabaseSync(path);
    try {
      const input = { grantRequestId: "legacy", submissionId: "stranded",
        staleHeadSha: priorRefOid, currentHeadSha: verifiedRecoveryOid };
      updateInspectorPr(key, { observedHeadSha: "different", observedAt: now + 1013 }, now + 1013);
      assert.equal(store.recoverStaleInspectorGrant(ids.run, "recover", input, now + 1014), null);
      assert.deepEqual(new WorkflowStore(isolated).recoverStaleInspectorGrant(ids.run, "recover", input, now + 1014),
        { verifyPrUrl: url });
    } finally { isolated.close(); }
  } finally { await manager.stop(); }
});

test("legacy recovery refuses a replacement beyond the granted cap", async () => {
  const seeded = await spentInspectorGrant();
  const { ids, store, manager } = seeded;
  try {
    const stranded = await strandLegacyGrant(seeded, verifiedRecoveryOid, { maxRepairRounds: 3 });
    const before = store.getRun(ids.run);
    assert.equal(stranded.submission.round, 3);
    assert.equal(before?.maxRepairRounds, 3);
    const submissions = store.listSubmissions(ids.run);
    const recover = await legacyRecoveryRoute(seeded);
    assert.equal((await recover()).status, 409);
    await manager.settleBackgroundWork();
    assert.deepEqual(store.getRun(ids.run), before);
    assert.deepEqual(store.listSubmissions(ids.run), submissions);
    assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
  } finally { await manager.stop(); }
});

test("legacy recovery route refuses unavailable, closed, wrong-identity and changed-head PR reads", async () => {
  const seeded = await spentInspectorGrant();
  const { ids, store, manager } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const before = store.getRun(ids.run);
    const submissions = store.listSubmissions(ids.run);
    const valid = JSON.parse(readFileSync(recoveryPr, "utf8"));
    const recover = await legacyRecoveryRoute(seeded);
    rmSync(recoveryPr);
    for (const response of [null, { ...valid, state: "closed" }, { ...valid, number: valid.number + 1 },
      { ...valid, base: { repo: { full_name: "owner/other" } } }, { ...valid, head: { ...valid.head, sha: laterRefOid } }]) {
      if (response) writeFileSync(recoveryPr, JSON.stringify(response));
      assert.equal((await recover()).status, 409);
      await manager.settleBackgroundWork();
      assert.deepEqual(store.getRun(ids.run), before);
      assert.deepEqual(store.listSubmissions(ids.run), submissions);
      assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
    }
  } finally { await manager.stop(); }
});

test("legacy grant that selected the current head cannot recover from an ordinary later push", async () => {
  const seeded = await spentInspectorGrant();
  const { ids, store, manager } = seeded;
  try {
    await strandLegacyGrant(seeded, priorRefOid);
    const before = store.getRun(ids.run);
    const submissions = store.listSubmissions(ids.run);
    assert.equal((await manager.recoverStaleInspectorGrant(ids.run, "refuse", {
      grantRequestId: "legacy", submissionId: "stranded", staleHeadSha: priorRefOid, currentHeadSha: verifiedRecoveryOid,
    })).ok, false);
    assert.deepEqual(store.getRun(ids.run), before);
    assert.deepEqual(store.listSubmissions(ids.run), submissions);
    assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
  } finally { await manager.stop(); }
});

test("legacy B to A to B stays blocked even with a retained pre-grant review of B", async () => {
  const seeded = await spentInspectorGrant();
  const { key, ids, manager, store, now } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid, { returnedToPinnedHead: true });
    const ledger = getInspectorPr(key)!;
    assert.equal(ledger.headSha, verifiedRecoveryOid);
    assert.equal(ledger.lastReviewedAt, now + 8);
    const request = { grantRequestId: "legacy", submissionId: "stranded", staleHeadSha: priorRefOid, currentHeadSha: verifiedRecoveryOid };
    const before = store.getRun(ids.run);
    assert.equal((await manager.recoverStaleInspectorGrant(ids.run, "deny-aba", request)).ok, false);
    await manager.settleBackgroundWork();
    assert.deepEqual(store.getRun(ids.run), before);
    assert.equal(store.latestSubmission(ids.run)?.id, "stranded");
    assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
  } finally { await manager.stop(); }
});

test("a post-grant return to the witnessed head stays blocked when GitHub's clock is behind", async () => {
  const seeded = await spentInspectorGrant();
  const { ids, now, store, manager } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid, { returnedToPinnedHead: true });
    const [latest, anchor] = JSON.parse(readFileSync(branchActivity, "utf8"));
    // The daemon observed B, then A, then granted at now + 1010. GitHub's clock
    // is 5 seconds behind: its later return to B passes the old timestamp cutoff.
    const providerTime = (local: number) => new Date(now + local - 5_000).toISOString();
    writeFileSync(branchActivity, JSON.stringify([
      { ...latest, id: 103, timestamp: providerTime(1012) },
      { ...latest, id: 102, before: verifiedRecoveryOid, after: priorRefOid, timestamp: providerTime(9) },
      { ...latest, timestamp: providerTime(6) },
      anchor,
    ]));
    const before = store.getRun(ids.run);
    const submissions = store.listSubmissions(ids.run);
    const recover = await legacyRecoveryRoute(seeded);
    assert.equal((await recover()).status, 409);
    await manager.settleBackgroundWork();
    assert.deepEqual(store.getRun(ids.run), before);
    assert.deepEqual(store.listSubmissions(ids.run), submissions);
    assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
  } finally { await manager.stop(); }
});

test("legacy grant recovery fails closed on unavailable, inconsistent or time-ambiguous branch activity", async () => {
  const seeded = await spentInspectorGrant();
  const { ids, store, now, manager } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const request = { grantRequestId: "legacy", submissionId: "stranded", staleHeadSha: priorRefOid, currentHeadSha: verifiedRecoveryOid };
    const [valid, ...history] = JSON.parse(readFileSync(branchActivity, "utf8"));
    const submissions = store.listSubmissions(ids.run);
    rmSync(branchActivity);
    assert.equal((await manager.recoverStaleInspectorGrant(ids.run, "refuse", request)).ok, false);
    for (const response of [[], [{ ...valid, ref: "refs/heads/other" }], [{ ...valid, after: "unknown" }],
      [{ ...valid, timestamp: new Date(now + 1009).toISOString() }],
      [{ ...valid, pushed_at: new Date(now + 7).toISOString() }]]) {
      writeFileSync(branchActivity, JSON.stringify([...response, ...history]));
      assert.equal((await manager.recoverStaleInspectorGrant(ids.run, "refuse", request)).ok, false);
    }
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.status, "blocked");
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
    assert.deepEqual(store.listSubmissions(ids.run), submissions);
    assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
  } finally { await manager.stop(); }
});

test("a skewed GitHub clock requires contiguous ref history through PR creation", async () => {
  const seeded = await spentInspectorGrant();
  const { ids, now, store, manager } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const [tip, anchor] = JSON.parse(readFileSync(branchActivity, "utf8"));
    const prCreatedAt = Date.parse(JSON.parse(readFileSync(recoveryPr, "utf8")).created_at);
    const unique = { ...tip, timestamp: new Date(now - 5_000).toISOString() };
    const submissions = store.listSubmissions(ids.run);
    const recover = await legacyRecoveryRoute(seeded);
    for (const history of [
      [unique], // retained page ends before reaching an update older than PR creation
      [unique, { ...anchor, after: laterRefOid }],
      [unique, { ...anchor, id: unique.id }],
      [unique, { ...anchor, ref: "refs/heads/other" }],
      [unique, { ...anchor, timestamp: new Date(now - 4_000).toISOString() }],
      [unique, { ...anchor, timestamp: new Date(prCreatedAt - 999).toISOString() }],
      [{ ...unique, before: "0".repeat(40) }, anchor], // branch recreated after PR creation
    ]) {
      writeFileSync(branchActivity, JSON.stringify(history));
      assert.equal((await recover()).status, 409);
      assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
      assert.deepEqual(store.listSubmissions(ids.run), submissions);
      assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
    }
    writeFileSync(branchActivity, JSON.stringify([unique, { ...anchor, timestamp: new Date(prCreatedAt - 1_000).toISOString() }]));
    assert.equal((await recover()).status, 200);
    await manager.settleBackgroundWork();
    assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
    const receipt = store.listEvents(ids.run).find(e => e.kind === "inspector_stale_grant_recovered");
    assert.ok(receipt);
    assert.deepEqual((receipt.payload as { branchActivity: { refHistory: unknown } }).branchActivity.refHistory,
      { prCreatedAt, anchorActivityId: anchor.id, anchorChangedAt: prCreatedAt - 1_000, updatesChecked: 2 });
  } finally { await manager.stop(); }
});

test("a poll started before the grant requires a retained completed read before the grant", async () => {
  const seeded = await spentInspectorGrant();
  const { key, ids, now, store, manager } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const recover = await legacyRecoveryRoute(seeded);
    const submissions = store.listSubmissions(ids.run);
    const observation = { headSha: verifiedRecoveryOid, state: "OPEN" as const, draft: false, findings: [] };
    const grant = store.listEvents(ids.run).find(e => e.kind === "repair_rounds_granted")!;
    for (const at of [grant.timestamp, grant.timestamp + 1]) {
      recordCodeRabbit(key, observation, at);
      assert.equal((await recover()).status, 409);
    }
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
    assert.deepEqual(store.listSubmissions(ids.run), submissions);
    assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);

    // A later poll can overwrite the scan while preserving its earlier delivery claim.
    recordCodeRabbit(key, { ...observation, findings: [{ id: "thread", rootId: "root", url: "https://github.com/owner/repo",
      path: null, identity: "finding", resolved: false }] }, now + 8);
    const { observationId } = readCodeRabbit(key)!;
    assert.ok(claimCodeRabbit(key, { noteKey: "note", episodeKey: "episode" }, observationId, now + 9));
    recordCodeRabbit(key, observation, grant.timestamp + 1);
    assert.equal((await recover()).status, 200);
    await manager.settleBackgroundWork();
    assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
    const receipt = store.listEvents(ids.run).find(e => e.kind === "inspector_stale_grant_recovered");
    assert.ok(receipt);
    assert.deepEqual((receipt.payload as { completedObservation: unknown }).completedObservation,
      { source: "delivery_claim", observationId, at: now + 9 });
  } finally { await manager.stop(); }
});

for (const elapsedMs of [1_000, 999]) {
  test(`legacy recovery branch activity cutoff: ${elapsedMs} ms before the grant`, async () => {
    const seeded = await spentInspectorGrant();
    const { ids, store, manager } = seeded;
    try {
      await strandLegacyGrant(seeded, verifiedRecoveryOid);
      const grant = store.listEvents(ids.run).find(e => e.kind === "repair_rounds_granted");
      assert.ok(grant);
      const changedAt = grant.timestamp - elapsedMs;
      const [activity, ...history] = JSON.parse(readFileSync(branchActivity, "utf8"));
      writeFileSync(branchActivity, JSON.stringify([{ ...activity, timestamp: new Date(changedAt).toISOString() }, ...history]));
      const before = store.listSubmissions(ids.run);
      const recover = await legacyRecoveryRoute(seeded);
      const response = await recover();
      await manager.settleBackgroundWork();
      const submissions = store.listSubmissions(ids.run);
      const receipts = store.listEvents(ids.run).filter(e => e.kind === "inspector_stale_grant_recovered");
      if (elapsedMs === 1_000) {
        assert.equal(response.status, 200);
        assert.equal(submissions.length, before.length + 1);
        assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
        assert.equal(receipts.length, 1);
      } else {
        assert.equal(response.status, 409);
        assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
        assert.deepEqual(submissions, before);
        assert.equal(receipts.length, 0);
      }
    } finally { await manager.stop(); }
  });
}

test("legacy recovery accepts branch activity with only pushed_at and records its time", async () => {
  const seeded = await spentInspectorGrant();
  const { ids, store, manager, now } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const pushedAt = now + 7;
    const [, ...history] = JSON.parse(readFileSync(branchActivity, "utf8"));
    writeFileSync(branchActivity, JSON.stringify([{ id: 102, ref: "refs/heads/feature", before: priorRefOid,
      after: verifiedRecoveryOid, pushed_at: new Date(pushedAt).toISOString() }, ...history]));
    const recover = await legacyRecoveryRoute(seeded);
    assert.equal((await recover()).status, 200);
    await manager.settleBackgroundWork();
    assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
    const receipt = store.listEvents(ids.run).find(e => e.kind === "inspector_stale_grant_recovered");
    assert.ok(receipt);
    assert.deepEqual((receipt.payload as { branchActivity: unknown }).branchActivity, {
      prKey: seeded.key, repository: "author/fork", ref: "refs/heads/feature",
      headSha: verifiedRecoveryOid, activityId: 102, changedAt: pushedAt,
      refHistory: { prCreatedAt: now - 10_000, anchorActivityId: 99, anchorChangedAt: now - 12_000, updatesChecked: 2 },
    });
  } finally { await manager.stop(); }
});

test("legacy grant recovery refuses missing, overwritten and ambiguous pre-grant proof", async () => {
  const seeded = await spentInspectorGrant();
  const { key, ids, store, manager, now } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid);
    const request = { grantRequestId: "legacy", submissionId: "stranded", staleHeadSha: priorRefOid, currentHeadSha: verifiedRecoveryOid };
    for (const proof of [
      { headSha: verifiedRecoveryOid, lastReviewedAt: null },
      { headSha: verifiedRecoveryOid, lastReviewedAt: now + 4 }, // tied with the budget block
      { headSha: verifiedRecoveryOid, lastReviewedAt: now + 1010 }, // tied with the grant
      { headSha: verifiedRecoveryOid, lastReviewedAt: now + 1013 }, // a subsequent review replaced the witness
      { headSha: "different", lastReviewedAt: now + 8 },
    ]) {
      updateInspectorPr(key, proof, now + 1014);
      assert.equal((await manager.recoverStaleInspectorGrant(ids.run, "refuse", request)).ok, false);
    }
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
    assert.equal(store.latestSubmission(ids.run)?.id, "stranded");
    assert.equal(store.listEvents(ids.run).some(e => e.kind === "inspector_stale_grant_recovered"), false);
  } finally { await manager.stop(); }
});

test("a legacy grant can use a delayed pre-grant observation without treating it as a review", async () => {
  const seeded = await spentInspectorGrant();
  const { ids, store, manager, now } = seeded;
  try {
    await strandLegacyGrant(seeded, verifiedRecoveryOid, { delayedObservation: true });
    const result = await manager.recoverStaleInspectorGrant(ids.run, "recover", {
      grantRequestId: "legacy", submissionId: "stranded", staleHeadSha: priorRefOid, currentHeadSha: verifiedRecoveryOid,
    });
    assert.ok(result.ok);
    await manager.settleBackgroundWork();
    const receipt = store.listEvents(ids.run).find(e => e.kind === "inspector_stale_grant_recovered");
    assert.ok(receipt);
    assert.deepEqual((receipt.payload as { preGrantWitness: unknown }).preGrantWitness,
      { source: "gate_observation", observedAt: now + 8, headSha: verifiedRecoveryOid });
    assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_review");
  } finally { await manager.stop(); }
});

test("explicit legacy-grant recovery uses remaining budget and retains both submission audits", async () => {
  const seeded = await spentInspectorGrant();
  const { key, ids, manager, store, now, registry } = seeded;
  try {
    const stranded = await strandLegacyGrant(seeded, verifiedRecoveryOid);
    assert.equal(manager.recheckInspector(ids.run, "ordinary").ok, false);
    const request = { grantRequestId: "legacy", submissionId: "stranded", staleHeadSha: priorRefOid, currentHeadSha: verifiedRecoveryOid };
    for (const invalid of [{ grantRequestId: "other" }, { submissionId: "failed-sub" },
      { staleHeadSha: "different" }, { currentHeadSha: "failed" }, { currentHeadSha: "unobserved" }]) {
      assert.equal((await manager.recoverStaleInspectorGrant(ids.run, "recover", { ...request, ...invalid })).ok, false);
    }
    const recover = await legacyRecoveryRoute(seeded);
    const recovered = await recover();
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).idempotent, false);
    await manager.settleBackgroundWork();
    const committedSubmissions = store.listSubmissions(ids.run);
    const committedEvents = store.listEvents(ids.run);
    assert.equal((await recover("different-replacement")).status, 409);
    assert.deepEqual(store.listSubmissions(ids.run), committedSubmissions);
    assert.deepEqual(store.listEvents(ids.run), committedEvents);
    rmSync(branchActivity); // A replay uses the committed receipt even during an outage.
    const replay = await recover();
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).idempotent, true);
    await manager.settleBackgroundWork();
    assert.deepEqual(store.getSubmission("stranded"), stranded.submission);
    assert.equal(store.latestSubmission(ids.run)?.prHeadSha, verifiedRecoveryOid);
    assert.equal(store.latestSubmission(ids.run)?.round, 4);
    assert.deepEqual(store.latestSubmission(ids.run)?.context, {
      newHeadSha: verifiedRecoveryOid, failedHeadSha: "failed", priorFindingFingerprints: ["prior-finding"],
      bypassReason: "Published GitHub Inspector-only findings policy",
    });
    assert.equal(store.getRun(ids.run)?.maxRepairRounds, 4);
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_clean_review");
    const receipts = store.listEvents(ids.run).filter(e => e.kind === "inspector_stale_grant_recovered");
    assert.equal(receipts.length, 1);
    const [receipt] = receipts;
    assert.ok(receipt);
    assert.deepEqual((receipt.payload as { branchActivity: unknown }).branchActivity, {
      prKey: key, repository: "author/fork", ref: "refs/heads/feature", headSha: verifiedRecoveryOid, activityId: 101, changedAt: now + 6,
      refHistory: { prCreatedAt: now - 10_000, anchorActivityId: 99, anchorChangedAt: now - 12_000, updatesChecked: 2 },
    });
    assert.deepEqual((receipt.payload as { preGrantWitness: unknown }).preGrantWitness,
      { source: "inspector_review", observedAt: now + 8, headSha: verifiedRecoveryOid });
    registry.inspectionUpdated(key, "another", "OPEN", now + 1015);
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_head_mismatch");
    assert.equal((await manager.recoverStaleInspectorGrant(ids.run, "again", request)).ok, false);
  } finally { await manager.stop(); }
});

// ---- Phase 5: a head matching a passed Local Inspector review completes without GitHub ----


const REVIEWED_TREE = "a".repeat(40);
const OTHER_TREE = "b".repeat(40);

async function seedLocal(over: SeedOptions & { trees?: Record<string, string> } = {}) {
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: true });
  const trees = over.trees ?? {};
  const seeded = await seed({
    localInspector: { status: "passed", publicationTree: REVIEWED_TREE, baseRef: "refs/remotes/origin/main" },
    resolveCommitTree: async (_root, commit) => trees[commit] ?? REVIEWED_TREE,
    ...over,
  });
  setInspectorConfig({ localReview: true });
  updateInspectorPr(seeded.key, { baseRefName: "main" }, Date.now());
  return seeded;
}

function localTeardown(seeded: Awaited<ReturnType<typeof seed>>) {
  return async () => {
    await seeded.manager.stop();
    setInspectorConfig({ localReview: false });
    setShippingConfig({ repoAllowlist: [] });
    applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: false });
  };
}

async function seedPendingPublication(t: TestContext, over: SeedOptions = {}) {
  // Leave the action observer stopped. The test owns when the publication receipt arrives.
  const seeded = await seedLocal({ adopted: false, skipGateEntry: true, startManager: false, ...over });
  t.after(localTeardown(seeded));
  const { ids, store, key, url, head, manager, now } = seeded;
  const binding = store.getBinding(ids.binding)!;
  const deliveryId = `pr-delivery-${serial}`;
  const actionState = {
    wait: "working" as const, deliveryId,
    anchor: { deliveryId, sessionId: ids.session, noteKey: binding.noteKey, deliveredAt: now, transcriptBytes: null },
    pickedUpAt: now, settledAt: null, expectation: null, continuationSubmissionId: null, blocked: null,
  };
  const attempt = store.insertAttempt({
    id: `pr-action-${serial}`, submissionId: ids.submission, nodeId: "pull-request",
    attempt: 1, state: "waiting", persona: null, inputFingerprint: "publication", now,
    sessionAction: { sourceSessionActionId: "pr", sourceRevision: 1, name: "Pull Request",
      description: "Publish the reviewed change", promptMarkdown: "Open or update the pull request",
      requiredSkillId: null, completion: { kind: "pull_request" } },
    sessionActionState: actionState,
  });
  const payload = "Publish the reviewed change";
  store.prepareDelivery({ id: deliveryId, runId: ids.run, submissionId: ids.submission, kind: "session_action",
    nodeAttemptId: attempt.id, sessionId: ids.session, noteKey: binding.noteKey, payload,
    payloadSha256: createHash("sha256").update(payload).digest("hex") }, now);
  store.setDeliveryState(deliveryId, "delivered", null, now);
  store.setRunState(ids.run, "waiting_for_action", "session_action", null, now);
  assert.ok(adoptInspectorPr({
    ...inspectorPr(key, url, ids.session, now), noteKey: binding.noteKey, observedHeadSha: head, headRefName: "feature",
  }));
  updateInspectorPr(key, { observedHeadRepository: "owner/repo" }, now);
  const expectation = {
    kind: "pull_request" as const, pullRequestKey: key, pullRequestUrl: url,
    pullRequestNumber: Number(key.split("#")[1]), repositoryRoot: "/repo", branch: "feature",
    expectedHeadOid: null, acceptedContentTreeOid: REVIEWED_TREE, observedAt: now,
  };
  return {
    ...seeded, binding, attempt, actionState, expectation,
    ask: () => manager.inspectorLocalReview(key, { headSha: head, baseRefName: "main" }),
  };
}

type PendingPublication = Awaited<ReturnType<typeof seedPendingPublication>>;

function bindPublicationSessionInAnotherSlot({ store, binding, ids, now }: PendingPublication): void {
  // The delivery's note still has an active binding even if this run's binding changed.
  store.insertBinding({ ...binding, id: `${binding.id}-sibling`, sessionId: ids.session, repoRoot: "/another-slot", now });
}

const publicationMismatches: Array<[string, (fixture: PendingPublication) => void]> = [
  ["the checkout of the adopting session changed", ({ key }) => {
    db.prepare("UPDATE inspector_prs SET cwd = '/old-checkout' WHERE key = ?").run(key);
  }],
  ["the adopted note belongs to another conversation", ({ key, store, attempt, actionState, now }) => {
    const noteKey = "other-conversation";
    db.prepare("UPDATE inspector_prs SET note_key = ? WHERE key = ?").run(noteKey, key);
    store.updateSessionActionState(attempt.id, { ...actionState, anchor: { ...actionState.anchor, noteKey } }, now);
  }],
  ["the PR head is on a different branch", ({ key, now }) => {
    updateInspectorPr(key, { headRefName: "other-branch" }, now);
  }],
  ["a later push changed the observed head, even on the same tree", ({ key, now }) => {
    updateInspectorPr(key, { observedHeadSha: "later-head" }, now);
  }],
  ["the PR head belongs to a different repository", ({ key, now }) => {
    updateInspectorPr(key, { observedHeadRepository: "other/repo" }, now);
  }],
  ["the waiting action is not a Pull Request action", ({ attempt }) => {
    db.prepare("UPDATE workflow_node_attempts SET session_action_snapshot_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...attempt.sessionAction, completion: { kind: "session_turn" } }), attempt.id);
  }],
  ["the action has no delivery anchor", ({ store, attempt, actionState, now }) => {
    store.updateSessionActionState(attempt.id, { ...actionState, anchor: null }, now);
  }],
  ["the action delivery belongs to another conversation", ({ store, attempt, actionState, now }) => {
    store.updateSessionActionState(attempt.id,
      { ...actionState, anchor: { ...actionState.anchor, noteKey: "other-conversation" } }, now);
  }],
  ["the action already expects another PR", ({ store, attempt, actionState, expectation, now }) => {
    store.updateSessionActionState(attempt.id, { ...actionState, expectation: {
      ...expectation, pullRequestKey: "owner/repo#9", pullRequestUrl: "https://github.com/owner/repo/pull/9", pullRequestNumber: 9,
    } }, now);
  }],
  ["the PR was adopted before the action was delivered", ({ key, now }) => {
    db.prepare("UPDATE inspector_prs SET adopted_at = ? WHERE key = ?").run(now - 1, key);
  }],
  ["the run is no longer waiting for the action", ({ store, ids, now }) => {
    store.setRunState(ids.run, "running", "persona_review", null, now);
  }],
  ["the run is bound to a different session", fixture => {
    bindPublicationSessionInAnotherSlot(fixture);
    db.prepare("UPDATE workflow_bindings SET session_id = 'other-session' WHERE id = ?").run(fixture.binding.id);
  }],
  ["the run's binding is archived", fixture => {
    bindPublicationSessionInAnotherSlot(fixture);
    db.prepare("UPDATE workflow_bindings SET state = 'archived' WHERE id = ?").run(fixture.binding.id);
  }],
  ["the binding's repository root differs from the adopted root", ({ binding }) => {
    db.prepare("UPDATE workflow_bindings SET session_repo_root = '/other-repo' WHERE id = ?").run(binding.id);
  }],
  ["the binding's scoped checkout differs from the adopted checkout", ({ binding }) => {
    db.prepare("UPDATE workflow_bindings SET repo_root = '/other-repo', session_cwd = '/other-checkout' WHERE id = ?").run(binding.id);
  }],
  ["the workflow's completion policy is not Inspector", ({ ids }) => {
    db.prepare("UPDATE workflow_versions SET completion_policy_json = ? WHERE id = ?")
      .run(JSON.stringify({ kind: "none" }), ids.version);
  }],
];

for (const [reason, change] of publicationMismatches) {
  test(`the Inspector does not defer publication when ${reason}`, async t => {
    const resolveCommitTree = t.mock.fn(async () => REVIEWED_TREE);
    const fixture = await seedPendingPublication(t, { resolveCommitTree });
    assert.equal(await fixture.ask(), "publication_pending", "control: the same reviewed publication qualifies before the change");
    assert.equal(resolveCommitTree.mock.callCount(), 1);
    change(fixture);
    assert.equal(await fixture.ask(), null);
    assert.equal(resolveCommitTree.mock.callCount(), 1, "the mismatched action does not trigger another tree lookup");
  });
}

for (const retargeted of [false, true]) {
  test(`the Inspector defers an attached checkout ${retargeted ? "after" : "before"} adoption is retargeted`, async t => {
    const { execFileSync } = await import("node:child_process");
    const checkout = tempDir("mission-inspector-attached-");
    t.after(() => rmSync(checkout, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { stdio: "pipe" });
    git("init", "--initial-branch=attached");
    git("remote", "add", "origin", "https://github.com/owner/repo.git");
    const resolveCommitTree = t.mock.fn(async (root: string) => {
      assert.equal(root, checkout);
      return REVIEWED_TREE;
    });
    const { ask, key, binding, now } = await seedPendingPublication(t, { resolveCommitTree });
    db.prepare("UPDATE workflow_bindings SET repo_root = ?, session_repo_root = ?, session_cwd = ? WHERE id = ?")
      .run(checkout, checkout, checkout, binding.id);
    updateInspectorPr(key, { headRefName: "attached" }, now);
    if (retargeted) assert.ok(retargetInspectorPrCheckout(key, checkout, checkout, now));

    assert.equal(await ask(), "publication_pending", "the attached branch has the matching local pass");
    assert.equal(resolveCommitTree.mock.callCount(), 1);
    if (!retargeted) {
      git("remote", "set-url", "origin", "https://github.com/other/repo.git");
      assert.equal(await ask(), null, "the primary adoption cannot vouch for an unrelated origin");
      git("remote", "set-url", "origin", "https://github.com/owner/repo.git");
    }
    git("symbolic-ref", "HEAD", "refs/heads/other-branch");
    assert.equal(await ask(), null, "a different branch in the attached checkout cannot defer review");
    assert.equal(resolveCommitTree.mock.callCount(), 1);
  });
}

test("the Inspector does not look for a pending publication with Local review switched off", async t => {
  const fixture = await seedPendingPublication(t);
  assert.equal(await fixture.ask(), "publication_pending");
  const waiting = t.mock.method(fixture.store, "waitingActionAttemptsForSession");
  setInspectorConfig({ localReview: false });
  assert.equal(await fixture.ask(), null);
  assert.equal(waiting.mock.callCount(), 0);
});

for (const transition of ["records ownership", "becomes blocked"] as const) {
  test(`the Inspector re-evaluates an action that ${transition} during the tree lookup`, async t => {
    const treeRequested = deferred();
    const releaseTree = deferred();
    const fixture = await seedPendingPublication(t, { resolveCommitTree: async () => {
      treeRequested.resolve();
      await releaseTree.promise;
      return REVIEWED_TREE;
    } });
    const { store, key, ids, head, attempt, actionState, expectation, now } = fixture;
    assert.deepEqual(store.localReviewOwners(key), [], "adoption alone did not establish ownership");
    const match = fixture.ask();
    await Promise.race([treeRequested.promise, match.then(() => assert.fail("publication never reached the tree lookup"))]);
    try {
      if (transition === "records ownership") {
        assert.ok(store.updateSessionActionState(attempt.id, { ...actionState, expectation }, now));
        assert.deepEqual(store.localReviewOwners(key).map(run => run.id), [ids.run]);
      } else {
        assert.ok(store.blockSessionActionAttempt({ attemptId: attempt.id, code: "capture_failed",
          detail: "Publication could not be verified", now }));
      }
    } finally {
      releaseTree.resolve();
    }
    if (transition === "records ownership") {
      assert.partialDeepStrictEqual(await match, { submissionId: ids.submission, headSha: head, treeOid: REVIEWED_TREE });
    } else {
      assert.equal(await match, null);
    }
  });
}

function gateOf(seeded: Awaited<ReturnType<typeof seed>>): WorkflowInspectorGateState {
  return seeded.store.getRun(seeded.ids.run)!.gateState as unknown as WorkflowInspectorGateState;
}

for (const path of ["github", "local"] as const) {
  test(`legacy Inspector holds ${path} completion when required evidence is blocked during readback`, async t => {
    const seeded = path === "local" ? await seedLocal() : await seed();
    const { manager, store, registry, ids, head, key } = seeded;
    t.after(path === "local" ? localTeardown(seeded) : () => manager.stop());
    if (path === "github") {
      updateInspectorPr(key, {
        headSha: head, cleanReviewHeadSha: head, lastAttemptSha: head,
        reviewPosture: "live", round: 1, lastReviewedAt: Date.now(),
      }, Date.now());
    }
    const read = manager.pullRequestWriting.readback;
    let reads = 0;
    t.mock.method(manager.pullRequestWriting, "readback", async (...args: Parameters<typeof read>) => {
      const result = await read(...args);
      if (++reads === 1) {
        assert.ok(registry.reportBlocker(ids.session, {
          kind: "dependency", reason: "Required attachment upload failed", waitingOn: "GitHub",
          resumeWhen: "Rendered proof verified", referenceUrl: null, details: null,
        }).ok);
      }
      return result;
    });
    signal(seeded, head);
    await settleGate(seeded);
    const cleanEvents = () => store.listEvents(ids.run).filter(event => event.kind === "inspector_gate_clean");
    assert.ok(registry.getBlocker(ids.session));
    assert.equal(store.getRun(ids.run)?.status, "waiting_for_inspector");
    assert.equal(cleanEvents().length, 0);
    assert.equal(await manager.mergeGate(key), "pending");

    const heldReads = reads;
    assert.ok(registry.clearBlocker(ids.session, "operator"));
    await settleGate(seeded);
    assert.ok(reads > heldReads, "clearing the blocker must trigger a fresh publication read");
    assert.equal(store.getRun(ids.run)?.status, "completed");
    assert.equal(cleanEvents().length, 1);
    assert.equal(store.listSubmissions(ids.run).length, 1);
  });
}

test("after snapshot cleanup a head whose tree matches the passed local review completes the gate with no GitHub review", async (t) => {
  const { repository } = await import("./helpers/local-inspector-accounting-fixture.ts");
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const seeded = await seedLocal({ snapshotCheckout: source.repo, head: source.head,
    localInspector: { status: "passed", publicationTree: source.tree, baseRef: "refs/remotes/origin/main" },
    trees: { [source.head]: source.tree } });
  t.after(localTeardown(seeded));
  await waitForSnapshotRemoval(seeded.snapshotPath!);
  // Nothing on the ledger: no GitHub round, no reviewed head, no clean publication.
  assert.equal(getInspectorPr(seeded.key)?.headSha, null);
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "a matched head did not complete the gate");
  const gate = gateOf(seeded);
  assert.deepEqual(gate.localReview, {
    submissionId: seeded.ids.submission, attemptId: `local-attempt-${serial}`, headSha: seeded.head,
    treeOid: source.tree, baseRef: "refs/remotes/origin/main",
  });
  assert.equal(gate.targetHeadSha, seeded.head);
  const clean = seeded.store.listEvents(seeded.ids.run).find((event) => event.kind === "inspector_gate_clean");
  assert.equal((clean?.payload as { path?: string } | undefined)?.path, "local");
  assert.equal(getInspectorPr(seeded.key)?.round, 0, "the gate asked GitHub for nothing");
  assert.deepEqual(seeded.store.listDeliveries(seeded.ids.run), []);
});

test("a later commit with the same tree and base still matches the local review", async (t) => {
  const later = "later-commit-same-tree";
  const seeded = await seedLocal();
  t.after(localTeardown(seeded));
  signal(seeded, later);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "a re-created commit lost the match");
  assert.equal(gateOf(seeded).localReview?.headSha, later);
  assert.equal(gateOf(seeded).targetHeadSha, later);
});

test("a head whose tree differs keeps the head_mismatch wait and its GitHub review", async (t) => {
  const pushed = "repair-push-new-tree";
  const seeded = await seedLocal({ trees: { [pushed]: OTHER_TREE } });
  t.after(localTeardown(seeded));
  signal(seeded, pushed);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_head_mismatch",
    "a different tree was not refused as another head");
  assert.equal(gateOf(seeded).localReview, undefined);
  assert.equal(gateOf(seeded).waitReason, "head_mismatch");
});

test("the matching tree on a different base is another head", async (t) => {
  const seeded = await seedLocal();
  t.after(localTeardown(seeded));
  updateInspectorPr(seeded.key, { baseRefName: "release" }, Date.now());
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_review",
    "a different base did not fall back to the GitHub review");
  assert.equal(gateOf(seeded).localReview, undefined);
});

for (const fallback of ["skipped", "failed", "local-review-off", "no-stage"] as const) {
  test(`a ${fallback} local review keeps the GitHub review path`, async (t) => {
    const seeded = await seedLocal(fallback === "no-stage" ? { localInspector: undefined }
      : fallback === "local-review-off" ? {}
      : { localInspector: { status: fallback, publicationTree: REVIEWED_TREE, baseRef: "refs/remotes/origin/main" } });
    t.after(localTeardown(seeded));
    if (fallback === "local-review-off") setInspectorConfig({ localReview: false });
    signal(seeded, seeded.head);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_review",
      "the gate did not wait for the GitHub review");
    assert.equal(gateOf(seeded).localReview, undefined);
    // And the GitHub review completes it as today, recording the path it took.
    updateInspectorPr(seeded.key, { headSha: seeded.head, reviewPosture: "live", round: 1, lastAttemptSha: seeded.head,
      reviewComplete: true, cleanReviewHeadSha: seeded.head }, Date.now());
    signal(seeded, seeded.head);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "the GitHub review did not complete the gate");
    const clean = seeded.store.listEvents(seeded.ids.run).find((event) => event.kind === "inspector_gate_clean");
    assert.equal((clean?.payload as { path?: string } | undefined)?.path, "github");
  });
}

// A version may carry more than one Local Inspector node. The match needs every one of them
// passed on the same tree and base; one pass among several is not a local review of the head.
const PASSED_ON_MAIN: LocalInspectorSeed = { status: "passed", publicationTree: REVIEWED_TREE, baseRef: "refs/remotes/origin/main" };

test("merge gates and local review avoid full payload reads and observe changes without a timestamp bump", async t => {
  const seeded = await seedLocal();
  t.after(localTeardown(seeded));
  const { store, manager, ids, key } = seeded;
  const run = store.getRun(ids.run)!;
  const version = store.getWorkflowVersionById(run.workflowVersionId)!;
  const expected = store.localReviewState(run.id, version);
  assert.equal(expected.kind, "passed");
  assert.equal(await manager.mergeGate(key), "pending");
  const fullReads = [
    t.mock.method(store, "listBindings"), t.mock.method(store, "getWorkflowVersionById"),
    t.mock.method(store, "activeRunForBinding"), t.mock.method(store, "latestSubmission"),
    t.mock.method(store, "listAttempts"),
  ];
  for (let pass = 0; pass < 3; pass++) {
    assert.equal(await manager.mergeGate(key), "pending");
    assert.deepEqual(store.localReviewState(run.id, version), expected);
  }
  for (const read of fullReads) assert.equal(read.mock.callCount(), 0);
  db.prepare("UPDATE workflow_node_attempts SET output_json = '{}' WHERE id = ?").run(expected.match.attemptId);
  assert.equal(store.localReviewState(run.id, version).kind, "none");
  const gate = gateOf(seeded);
  const updateGate = db.prepare("UPDATE workflow_runs SET gate_state_json = ? WHERE id = ?");
  updateGate.run(JSON.stringify({ ...gate, prKey: "owner/repo#9999" }), run.id);
  assert.equal(await manager.mergeGate(key), "none");
  updateGate.run(JSON.stringify(gate), run.id);
  assert.equal(await manager.mergeGate(key), "pending");
  db.prepare("UPDATE workflow_bindings SET state = 'archived' WHERE id = ?").run(run.bindingId);
  assert.equal(await manager.mergeGate(key), "none");
});

test("local review reuses large and non-passing decisions until the exact output changes", async t => {
  const { WorkflowCheckOutcomeSchema, WorkflowJsonSchema } = await import("../src/shared/protocol.ts");
  const seeded = await seedLocal();
  t.after(localTeardown(seeded));
  const { store, ids } = seeded;
  const version = store.getWorkflowVersionById(ids.version)!;
  const read = () => store.localReviewState(ids.run, version);
  const expected = read();
  assert.equal(expected.kind, "passed");
  const id = expected.match.attemptId;
  const original = db.prepare("SELECT output_json FROM workflow_node_attempts WHERE id=?").get(id)!;
  const large = { ...JSON.parse(String(original.output_json)), command: ["x".repeat(70_000)] };
  const write = db.prepare("UPDATE workflow_node_attempts SET output_json=? WHERE id=?");
  const payloads = t.mock.method(WorkflowJsonSchema, "safeParse");
  const outcomes = t.mock.method(WorkflowCheckOutcomeSchema, "safeParse");
  for (const status of ["passed", "failed", "passed"]) {
    write.run(JSON.stringify({ ...large, status }), id);
    for (let i = 0; i < 5; i++) assert.deepEqual(read(), status === "passed" ? expected : { kind: "none" });
  }
  t.diagnostic(`Local review: 15 reads across 3 large outputs, JSON validations ${payloads.mock.callCount()}, outcome validations ${outcomes.mock.callCount()}`);
  assert.equal(outcomes.mock.callCount(), 3);
  assert.equal(payloads.mock.callCount(), 3);
});

test("two Local Inspector nodes that both passed the same tree and base complete the gate locally", async (t) => {
  const seeded = await seedLocal({ localInspectors: [PASSED_ON_MAIN, PASSED_ON_MAIN] });
  t.after(localTeardown(seeded));
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "two matching passes did not complete the gate");
  const gate = gateOf(seeded);
  assert.equal(gate.localReview?.treeOid, REVIEWED_TREE);
  assert.equal(gate.localReview?.headSha, seeded.head);
  const clean = seeded.store.listEvents(seeded.ids.run).find((event) => event.kind === "inspector_gate_clean");
  assert.equal((clean?.payload as { path?: string } | undefined)?.path, "local");
  assert.equal(getInspectorPr(seeded.key)?.round, 0);
});

for (const [name, second] of [
  ["skipped", { ...PASSED_ON_MAIN, status: "skipped" }],
  ["failed", { ...PASSED_ON_MAIN, status: "failed" }],
  ["passed on a different tree", { ...PASSED_ON_MAIN, publicationTree: OTHER_TREE }],
  ["passed on a different base", { ...PASSED_ON_MAIN, baseRef: "refs/remotes/origin/release" }],
] as const satisfies ReadonlyArray<readonly [string, LocalInspectorSeed]>) {
  test(`a second Local Inspector node ${name} keeps the GitHub review though the first passed`, async (t) => {
    const { repository } = await import("./helpers/local-inspector-accounting-fixture.ts");
    const source = repository();
    t.after(() => rmSync(source.repo, { recursive: true, force: true }));
    const seeded = await seedLocal({ snapshotCheckout: source.repo, localInspectors: [PASSED_ON_MAIN, second] });
    t.after(localTeardown(seeded));
    // The pull request's tree equals the first node's reviewed tree, so only the second decides.
    assert.equal(await seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" }), null);
    signal(seeded, seeded.head);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_review",
      "the gate completed on one passed node of two");
    assert.equal(gateOf(seeded).localReview, undefined);
    assert.notEqual(seeded.store.getRun(seeded.ids.run)?.status, "completed");
    assert.equal(seeded.store.getSubmission(seeded.ids.submission)?.status, "completed");
    assert.equal(seeded.store.hasActiveRepositoryClaim(seeded.ids.submission), false,
      "GitHub review of the published head can continue after the local round releases its snapshot");
    await waitForSnapshotRemoval(seeded.snapshotPath!);
  });
}

test("a repository holding the merge grant now takes the local path for a matching head", async (t) => {
  const seeded = await seedLocal();
  t.after(localTeardown(seeded));
  // Shipping accepts a matching local review as merge provenance, so the merge grant no longer
  // keeps the GitHub review: the gate and the worker take the same local path as anywhere else.
  setShippingConfig({ repoAllowlist: ["/repo"] });
  assert.equal((await seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" }))?.treeOid,
    REVIEWED_TREE, "the worker sees the match in a merge-grant repository");
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed",
    "a merge-grant repository did not complete on the local review");
  assert.equal(gateOf(seeded).localReview?.treeOid, REVIEWED_TREE);
});

test("the manager's one match answer is what the worker asks, before and after the gate completes", async (t) => {
  const seeded = await seedLocal({ trees: { "other-tree-head": OTHER_TREE } });
  t.after(localTeardown(seeded));
  const ask = (headSha: string, baseRefName: string | null = "main") =>
    seeded.manager.localReviewMatch(seeded.key, { headSha, baseRefName });
  assert.equal((await ask(seeded.head))?.treeOid, REVIEWED_TREE, "the worker sees the match before the gate pins");
  assert.equal(await ask("other-tree-head"), null);
  assert.equal(await ask(seeded.head, null), null);
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "the gate did not complete");
  assert.equal((await ask(seeded.head))?.headSha, seeded.head, "a completed run still answers for its pull request");
});

test("a restart keeps the recorded local path", async (t) => {
  const seeded = await seedLocal();
  t.after(localTeardown(seeded));
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "the gate did not complete");
  const before = gateOf(seeded);
  await seeded.manager.stop();
  seeded.manager.start();
  signal(seeded, seeded.head);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "completed");
  assert.deepEqual(gateOf(seeded).localReview, before.localReview);
});

test("a newer run still mid-review does not hide a head an earlier run passed locally", async (t) => {
  const seeded = await seedLocal();
  t.after(localTeardown(seeded));
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "the first run did not complete locally");
  // A later run on the same pull request has pinned it, but its own review has not run yet.
  const later = `${seeded.ids.run}-later`;
  const clone = (table: string, id: string, patch: Record<string, unknown>) => {
    const row = { ...(db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown>), ...patch };
    db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`)
      .run(...(Object.values(row) as Array<string | number | null>));
  };
  const first = db.prepare(`SELECT started_at FROM workflow_runs WHERE id = ?`).get(seeded.ids.run) as { started_at: number };
  clone("workflow_runs", seeded.ids.run, { id: later, trigger_key: `${later}-trigger`, status: "waiting_for_inspector",
    current_phase: "inspector_awaiting_fresh_observation", started_at: first.started_at + 1000, completed_at: null });
  clone("workflow_submissions", seeded.ids.submission, { id: `${later}-submission`, run_id: later,
    trigger_key: `${later}-submission-trigger` });
  assert.equal(seeded.store.listAttempts(`${later}-submission`).length, 0);
  assert.equal(seeded.store.listRunsNamingGatePr(seeded.key)[0]?.id, later, "the later run is the newest owner");
  const match = await seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" });
  assert.equal(match?.submissionId, seeded.ids.submission, "the earlier run's passed review still vouches for the head");
});

for (const later of ["skipped", "failed"] as const) {
  test(`a later ${later} Local Inspector attempt supersedes an earlier pass on the same node`, async (t) => {
    const seeded = await seedLocal();
    t.after(localTeardown(seeded));
    // A retry of the same node on the same submission, recorded after the pass. The node's
    // current answer is the later attempt, so the earlier pass must not vouch for any head.
    const at = Date.now();
    seeded.store.insertAttempt({ id: `local-attempt-${serial}-retry`, submissionId: seeded.ids.submission,
      nodeId: "local-inspector", attempt: 2, state: "running", persona: null, inputFingerprint: `local-${serial}-retry`, now: at });
    seeded.store.finishAttempt(`local-attempt-${serial}-retry`, { state: "completed", output: workflowJson({
      slot: "inspector", status: later, command: null, exitCode: null, output: "", truncatedBytes: 0,
      artifacts: [], timeoutMs: null, note: `Local Inspector ${later}.`,
      localInspector: { status: later, publicationTree: REVIEWED_TREE, baseRef: "refs/remotes/origin/main",
        mergeBase: "m".repeat(40), blockingSeverity: "major", findingCount: later === "failed" ? 1 : 0 },
    }) }, at);
    const attempts = seeded.store.listAttempts(seeded.ids.submission).filter((row) => row.nodeId === "local-inspector");
    assert.deepEqual(attempts.map((row) => row.attempt), [1, 2], "the pass is first and the retry is the node's latest");

    assert.equal(await seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" }), null,
      "the earlier pass does not match once a later attempt did not pass");
    signal(seeded, seeded.head);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_review",
      "the gate did not stay on the GitHub review path");
    assert.equal(gateOf(seeded).localReview, undefined);
    assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_inspector");
  });
}

test("a pushed head whose Git tree cannot be resolved keeps the GitHub review path", async (t) => {
  const asked: string[] = [];
  const seeded = await seedLocal({
    resolveCommitTree: async (_root, commit) => {
      asked.push(commit);
      throw new Error(`fatal: bad object ${commit}`);
    },
  });
  t.after(localTeardown(seeded));
  // The rejection is no match, never an exception: the worker's question answers null...
  assert.equal(await seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" }), null);
  // ...and the gate goes on to wait for the GitHub review instead of failing the evaluation.
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_review",
    "an unresolvable tree did not fall back to the GitHub review");
  assert.ok(asked.includes(seeded.head), "the gate did try to resolve the pushed head's tree");
  assert.equal(gateOf(seeded).localReview, undefined);
  assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_inspector");
  assert.equal(seeded.store.listEvents(seeded.ids.run).some((event) => event.kind === "inspector_adapter_error"), false,
    "the resolution failure did not surface as a gate error");
});

/** Copy a row of `table` under new values, for building a second run on the same pull request. */
function cloneRow(table: string, id: string, patch: Record<string, unknown>): void {
  const row = { ...(db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown>), ...patch };
  db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`)
    .run(...(Object.values(row) as Array<string | number | null>));
}

/**
 * A newer run on the same pull request, after the seeded run completed locally. `stage: false`
 * pins it to a version whose graph has no Local Inspector node; `attempt` records that node's
 * latest outcome on the newer run's submission.
 */
async function newerRunOnSamePullRequest(
  seeded: Awaited<ReturnType<typeof seed>>,
  options: { stage: boolean; attempt?: "failed" | "skipped"; status?: "cancelled" | "failed" },
): Promise<string> {
  const later = `${seeded.ids.run}-newer`;
  const first = db.prepare(`SELECT started_at FROM workflow_runs WHERE id = ?`).get(seeded.ids.run) as { started_at: number };
  let versionId = seeded.ids.version;
  if (!options.stage) {
    versionId = `${seeded.ids.version}-no-stage`;
    const graph = JSON.parse((db.prepare(`SELECT graph_json FROM workflow_versions WHERE id = ?`)
      .get(seeded.ids.version) as { graph_json: string }).graph_json) as { nodes: Array<{ kind: string }> };
    graph.nodes = graph.nodes.filter((node) => node.kind !== "check");
    cloneRow("workflow_versions", seeded.ids.version, { id: versionId, version: 2, graph_json: JSON.stringify(graph) });
  }
  cloneRow("workflow_runs", seeded.ids.run, { id: later, trigger_key: `${later}-trigger`, workflow_version_id: versionId,
    status: options.status ?? "waiting_for_inspector",
    current_phase: options.status ? "cancelled" : "inspector_awaiting_fresh_observation",
    started_at: first.started_at + 1000, completed_at: options.status ? first.started_at + 2000 : null });
  cloneRow("workflow_submissions", seeded.ids.submission, { id: `${later}-submission`, run_id: later,
    trigger_key: `${later}-submission-trigger` });
  if (options.attempt) {
    const at = Date.now();
    seeded.store.insertAttempt({ id: `${later}-local`, submissionId: `${later}-submission`, nodeId: "local-inspector",
      attempt: 1, state: "running", persona: null, inputFingerprint: `${later}-local`, now: at });
    seeded.store.finishAttempt(`${later}-local`, { state: "completed", output: workflowJson({
      slot: "inspector", status: options.attempt, command: null, exitCode: null, output: "", truncatedBytes: 0,
      artifacts: [], timeoutMs: null, note: `Local Inspector ${options.attempt}.`,
      localInspector: { status: options.attempt, publicationTree: REVIEWED_TREE, baseRef: "refs/remotes/origin/main",
        mergeBase: "m".repeat(40), blockingSeverity: "major", findingCount: 0 },
    }) }, at);
  }
  return later;
}

for (const newer of [
  { name: "uses a version without the Local Inspector stage", stage: false },
  { name: "failed its own Local Inspector review", stage: true, attempt: "failed" as const },
  { name: "skipped its own Local Inspector review", stage: true, attempt: "skipped" as const },
]) {
  test(`a newer run on the pull request that ${newer.name} gets the GitHub review even though an older run passed the tree`, async (t) => {
    const seeded = await seedLocal();
    t.after(localTeardown(seeded));
    signal(seeded, seeded.head);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "the first run did not complete locally");
    const ask = () => seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" });
    assert.equal((await ask())?.submissionId, seeded.ids.submission, "control: the older run alone vouches for the head");

    const later = await newerRunOnSamePullRequest(seeded, newer);
    assert.equal(seeded.store.listRunsNamingGatePr(seeded.key)[0]?.id, later, "the newer run owns the pull request now");
    // The newer run decides. Its gate waits for the GitHub review, so the worker must not skip it.
    assert.equal(await ask(), null);
  });
}

test("only direct evidence makes a run the pull request's owner: its Pull Request action's record counts, the session does not", async (t) => {
  const seeded = await seedLocal();
  t.after(localTeardown(seeded));
  const ask = () => seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" });
  // Unpin the gate, as in the moment before it pins: a run that merely shares the session and
  // repository with the adopted pull request proves nothing about it.
  const gate = gateOf(seeded);
  db.prepare(`UPDATE workflow_runs SET gate_state_json = ? WHERE id = ?`)
    .run(JSON.stringify({ ...gate, prKey: null, prUrl: null }), seeded.ids.run);
  assert.equal(seeded.store.listRunsNamingGatePr(seeded.key).length, 0);
  assert.equal(await ask(), null, "no ownership without evidence");

  // The run's own Pull Request action records the pull request it opened.
  const at = Date.now();
  seeded.store.insertAttempt({ id: `pr-action-${serial}`, submissionId: seeded.ids.submission, nodeId: "pull-request",
    attempt: 1, state: "running", persona: null, inputFingerprint: `pr-action-${serial}`, now: at });
  seeded.store.finishAttempt(`pr-action-${serial}`, { state: "completed", output: workflowJson({
    outcome: "complete", continuationSubmissionId: null,
    expectation: { kind: "pull_request", pullRequestKey: seeded.key, pullRequestUrl: seeded.url,
      pullRequestNumber: Number(seeded.key.split("#")[1]), repositoryRoot: "/repo", branch: "feature",
      expectedHeadOid: null, acceptedContentTreeOid: null, observedAt: at },
  }) }, at);
  assert.deepEqual(seeded.store.listRunsWithPullRequestAction(seeded.key).map((run) => run.id), [seeded.ids.run]);
  assert.equal((await ask())?.submissionId, seeded.ids.submission, "the action's record is ownership");
});

for (const newer of [
  { name: "skipped its Local Inspector stage and was then cancelled", stage: true, attempt: "skipped" as const, status: "cancelled" as const },
  { name: "was cancelled before its Local Inspector review finished", stage: true, status: "cancelled" as const },
  { name: "failed before its Local Inspector review finished", stage: true, status: "failed" as const },
]) {
  test(`a newer owner that ${newer.name} still keeps the GitHub review over an older run's pass`, async (t) => {
    const seeded = await seedLocal();
    t.after(localTeardown(seeded));
    signal(seeded, seeded.head);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "the first run did not complete locally");
    const ask = () => seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" });
    assert.equal((await ask())?.submissionId, seeded.ids.submission, "control: the older run alone vouches for the head");

    const later = await newerRunOnSamePullRequest(seeded, newer);
    assert.equal(seeded.store.getRun(later)?.status, newer.status);
    assert.equal(seeded.store.listRunsNamingGatePr(seeded.key)[0]?.id, later, "the terminal newer run owns the pull request");
    assert.equal(await ask(), null, "a terminal newer owner decides no, and the older pass does not stand in");
  });
}

for (const ownership of ["pinned gate", "Pull Request action", "retention-cancelled gate", "later adoption"]) {
  test(`expiring a cancelled ${ownership} owner cannot revive an older local approval`, async t => {
    const seeded = await seedLocal();
    t.after(localTeardown(seeded));
    const { key, head, ids, store } = seeded;
    const ask = (manager: InstanceType<typeof WorkflowManager>) =>
      manager.localReviewMatch(key, { headSha: head, baseRefName: "main" });
    assert.equal((await ask(seeded.manager))?.submissionId, ids.submission);
    const newer = await newerRunOnSamePullRequest(seeded, {
      stage: true, status: ownership === "retention-cancelled gate" ? undefined : "cancelled",
    });
    cloneRow("workflow_bindings", ids.binding, { id: "another-binding", note_key: "another-note" });
    db.prepare("UPDATE workflow_runs SET binding_id=? WHERE id=?").run("another-binding", newer);
    if (ownership === "retention-cancelled gate") {
      assert.equal(store.getRun(newer)?.inspectorPrKey, key);
      store.cancelRun(newer, "cancelled:history_retention", Date.now());
      assert.equal(store.getRun(newer)?.status, "cancelled");
    }
    if (ownership === "Pull Request action" || ownership === "later adoption") {
      db.prepare("UPDATE workflow_runs SET gate_state_json=NULL, inspector_pr_key=NULL WHERE id=?").run(newer);
      store.insertAttempt({ id: "pr-action", submissionId: `${newer}-submission`, nodeId: "pull-request",
        attempt: 1, state: "running", persona: null, inputFingerprint: "pr-action", now: Date.now() });
      store.finishAttempt("pr-action", { state: "completed", output: workflowJson({
        expectation: { kind: "pull_request", pullRequestKey: key },
      }) }, Date.now());
    }
    assert.equal(await ask(seeded.manager), null);
    const originalPr = getInspectorPr(key)!;
    if (ownership === "later adoption") db.prepare("DELETE FROM inspector_prs WHERE key=?").run(key);
    const now = store.getRun(newer)!.completedAt!;
    assert.deepEqual(store.runRetention({ mode: "age-only", rawEvidenceBefore: 0,
      completedRunsBefore: now, maxCompletedRuns: 1000, now }).deletedRunIds, [newer]);
    assert.ok(store.getRun(ids.run));
    if (ownership === "later adoption") adoptInspectorPr(originalPr);
    const restarted = new WorkflowManager(seeded.registry, new WorkflowStore(db), {
      resolveCommitTree: async () => REVIEWED_TREE,
    });
    t.after(() => restarted.stop());
    assert.equal(await ask(restarted), null);

    // A genuinely newer review can still vouch for this tree.
    cloneRow("workflow_runs", ids.run, { id: "fresh-review", trigger_key: "fresh-review", started_at: now + 1 });
    cloneRow("workflow_submissions", ids.submission, { id: "fresh-sub", trigger_key: "fresh-sub", run_id: "fresh-review" });
    cloneRow("workflow_node_attempts", `local-attempt-${serial}`, { id: "fresh-attempt", submission_id: "fresh-sub" });
    assert.equal((await ask(restarted))?.submissionId, "fresh-sub");
  });
}

test("a run repairing GitHub findings keeps the worker on the GitHub path even when its head would match", async (t) => {
  const seeded = await seedLocal();
  t.after(localTeardown(seeded));
  const ask = () => seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" });
  assert.equal((await ask())?.submissionId, seeded.ids.submission, "control: the head matches the passed local review");
  // The gate sent this run to repair published GitHub findings (for example while Local review was
  // off, and it has since been switched on). The head and its tree are unchanged.
  db.prepare(`UPDATE workflow_runs SET status = 'waiting_for_new_head', current_phase = 'inspector_findings' WHERE id = ?`)
    .run(seeded.ids.run);
  assert.equal(seeded.store.getRun(seeded.ids.run)?.status, "waiting_for_new_head");
  assert.equal(await ask(), null, "the worker's answer agrees with the gate's: stay on the GitHub path");
});

test("a pull request head that moves during the tree lookup is evaluated afresh, not completed locally", async (t) => {
  const moved = "moved-during-lookup";
  let moveOnce: (() => void) | null = null;
  const seeded = await seedLocal({
    resolveCommitTree: async (_root, commit) => {
      // The lookup for the reviewed head is where the gate awaits git; a newer observation of
      // the pull request commits right then.
      if (commit !== moved && moveOnce) { const move = moveOnce; moveOnce = null; move(); }
      return commit === moved ? OTHER_TREE : REVIEWED_TREE;
    },
  });
  t.after(localTeardown(seeded));
  moveOnce = () => updateInspectorPr(seeded.key, { observedHeadSha: moved, observedState: "OPEN", observedAt: Date.now() + 1 }, Date.now());
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_head_mismatch",
    "the moved head was not evaluated afresh");
  assert.equal(moveOnce, null, "the observation did move during the lookup");
  assert.notEqual(seeded.store.getRun(seeded.ids.run)?.status, "completed", "the superseded head did not complete the run");
  assert.equal(gateOf(seeded).localReview, undefined);
  assert.equal(gateOf(seeded).observedHeadSha, moved);
});

test("a newer owner that decides during the tree lookup takes the decision back from an older pass", async (t) => {
  let decideDuringLookup: (() => void) | null = null;
  const seeded = await seedLocal({
    resolveCommitTree: async () => {
      if (decideDuringLookup) { const decide = decideDuringLookup; decideDuringLookup = null; decide(); }
      return REVIEWED_TREE;
    },
  });
  t.after(localTeardown(seeded));
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "the first run did not complete locally");
  const later = await newerRunOnSamePullRequest(seeded, { stage: true });
  const ask = () => seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" });
  assert.equal((await ask())?.submissionId, seeded.ids.submission, "control: the newer run is pending, the older pass stands");

  // The newer run's Local Inspector review fails while the older pass's tree is being resolved.
  decideDuringLookup = () => {
    const at = Date.now();
    seeded.store.insertAttempt({ id: `${later}-late`, submissionId: `${later}-submission`, nodeId: "local-inspector",
      attempt: 1, state: "running", persona: null, inputFingerprint: `${later}-late`, now: at });
    seeded.store.finishAttempt(`${later}-late`, { state: "completed", output: workflowJson({
      slot: "inspector", status: "failed", command: null, exitCode: null, output: "", truncatedBytes: 0,
      artifacts: [], timeoutMs: null, note: "Local Inspector failed.",
      localInspector: { status: "failed", publicationTree: REVIEWED_TREE, baseRef: "refs/remotes/origin/main",
        mergeBase: "m".repeat(40), blockingSeverity: "major", findingCount: 1 },
    }) }, at);
  };
  assert.equal(await ask(), null, "the newer owner's decision, made during the await, wins");
  assert.equal(decideDuringLookup, null, "the decision did land during the lookup");
});

test("the matched run cancelled during the tree lookup vouches for nothing", async (t) => {
  let duringLookup: (() => void) | null = null;
  const seeded = await seedLocal({
    resolveCommitTree: async () => {
      if (duringLookup) { const apply = duringLookup; duringLookup = null; apply(); }
      return REVIEWED_TREE;
    },
  });
  t.after(localTeardown(seeded));
  const ask = () => seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" });
  assert.equal((await ask())?.submissionId, seeded.ids.submission, "control: the run's pass matches");
  // Cancelling keeps the completed attempts, so only the run's own status can say no.
  duringLookup = () => {
    db.prepare(`UPDATE workflow_runs SET status = 'cancelled', current_phase = 'cancelled' WHERE id = ?`).run(seeded.ids.run);
  };
  assert.equal(await ask(), null, "a run cancelled during the lookup no longer matches");
  assert.equal(duringLookup, null, "the cancellation did land during the lookup");
});

test("a newer owner that appears during the tree lookup takes the decision from an older pass", async (t) => {
  let duringLookup: (() => Promise<void>) | null = null;
  const seeded = await seedLocal({
    resolveCommitTree: async () => {
      if (duringLookup) { const apply = duringLookup; duringLookup = null; await apply(); }
      return REVIEWED_TREE;
    },
  });
  t.after(localTeardown(seeded));
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "the first run did not complete locally");
  const ask = () => seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" });
  assert.equal((await ask())?.submissionId, seeded.ids.submission, "control: the only owner's pass matches");
  // A newer run pins the same pull request while the older pass's tree is being resolved, and it
  // has already been cancelled. It was never asked, so the older pass must not stand in for it.
  duringLookup = async () => { await newerRunOnSamePullRequest(seeded, { stage: true, status: "cancelled" }); };
  assert.equal(await ask(), null, "an owner that appeared during the lookup decides");
  assert.equal(duringLookup, null, "the newer owner did appear during the lookup");
});

test("a pull request retargeted during the tree lookup is evaluated on its new base, not completed locally", async (t) => {
  let retargetOnce: (() => void) | null = null;
  const seeded = await seedLocal({
    resolveCommitTree: async () => {
      // The head is unchanged; only the base moves while the gate awaits git.
      if (retargetOnce) { const retarget = retargetOnce; retargetOnce = null; retarget(); }
      return REVIEWED_TREE;
    },
  });
  t.after(localTeardown(seeded));
  retargetOnce = () => updateInspectorPr(seeded.key, { baseRefName: "release" }, Date.now());
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_review",
    "the retargeted pull request was not sent to the GitHub review");
  assert.equal(retargetOnce, null, "the base did move during the lookup");
  assert.notEqual(seeded.store.getRun(seeded.ids.run)?.status, "completed", "no local completion against the old base");
  assert.equal(gateOf(seeded).localReview, undefined);
  assert.equal(getInspectorPr(seeded.key)?.observedHeadSha ?? seeded.head, seeded.head, "the head itself never moved");
});

test("eligibility that changes during the tree lookup (Local review switched off) keeps the GitHub review", async (t) => {
  let changeOnce: (() => void) | null = null;
  const seeded = await seedLocal({
    resolveCommitTree: async () => {
      if (changeOnce) { const apply = changeOnce; changeOnce = null; apply(); }
      return REVIEWED_TREE;
    },
  });
  t.after(localTeardown(seeded));
  const apply = () => setInspectorConfig({ localReview: false });
  // The shared answer: what the worker asks.
  changeOnce = apply;
  assert.equal(await seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" }), null);
  assert.equal(changeOnce, null, "the change did land during the lookup");
  // Restore, then the same race on the gate's path.
  setInspectorConfig({ localReview: true });
  changeOnce = apply;
  signal(seeded, seeded.head);
  await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_review",
    "the gate did not wait for the GitHub review");
  assert.equal(changeOnce, null);
  assert.notEqual(seeded.store.getRun(seeded.ids.run)?.status, "completed");
  assert.equal(gateOf(seeded).localReview, undefined);
});

test("the merge grant given during the tree lookup no longer takes the match away", async (t) => {
  let changeOnce: (() => void) | null = null;
  const seeded = await seedLocal({
    resolveCommitTree: async () => {
      if (changeOnce) { const apply = changeOnce; changeOnce = null; apply(); }
      return REVIEWED_TREE;
    },
  });
  t.after(localTeardown(seeded));
  changeOnce = () => setShippingConfig({ repoAllowlist: ["/repo"] });
  assert.equal((await seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" }))?.treeOid,
    REVIEWED_TREE);
  assert.equal(changeOnce, null, "the grant did land during the lookup");
});


test("localReviewBaseBranch reads the branch from each recorded ref form and refuses the rest", () => {
  assert.equal(localReviewBaseBranch("refs/remotes/origin/main"), "main");
  assert.equal(localReviewBaseBranch("refs/remotes/upstream/release/2026"), "release/2026");
  assert.equal(localReviewBaseBranch("refs/heads/main"), "main");
  assert.equal(localReviewBaseBranch("origin/feature/x"), "feature/x");
  for (const refused of ["refs/remotes/origin/HEAD", "origin/HEAD", "refs/heads/HEAD", "main", "refs/tags/v1", "upstream/main", ""]) {
    assert.equal(localReviewBaseBranch(refused), null, refused);
  }
});

for (const baseRef of ["refs/heads/main", "origin/main", "refs/remotes/upstream/main"]) {
  test(`a passed review recorded against ${baseRef} matches a pull request based on main`, async (t) => {
    const seeded = await seedLocal({ localInspector: { status: "passed", publicationTree: REVIEWED_TREE, baseRef } });
    t.after(localTeardown(seeded));
    const match = await seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" });
    assert.equal(match?.baseRef, baseRef, "the worker's answer is a match");
    signal(seeded, seeded.head);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.status === "completed", "the gate did not complete locally");
    assert.equal(gateOf(seeded).localReview?.baseRef, baseRef);
  });
}

for (const baseRef of ["refs/remotes/origin/HEAD", "main", "refs/tags/v1"]) {
  test(`a passed review recorded against unreadable base ref ${baseRef} keeps the GitHub review`, async (t) => {
    const seeded = await seedLocal({ localInspector: { status: "passed", publicationTree: REVIEWED_TREE, baseRef } });
    t.after(localTeardown(seeded));
    assert.equal(await seeded.manager.localReviewMatch(seeded.key, { headSha: seeded.head, baseRefName: "main" }), null);
    signal(seeded, seeded.head);
    await waitFor(() => seeded.store.getRun(seeded.ids.run)?.currentPhase === "inspector_review",
      "an unreadable recorded base did not fall back to the GitHub review");
    assert.equal(gateOf(seeded).localReview, undefined);
  });
}

test("Inspector retry targets one failed head and deadline, preserving the gate and failure count", async t => {
  const seeded = await seed();
  const { manager, store, ids, key, head } = seeded;
  t.after(() => manager.stop());
  const now = Date.now();
  const deadline = now + 6 * 60 * 60 * 1000;
  updateInspectorPr(key, { observedHeadSha: head, observedState: "OPEN", observedAt: now,
    lastAttemptSha: head, lastError: "provider unavailable", failCount: 10,
    nextAttemptAt: deadline }, now);
  signal(seeded, head);
  await waitFor(() => store.getRun(ids.run)?.currentPhase === "inspector_review_backoff", "expected backoff");
  assert.ok(manager.recheckInspector(ids.run, "observe").ok);
  assert.equal(getInspectorPr(key)?.nextAttemptAt, deadline);
  const retry = { retryHead: head, retryAt: deadline };
  assert.equal(manager.recheckInspector(ids.run, "old-head", now, { ...retry, retryHead: "old" }).ok, false);
  assert.equal(manager.recheckInspector(ids.run, "old-deadline", now, { ...retry, retryAt: deadline - 1 }).ok, false);
  assert.equal(getInspectorPr(key)?.nextAttemptAt, deadline);
  assert.ok(manager.recheckInspector(ids.run, "retry", now, retry).ok);
  assert.equal(getInspectorPr(key)?.nextAttemptAt, null);
  assert.equal(getInspectorPr(key)?.failCount, 10);
  assert.equal(getInspectorPr(key)?.lastError, "provider unavailable");
  await waitFor(() => store.getRun(ids.run)?.currentPhase === "inspector_review_error", "retry must still wait for review");
  updateInspectorPr(key, { nextAttemptAt: deadline + 1 }, now);
  assert.ok(manager.recheckInspector(ids.run, "retry", now, retry).ok);
  assert.equal(getInspectorPr(key)?.nextAttemptAt, deadline + 1);
});

test("a push releases a too-large Inspector block and requires fresh review of the changed head", async t => {
  const seeded = await seed({ head: "a".repeat(40) });
  const { manager, store, ids, key, head } = seeded;
  t.after(() => manager.stop());
  const now = Date.now();
  updateInspectorPr(key, { observedHeadSha: head, observedState: "OPEN", observedAt: now, lastAttemptSha: head,
    lastError: "This change is too large for the Inspector.", lastFailKind: "too-large", failCount: 3 }, now);
  signal(seeded, head, now);
  await waitFor(() => store.getRun(ids.run)?.currentPhase === "inspector_review_too_large", "expected a size block");
  // The worker announces the new observation before it clears the old attempt.
  const nextHead = "b".repeat(40);
  const at = Date.now() + 1;
  updateInspectorPr(key, { observedHeadSha: nextHead, observedAt: at }, at);
  signal(seeded, nextHead, at);
  await manager.settleBackgroundWork();
  const run = store.getRun(ids.run)!;
  assert.equal(run.status, "waiting_for_session");
  assert.equal(run.currentPhase, "inspector_head_mismatch");
  assert.equal((run.gateState as unknown as WorkflowInspectorGateState).observedHeadSha, nextHead);
  assert.equal((await manager.waiveInspector(ids.run, "stale", key, head)).ok, false);
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null);
});

test("too large for the Inspector blocks until a waiver for the current open head, without a clean review", async t => {
  let hold = true;
  const seeded = await seed({ head: "a".repeat(40), reobservePullRequest: async () => ({ ok: true, state: "OPEN", reviewHold: hold }) });
  const { manager, store, ids, key, head } = seeded;
  t.after(() => manager.stop());
  const now = Date.now();
  updateInspectorPr(key, { observedHeadSha: head, observedState: "OPEN", observedAt: now, lastAttemptSha: head,
    lastError: "This change is too large for the Inspector.", lastFailKind: "too-large", failCount: 3 }, now);
  signal(seeded, head, now);
  await waitFor(() => store.getRun(ids.run)?.status === "blocked", "expected a hard stop");
  assert.equal(store.getRun(ids.run)?.currentPhase, "inspector_review_too_large");
  assert.equal((await manager.waiveInspector(ids.run, "wrong", key, "b".repeat(40))).ok, false);
  assert.equal((await manager.waiveInspector(ids.run, "held", key, head)).ok, false);
  hold = false;
  const finding: InspectorComment = {
    id: "waiver-finding", prKey: key, fingerprint: "prior", path: "src/file.ts",
    line: 1, title: "Unresolved", body: "Repair still needed", severity: "major", round: 1,
    status: "open", replies: 0, answeredCommentId: null, createdAt: now, updatedAt: now,
  };
  upsertInspectorComment(finding);
  assert.equal((await manager.waiveInspector(ids.run, "open-finding", key, head)).ok, false);
  assert.equal(store.getRun(ids.run)?.status, "blocked");
  upsertInspectorComment({ ...finding, status: "resolved" });
  assert.ok((await manager.waiveInspector(ids.run, "confirmed", key, head)).ok);
  assert.equal(store.getRun(ids.run)?.status, "completed");
  assert.equal(store.runSummary(ids.run)?.gate, "waived");
  assert.ok((await manager.waiveInspector(ids.run, "confirmed", key, head)).ok);
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null);
  assert.equal(getInspectorPr(key)?.headSha, null);
  assert.equal(store.listEvents(ids.run).filter(e => e.kind === "inspector_gate_waived").length, 1);
  assert.ok(!store.listEvents(ids.run).some(e => e.kind === "inspector_gate_clean"));
});

test("a serial reply block requires a confirmed head waiver and never answers the thread", async t => {
  const seeded = await seed({ head: "a".repeat(40), reobservePullRequest: async () => ({ ok: true, state: "OPEN" }) });
  const { manager, store, ids, key, head } = seeded;
  t.after(() => manager.stop());
  const now = Date.now();
  const finding: InspectorComment = {
    id: "reply-waiver", prKey: key, fingerprint: "reply-question", path: "src/file.ts",
    line: 1, title: "Unresolved", body: "Question still open", severity: "major", round: 1,
    status: "open", replies: 0, answeredCommentId: null, createdAt: now, updatedAt: now,
  };
  upsertInspectorComment(finding);
  updateInspectorPr(key, { observedHeadSha: head, observedState: "OPEN", observedAt: now, lastAttemptSha: head,
    lastError: "Inspector could not complete a reply from the entire diff.", lastFailKind: "too-large",
    geminiSerial: true, failCount: 1, nextAttemptAt: null }, now);
  signal(seeded, head, now);
  await waitFor(() => store.getRun(ids.run)?.currentPhase === "inspector_review_too_large", "expected a reply block");
  assert.equal((await manager.waiveInspector(ids.run, "pending", key, head)).ok, false);
  upsertInspectorComment({ ...finding, status: "resolved" });
  assert.equal((await manager.waiveInspector(ids.run, "wrong", key, "b".repeat(40))).ok, false);
  assert.equal(store.getRun(ids.run)?.status, "blocked");
  assert.ok((await manager.waiveInspector(ids.run, "confirmed", key, head)).ok);
  assert.equal(store.runSummary(ids.run)?.gate, "waived");
  assert.equal(loadInspectorComments(key)[0]!.answeredCommentId, null);
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null);
});
