// The session-action runtime harness shared by the session-action-runtime*.test.ts files.
// Each importing test file is its own process, so each gets its own state home.
import { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import type { Source as InspectorCheckout } from "./local-inspector-accounting-fixture.ts";
import type { DiscoveredSession } from "../../src/server/discovery/correlate.ts";
import type { LlmRunner } from "../../src/shared/llm.ts";
import type { Session } from "../../src/shared/types.ts";
import type { SessionActionCompletionKind } from "../../src/shared/workflow.ts";
import type { InjectDeps, PromptWriteGuard } from "../../src/server/actions.ts";
import type { WorkflowManagerOptions } from "../../src/server/workflows/manager.ts";
import type { SessionActionAdoptedPullRequest } from "../../src/server/workflows/session-action-adapters.ts";
import { mkMuxHandle } from "./session-fixture.ts";
import { settleRepositoryArtifacts } from "./repository-artifacts.ts";
import { tempDir } from "../temp-root.mjs";
import { seedGoal } from "./goal-seed.ts";

export const home = tempDir("session-action-runtime-");
process.env.MISSION_HOME = home;
// The Foreman worker reads its settle window at import. Its own decision still requires a
// settled idle; this file states that idle through hooks rather than waiting ten seconds.
process.env.FOREMAN_QUEUE_SETTLE_MS = "0";
const { closeDb } = await import("../../src/server/db.ts");
after(async () => {
  await settleRepositoryArtifacts();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

export const { localExecutor, audit, clean, usage, repository: inspectorRepository, enableLocalInspector } =
  await import("./local-inspector-accounting-fixture.ts");
export const { Registry } = await import("../../src/server/registry.ts");
export const { sessionMessages } = await import("../../src/server/harness/index.ts");
export const { PersonaManager } = await import("../../src/server/workflows/personas.ts");
export const { SessionActionManager } = await import("../../src/server/workflows/session-actions.ts");
export const { WorkflowStore } = await import("../../src/server/workflows/store.ts");
export const { WorkflowRepositoryArtifactService, RepositoryCaptureSpaceError } = await import("../../src/server/workflows/repository-artifact/service.ts");
export const { WorkflowManager } = await import("../../src/server/workflows/manager.ts");
export const { QueueManager } = await import("../../src/server/queue.ts");
export const { ReviewManager } = await import("../../src/server/reviews.ts");
export const { TaskManager } = await import("../../src/server/tasks.ts");
export const { buildApp } = await import("../../src/server/routes.ts");
export const { processPromptedWrapup } = await import("../../src/server/foreman/worker.ts");
export const { ForemanClient } = await import("../../src/server/foreman/client.ts");
export const { configureClaudeRunnerTransport } = await import("../../src/server/llm/claude.ts");
export const { boundedWorkflowTranscript, fallbackWorkflowContext } = await import("../../src/server/workflows/context.ts");
export const { LocalArtifactChangedError } = await import("../../src/server/git/worktree-tree.ts");
export const { getWorkflowPolicy, setWorkflowPolicy } = await import("../../src/server/workflows/config.ts");
export const { getForemanConfig } = await import("../../src/server/foreman/config.ts");
export const { ForemanConfigSchema, PersonaVerdictSchema, WorkflowContextSnapshotSchema, WorkflowInspectorGateStateSchema } = await import("../../src/shared/protocol.ts");
const { applyFeatureFlagIntent } = await import("../../src/server/feature-flags/index.ts");
const { PULL_REQUEST_WRITING_FLAG_ID } = await import("../../src/shared/feature-flag-registry.ts");

setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
// Keep PR-draft preflight off here; downstream action runtime tests focus on delivery/publication
// and PR-draft preflight itself is covered in workflow-pull-request-writing.test.ts.
applyFeatureFlagIntent({ kind: "flag", id: PULL_REQUEST_WRITING_FLAG_ID, enabled: false });

export const FULL_COMMIT = /^[0-9a-f]{40}$/;

/** Far past every `lastActivity` this file writes, so `settledIdle` is satisfied. */
export const SETTLED = () => Date.now() + 600_000;

export function discovered(id: string, root = "/repo"): DiscoveredSession {
  return {
    syntheticId: id,
    agent: "claude",
    name: id,
    nameSource: "process",
    cwd: root,
    gitBranch: "feature",
    gitRoot: root,
    repoRoot: root,
    pid: 6000 + id.length,
    tty: `tty-${id}`,
    terminals: [mkMuxHandle({ paneId: `%${id.length}` })],
    startedAt: 1,
  } as DiscoveredSession;
}

/** A reviewer whose verdict this file chooses, so downstream failure is drivable. */
export function runner(verdict: () => "pass" | "fail"): LlmRunner {
  return {
    id: "claude",
    label: "fake",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run() {
      return verdict() === "pass"
        ? JSON.stringify({
            verdict: "pass",
            summary: "Looks right.",
            approvalDetails: { reason: "The evidence supports it.", evidence: [] },
            confidence: 1,
          })
        : JSON.stringify({
            verdict: "fail",
            summary: "One issue",
            requestedChanges: [{
              basis: "substantive",
              title: "Rename the misleading helper",
              rationale: "The evidence requires it.",
              evidence: [{ kind: "diff", quote: "bad line" }],
            }],
            confidence: 1,
          });
    },
  };
}

/**
 * The budget for an in-process wait - no spawn, no compile, nothing off-box.
 *
 * Five seconds was the original figure on the theory that a sweep and a store write are a
 * tick away, and on an idle machine they are: this file runs in under two seconds on its own.
 * It is not idle under `npm test`, where `--test-concurrency=6` keeps other files' HTTP
 * servers, spawned `node --import tsx` children and real Electron geometry tests on the same
 * CPU, and a wall-clock budget measures the machine's load rather than the code's progress.
 * The wait at "an action pipeline captures a segment per action" timed out at exactly this
 * budget during a full run and passed alone immediately after - the segment was captured, the
 * poll just did not get scheduled to say so inside five seconds.
 *
 * Thirty seconds, and this is the SECOND time this budget has been raised for the same reason -
 * which is the argument for making it generous rather than incrementally larger. The first raise
 * (five to ten) was for the wait at "an action pipeline captures a segment per action"; ten then
 * failed at exactly the budget for "two actions run in order in one repair round" during a full
 * `npm test`, and that file passed alone immediately afterwards. Both times the condition was
 * already true and the poll had simply not been scheduled to say so.
 *
 * Generous costs nothing when the condition is true, because the loop returns on the first poll
 * that sees it - the only thing a tight bound here buys is false failures on a loaded machine.
 * `test/foreman-spend-delivery.test.ts` keeps its own ten: it has not shown this, and copying a
 * number across files is how one file's timing becomes an accident of another's.
 */
export const IN_PROCESS_WAIT_MS = 30_000;

export async function waitFor(check: () => boolean, message: string): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > IN_PROCESS_WAIT_MS) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export interface HarnessOptions {
  /** Actions in pipeline order, with optional per-action completion overrides. */
  actions?: Array<{ id: string; prompt: string; skillId?: string | null; completion?: SessionActionCompletionKind }>;
  /**
   * Give every action the `pull_request` completion instead of `session_turn`.
   *
   * The harness's mutable `adopted` list is then what decides whether the proof succeeds, so a
   * test states "there is an open pull request on this branch at this commit" rather than
   * arranging one on GitHub.
   */
  pullRequest?: boolean;
  checkout?: string;
  inspectedCheckout?: InspectorCheckout;
  unchangedRepository?: boolean;
  unchangedRepositoryProblem?: string;
  beforeReadContext?: () => Promise<void> | void;
  readUnchangedRepository?: WorkflowManagerOptions["readUnchangedRepository"];
  realLedger?: boolean;
  resolveCommitTree?: WorkflowManagerOptions["resolveCommitTree"];
  readRepositoryId?: WorkflowManagerOptions["readRepositoryId"];
  resumptionSettleMs?: number;
  sessionActionSessionGraceMs?: number;
  localReport?: boolean;
  omitContentTree?: boolean;
  inspector?: boolean;
  inspectorFindingsPolicy?: "restart_workflow" | "inspector_only";
  inspectorMissingPrAction?: "wait" | "offer_prepare_pr" | "prepare_pr";
  resumptionPolicy?: "manual" | "auto";
  trackCiFailures?: () => boolean;
  deliveryMode?: "preview" | "live";
  maxRepairRounds?: number;
  probeEvidence?: boolean;
  afterEvidenceProbe?: () => void;
  publicationCheckoutRevision?: WorkflowManagerOptions["publicationCheckoutRevision"];
  readEvidenceProbe?: WorkflowManagerOptions["readEvidenceProbe"];
  readIntentSnapshot?: WorkflowManagerOptions["readIntentSnapshot"];
  useFrozenIntentDecisions?: boolean;
  readPublishedCheckout?: WorkflowManagerOptions["readPublishedCheckout"];
  capturePullRequestCandidateCheckout?: WorkflowManagerOptions["capturePullRequestCandidateCheckout"];
  repositoryHeadOid?: string;
  publicationEvidence?: boolean;
  resolveCommit?: WorkflowManagerOptions["resolveCommit"];
  /** A reviewer AFTER the last action, so downstream activation is observable. */
  downstream?: boolean | "nonreader";
  /** Join the upstream Persona with an independent Check before the action. */
  upstreamJoin?: boolean;
  /** Exercise the published fresh-evidence preflight on every evaluator-bound submission. */
  evidenceReadinessPolicy?: "off" | "criterion_mapped_v1";
  reconcileContext?: WorkflowManagerOptions["reconcileContext"];
  assessPullRequestDraft?: WorkflowManagerOptions["assessPullRequestDraft"];
  /**
   * Run Preflight through the configured job runner (`runJobStructured`) instead of an
   * injected assessor, so the manager's own ledger observer records each call. The caller
   * stubs the runner; nothing reaches a real provider.
   */
  preflightThroughJobRunner?: boolean;
  verdict?: () => "pass" | "fail";
  /**
   * Wire both actions off Session directly rather than in a chain, so they become ready in
   * the same submission. Only the raw draft API can author this; a linear pipeline cannot.
   */
  parallelActions?: boolean;
  /** Make the pane positively reject the write, the way a guard or a busy pane does. */
  refuseInject?: boolean;
  /** Decide one write's outcome after the guards pass; null lets it land as usual. */
  interceptInject?: (payload: string) => Promise<{ ok: false; error: string; pasted: boolean; submitVerified: false; paneBlocked?: boolean } | null>;
  /** Awaited after the claim and before the first-write guard, as a pane mode probe is. */
  holdBeforeWrite?: () => Promise<void>;
  clientMessageIds?: boolean;
  terminal?: InjectDeps;
  submitVerified?: boolean;
  onInject?: (payload: string, clientMessageId?: string) => void | Promise<void>;
  beforeInjectWrite?: (payload: string) => void;
  requireSkill?: (session: Session, id: string) => { ok: true; command: string } | { ok: false; message: string };
  /** The GitHub re-read a Recheck makes of a closed or retired pull request. */
  reobservePullRequest?: WorkflowManagerOptions["reobservePullRequest"];
  /** Fresh GitHub evidence reader for Option 2 post-review repair attribution. */
  readPostReviewRepairEvidence?: WorkflowManagerOptions["readPostReviewRepairEvidence"];
  /** Resolve a checkout's GitHub origin repository (`owner/repo`). */
  resolveGitHubOrigin?: WorkflowManagerOptions["resolveGitHubOrigin"];
  publicationReadbackTimeoutMs?: number;
  /** Runs inside every checkout HEAD read, so a test can change state during that await. */
  onReadRepositoryHead?: () => void;
}

export async function harness(sessionId: string, options: HarnessOptions = {}) {
  const actionSpecs: NonNullable<HarnessOptions["actions"]> = options.actions
    ?? (options.parallelActions
      ? [
          { id: "first", prompt: "# First\n\nDo the first thing.\n" },
          { id: "second", prompt: "# Second\n\nDo the second thing.\n" },
        ]
      : [{ id: "act", prompt: "# Tidy\n\nRun the tidy pass.\n" }]);
  const root = options.inspectedCheckout?.repo ?? options.checkout ?? "/repo";
  let registry = new Registry();
  registry.applyDiscovery([discovered(sessionId, root)]);
  const personas = new PersonaManager(registry);
  const store = personas.store;
  const actionsManager = new SessionActionManager(registry, store);
  const injected: string[] = [];
  const head = { sha: options.inspectedCheckout?.head ?? options.repositoryHeadOid ?? "head-1" };
  /**
   * The repository and the adoption ledger, as facts a test states rather than arranges.
   *
   * `full()` is the harness's whole answer to the short-versus-full head problem the runtime
   * has to solve for real: evidence capture records an abbreviation and GitHub reports a
   * 40-character object id, so the fixture keeps the two spellings of one commit distinct and
   * `resolveCommit` maps between them exactly as `resolveCapturedCommit` does against git.
   */
  const full = (sha: string): string => FULL_COMMIT.test(sha) ? sha :
    ([...sha].map((char) => char.charCodeAt(0).toString(16)).join("") + "0".repeat(40)).slice(0, 40);
  const contentTree = { oid: options.inspectedCheckout?.tree ?? full("reviewed-tree") };
  const commitTrees = new Map<string, string>();
  const repository = { root, branch: "feature" as string | null };
  /**
   * The commit evidence capture records, when it must differ from the one the PROOF read.
   *
   * Null means "the same commit", which is the ordinary case. Setting it is how a test
   * reproduces the race the whole re-check path exists for: the adapter proves the pull
   * request at one commit and the checkout has moved by the time the capture reads it, which
   * on a real machine is an agent that pushed and then kept working.
   */
  const captureHead: { sha: string | null } = { sha: null };
  const adopted: SessionActionAdoptedPullRequest[] = [];
  let verdictChoice: () => "pass" | "fail" = options.verdict ?? (() => "pass");
  const reviewedDigests: string[] = [];
  const managerOptions: WorkflowManagerOptions = {
    trackCiFailures: options.trackCiFailures,
    readIntentSnapshot: options.readIntentSnapshot,
    reobservePullRequest: options.reobservePullRequest,
    readPostReviewRepairEvidence: options.readPostReviewRepairEvidence
      ?? (options.realLedger ? undefined : async () => null),
    ...(options.resolveGitHubOrigin
      ? { resolveGitHubOrigin: options.resolveGitHubOrigin }
      : (!options.checkout && !options.inspectedCheckout ? { resolveGitHubOrigin: async () => "owner/repo" } : {})),
    publicationReadbackTimeoutMs: options.publicationReadbackTimeoutMs,
    publicationCheckoutRevision: options.publicationCheckoutRevision ?? ((_cwd, _retained, _deadline, expectedHead) =>
      expectedHead && full(head.sha) !== expectedHead ? null : contentTree.oid),
    resumptionSettleMs: options.resumptionSettleMs,
    sessionActionSessionGraceMs: options.sessionActionSessionGraceMs,
    ...(options.probeEvidence ? { readEvidenceProbe: async (_registry, binding) => {
      const probe = {
        stagedImageGeneration: store.workflowEvidenceGeneration(binding.noteKey, binding.sessionCwd || ""),
        contentTreeOid: options.localReport ? full("tree-with-report") : contentTree.oid,
        headSha: captureHead.sha ?? head.sha,
        workingTreeStatus: [],
        diffFingerprint: `diff-${captureHead.sha ?? head.sha}`,
        localArtifactHashes: options.localReport ? [{
          path: "docs/reports/result/report.html",
          sha256: createHash("sha256").update("report").digest("hex"),
        }] : [],
      };
      // A real probe's Git I/O resolves on a later turn, so a write "during the probe" never runs
      // inside the caller's synchronous claim budget.
      if (options.afterEvidenceProbe) await Promise.resolve().then(options.afterEvidenceProbe);
      return probe;
    } } : {}),
    ...(options.readEvidenceProbe ? { readEvidenceProbe: options.readEvidenceProbe } : {}),
    readUnchangedRepository: options.readUnchangedRepository ?? (async (_root, headOid) => {
      if (options.unchangedRepositoryProblem) throw new Error(options.unchangedRepositoryProblem);
      return options.unchangedRepository
        ? { headOid, baseOid: headOid, baseRef: "origin/main", treeOid: contentTree.oid } : null;
    }),
    readRepositoryHead: async () => {
      options.onReadRepositoryHead?.();
      return {
      repositoryId: repository.root,
      root: repository.root,
      branch: repository.branch,
      headOid: full(head.sha),
      headCommittedAt: null,
      };
    },
    adoptedPullRequests: options.realLedger ? undefined : () => adopted,
    readRepositoryId: options.readRepositoryId ?? (async root => root),
    // A full id short-circuits, exactly as `resolveCapturedCommit` does: an Inspector-only
    // round records GitHub's full head and must not be re-encoded as an abbreviation.
    resolveCommit: options.resolveCommit ?? (async (_root, headSha) => FULL_COMMIT.test(headSha) ? headSha : full(headSha)),
    resolveCommitTree: options.resolveCommitTree ?? (async (_root, oid) => commitTrees.get(oid) ?? contentTree.oid),
    // The checkout as a clean publication of HEAD: what it would publish is its whole tree.
    readPublishedCheckout: options.readPublishedCheckout ?? (async () => ({
      treeOid: contentTree.oid, headOid: full(head.sha), publicationTreeOid: contentTree.oid, unpublishedPaths: [],
    })),
    capturePullRequestCandidateCheckout: options.capturePullRequestCandidateCheckout ?? (async () => ({
      headOid: captureHead.sha ?? head.sha,
      treeOid: options.localReport ? full("tree-with-report") : contentTree.oid,
    })),
    requireSkill: options.requireSkill
      ?? (() => ({ ok: true, command: "/mission-pull-request" })),
    inject: (async (
      _session: Session,
      payload: string,
      _deps?: InjectDeps,
      beforeWrite?: PromptWriteGuard,
    ) => {
      if (options.terminal) {
        const { injectPrompt } = await import("../../src/server/actions.ts");
        const result = await injectPrompt(_session, payload, options.terminal, beforeWrite);
        if (result.ok) injected.push(payload);
        return result;
      }
      if (options.beforeInjectWrite) {
        const refused = beforeWrite?.("preflight");
        if (refused) return { ok: false, error: refused, pasted: false, submitVerified: false };
        options.beforeInjectWrite(payload);
      }
      const target: { clientMessageId?: string } | undefined = options.clientMessageIds ? {} : undefined;
      if (options.holdBeforeWrite) await options.holdBeforeWrite();
      const blocked = beforeWrite?.(undefined, target);
      if (blocked) return { ok: false, error: blocked, pasted: false, submitVerified: false };
      // `pasted: false` is a POSITIVE refusal: the write was attempted and the pane rejected
      // it, so nothing landed. That is a different answer from an uncertain write, and the
      // runtime treats the two differently.
      if (options.refuseInject) {
        return { ok: false, error: "pane_blocked", pasted: false, paneBlocked: true, submitVerified: false };
      }
      const intercepted = await options.interceptInject?.(payload);
      if (intercepted) return intercepted;
      await options.onInject?.(payload, target?.clientMessageId);
      injected.push(payload);
      return { ok: true, pasted: true, submitVerified: options.submitVerified ?? true };
    }) as never,
    recordInjection: (() => {}) as never,
    readContextRaw: async (_registry, binding, _priorFeedback, _deliveredAnchors, frozenIntent) => {
      if (options.beforeReadContext) await options.beforeReadContext();
      const session = _registry.getSession(binding.sessionId!);
      const located = session ? sessionMessages(session) : null;
      const transcript = boundedWorkflowTranscript(located?.read.window(located.path, 12, 68).messages ?? []);
      const transcriptSize = located?.read.size(located.path) ?? null;
      const raw = {
        primaryGoal: { rawPrompt: "Ship it", refined: null, sourceNoteKey: binding.noteKey },
        humanDecisions: options.useFrozenIntentDecisions ? [...(frozenIntent?.decisions ?? [])] : [],
        priorPersonaFeedback: [],
        session: { agent: "claude" as const, name: sessionId, cwd: binding.sessionCwd, branch: "feature" },
        evidence: {
          headSha: captureHead.sha ?? head.sha,
          ...(options.omitContentTree ? {} : {
            contentTreeOid: options.localReport ? full("tree-with-report") : contentTree.oid,
          }),
          ...(options.publicationEvidence ? {
            publication: { version: 1 as const, treeOid: contentTree.oid, unpublishedPaths: [], pathsTruncated: false, localArtifacts: [] },
          } : {}),
          ...(options.localReport ? {
            publication: {
              version: 1 as const, treeOid: contentTree.oid, unpublishedPaths: [], pathsTruncated: false,
              localArtifacts: [{ path: "docs/reports/result/report.html", sha256: createHash("sha256").update("report").digest("hex"), bytes: 6 }],
            },
            artifacts: [{
              id: "local-report", ordinal: 0, displayName: "docs/reports/result/report.html",
              caption: "Retained local report", repositoryScope: "all" as const, mimeType: "text/plain" as const,
              bytes: 6, sha256: createHash("sha256").update("report").digest("hex"), content: "report",
              availability: "retained" as const, prunedAt: null, createdAt: 1,
            }],
          } : {}),
          diffFingerprint: `diff-${captureHead.sha ?? head.sha}`,
          diff: `patch at ${captureHead.sha ?? head.sha}`,
          diffTruncated: false,
          workingTreeDirty: !!options.localReport,
          workingTreeStatus: [],
          workingTreeStatusTruncated: false,
          transcript: transcript.transcript,
          transcriptAnchor: transcriptSize ?? 1,
          transcriptTruncated: transcript.truncated,
          standards: [],
          standardsTruncated: false,
        },
      };
      return {
        raw,
        ...(options.inspectedCheckout ? { repositoryCapture: { checkout: root, sourceBase: options.inspectedCheckout.base } } : {}),
        context: fallbackWorkflowContext(raw, null),
        boundary: {
          noteKey: binding.noteKey,
          sessionId: binding.sessionId!,
          headSha: captureHead.sha ?? head.sha,
          transcriptPath: located?.path ?? null,
          transcriptSize: transcriptSize ?? 0,
          repositoryFingerprint: `repo-${captureHead.sha ?? head.sha}`,
        },
      };
    },
    boundaryChanged: async () => false,
    reconcileContext: options.reconcileContext,
    // A fixture assessor's transient failure is retried at once rather than after the real wait.
    preflightTransientRetryDelayMs: 0,
    assessPullRequestDraft: options.preflightThroughJobRunner ? undefined : options.assessPullRequestDraft ?? (async () => ({
      kind: "ok", value: { verdict: "pass", summary: "The draft follows the selected instructions." },
    })),
    compactContext: async (raw) => options.evidenceReadinessPolicy === "criterion_mapped_v1"
      ? {
          ...fallbackWorkflowContext(raw, null),
          canonicalCriteria: [{
            id: "criterion-reviewed-content",
            text: "The reviewed content is ready to ship",
            material: true,
            suggestedProofClass: "focused_execution",
          }],
          criterionMappings: [{
            criterionId: "criterion-reviewed-content",
            matchedClientCriterionIds: ["reviewed-content"],
          }],
          compaction: { status: "model", runner: "claude", model: "fake", error: null },
        }
      : fallbackWorkflowContext(raw, null),
    engine: {
      repositoryExecutor: options.inspectedCheckout ? localExecutor(store, async launch => {
        reviewedDigests.push(launch.request.artifact.digest);
        await audit(launch);
        return { verdict: clean, usage };
      }) : undefined,
      runnerFor: () => runner(() => verdictChoice()),
      resolveExecution: () => ({
        runner: { id: "claude", source: "config", unknown: null },
        model: { id: "fake", source: "config" },
      }),
    },
  };
  let manager = new WorkflowManager(registry, store, managerOptions);

  const upstream = personas.create({
    name: `upstream-${sessionId}`,
    description: "",
    guidanceMarkdown: "# Review",
    runner: "claude",
    model: "fake",
  });
  assert.equal(upstream.ok, true);
  const upstreamId = upstream.ok ? upstream.persona.id : "";
  let downstreamId = "";
  if (options.downstream) {
    const created = personas.create({
      name: `downstream-${sessionId}`,
      description: "",
      guidanceMarkdown: "# Review",
      runner: "claude",
      model: "fake",
    });
    assert.equal(created.ok, true);
    downstreamId = created.ok ? created.persona.id : "";
  }
  const actionIds = actionSpecs.map((spec) => {
    const created = actionsManager.create({
      name: `${spec.id}-${sessionId}`,
      description: "",
      promptMarkdown: spec.prompt,
      requiredSkillId: spec.skillId ?? null,
      completion: { kind: spec.completion ?? (options.pullRequest ? "pull_request" : "session_turn") },
    });
    assert.equal(created.ok, true, `session action ${spec.id} was refused`);
    return created.ok ? created.action.id : "";
  });

  // Session -> upstream persona -> action(s) in order -> [downstream persona] -> End.
  const chain = actionSpecs.map((spec, index) => ({
    node: spec.id,
    actionId: actionIds[index]!,
  }));
  const nodes: unknown[] = [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "upstream", ...(options.inspectedCheckout ? { kind: "check", slot: "inspector" } : { kind: "persona", personaId: upstreamId }), position: { x: 150, y: 0 } },
    ...(options.upstreamJoin ? [
      { id: "independent-check", kind: "check", slot: "test", position: { x: 150, y: 100 } },
      { id: "approval", kind: "all_pass", position: { x: 225, y: 0 } },
    ] : []),
    ...chain.map((entry, index) => ({
      id: entry.node,
      kind: "session_action",
      sessionActionId: entry.actionId,
      position: { x: 300 + index * 150, y: 0 },
    })),
    ...(options.downstream
      ? [{ id: "downstream", ...(options.inspectedCheckout && options.downstream !== "nonreader" ? { kind: "check", slot: "inspector" } : { kind: "persona", personaId: downstreamId }), position: { x: 700, y: 0 } }]
      : []),
    { id: "end", kind: "end", outcome: "Approved", position: { x: 900, y: 0 } },
  ];
  const edges: unknown[] = [
    { id: "e-start", source: "session", sourcePort: "submitted", target: "upstream", targetPort: "activate" },
    { id: "f-upstream", source: "upstream", sourcePort: "fail",
      target: options.upstreamJoin ? "approval" : "session", targetPort: options.upstreamJoin ? "result" : "return_for_changes" },
  ];
  if (options.upstreamJoin) {
    edges.push(
      { id: "start-check", source: "session", sourcePort: "submitted", target: "independent-check", targetPort: "activate" },
      { id: "check-pass", source: "independent-check", sourcePort: "pass", target: "approval", targetPort: "result" },
      { id: "check-fail", source: "independent-check", sourcePort: "fail", target: "approval", targetPort: "result" },
    );
  }
  if (options.parallelActions) {
    // One `pass` fans out to BOTH actions, so both become ready off the same receipt.
    for (const entry of chain) {
      edges.push({
        id: `e-fan-${entry.node}`,
        source: "upstream",
        sourcePort: "pass",
        target: entry.node,
        targetPort: "activate",
      });
      edges.push({
        id: `e-${entry.node}`,
        source: entry.node,
        sourcePort: "complete",
        target: "end",
        targetPort: "terminal",
      });
    }
  } else {
    const sequence = ["upstream", ...(options.upstreamJoin ? ["approval"] : []), ...chain.map((entry) => entry.node)];
    if (options.downstream) sequence.push("downstream");
    for (let index = 0; index < sequence.length; index += 1) {
      const from = sequence[index]!;
      const to = sequence[index + 1] ?? "end";
      const port = from === "upstream" || from === "approval" || from === "downstream" ? "pass" : "complete";
      const targetPort = to === "end" ? "terminal" : to === "approval" ? "result" : "activate";
      edges.push({ id: `e-${from}`, source: from, sourcePort: port, target: to, targetPort });
      if (port === "pass" && from !== "upstream") {
        edges.push({
          id: `f-${from}`,
          source: from,
          sourcePort: "fail",
          target: "session",
          targetPort: "return_for_changes",
        });
      }
    }
  }

  const created = manager.create({
    name: `Action runtime ${sessionId}`,
    description: "",
    draft: { nodes, edges } as never,
    completionPolicy: options.inspector
      ? {
          kind: "inspector",
          onFindings: options.inspectorFindingsPolicy ?? "restart_workflow",
          missingPrAction: options.inspectorMissingPrAction ?? "wait",
        }
      : { kind: "none" },
    evidenceReadinessPolicy: options.evidenceReadinessPolicy ?? "off",
    // Opt into the observer only when the test drives automatic resumption itself.
    resumptionPolicy: options.resumptionPolicy ?? "manual",
    bindingDefaults: {
      triggerMode: "manual",
      deliveryMode: options.deliveryMode ?? "live",
      maxRepairRounds: options.maxRepairRounds ?? 8,
    },
  });
  assert.equal(created.ok, true, "the workflow was refused");
  const workflowId = created.ok ? created.workflow.id : "";
  const published = manager.publish(workflowId, 1);
  assert.equal(published.ok, true, `publish was refused: ${JSON.stringify(published)}`);
  const versionId = published.ok ? published.version.id : "";

  registry.applyHook({
    agent: "claude",
    event: "PreToolUse",
    sessionId: `agent-${sessionId}`,
    cwd: root,
    transcriptPath: null,
    env: { tmuxPane: `%${sessionId.length}` },
    prCreated: false,
  });
  manager.start();

  const reportIdle = (transcriptPath: string | null = null): void => {
    registry.applyHook({
      agent: "claude",
      event: "Stop",
      sessionId: `agent-${sessionId}`,
      cwd: root,
      transcriptPath,
      env: { tmuxPane: `%${sessionId.length}` },
      prCreated: false,
    });
    assert.equal(registry.getSession(sessionId)?.state, "idle", "the Stop hook did not land");
  };

  /**
   * The session picking the packet up, exactly as its own tool-use hook would report it.
   *
   * Held back to the next millisecond first, which is load-bearing rather than tidiness.
   * Pickup is proven by `lastActivity > anchor.deliveredAt` - STRICTLY, so that an idle the
   * session was already sitting in before the send can never satisfy it - and this harness
   * leaves that comparison as the ONLY proof there is: it reports `transcriptPath: null`, so
   * the byte-offset route `sessionActionPickup` uses is closed, and this is the single ACTIVE
   * transition a whole test makes. Both stamps are `Date.now()` in milliseconds, and the
   * anchor is written in the same transaction that marks the packet delivered, so a test that
   * observes `delivered` and reports its hook inside that same millisecond hands the runtime
   * an activity timestamp EQUAL to the anchor. That is rejected, correctly, and no second
   * transition ever comes: the action waits for a pickup that already happened, and the test
   * fails thirty seconds later at whatever it was really waiting for. It is invisible in the
   * events, too - the run reaches `delivery_delivered` and simply never emits
   * `session_action_picked_up`.
   *
   * A real agent cannot read a packet and run a tool inside the millisecond it was typed, so
   * the runtime is right and this harness was wrong to be able to. Waiting out the millisecond
   * costs each turn under 1ms and buys back an interval that is never zero in production.
   */
  const reportWorking = (): void => {
    const entered = Date.now();
    while (Date.now() <= entered) { /* the clock has to move before the hook can prove pickup */ }
    registry.applyHook({
      agent: "claude",
      event: "PreToolUse",
      sessionId: `agent-${sessionId}`,
      cwd: root,
      transcriptPath: null,
      env: { tmuxPane: `%${sessionId.length}` },
      prCreated: false,
    });
    assert.equal(registry.getSession(sessionId)?.state, "working", "the PreToolUse hook did not land");
  };

  /** One complete action turn: the session reads the packet, works, and settles. */
  const runActionTurn = (): void => {
    reportWorking();
    reportIdle();
  };

  const reportPrompt = (prompt: string, ts?: number): void => {
    const entered = Date.now();
    while (Date.now() <= entered) { /* distinguish successive prompt receipts */ }
    registry.applyHook({ agent: "claude", event: "UserPromptSubmit", sessionId: `agent-${sessionId}`,
      cwd: root, transcriptPath: null, env: { tmuxPane: `%${sessionId.length}` }, prompt, ...(ts === undefined ? {} : { ts }) });
  };

  /** State that an open pull request for this branch now sits at the given captured head. */
  const adoptPr = (
    patch: Partial<SessionActionAdoptedPullRequest> & { atHead?: string } = {},
  ): void => {
    const { atHead, ...rest } = patch;
    adopted.push({
      key: "owner/repo#7",
      url: "https://github.com/owner/repo/pull/7",
      number: 7,
      repositoryRoot: root,
      branch: "feature",
      observedHeadOid: full(atHead ?? head.sha),
      observedState: "OPEN",
      observedAt: 1,
      // Attributable to the bound session and adopted after any packet this file delivers, so
      // a test that moves the row off-branch reproduces the stray case rather than the
      // unattributable one.
      sessionId,
      adoptedAt: Number.MAX_SAFE_INTEGER,
      ...rest,
    });
  };

  let app: ReturnType<typeof buildApp> | null = null;
  return {
    get registry() { return registry; },
    store,
    get manager() { return manager; },
    /** The daemon's HTTP surface, present once `restartDaemon` has booted one. */
    get app() { return app; },
    restartWorkflowManager: async () => {
      await manager.stop();
      manager = new WorkflowManager(registry, new WorkflowStore(), managerOptions);
      manager.start();
    },
    /**
     * Stop and boot the whole daemon composition over the same isolated state home.
     *
     * Every in-memory object is discarded: the Registry, its sessions and work cycles, the
     * queues, Personas and the workflow store and manager. The new ones read SQLite through
     * their ordinary boot path, discovery finds the same live pane again, and the HTTP routes
     * are the daemon's real `buildApp`. Only what was durable survives.
     */
    restartDaemon: async () => {
      await manager.stop();
      registry = new Registry();
      registry.applyDiscovery([discovered(sessionId, root)]);
      const queues = new QueueManager(registry);
      const restartedPersonas = new PersonaManager(registry);
      manager = new WorkflowManager(registry, restartedPersonas.store, managerOptions);
      manager.start();
      app = buildApp({
        registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry),
        queues, personas: restartedPersonas, workflows: manager,
      });
    },
    injected,
    reviewedDigests,
    head,
    captureHead,
    contentTree,
    commitTrees,
    full,
    repository,
    adopted,
    adoptPr,
    sessionId,
    versionId,
    reportIdle,
    reportWorking,
    reportPrompt,
    runActionTurn,
    evidenceReadinessPolicy: options.evidenceReadinessPolicy ?? "off",
    setVerdict: (next: () => "pass" | "fail") => { verdictChoice = next; },
    settle: () => manager.settleBackgroundWork(),
    stop: () => manager.stop(),
  };
}

export type Harness = Awaited<ReturnType<typeof harness>>;

/** Bind, submit, and wait for the first action to be waiting with its packet prepared. */
export async function runToAction(h: Harness, prompted = false, evidenceEpisode: string | null = null): Promise<string> {
  const selected = h.store.listBindings().find(b => b.sessionId === h.sessionId && b.state === "active" && b.workflowVersionId === h.versionId);
  const bound = selected ? { ok: true as const, value: selected } : h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: h.sessionId,
    ...(prompted ? { triggerMode: "foreman_complete" as const } : {}),
  });
  assert.equal(bound.ok, true, `the binding was refused: ${JSON.stringify(bound.ok ? null : bound)}`);
  const bindingId = bound.ok ? bound.value.id : "";
  if (h.evidenceReadinessPolicy === "criterion_mapped_v1") {
    const evidenceId = `reviewed-content-command-${h.sessionId}`;
    const output = "reviewed content passed\n";
    h.store.stageWorkflowEvidence(bound.ok ? bound.value.noteKey : "", [{
      id: `reviewed-content-evidence-${h.sessionId}`,
      clientItemId: evidenceId,
      sourceKind: "command",
      evidenceKind: "text",
      sourceRoot: "/repo",
      sourceLocator: "node --test reviewed-content.test.ts",
      inlineContent: output,
      commandExitCode: 0,
      displayName: "node --test reviewed-content.test.ts",
      caption: "Reviewed content passed focused verification",
      repositoryScope: "repo-01",
      mimeType: "text/plain",
      bytes: Buffer.byteLength(output),
      sha256: createHash("sha256").update(output).digest("hex"),
    }], Date.now(), evidenceEpisode, [{
        id: `reviewed-content-coverage-${h.sessionId}`,
        sourceRoot: "/repo",
        clientCriterionId: "reviewed-content",
        criterion: "The reviewed content is ready to ship",
        proofClass: "focused_execution",
        repositoryScope: "repo-01",
        links: [{ clientItemId: evidenceId, role: "execution" }],
    }]);
  }
  let runId: string;
  if (prompted) {
    const objective = "Publish the reviewed plan";
    seedGoal(h.registry, h.sessionId, {
      prompt: objective, text: objective, objective, focus: objective,
      relationship: "initial", rationale: "Plan completion", objectiveVersion: 1,
      promptRevision: 1, resolvedPromptRevision: 1, pendingPrompts: [], source: "heuristic",
    }, Date.now());
    h.runActionTurn();
    const cycle = h.registry.getSession(h.sessionId)!.workCycle!;
    const claim = await h.manager.claimCompletion(h.sessionId, {
      completionKind: "prompted", marker: "a".repeat(64), summary: "The plan review and handoff are complete",
      evidenceFingerprint: "published-plan",
      expectedIntent: { objective, objectiveVersion: 1, promptRevision: 1, episodeKey: "intent:1:1" },
      expectedWorkCycle: { logicalKey: cycle.logicalKey, generation: cycle.generation },
    });
    assert.ok(claim.claimed, JSON.stringify(claim));
    runId = claim.runId;
    assert.equal(h.store.getRun(runId)?.triggerSource, "foreman");
  } else {
    const submitted = await h.manager.submit(bindingId, { requestId: `submit-${h.sessionId}` });
    assert.equal(submitted.ok, true, "the submission failed");
    runId = submitted.ok ? submitted.value.run.id : "";
  }
  await waitFor(
    () => h.store.listSubmissions(runId)
      .some((submission) => h.store.listAttempts(submission.id)
        .some((attempt) => attempt.state === "waiting")),
    "no session action attempt ever reached the waiting state",
  );
  return runId;
}

export function waitingAttempt(h: Harness, runId: string) {
  const attempts = h.store.listSubmissions(runId)
    .flatMap((submission) => h.store.listAttempts(submission.id))
    .filter((attempt) => attempt.state === "waiting");
  return attempts[0] ?? null;
}

/**
 * The action attempt's id, whatever state it has since reached.
 *
 * `waitingAttempt` answers only while it is still waiting, and the assertions that matter most
 * are about what it holds AFTERWARDS - the completed output's proven expectation, the block
 * code - so the id has to be findable by node rather than by state.
 */
export function waitingActionAttemptId(h: Harness, runId: string): string {
  const attempts = h.store.listSubmissions(runId)
    .flatMap((submission) => h.store.listAttempts(submission.id))
    .filter((attempt) => attempt.sessionAction !== null);
  assert.ok(attempts.length > 0, "no session action attempt exists on this run");
  return attempts[0]!.id;
}


/** Publish Inspector's clean observation through its ledger and Registry notification. */
export async function observeCleanInspectorReview(h: Harness, number: number, head: string, now: number, clean = true) {
  const { adoptInspectorPr, updateInspectorPr } = await import("../../src/server/db.ts");
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  adoptInspectorPr({
    key, url, owner: "owner", repo: "repo", number,
    repoRoot: h.repository.root, cwd: h.repository.root, sessionId: h.sessionId, source: "hook", state: "open",
    headSha: head, reviewPosture: "live", round: 1, lastReviewedAt: now, lastError: null,
    failCount: 0, lastFailKind: null, nextAttemptAt: null, lastAttemptSha: head,
    mergedAt: null, mergeBlock: null, observedHeadSha: head, observedState: "OPEN", observedAt: now,
    headRefName: "feature", title: "Publish", adoptedAt: now, updatedAt: now,
  });
  updateInspectorPr(key, { headSha: head, reviewComplete: true, cleanReviewHeadSha: clean ? head : null, lastAttemptSha: head,
    reviewPosture: "live", round: 1, lastReviewedAt: now, observedHeadSha: head, observedState: "OPEN", observedAt: now }, now);
  h.registry.inspectionUpdated(key, head, "OPEN", now);
}

/**
 * Drive one workflow run to a clean Inspector-only repair: a full review publishes, Inspector
 * posts a finding on the published head, the published policy routes it Inspector-only, the
 * author pushes a repair, and Inspector reviews that exact head clean.
 */
export async function reachCleanInspectorOnlyRepair(h: Harness, number: number) {
  const { upsertInspectorComment } = await import("../../src/server/db.ts");
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  // A full review through publication.
  const runId = await runToAction(h, true);
  await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR action");
  h.head.sha = "published";
  h.runActionTurn();
  h.adoptPr({ key, url, number });
  await h.manager.sweepSessionActions(SETTLED());
  await waitFor(() => h.store.listEvents(runId).some(event => event.kind === "inspector_gate_entered"),
    "publication must reach the Inspector gate");
  const published = h.store.latestSubmission(runId)!;
  assert.equal(published.mode, "full_workflow");
  const reviewed = h.store.listSubmissions(runId)[0]!;
  const retained = h.store.listSubmissionTextArtifacts(reviewed.id);
  assert.ok(retained.length, "the reviewed submission carries its registered proof");

  // Inspector finds a problem on the published head; the policy routes it Inspector-only.
  const findingAt = Date.now();
  upsertInspectorComment({
    id: `repair-${number}`, prKey: key, fingerprint: `repair-${number}`, path: "src/card.ts", line: 4,
    title: "Reference name is truncated", body: "Show the whole name.", severity: "major", round: 1,
    status: "open", replies: 0, answeredCommentId: null, createdAt: findingAt, updatedAt: findingAt,
    githubUrl: `${url}#discussion_r1`, postedAt: findingAt,
  });
  await observeCleanInspectorReview(h, number, h.full("published"), findingAt, false);
  await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "Inspector findings must wait for a repair head");
  await waitFor(() => h.store.listDeliveries(runId).some(d => d.kind === "inspector_feedback" && d.state === "delivered"),
    "the Inspector-only repair packet never reached the author");
  const packet = h.store.listDeliveries(runId).find(d => d.kind === "inspector_feedback")!;
  assert.match(packet.payload, /Reference name is truncated/);

  // The author pushes the repair; Inspector reviews that exact head clean.
  h.head.sha = "repaired";
  h.contentTree.oid = h.full("repaired-tree");
  h.commitTrees.set(h.full("repaired"), h.full("repaired-tree"));
  h.runActionTurn();
  const cleanAt = Date.now() + 1;
  upsertInspectorComment({
    id: `repair-${number}`, prKey: key, fingerprint: `repair-${number}`, path: "src/card.ts", line: 4,
    title: "Reference name is truncated", body: "Fixed in the repair.", severity: "major", round: 1,
    status: "resolved", replies: 1, answeredCommentId: null, createdAt: findingAt, updatedAt: cleanAt,
    githubUrl: `${url}#discussion_r1`, postedAt: findingAt,
  });
  await observeCleanInspectorReview(h, number, h.full("repaired"), cleanAt);
  await waitFor(() => h.store.getRun(runId)?.status === "completed", "the clean Inspector-only repair did not complete");
  const terminal = h.store.latestSubmission(runId)!;
  assert.equal(terminal.mode, "inspector_only");
  assert.equal(terminal.prHeadSha, h.full("repaired"));
  const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
  assert.equal(gate.waitReason, null);
  assert.equal(gate.targetHeadSha, h.full("repaired"));
  assert.equal(h.store.listSubmissions(runId).length, 3, "review, publication continuation, Inspector-only repair");
  return { runId, reviewed, retained, terminal };
}

export function configurePublicationForeman(t: import("node:test").TestContext, h: Harness) {
  const client = new ForemanClient();
  const claims: Array<{ expectedWorkCycle: { generation: number }; expectedIntent: { promptRevision: number } }> = [];
  t.mock.method(globalThis, "fetch", async (...[input, init]: Parameters<typeof fetch>) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith("/workflow-completion")) claims.push(await request.clone().json());
    request.headers.set("host", "127.0.0.1:7317");
    return h.app!.request(request);
  });
  t.mock.method(client, "diff", async () => ({
    ok: true, error: null, base: "main", baseSha: "base", headSha: h.head.sha, repoRoot: "/repo", branch: "feature",
    filesChanged: 1, insertions: 1, deletions: 0, truncated: false,
    patch: "diff --git a/src/card.ts b/src/card.ts\n+++ b/src/card.ts\n+export const name = 'Reference';\n",
  }));
  t.mock.method(client, "transcriptSize", async () => 1);
  t.mock.method(client, "transcript", async () => ({ messages: [], truncated: false }));
  t.mock.method(client, "standards", async () => ({ docs: [], truncated: false }));
  t.mock.method(client, "instructions", async () => "");
  let verifications = 0;
  t.after(configureClaudeRunnerTransport(() => "sdk", {
    executable: async () => "/fake/bin/claude",
    env: () => ({ PATH: "/usr/bin" }),
    query: async () => {
      verifications++;
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "result", subtype: "success", is_error: false, structured_output: {
            complete: true, confidence: 1, gaps: [], resolved: [],
            summary: "The publication follow-through is finished and the pull request is current.",
          } };
        },
      };
    },
  }));
  const cfg = ForemanConfigSchema.parse({
    enabled: true, mode: "live", repoAllowlist: ["/repo"],
    wrapup: "pr", wrapupTriggers: ["prompted"], skipScoutWrapup: false, skipReviewArtifactWrapup: false,
  });
  return { client, cfg, claims, verifications: () => verifications };
}
