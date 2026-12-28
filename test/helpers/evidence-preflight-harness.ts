// The workflow harness and evidence refinement cases shared by the split workflow-evidence-preflight test files.
import { replaceFixtureAddress } from "./workflow-ownership.ts";
import { after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import threads, { type WorkerOptions } from "node:worker_threads";
import { ensureNativeStateLockAddon } from "./native-state-lock.ts";
import { gitIn, seedGitRepo } from "./git-fixture.ts";
import type { DiscoveredSession } from "../../src/server/discovery/correlate.ts";
import type { LlmRunner } from "../../src/shared/llm.ts";
import type { PersonaWorkloadExecutor } from "../../src/server/workflows/persona-workload/contracts.ts";
import { REPOSITORY_EVIDENCE_CAPABILITY } from "../../src/shared/repository-access.ts";
import type { Session } from "../../src/shared/types.ts";
import type { InjectDeps, PromptWriteGuard } from "../../src/server/actions.ts";
import type { WorkflowHumanDecision } from "../../src/shared/workflow.ts";
import { tempDir } from "../temp-root.mjs";

export const home = tempDir("mission-workflow-evidence-preflight-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

export const { Registry } = await import("../../src/server/registry.ts");
export const { WorkflowStore } = await import("../../src/server/workflows/store.ts");
export const { WorkflowImageEvidenceError } = await import("../../src/server/workflows/images.ts");
export const { WorkflowManager } = await import("../../src/server/workflows/manager.ts");
export const { LLM_RUNNERS } = await import("../../src/server/llm/index.ts");
export const { fallbackWorkflowContext, compactWorkflowContext, readWorkflowContextRaw, captureBoundaryChanged, captureRepositoryBoundaryChanged } =
  await import("../../src/server/workflows/context.ts");
export const { captureCheckoutRevision } = await import("../../src/server/workflows/publication-revision.ts");
export const { WorkflowContextSnapshotSchema } = await import("../../src/shared/protocol.ts");
export const { setWorkflowPolicy } = await import("../../src/server/workflows/config.ts");
export const { normalizePersonaName, normalizeWorkflowName, WORKFLOW_TEXT_EVIDENCE_LIMITS } = await import("../../src/shared/workflow.ts");
export const { workflowCaptureFailure } = await import("../../src/shared/workflow-lifecycle.ts");
export const { closeDb, openDb } = await import("../../src/server/db.ts");
export const { ReviewManager } = await import("../../src/server/reviews.ts");
const { applyFeatureFlagIntent } = await import("../../src/server/feature-flags/index.ts");
const { PULL_REQUEST_WRITING_FLAG_ID } = await import("../../src/shared/feature-flag-registry.ts");

export const repositoryRoot = process.cwd();
setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repositoryRoot] });
applyFeatureFlagIntent({ kind: "flag", id: PULL_REQUEST_WRITING_FLAG_ID, enabled: false });

export const passingRunner: LlmRunner = {
  id: "claude",
  label: "fake",
  runInThread: null,
  structuredOutput: null,
  sandbox: null,
  price: () => null,
  litter: null,
  killLiveRuns() {},
  async run() {
    return JSON.stringify({
      verdict: "pass",
      summary: "Ready",
      approvalDetails: { reason: "The requested behavior is present.", evidence: [] },
      confidence: 1,
    });
  },
};

export function discovered(id: string): DiscoveredSession {
  return {
    syntheticId: id,
    agent: "claude",
    name: id,
    nameSource: "process",
    cwd: repositoryRoot,
    gitBranch: "feature",
    gitRoot: repositoryRoot,
    repoRoot: repositoryRoot,
    pid: 9000 + id.length,
    tty: `tty-${id}`,
    terminals: [],
    startedAt: 1,
  } as DiscoveredSession;
}

/**
 * Poll `check` until it holds. The 5 s default fits a single daemon step; a caller waiting on a
 * longer real pipeline (a git capture plus retried calls) passes a budget that fits it, because a
 * cap tighter than the work fails whenever the machine is busy.
 */
export async function waitFor(check: () => boolean, message: string, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Append a whole record after each daemon handoff observation, while the capture worker awaits the
 * reply. A timer beside the worker races its stats: Linux exposes a write's new mtime before its size. */
export function appendAtHandoffs(path: string, line: (appends: number) => string, active: () => boolean) {
  let appends = 0;
  type Observe = NonNullable<Parameters<typeof captureCheckoutRevision>[4]>;
  const appendAfter = (observe?: Observe) => observe && ((version: string) => {
    const observed = observe(version);
    if (active()) appendFileSync(path, line(++appends));
    return observed;
  });
  const revision: typeof captureCheckoutRevision = (checkout, evidence, signal, transcript, handoff, accept, ...rest) =>
    captureCheckoutRevision(checkout, evidence, signal, transcript, appendAfter(handoff), appendAfter(accept), ...rest);
  return { revision, appends: () => appends };
}

export async function harness(
  t: TestContext,
  id: string,
  beforeReadContext?: () => Promise<void>,
  options: {
    humanDecisions?: () => WorkflowHumanDecision[];
    recordCompactionLedger?: boolean;
    compactContext?: typeof compactWorkflowContext;
    reconcileContext?: NonNullable<Parameters<typeof compactWorkflowContext>[1]>["reconcile"];
    /** The Persona verdict this run's single reviewer returns. Defaults to a pass. */
    runner?: LlmRunner;
    evidenceReadinessPolicy?: "off" | "criterion_mapped_v1";
    head?: { sha: string };
    cwd?: string;
    transcriptPath?: string;
    repositoryExecutor?: PersonaWorkloadExecutor;
    boundaryChanged?: typeof captureBoundaryChanged;
    captureCheckoutRevision?: NonNullable<ConstructorParameters<typeof WorkflowManager>[2]>["captureCheckoutRevision"];
    repositoryAccess?: "read";
    readContextRaw?: typeof readWorkflowContextRaw;
    resumptionPolicy?: "auto" | "manual";
    deliveryMode?: "live" | "preview";
    uncertainDelivery?: boolean;
    publicationAction?: boolean;
    classifyCriterionFulfillment?: NonNullable<ConstructorParameters<typeof WorkflowManager>[2]>["classifyCriterionFulfillment"];
  } = {},
) {
  const registry = new Registry();
  registry.applyDiscovery([{
    ...discovered(id),
    transcriptPath: options.transcriptPath,
    ...(options.cwd ? { cwd: options.cwd, gitRoot: options.cwd, repoRoot: options.cwd } : {}),
  }]);
  const store = new WorkflowStore(openDb());
  const personaId = `preflight-persona-${id}`;
  const workflowId = `preflight-workflow-${id}`;
  store.insertPersona({
    id: personaId,
    name: `Preflight ${id}`,
    normalizedName: normalizePersonaName(`Preflight ${id}`),
    description: "",
    guidanceMarkdown: "Review.",
    repositoryAccess: options.repositoryAccess,
    runner: "claude",
    model: "fake",
    createdAt: 1,
    updatedAt: 1,
  });
  if (options.publicationAction) store.insertSessionAction({
    id: `publication-${id}`, name: `Publication ${id}`, normalizedName: `publication ${id}`,
    description: "", promptMarkdown: "Open the reviewed PR", requiredSkillId: null,
    completion: { kind: "pull_request" }, createdAt: 1, updatedAt: 1,
  });
  const created = store.insertWorkflow({
    id: workflowId,
    name: `Preflight workflow ${id}`,
    normalizedName: normalizeWorkflowName(`Preflight workflow ${id}`),
    description: "",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "persona", kind: "persona", personaId, position: { x: 200, y: 0 } },
        { id: "end", kind: "end", outcome: "Complete", position: { x: 400, y: 0 } },
        ...(options.publicationAction ? [{ id: "publication", kind: "session_action" as const,
          sessionActionId: `publication-${id}`, position: { x: 300, y: 0 } }] : []),
      ],
      edges: [
        { id: "start", source: "session", sourcePort: "submitted", target: "persona", targetPort: "activate" },
        { id: "pass", source: "persona", sourcePort: "pass", target: options.publicationAction ? "publication" : "end", targetPort: options.publicationAction ? "activate" : "terminal" },
        ...(options.publicationAction ? [{ id: "published", source: "publication", sourcePort: "complete" as const,
          target: "end", targetPort: "terminal" as const }] : []),
        { id: "repair", source: "persona", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
    completionPolicy: { kind: "none" },
    resumptionPolicy: options.resumptionPolicy ?? "auto",
    evidenceReadinessPolicy: options.evidenceReadinessPolicy ?? "criterion_mapped_v1",
    bindingDefaults: { triggerMode: "manual", deliveryMode: options.deliveryMode ?? "live", maxRepairRounds: 5 },
    createdAt: 1,
    updatedAt: 1,
  });
  assert.equal(created.ok, true);
  const published = store.publishWorkflow(workflowId, 1, `preflight-version-${id}`, 2);
  assert.equal(published.ok, true);
  if (!published.ok) throw new Error("workflow did not publish");
  const compactionValue = {
    constraints: [],
    acceptanceCriteria: ["Rendered workflow state is inspectable"],
    canonicalCriteria: [{
      text: "Rendered workflow state is inspectable",
      material: true,
      suggestedProofClass: "visual" as const,
    }],
    criterionMappings: [{
      canonicalCriterionOrdinal: 1,
      matchedClientCriterionIds: ["claim-0"],
    }],
  };
  if (options.recordCompactionLedger) {
    const run = LLM_RUNNERS.claude.run;
    LLM_RUNNERS.claude.run = async () => JSON.stringify(compactionValue);
    t.after(() => { LLM_RUNNERS.claude.run = run; });
  }
  const injected: string[] = [];
  const syntheticHead = () => options.head?.sha ?? "abc";
  const manager = new WorkflowManager(registry, store, {
    inject: (async (
      _session: Session,
      payload: string,
      _deps?: InjectDeps,
      beforeWrite?: PromptWriteGuard,
    ) => {
      const blocked = beforeWrite?.();
      if (blocked) return { ok: false, error: blocked, pasted: false, submitVerified: false };
      injected.push(payload);
      if (options.uncertainDelivery) throw new Error("Delivery outcome unknown");
      return { ok: true, pasted: true, submitVerified: true };
    }) as never,
    recordInjection: (() => {}) as never,
    // The synthetic capture below always has unpublished edits. A clean CI checkout
    // at origin/main would otherwise supply a contradictory no-change proof.
    ...(!options.readContextRaw && options.publicationAction ? {
      readRepositoryHead: async () => ({
        repositoryId: repositoryRoot, root: repositoryRoot, branch: "feature",
        headOid: syntheticHead().padEnd(40, "0"), headCommittedAt: null,
      }),
      readUnchangedRepository: async () => null,
    } : {}),
    readContextRaw: options.readContextRaw ?? (async (_registry, binding) => {
      await beforeReadContext?.();
      const raw = {
        primaryGoal: { rawPrompt: "Render the final workflow state", refined: null, sourceNoteKey: binding.noteKey },
        humanDecisions: options.humanDecisions?.() ?? [],
        priorPersonaFeedback: [],
        session: { agent: "claude" as const, name: id, cwd: repositoryRoot, branch: "feature" },
        evidence: {
          headSha: syntheticHead(),
          contentTreeOid: "a".repeat(40),
          diffFingerprint: "diff",
          diff: "patch",
          diffTruncated: false,
          workingTreeDirty: true,
          workingTreeStatus: [" M src/file.ts"],
          workingTreeStatusTruncated: false,
          transcript: [],
          transcriptAnchor: 1,
          transcriptTruncated: false,
          standards: [],
          standardsTruncated: false,
        },
      };
      return {
        raw,
        context: fallbackWorkflowContext(raw, null),
        boundary: {
          noteKey: binding.noteKey,
          sessionId: binding.sessionId!,
          headSha: "abc",
          transcriptPath: null,
          transcriptSize: 0,
          repositoryFingerprint: "repo",
        },
      };
    }),
    captureCheckoutRevision: options.captureCheckoutRevision,
    boundaryChanged: options.boundaryChanged ?? (async () => false),
    readEvidenceProbe: async () => ({
      headSha: syntheticHead(),
      workingTreeStatus: [" M src/file.ts"], diffFingerprint: "diff",
    }),
    reconcileContext: options.reconcileContext,
    classifyCriterionFulfillment: options.classifyCriterionFulfillment,
    ...(options.compactContext ? {
      compactContext: options.compactContext,
    } : !options.recordCompactionLedger ? {
      compactContext: async (raw: Parameters<typeof compactWorkflowContext>[0]) =>
        compactWorkflowContext(raw, {
          runner: "claude",
          model: "fake",
          execute: async () => ({ kind: "ok", value: compactionValue }),
          reconcile: async () => ({
            kind: "ok",
            value: { criterionMappings: compactionValue.criterionMappings },
          }),
        }),
    } : {}),
    engine: {
      repositoryExecutor: options.repositoryExecutor,
      runnerFor: () => options.runner ?? passingRunner,
      resolveExecution: () => ({
        runner: { id: "claude", source: "config", unknown: null },
        model: { id: "fake", source: "config" },
      }),
    },
  });
  manager.start();
  t.after(() => manager.stop());
  const binding = manager.createBinding({ workflowVersionId: published.version.id, sessionId: id });
  assert.equal(binding.ok, true);
  if (!binding.ok) throw new Error("binding was refused");
  return { registry, store, manager, binding: binding.value, injected };
}


/** Sealing races from the first receipt through the first open of the transcript. */
export const SEAL_RACE_ACTIVITIES = [
  "quiet transcript with a late tracked edit", "branch ref move after receipt", "new material file after receipt", "ignored log rotation during both seals",
  "new material file during final inventory comparison", "ignored rotation during final inventory comparison",
  "append during final fallback scan", "rewrite and growth during final fallback scan",
  "appends with a constrained watch budget", "tracked edit outside the watch budget", "appends in a checkout above the watch limit",
  "append", "appends during every checkout comparison", "transient window rewrite", "rewrite during repeated comparison",
  "append during initial multi-read proof", "rewrite during initial multi-read proof", "rewrite and append ahead of initial multi-read proof", "append during final worker hash", "rewrite during final worker hash",
  "replacement before first open", "same-inode rewrite before first open", "append before first open",
] as const;

/** Prefix proof, terminal receipt, transcript rewrite, checkout edit and late reassignment races. */
export const PREFIX_AND_CHECKOUT_ACTIVITIES = [
  "unsealed checkout edit during initial prefix copy", "unavailable terminal checkout revision", "stale terminal receipt", "same-size rewrite after valid receipt", "rewrite and growth during closing checkout scan", "tracked edit behind closing checkout scan", "append during closing checkout scan", "replace", "late replacement", "late rewrite", "rewrite", "truncate", "new transcript",
  "checkout edit", "one persistent checkout edit", "one persistent unsealed checkout edit",
  "checkout edit during prefix proof", "checkout edit during final prefix recheck", "checkout edit during terminal prefix proof",
  "late session checkout switch", "late binding checkout switch", "late ownership change", "late session reassignment", "registered file edit",
] as const;

export type RefinementActivity = (typeof SEAL_RACE_ACTIVITIES)[number] | (typeof PREFIX_AND_CHECKOUT_ACTIVITIES)[number];

export async function sealsDuringActivity(t: TestContext, activity: RefinementActivity) {
  const { applyFeatureFlagIntent } = await import("../../src/server/feature-flags/index.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: false }));
  const id = `seal-${activity.replace(" ", "-")}`;
  const root = realpathSync(mkdtempSync(join(home, id)));
  seedGitRepo(root, { branch: "main" });
  writeFileSync(join(root, ".git/info/exclude"), "evidence.log\n");
  writeFileSync(join(root, "evidence.log"), "registered proof");
  const largeCheckout = activity === "appends in a checkout above the watch limit";
  if (largeCheckout) {
    for (let i = 0; i < 160; i++) writeFileSync(join(root, `tracked-${i}.txt`), "fixed");
    gitIn(root, "add", "-A");
    gitIn(root, "commit", "-qm", "checkout larger than the watch budget");
  }
  const tree = gitIn(root, "rev-parse", "HEAD^{tree}");
  const quietEdit = activity === "quiet transcript with a late tracked edit";
  const refMove = activity === "branch ref move after receipt";
  const newFile = activity === "new material file after receipt";
  const ignoredRotation = activity === "ignored log rotation during both seals";
  const lateMaterial = activity === "new material file during final inventory comparison";
  const lateIgnored = activity === "ignored rotation during final inventory comparison";
  const lateInventory = lateMaterial || lateIgnored;
  let rotations = 0;
  const finalFallback = activity.includes("final fallback scan");
  const limited = activity.includes("watch budget") || finalFallback;
  const limitedEdit = activity === "tracked edit outside the watch budget";
  const newHead = refMove ? gitIn(root, "commit-tree", tree, "-p", "HEAD", "-m", "same tree") : null;
  const dormant = join(root, "unlisted", "nested");
  if (newFile || ignoredRotation || lateInventory) {
    mkdirSync(dormant, { recursive: true });
    writeFileSync(join(dormant, "evidence.log"), "ignored");
    assert.equal(gitIn(root, "ls-files", "--others", "--exclude-standard"), "");
  }
  const rotateIgnoredLog = () => {
    // Rename across two ignored names in the watched, otherwise unlisted directory.
    const rotated = join(dormant, "evidence.log");
    const next = join(dormant, "rotated.log");
    writeFileSync(next, String(++rotations));
    renameSync(next, rotated);
  };
  if (ignoredRotation || lateInventory) appendFileSync(join(root, ".git/info/exclude"), "rotated.log\n");
  const transcriptPath = join(home, id + ".jsonl");
  const record = (text: string) => JSON.stringify({
    type: "assistant", uuid: text, message: { role: "assistant", content: text },
  }) + "\n";
  const initialProof = activity.includes("initial multi-read");
  const finalProof = activity.includes("final worker hash");
  const firstTurn = record("Original result");
  const original = firstTurn + (initialProof || finalProof
    ? (JSON.stringify({ type: "progress", content: "x".repeat(8192) }) + "\n").repeat(30) : "");
  if (activity !== "new transcript") writeFileSync(transcriptPath, original);
  let reviewPrompt = "";
  let reviewDigest = "";
  const executor: PersonaWorkloadExecutor = {
    repositoryEvidenceCapability: REPOSITORY_EVIDENCE_CAPABILITY,
    async *dispatch(request) {
      reviewPrompt = request.prompt;
      reviewDigest = request.artifact.digest;
      let sequence = 0;
      const event = () => ({ workloadId: request.workloadId, attemptId: request.attemptId,
        timestamp: Date.now(), sequence: ++sequence, eventId: randomUUID() });
      for (const type of ["accepted", "repository_verified", "persona_started", "persona_returned"] as const) {
        yield { ...event(), type };
      }
      yield { ...event(), type: "terminal", capability: REPOSITORY_EVIDENCE_CAPABILITY,
        result: { status: "completed", usage: {}, result: { kind: "persona_verdict", verdict: {
          verdict: "pass", summary: "Verified", approvalDetails: { reason: "Verified", evidence: [] }, confidence: 1,
        } } } };
    },
    async cancel() {},
    async reconcile(workloadId) { return { workloadId, state: "terminal", events: [] }; },
  };
  const unsealedEdit = activity === "one persistent unsealed checkout edit";
  const initialCheckoutEdit = activity === "unsealed checkout edit during initial prefix copy";
  const unavailableRevision = activity === "unavailable terminal checkout revision";
  const staleReceipt = activity === "stale terminal receipt";
  const afterReceipt = activity === "same-size rewrite after valid receipt";
  const closingScan = activity.includes("closing checkout scan");
  let revisionReads = 0;
  let partialWatch = false;
  let refining = false;
  let editUnsealedCheckout = false;
  let reassignSession: (() => void) | undefined;
  const everyComparison = activity === "appends during every checkout comparison";
  const handoffs = appendAtHandoffs(transcriptPath, n => record(`Seal progress at handoff ${n}`), () => refining && everyComparison);
  const h = await harness(t, id, undefined, {
    repositoryExecutor: executor, cwd: root, transcriptPath, readContextRaw: readWorkflowContextRaw,
    boundaryChanged: async (...args) => {
      const check = activity === "late session reassignment" ? captureBoundaryChanged : captureRepositoryBoundaryChanged;
      if (editUnsealedCheckout) {
        writeFileSync(join(root, "keep.txt"), "changed once");
        editUnsealedCheckout = false;
      }
      const result = await check(...args);
      reassignSession?.();
      return result;
    },
    captureCheckoutRevision: unavailableRevision ? async (...args) => {
      if (!refining || !args[3] || !args[4] || !args[5]) return captureCheckoutRevision(...args);
      revisionReads++;
      return { revision: null, changed: "unverifiable checkout revision" };
    }
      : staleReceipt || afterReceipt || refMove || newFile || ignoredRotation || limited || largeCheckout ? async (checkout, evidence, signal, path, handoff, accept, ...rest) => {
        let offered: string | undefined;
        const receipt = await captureCheckoutRevision(checkout, evidence, signal, path, handoff, accept && (version => {
          offered = version;
          if (staleReceipt) appendFileSync(transcriptPath, record("Seal progress before acceptance"));
          return accept(version);
        }), ...rest);
        if (!offered) {
          if ((limited || largeCheckout) && refining) {
            if (receipt.partialWatch) partialWatch = true;
            if (path === null && rest[0] === undefined) revisionReads++;
          }
          return receipt;
        }
        if (refMove || newFile || ignoredRotation || limited || largeCheckout) {
          assert.ok(receipt.version && !receipt.changed);
          if (newHead) gitIn(root, "update-ref", "refs/heads/main", newHead);
          if (ignoredRotation) rotateIgnoredLog();
          if (newFile) writeFileSync(join(dormant, "material.txt"), "new evidence");
          if (finalFallback) appendFileSync(transcriptPath, record("Seal progress after the terminal receipt"));
          if (limitedEdit) writeFileSync(join(root, "keep.txt"), "late edit");
          return receipt;
        }
        if (afterReceipt) {
          assert.ok(receipt.version && !receipt.changed);
          const before = readFileSync(transcriptPath);
          const index = before.indexOf("Original result");
          assert.ok(index >= 0);
          before.write("Modified result", index);
          writeFileSync(transcriptPath, before);
          revisionReads++;
          return receipt;
        }
        assert.notEqual(receipt.version, offered);
        revisionReads++;
        return { ...receipt, version: offered };
      } : everyComparison ? handoffs.revision : undefined,
    repositoryAccess: activity === "late session reassignment" || unsealedEdit || initialCheckoutEdit ? undefined : "read", deliveryMode: "preview",
  });
  const parent = await h.manager.submit(h.binding.id, { requestId: id });
  assert.ok(parent.ok, JSON.stringify(parent));
  const { run, submission } = parent.value;
  assert.equal(h.store.getRun(run.id)?.status, "waiting_for_evidence_readiness");
  const historical = h.store.getSubmission(submission.id)!.context;
  const staged = await h.manager.stageAgentEvidence(id, {
    images: [],
    artifacts: [{ kind: "text", path: "evidence.log", caption: "Registered file", repositoryScope: "all", clientItemId: "log" }],
    commandOutputs: [{
      kind: "command", clientItemId: "check", command: "verify", output: "verified",
      exitCode: 0, caption: "Refined evidence", repositoryScope: "all",
    }],
    coverage: [{
      clientCriterionId: "claim-0", criterion: "Rendered workflow state is inspectable",
      proofClass: "focused_execution", repositoryScope: "all", links: [{ clientItemId: "check", role: "execution" }],
    }],
  });
  assert.equal(staged.artifacts.length, 2);
  const counter = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  if (initialProof || finalProof || closingScan || limited || lateInventory) {
    // Inject a writer in this worker only, at the actual descriptor read. The
    // manager, evidence registration, and both proof implementations stay real.
    const fixture = { path: transcriptPath, activity, counter: counter.buffer,
      addon: ensureNativeStateLockAddon(), textOffset: activity.includes("ahead of") ? original.lastIndexOf("x".repeat(15)) : firstTurn.lastIndexOf("Original result") };
    const Worker = threads.Worker;
    const preload = new URL("./workflow-transcript-write.mjs", import.meta.url).href;
    let admissionProved = false;
    class FixtureWorker extends Worker {
      constructor(file: URL | string, options: WorkerOptions = {}) {
        const data = options.workerData;
        const inject = limited ? data?.watchId !== undefined : initialProof ? data?.operation === "initial" && data.path === transcriptPath
          : data?.transcript?.path === transcriptPath && data.handoff;
        const closingFallback = finalFallback && admissionProved && data?.checkout === root && data.transcript === null;
        const inventoryPass = lateInventory && data?.checkout === root && data.transcript === null && data.watchId === undefined
          ? ++revisionReads : 0;
        super(file, inject || closingFallback || (inventoryPass > 0 && inventoryPass <= 2)
          ? { ...options, workerData: { ...data, fixture: { ...fixture, limited, closingFallback, inventoryPass } },
          execArgv: ["--import", preload] } : options);
        if (finalFallback && (data?.operation === "admission" ||
          (data?.operation === "copyProof" && data.path.includes("/mission-transcript-admit-")))) {
          this.once("message", () => { admissionProved = true; });
        }
      }
    }
    const changedWorker = t.mock.method(threads, "Worker", FixtureWorker);
    syncBuiltinESMExports();
    t.after(() => { changedWorker.mock.restore(); syncBuiltinESMExports(); });
  }
  editUnsealedCheckout = unsealedEdit;
  if (activity === "new transcript") {
    assert.equal(WorkflowContextSnapshotSchema.parse(historical).evidence.transcriptAnchor, null);
  }
  const service = h.manager.repositoryArtifacts;
  // A discarded candidate can still have a sealed directory in cleanup when
  // the assertion finishes. Let the artifact owner finish before deleting the fixture home.
  t.after(async () => { await service.reconcile(); });
  const prepare = service.prepare.bind(service);
  let attempts = 0;
  let preparedDigest: string | undefined;
  t.mock.method(service, "prepare", async (...args: Parameters<typeof prepare>) => {
    const candidate = await prepare(...args);
    preparedDigest = candidate.digest;
    attempts++;
    if (!quietEdit && !lateInventory) appendFileSync(transcriptPath, record(`Seal progress ${attempts}`));
    if (activity === "replace" && attempts === 1) {
      writeFileSync(transcriptPath + ".new", original);
      renameSync(transcriptPath + ".new", transcriptPath);
    } else if (activity === "rewrite" && attempts === 1) {
      writeFileSync(transcriptPath, record("Modified result") + record("More progress"));
    } else if (activity === "truncate") writeFileSync(transcriptPath, "");
    else if (activity === "one persistent checkout edit" && attempts === 1) writeFileSync(join(root, "keep.txt"), "changed once");
    else if (activity === "checkout edit") writeFileSync(join(root, "keep.txt"), String(attempts));
    else if (activity === "registered file edit") writeFileSync(join(root, "evidence.log"), "replacement data");
    return candidate;
  });
  if (activity === "transient window rewrite") {
    const { sessionMessages } = await import("../../src/server/harness/index.ts");
    const { read } = sessionMessages(h.registry.getSession(id)!)!;
    const window = read.window.bind(read);
    t.mock.method(read, "window", (...args: Parameters<typeof window>) => {
      writeFileSync(transcriptPath, record("Modified result"));
      try { return window(...args); }
      finally { writeFileSync(transcriptPath, original); }
    });
  }
  let initialInjection = false;
  if (initialCheckoutEdit) {
    const file = await (await import("node:fs/promises")).open(transcriptPath, "r");
    const proto = Object.getPrototypeOf(file);
    await file.close();
    const read = proto.read;
    t.mock.method(proto, "read", async function (this: typeof file, ...args: unknown[]) {
      const result = await read.apply(this, args);
      if (!initialInjection && args[0] instanceof Buffer && args[0].subarray(0, result.bytesRead).toString() === original) {
        writeFileSync(join(root, "keep.txt"), "one edit during the initial prefix copy");
        initialInjection = true;
      }
      return result;
    });
  }
  if (activity === "replacement before first open" || activity === "same-inode rewrite before first open" || activity === "append before first open") {
    const { sessionMessages } = await import("../../src/server/harness/index.ts");
    const reader = sessionMessages(h.registry.getSession(id)!)!.read;
    const snapshot = reader.snapshot!.bind(reader);
    t.mock.method(reader, "snapshot", (file: string) => {
      const observed = snapshot(file);
      if (activity === "replacement before first open") {
        writeFileSync(transcriptPath + ".new", original);
        renameSync(transcriptPath + ".new", transcriptPath);
      } else if (activity === "same-inode rewrite before first open") {
        writeFileSync(transcriptPath, record("Modified result") + record("Seal progress"));
        assert.equal(snapshot(file)?.fileId, observed?.fileId);
      } else appendFileSync(transcriptPath, record("Seal progress before first open"));
      initialInjection = true;
      return observed;
    }, { times: 1 });
  }
  let awaitingFinalProof = false;
  let finalPrefixReads = 0;
  let terminalProofs = 0;
  let laterComparisons = 0;
  const terminalEdit = activity === "checkout edit during terminal prefix proof";
  if (activity === "checkout edit during prefix proof" || activity === "checkout edit during final prefix recheck"
    || terminalEdit || activity === "appends during every checkout comparison" || activity === "append") {
    const { sessionMessages } = await import("../../src/server/harness/index.ts");
    const { read } = sessionMessages(h.registry.getSession(id)!)!;
    const reader = read as Required<Pick<typeof read, "prepareHandoffBoundaries">>;
    const prove = reader.prepareHandoffBoundaries.bind(reader);
    t.mock.method(reader, "prepareHandoffBoundaries", async (...args: Parameters<typeof prove>) => {
      const proof = prove(...args);
      if (laterComparisons > 0) {
        terminalProofs++;
        if (terminalEdit) writeFileSync(join(root, "keep.txt"), "edit during terminal prefix proof");
      }
      if (awaitingFinalProof || (activity === "checkout edit during prefix proof" && attempts > 0)) {
        writeFileSync(join(root, "keep.txt"), String(attempts));
        if (awaitingFinalProof) finalPrefixReads++;
        awaitingFinalProof = false;
      }
      return await proof;
    });
  }
  // Force one retry on the otherwise stable checkout so an append hits BOTH seals.
  const stillCurrent = service.stillCurrent.bind(service);
  let checkedCandidate = false;
  const appendEveryTime = activity === "appends during every checkout comparison" || finalProof || staleReceipt || closingScan || afterReceipt || refMove || newFile || ignoredRotation || limited || largeCheckout;
  if (appendEveryTime || unavailableRevision || terminalEdit || activity === "append" || activity === "rewrite during repeated comparison") {
    const sample = service.sampleBoundary.bind(service);
    t.mock.method(service, "sampleBoundary", async (...args: Parameters<typeof sample>) => {
      const boundary = await sample(...args);
      if (checkedCandidate) {
        laterComparisons++;
        assert.ok(laterComparisons <= 5, "capture depended on a quiet checkout comparison");
        if (appendEveryTime || unavailableRevision || laterComparisons === 1) {
          appendFileSync(transcriptPath, record(`Seal progress during repeated comparison ${laterComparisons}`));
        }
        if (activity === "rewrite during repeated comparison") {
          writeFileSync(transcriptPath, record("Modified result") + record("Longer progress after rewrite"));
        }
      }
      return boundary;
    });
  }
  if (activity === "append" || appendEveryTime || unavailableRevision || terminalEdit || activity === "rewrite during repeated comparison"
    || activity === "checkout edit during final prefix recheck") {
    t.mock.method(service, "stillCurrent", async (...args: Parameters<typeof stillCurrent>) => {
      const current = await stillCurrent(...args);
      appendFileSync(transcriptPath, record(`Seal progress during verification ${attempts}`));
      awaitingFinalProof = activity === "checkout edit during final prefix recheck";
      if (ignoredRotation && attempts === 1) rotateIgnoredLog();
      checkedCandidate = (activity !== "append" && !ignoredRotation) || attempts > 1;
      return current && checkedCandidate;
    });
  }
  if (quietEdit || lateInventory) t.mock.method(service, "stillCurrent", async (...args: Parameters<typeof stillCurrent>) => {
    const current = await stillCurrent(...args);
    assert.ok(current);
    assert.equal(readFileSync(transcriptPath, "utf8"), original);
    if (lateInventory) rotateIgnoredLog(); // Require the first material inventory comparison.
    else writeFileSync(join(root, "keep.txt"), "changed after the checkout sample");
    return current;
  });
  if (activity === "late replacement" || activity === "late rewrite") {
    t.mock.method(service, "stillCurrent", async (...args: Parameters<typeof stillCurrent>) => {
      const current = await stillCurrent(...args);
      if (activity === "late replacement") {
        writeFileSync(transcriptPath + ".new", original);
        renameSync(transcriptPath + ".new", transcriptPath);
      } else {
        writeFileSync(transcriptPath, record("Modified result") + record("More progress"));
      }
      return current;
    });
  }
  if (activity === "late session checkout switch" || activity === "late binding checkout switch") {
    const alternate = realpathSync(mkdtempSync(join(home, "alternate-checkout-")));
    seedGitRepo(alternate, { branch: "main" });
    assert.equal(gitIn(alternate, "rev-parse", "HEAD^{tree}"), tree);
    if (activity === "late binding checkout switch") {
      // A repository-specific binding selects its own sessionCwd.
      openDb().prepare("UPDATE workflow_bindings SET repo_root = ? WHERE id = ?").run(root, h.binding.id);
    }
    t.mock.method(service, "stillCurrent", async (...args: Parameters<typeof stillCurrent>) => {
      const current = await stillCurrent(...args);
      assert.equal(current, true, "the original checkout must still match its seal");
      if (activity === "late session checkout switch") h.registry.getSession(id)!.cwd = alternate;
      else replaceFixtureAddress(h.store, h.binding.id, { ...h.binding, sessionId: id, sessionCwd: alternate });
      return current;
    });
  }
  if (activity === "late ownership change") t.mock.method(service, "stillCurrent", async (...args: Parameters<typeof stillCurrent>) => {
    const current = await stillCurrent(...args);
    replaceFixtureAddress(h.store, h.binding.id, { ...h.binding, sessionId: id, noteKey: "another owner" });
    return current;
  });
  if (activity === "late session reassignment") {
    reassignSession = () => replaceFixtureAddress(h.store, h.binding.id, { ...h.binding, sessionId: "replacement-session" });
  }
  refining = true;
  const refined = await h.manager.retryEvidenceReadiness(run.id, submission.id, id + "-retry");
  if (everyComparison) assert.equal(handoffs.appends(), 2);
  if (initialProof) assert.equal(counter[0], 1, "the first proof ran with filesystem cloning disabled");
  if (activity === "append during initial multi-read proof") assert.ok(counter[1]! >= 2, "growth continued through the confirming read");
  else if (initialProof || finalProof || closingScan) assert.equal(counter[1], 1, "one write occurred at the selected worker observation");
  if (limited || largeCheckout) {
    if (limited) assert.equal(counter[1], 1, "the worker reached the simulated watch limit");
    assert.ok(partialWatch, "the arming worker reported incomplete kernel coverage");
    assert.ok(revisionReads > 0, "the complete checkout was checked with a partial watch");
  }
  if (finalFallback) assert.ok(counter[2]! >= 1 && counter[2]! <= 2, "bounded checkout rescans ran after the prefix proof");
  if (afterReceipt) assert.equal(revisionReads, 1, "the real terminal worker returned its valid receipt");
  if (initialCheckoutEdit || activity.includes("before first open")) assert.ok(initialInjection);
  if (unavailableRevision || staleReceipt) assert.equal(revisionReads, 2, "both candidates reached the terminal checkout guard");
  const unsealed = (initialProof && activity.includes("rewrite")) || activity === "late session reassignment" || unsealedEdit || initialCheckoutEdit
    || activity === "replacement before first open" || activity === "same-inode rewrite before first open";
  if (ignoredRotation) assert.equal(rotations, 2);
  if (lateInventory) {
    assert.equal(counter[2], 2, "both directory changes occurred after Git collected the inventory");
    if (lateMaterial) assert.equal(refined.ok, false, "a persistent untracked file reached review");
    assert.equal(revisionReads, 3, "one confirming scan covered the directory change in the late comparison");
  }
  const twoCandidates = ignoredRotation || activity === "append" || activity === "late ownership change" || unavailableRevision || staleReceipt;
  assert.equal(attempts, unsealed ? 0 : twoCandidates ? 2 : 1, JSON.stringify(refined));
  assert.deepEqual(h.store.getSubmission(submission.id)!.context, historical);
  const child = h.store.latestSubmission(run.id)!;
  assert.equal(child.parentSubmissionId, submission.id);
  if (activity === "checkout edit during final prefix recheck") assert.equal(finalPrefixReads, 1);
  if (activity === "appends during every checkout comparison" || activity === "append" || terminalEdit) {
    assert.ok(laterComparisons > 0, "late append reached the same candidate");
    assert.ok(terminalProofs > 0, "the accepted byte range was checked after another append");
  }
  if (ignoredRotation || lateIgnored || activity === "append during final fallback scan" || activity === "appends in a checkout above the watch limit" || activity === "appends with a constrained watch budget" || activity === "append during closing checkout scan" || activity === "append during initial multi-read proof" || activity === "append during final worker hash" || activity === "append" || activity === "append before first open" || activity === "appends during every checkout comparison" || activity === "transient window rewrite") {
    assert.ok(refined.ok, JSON.stringify(refined));
    const { evidence } = WorkflowContextSnapshotSchema.parse(child.context);
    assert.equal(evidence.transcriptAnchor, Buffer.byteLength(original));
    assert.deepEqual(evidence.transcript.map(turn => turn.content), ["Original result"]);
    assert.equal(evidence.contentTreeOid, tree);
    assert.equal(evidence.publication?.treeOid, tree);
    assert.ok(evidence.artifacts?.some(item => item.content.endsWith("Output:\nverified")));
    const snapshot = service.activeSnapshot(child.id);
    assert.equal(snapshot?.artifact.worktreeTree, tree);
    await waitFor(() => h.store.getRun(run.id)?.status === "completed", "fixture review did not complete");
    assert.equal(reviewDigest, snapshot?.digest);
    assert.equal(reviewDigest, preparedDigest);
    assert.match(reviewPrompt, /Original result/);
    assert.doesNotMatch(reviewPrompt, /Seal progress|Modified result/);
    assert.match(reviewPrompt, /registered proof/);
    assert.equal(child.readiness?.status, "ready");
  } else {
    if (activity === "registered file edit") {
      assert.ok(!refined.ok && /changed after it was staged/.test(refined.message), JSON.stringify(refined));
      assert.equal(h.store.listAttempts(child.id).length, 0);
      return;
    }
    const reason = {
      "quiet transcript with a late tracked edit": "checkout revision during transcript verification",
      "branch ref move after receipt": "repository HEAD",
      "new material file after receipt": "checkout file inventory",
      "new material file during final inventory comparison": "checkout file inventory",
      "tracked edit outside the watch budget": "checkout revision during transcript verification",
      "rewrite and growth during final fallback scan": "transcript prefix contents",
      "rewrite during initial multi-read proof": "transcript revision during initial prefix proof",
      "rewrite and append ahead of initial multi-read proof": "transcript revision during initial prefix proof",
      "rewrite during final worker hash": "transcript prefix contents",
      "same-inode rewrite before first open": "transcript prefix contents",
      "unsealed checkout edit during initial prefix copy": "repository evidence fingerprint",
      "unavailable terminal checkout revision": "unverifiable checkout revision",
      "stale terminal receipt": "transcript revision at acceptance",
      "same-size rewrite after valid receipt": "transcript revision after handoff",
      "rewrite and growth during closing checkout scan": "transcript prefix contents",
      "tracked edit behind closing checkout scan": "checkout revision during transcript verification",
      "replacement before first open": "transcript file identity", "checkout edit during terminal prefix proof": "checkout revision during transcript verification", "new transcript": "transcript path", "one persistent unsealed checkout edit": "repository evidence fingerprint",
      "one persistent checkout edit": "repository evidence fingerprint", "rewrite during repeated comparison": "transcript prefix contents",
      "checkout edit during final prefix recheck": "sealed checkout boundary", "late session checkout switch": "checkout path", "late binding checkout switch": "checkout path",
      "checkout edit during prefix proof": "sealed checkout boundary", "late replacement": "transcript file identity", "late rewrite": "transcript prefix contents",
      "late ownership change": "session ownership", "late session reassignment": "session identity", replace: "transcript file identity", rewrite: "transcript prefix contents",
      truncate: "transcript truncation", "checkout edit": "repository evidence fingerprint" }[activity];
    assert.ok(!refined.ok);
    assert.ok(refined.message.includes(`Attempt 1 changed input: ${reason}`), refined.message);
    const retryReason = quietEdit || refMove || newFile || lateMaterial || limitedEdit || activity === "one persistent checkout edit" || activity === "checkout edit" || terminalEdit || activity === "tracked edit behind closing checkout scan"
      ? "sealed checkout boundary" : afterReceipt ? "transcript prefix contents" : reason;
    assert.ok(refined.message.includes(`Attempt 2 changed input: ${retryReason}`), refined.message);
    assert.equal(service.activeSnapshot(child.id), null);
    assert.equal(child.status, "failed");
    assert.equal(reviewPrompt, "");
    assert.equal(h.store.listAttempts(child.id).length, 0);
  }
}
