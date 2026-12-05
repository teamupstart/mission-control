import { after, test, type TestContext } from "node:test";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import threads, { type WorkerOptions } from "node:worker_threads";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { LlmRunner } from "../src/shared/llm.ts";
import type { PersonaWorkloadExecutor } from "../src/server/workflows/persona-workload/contracts.ts";
import { REPOSITORY_EVIDENCE_CAPABILITY } from "../src/shared/repository-access.ts";
import type { Session } from "../src/shared/types.ts";
import type { InjectDeps, PromptWriteGuard } from "../src/server/actions.ts";
import type { WorkflowEvidenceCoverageClaim, WorkflowHumanDecision } from "../src/shared/workflow.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-evidence-preflight-");
process.env.MISSION_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { Registry } = await import("../src/server/registry.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");
const { WorkflowImageEvidenceError } = await import("../src/server/workflows/images.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { LLM_RUNNERS } = await import("../src/server/llm/index.ts");
const { fallbackWorkflowContext, compactWorkflowContext, readWorkflowContextRaw, captureBoundaryChanged, captureRepositoryBoundaryChanged } =
  await import("../src/server/workflows/context.ts");
const { captureCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
const { WorkflowContextSnapshotSchema } = await import("../src/shared/protocol.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { normalizePersonaName, normalizeWorkflowName, WORKFLOW_TEXT_EVIDENCE_LIMITS } = await import("../src/shared/workflow.ts");
const { workflowCaptureFailure } = await import("../src/shared/workflow-lifecycle.ts");
const { openDb } = await import("../src/server/db.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");

const repositoryRoot = process.cwd();
setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repositoryRoot] });

const passingRunner: LlmRunner = {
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

function discovered(id: string): DiscoveredSession {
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

async function waitFor(check: () => boolean, message: string): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > 5_000) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function harness(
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
    readContextRaw: options.readContextRaw ?? (async (_registry, binding) => {
      await beforeReadContext?.();
      const raw = {
        primaryGoal: { rawPrompt: "Render the final workflow state", refined: null, sourceNoteKey: binding.noteKey },
        humanDecisions: options.humanDecisions?.() ?? [],
        priorPersonaFeedback: [],
        session: { agent: "claude" as const, name: id, cwd: repositoryRoot, branch: "feature" },
        evidence: {
          headSha: options.head?.sha ?? "abc",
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
      headSha: options.head?.sha ?? "abc",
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

test("a cancelled submission keeps its capture result when candidate cleanup fails", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: false }));
  const root = realpathSync(mkdtempSync(join(home, "cancel-candidate-")));
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  writeFileSync(join(root, "submitted.txt"), "captured");
  const h = await harness(t, "cancel-candidate", undefined, {
    cwd: root, repositoryAccess: "read", deliveryMode: "preview", readContextRaw: readWorkflowContextRaw,
  });
  const service = h.manager.repositoryArtifacts;
  const stillCurrent = service.stillCurrent.bind(service);
  t.mock.method(service, "stillCurrent", async (...args: Parameters<typeof stillCurrent>) => {
    const current = await stillCurrent(...args);
    assert.equal(current, true);
    h.store.cancelRun(h.store.activeRunForBinding(h.binding.id)!.id, "Operator cancelled");
    return current;
  });
  const discard = service.discard.bind(service);
  const cleanup = t.mock.method(service, "discard", async (...args: Parameters<typeof discard>) => {
    await discard(...args);
    throw Object.assign(new Error("Candidate cleanup failed"), { code: "EIO" });
  });
  const result = await h.manager.submit(h.binding.id, { requestId: "cancel-during-seal" });
  assert.equal(cleanup.mock.callCount(), 1);
  assert.ok(!result.ok && result.reason === "conflict", JSON.stringify(result));
  assert.equal(h.store.submissionByTrigger(`manual:${h.binding.id}:cancel-during-seal`)?.status, "cancelled");
});

for (const activity of [
  "quiet transcript with a late tracked edit", "branch ref move after receipt", "new material file after receipt", "ignored log rotation during both seals",
  "new material file during final inventory comparison", "ignored rotation during final inventory comparison",
  "append during final fallback scan", "rewrite and growth during final fallback scan",
  "appends with a constrained watch budget", "tracked edit outside the watch budget", "appends in a checkout above the watch limit",
  "append", "appends during every checkout comparison", "transient window rewrite", "rewrite during repeated comparison",
  "append during initial multi-read proof", "rewrite during initial multi-read proof", "rewrite and append ahead of initial multi-read proof", "append during final worker hash", "rewrite during final worker hash",
  "replacement before first open", "same-inode rewrite before first open", "append before first open",
  "unsealed checkout edit during initial prefix copy", "unavailable terminal checkout revision", "stale terminal receipt", "same-size rewrite after valid receipt", "rewrite and growth during closing checkout scan", "tracked edit behind closing checkout scan", "append during closing checkout scan", "replace", "late replacement", "late rewrite", "rewrite", "truncate", "new transcript",
  "checkout edit", "one persistent checkout edit", "one persistent unsealed checkout edit",
  "checkout edit during prefix proof", "checkout edit during final prefix recheck", "checkout edit during terminal prefix proof",
  "late session checkout switch", "late binding checkout switch", "late ownership change", "late session reassignment", "registered file edit",
] as const) {
  test(`evidence refinement seals the frozen transcript and checkout during ${activity}`, async t => {
    const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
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
        } : undefined,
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
      const preload = new URL("./helpers/workflow-transcript-write.mjs", import.meta.url).href;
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
    let activeAppends = 0;
    let writer: NodeJS.Timeout | undefined;
    t.after(() => clearInterval(writer));
    let preparedDigest: string | undefined;
    t.mock.method(service, "prepare", async (...args: Parameters<typeof prepare>) => {
      const candidate = await prepare(...args);
      preparedDigest = candidate.digest;
      attempts++;
      if (activity === "appends during every checkout comparison" && !writer) {
        writer = setInterval(() => appendFileSync(transcriptPath, record(`Seal progress in background ${++activeAppends}`)), 3);
      }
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
      const { sessionMessages } = await import("../src/server/harness/index.ts");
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
      const { sessionMessages } = await import("../src/server/harness/index.ts");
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
      const { sessionMessages } = await import("../src/server/harness/index.ts");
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
        else h.store.reattachBinding(h.binding.id, { ...h.binding, sessionId: id, sessionCwd: alternate });
        return current;
      });
    }
    if (activity === "late ownership change") t.mock.method(service, "stillCurrent", async (...args: Parameters<typeof stillCurrent>) => {
      const current = await stillCurrent(...args);
      h.store.reattachBinding(h.binding.id, { ...h.binding, sessionId: id, noteKey: "another owner" });
      return current;
    });
    if (activity === "late session reassignment") {
      reassignSession = () => h.store.reattachBinding(h.binding.id, { ...h.binding, sessionId: "replacement-session" });
    }
    refining = true;
    const refined = await h.manager.retryEvidenceReadiness(run.id, submission.id, id + "-retry");
    clearInterval(writer);
    if (activity === "appends during every checkout comparison") assert.ok(activeAppends > 1);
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
  });
}

test("evidence refinement with no checkout confirms the frozen prefix during sustained appends", async t => {
  const id = "no-checkout-appends";
  const root = tempDir("checkout-for-registration-");
  seedGitRepo(root);
  const path = join(home, id + ".jsonl");
  const record = (text: string) => JSON.stringify({ type: "assistant", uuid: text, message: { role: "assistant", content: text } }) + "\n";
  const original = record("Original result");
  writeFileSync(path, original);
  let comparisons = 0;
  let writer: NodeJS.Timeout | undefined;
  t.after(() => clearInterval(writer));
  let refining = false;
  let prompt = "";
  const h = await harness(t, id, undefined, {
    cwd: root, transcriptPath: path, deliveryMode: "preview", readContextRaw: readWorkflowContextRaw,
    runner: { ...passingRunner, async run(request) { prompt = request; return passingRunner.run(request); } },
    boundaryChanged: async (...args) => {
      const changed = await captureBoundaryChanged(...args);
      if (refining) {
        assert.equal(args[2].checkout, null);
        appendFileSync(path, record(`Late progress ${++comparisons}`));
        writer ??= setInterval(() => appendFileSync(path, record("Late progress in background")), 3);
      }
      return changed;
    },
  });
  // The issued slot authorizes the inline registration. The session itself has no
  // local checkout throughout both the original capture and the refinement.
  h.registry.upsertTask(mkTask({ id: id + "-task", sessionId: id, status: "running", repoRoot: root, worktreePath: root }));
  h.registry.getSession(id)!.cwd = null;
  const parent = await h.manager.submit(h.binding.id, { requestId: id });
  assert.ok(parent.ok, JSON.stringify(parent));
  const { run, submission } = parent.value;
  assert.equal(WorkflowContextSnapshotSchema.parse(h.store.getSubmission(submission.id)!.context).evidence.contentTreeOid, null);
  await h.manager.stageAgentEvidence(id, {
    images: [], commandOutputs: [{ kind: "command", command: "verify", output: "verified",
      exitCode: 0, caption: "Registered proof", repositoryScope: "all", clientItemId: "check" }],
    coverage: [{ clientCriterionId: "claim-0", criterion: "Rendered workflow state is inspectable",
      proofClass: "focused_execution", repositoryScope: "all", links: [{ clientItemId: "check", role: "execution" }] }],
  });
  refining = true;
  const refined = await h.manager.retryEvidenceReadiness(run.id, submission.id, id + "-retry");
  clearInterval(writer);
  assert.ok(refined.ok, JSON.stringify(refined));
  assert.equal(comparisons, 2);
  const child = h.store.latestSubmission(run.id)!;
  const { evidence } = WorkflowContextSnapshotSchema.parse(child.context);
  assert.equal(evidence.transcriptAnchor, Buffer.byteLength(original));
  assert.deepEqual(evidence.transcript.map(turn => turn.content), ["Original result"]);
  assert.equal(evidence.contentTreeOid, null);
  assert.equal(evidence.publication, undefined);
  assert.equal(h.manager.repositoryArtifacts.activeSnapshot(child.id), null);
  await waitFor(() => h.store.getRun(run.id)?.status === "completed", "checkout-free review did not complete");
  assert.match(prompt, /Original result/);
  assert.doesNotMatch(prompt, /Late progress/);
});

for (const limit of ["count", "bytes"] as const) {
  test(`a full reserved text ${limit} budget leaves local reports required without failing capture`, async (t) => {
    const root = realpathSync(mkdtempSync(join(home, `publication-${limit}-`)));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
    git("init", "-b", "main");
    git("config", "user.email", "workflow@example.invalid");
    git("config", "user.name", "Workflow Test");
    writeFileSync(join(root, "source.ts"), "export {};\n");
    git("add", "source.ts");
    git("commit", "-m", "initial");
    const reportPath = "docs/reports/result/report.html";
    mkdirSync(join(root, "docs/reports/result"), { recursive: true });
    writeFileSync(join(root, reportPath), "<!doctype html><title>Result</title><p>Verified.</p>");
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repositoryRoot, root] });
    t.after(() => setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repositoryRoot] }));
    const h = await harness(t, `reserved-publication-${limit}`, undefined, {
      cwd: root, readContextRaw: readWorkflowContextRaw, evidenceReadinessPolicy: "off",
    });
    const count = limit === "count" ? WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount
      : WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes / WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact;
    const content = "r".repeat(limit === "count" ? 1 : WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact);
    h.store.stageWorkflowEvidence(h.binding.noteKey, Array.from({ length: count }, (_, index) => ({
      id: `reserved-${limit}-${index}`, clientItemId: `reserved-${index}`, sourceKind: "command" as const,
      evidenceKind: "text" as const, sourceRoot: root, sourceLocator: "focused-check", inlineContent: content,
      commandExitCode: 0, displayName: `command-${index}.txt`, caption: "Reserved evidence",
      repositoryScope: "all", mimeType: "text/plain" as const, bytes: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
    })), Date.now());
    const submitted = await h.manager.submit(h.binding.id, { requestId: `reserved-${limit}` });
    assert.equal(submitted.ok, true, "full reservation must not cause local artifact capture to fail");
    if (!submitted.ok) return;
    const snapshot = WorkflowContextSnapshotSchema.parse(h.store.getSubmission(submitted.value.submission.id)!.context);
    assert.equal(snapshot.evidence.publication?.localArtifacts.length, 0);
    assert.deepEqual(snapshot.evidence.publication?.unpublishedPaths, [reportPath]);
    assert.equal(snapshot.evidence.publication?.treeOid, snapshot.evidence.contentTreeOid);
    assert.match(snapshot.evidence.publication?.artifactProblems.join("\n") ?? "", /retain|retention/);
    assert.equal(h.store.listSubmissionTextArtifacts(submitted.value.submission.id).length, count);
  });
}

test("round 1 can close gaps on its sixth evidence attempt while retaining earlier proof and intent", async (t) => {
  const h = await harness(t, "stable-evidence-preflight", undefined, {
    recordCompactionLedger: true,
  });
  const criterion = "Rendered workflow state is inspectable";
  const stageReplacement = async (ordinal: number, ready: boolean) => {
    const executionId = `execution-${ordinal}`;
    const renderedId = `rendered-${ordinal}`;
    await h.manager.stageAgentEvidence("stable-evidence-preflight", {
      images: [],
      commandOutputs: [
        {
          kind: "command",
          clientItemId: executionId,
          command: `verify replacement ${ordinal}`,
          exitCode: 0,
          output: `replacement ${ordinal} passed\n`,
          caption: `Replacement ${ordinal} execution`,
          repositoryScope: "all",
        },
        ...(ready ? [{
          kind: "command" as const,
          clientItemId: renderedId,
          command: `capture replacement ${ordinal}`,
          exitCode: 0,
          output: `replacement ${ordinal} rendered\n`,
          caption: `Replacement ${ordinal} rendered output`,
          repositoryScope: "all" as const,
        }] : []),
      ],
      coverage: [{
        clientCriterionId: `claim-${ordinal}`,
        criterion,
        proofClass: "visual",
        repositoryScope: "all",
        links: [
          { clientItemId: executionId, role: "execution" },
          ...(ready ? [{ clientItemId: renderedId, role: "rendered_output" as const }] : []),
        ],
      }],
    });
  };

  await stageReplacement(0, false);
  const submitted = await h.manager.submit(h.binding.id, { requestId: "stable-root" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_evidence_readiness",
    "initial packet did not wait for missing rendered output",
  );

  // Six total attempts means the initial packet plus five refinements. Close the gap on
  // the last allowed attempt to prove the budget includes a usable final capture.
  const refinementLimit = 5;
  let parentId = submitted.value.submission.id;
  for (let ordinal = 1; ordinal <= refinementLimit; ordinal++) {
    const ready = ordinal === refinementLimit;
    await stageReplacement(ordinal, ready);
    const retry = await h.manager.retryEvidenceReadiness(
      runId,
      parentId,
      `stable-refinement-${ordinal}`,
      1_000 + ordinal,
    );
    assert.equal(retry.ok, true);
    if (!retry.ok) return;
    parentId = retry.value.submission.id;
    if (!ready) {
      assert.equal(h.store.getRun(runId)?.status, "waiting_for_evidence_readiness");
    }
  }
  await waitFor(() => h.store.getRun(runId)?.status === "completed", "final packet did not activate");

  const submissions = h.store.listSubmissions(runId);
  assert.equal(submissions.length, refinementLimit + 1);
  const contexts = submissions.map((submission) => WorkflowContextSnapshotSchema.parse(submission.context));
  const stableCriteria = contexts.map((context) => context.canonicalCriteria);
  for (const criteria of stableCriteria.slice(1)) assert.deepEqual(criteria, stableCriteria[0]);
  assert.deepEqual(submissions[0]?.readiness?.gapCodes, ["missing_rendered_output"]);
  assert.equal(submissions.at(-1)?.readiness?.status, "ready");
  // Phase 2's cap names the last segment; carry-forward decides what that segment holds.
  const lastClaim = `claim-${refinementLimit}`;
  const finalClaims = h.store.listSubmissionCoverage(submissions.at(-1)!.id);
  assert.deepEqual(
    finalClaims.filter((claim) => !claim.inheritedFromSubmissionId)
      .map((claim) => claim.clientCriterionId),
    [lastClaim],
    "exactly one claim on this segment was declared here",
  );
  assert.deepEqual(
    finalClaims.filter((claim) => claim.inheritedFromSubmissionId)
      .map((claim) => claim.clientCriterionId).sort(),
    Array.from({ length: refinementLimit }, (_unused, index) => `claim-${index}`),
    "and every frozen ancestor claim is retained beside it by id, marked as carried",
  );
  // Retained ancestry is provenance, not a competing assertion: the claim the author declared
  // on this segment is still the one that answers for the criterion.
  assert.deepEqual(contexts.at(-1)?.criterionMappings[0]?.matchedClientCriterionIds.includes(lastClaim), true);
  assert.equal(submissions.at(-1)?.readiness?.criteria[0]?.matchedClientCriterionId, lastClaim);
  assert.equal(
    submissions.at(-1)?.readiness?.gapCodes.includes("ambiguous_mapping"),
    false,
    "retained ancestry never reports as the author asserting two things at once",
  );
  // Evidence accumulates the same way: this author mints a fresh client id every round, so
  // nothing deduplicates and the final segment still holds what earlier ones proved.
  const finalEvidence = h.store.listSubmissionTextArtifacts(submissions.at(-1)!.id);
  assert.deepEqual(
    finalEvidence.filter((item) => !item.inheritedFrom).map((item) => item.caption).sort(),
    [
      `Replacement ${refinementLimit} execution`,
      `Replacement ${refinementLimit} rendered output`,
    ],
  );
  assert.equal(
    finalEvidence.filter((item) => item.inheritedFrom).length,
    finalEvidence.length - 2,
  );
  for (const carried of finalEvidence.filter((item) => item.inheritedFrom)) {
    assert.equal(carried.inheritedFrom?.round, 1, "every segment of this run is round 1");
    assert.equal(typeof carried.inheritedFrom?.repositoryFingerprint, "string");
  }
  const captureEvents = h.store.listEvents(runId)
    .filter((event) => event.kind === "submission_captured");
  assert.equal(captureEvents.length, refinementLimit + 1);
  assert.match(JSON.stringify(captureEvents[0]?.payload), /"criteriaReused":false/);
  for (const event of captureEvents.slice(1)) {
    assert.match(JSON.stringify(event.payload), /"criteriaReused":true/);
    assert.match(
      JSON.stringify(event.payload),
      new RegExp(`"criteriaSourceSubmissionId":"${submissions[0]!.id}"`),
    );
  }
  assert.equal(
    h.store.listLlmCallPage(runId).items
      .filter((call) => call.purpose === "context_compaction").length,
    1,
    "only the source submission may create a context-compaction ledger row",
  );
  assert.equal(
    h.store.listLlmCallPage(runId).items
      .filter((call) => call.purpose === "context_reconciliation").length,
    0,
    "exact matches do not spend a reconciliation call",
  );
});

test("a corrupted submission context cannot restart the run's compaction", async (t) => {
  let compactionCalls = 0;
  const h = await harness(t, "fallback-retry-preflight", undefined, {
    compactContext: async (raw) => {
      compactionCalls += 1;
      return compactWorkflowContext(raw, {
        runner: "claude",
        model: "fake",
        execute: async () => ({
          kind: "ok",
          value: {
            constraints: [],
            acceptanceCriteria: ["Rendered workflow state is inspectable"],
            canonicalCriteria: [{
              text: "Rendered workflow state is inspectable",
              material: true,
              suggestedProofClass: "visual",
            }],
          },
        }),
        reconcile: async () => ({
          kind: "ok",
          value: {
            criterionMappings: [{
              canonicalCriterionOrdinal: 1,
              matchedClientCriterionIds: raw.coverage?.[0]
                ? [raw.coverage[0].clientCriterionId]
                : [],
            }],
          },
        }),
      });
    },
  });
  const stageGap = async (ordinal: number) => {
    const clientItemId = `fallback-execution-${ordinal}`;
    await h.manager.stageAgentEvidence("fallback-retry-preflight", {
      images: [],
      commandOutputs: [{
        kind: "command",
        clientItemId,
        command: "verify fallback retry",
        exitCode: 0,
        output: "fallback retry passed\n",
        caption: "Fallback retry execution",
        repositoryScope: "all",
      }],
      coverage: [{
        clientCriterionId: `fallback-claim-${ordinal}`,
        criterion: "Rendered workflow state is inspectable",
        proofClass: "visual",
        repositoryScope: "all",
        links: [{ clientItemId, role: "execution" }],
      }],
    });
  };

  await stageGap(0);
  const submitted = await h.manager.submit(h.binding.id, { requestId: "fallback-root" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_evidence_readiness",
    "fallback source did not wait for evidence readiness",
  );
  const sourceContext = WorkflowContextSnapshotSchema.parse(submitted.value.submission.context);
  assert.equal(sourceContext.compaction.status, "model");
  assert.equal(compactionCalls, 1);
  const frozen = h.store.getRun(runId)?.criteria ?? null;
  assert.ok(frozen, "the first successful compaction froze the run's criteria");
  assert.equal(frozen.compactedFromSubmissionId, submitted.value.submission.id);
  assert.deepEqual(frozen.acceptanceCriteria, ["Rendered workflow state is inspectable"]);

  // Reuse used to be sourced from the PARENT SUBMISSION's stored context, so anything that
  // damaged that one row - a partial write, a retention sweep, a hand edit like this one -
  // silently bought the run another compaction and another set of criteria. The criteria now
  // belong to the run, and a submission row is a record of what was reviewed rather than the
  // thing later submissions are reviewed by.
  openDb().prepare(
    "UPDATE workflow_submissions SET context_json = ? WHERE id = ?",
  ).run(JSON.stringify({
    ...sourceContext,
    canonicalCriteria: [],
    criterionMappings: [],
    compaction: {
      ...sourceContext.compaction,
      status: "fallback",
      error: "provider unavailable",
    },
  }), submitted.value.submission.id);

  await stageGap(1);
  const reused = await h.manager.retryEvidenceReadiness(
    runId,
    submitted.value.submission.id,
    "fallback-parent-context",
    2,
  );
  assert.equal(reused.ok, true);
  if (!reused.ok) return;
  assert.equal(compactionCalls, 1, "a damaged parent row must not buy a second compaction");
  const reusedContext = WorkflowContextSnapshotSchema.parse(reused.value.submission.context);
  assert.equal(reusedContext.compaction.status, "model");
  assert.equal(reusedContext.compaction.reusedFromSubmissionId, submitted.value.submission.id);
  assert.deepEqual(
    reusedContext.canonicalCriteria?.map((criterion) => criterion.id),
    frozen.canonicalCriteria.map((criterion) => criterion.id),
    "the reusing submission carries the run's frozen criteria verbatim",
  );
  assert.deepEqual(
    h.store.getRun(runId)?.criteria,
    frozen,
    "reuse must not rewrite what it reused",
  );
});

test("a mid-run change to the live decisions never moves the run's frozen criteria", async (t) => {
  let decisions: WorkflowHumanDecision[] = [];
  const h = await harness(t, "intent-change-preflight", undefined, {
    humanDecisions: () => decisions,
    recordCompactionLedger: true,
  });
  const stageGap = async (ordinal: number) => {
    const clientItemId = `intent-execution-${ordinal}`;
    await h.manager.stageAgentEvidence("intent-change-preflight", {
      images: [],
      commandOutputs: [{
        kind: "command",
        clientItemId,
        command: `verify intent ${ordinal}`,
        exitCode: 0,
        output: `intent ${ordinal} passed\n`,
        caption: `Intent ${ordinal} execution`,
        repositoryScope: "all",
      }],
      coverage: [{
        clientCriterionId: `intent-claim-${ordinal}`,
        criterion: "Rendered workflow state is inspectable",
        proofClass: "visual",
        repositoryScope: "all",
        links: [{ clientItemId, role: "execution" }],
      }],
    });
  };
  const compactionCount = (runId: string) => h.store.listLlmCallPage(runId).items
    .filter((call) => call.purpose === "context_compaction").length;
  const reconciliationCount = (runId: string) => h.store.listLlmCallPage(runId).items
    .filter((call) => call.purpose === "context_reconciliation").length;

  await stageGap(0);
  const submitted = await h.manager.submit(h.binding.id, { requestId: "intent-root" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_evidence_readiness",
    "initial intent packet did not wait",
  );
  assert.equal(compactionCount(runId), 1);
  assert.equal(reconciliationCount(runId), 0);

  await stageGap(1);
  const reused = await h.manager.retryEvidenceReadiness(runId, submitted.value.submission.id, "intent-reuse", 2);
  assert.equal(reused.ok, true);
  if (!reused.ok) return;
  assert.equal(compactionCount(runId), 1);
  assert.equal(reconciliationCount(runId), 0);
  const reusedContext = WorkflowContextSnapshotSchema.parse(reused.value.submission.context);
  assert.equal(reusedContext.compaction.reusedFromSubmissionId, submitted.value.submission.id);

  // A mid-run decision is exactly the shape of the failure this run-level freeze exists to
  // remove: on the observed run, seven of eight "human decisions" by round eight were Mission
  // Control's own repair packets, read back through the prompt hook. Whatever writes the live
  // channel now, the run reviews against the ask it froze at creation.
  decisions = [{
    decision: "Also preserve keyboard navigation",
    rationale: "Accessibility is part of the requested outcome",
    source: { kind: "transcript", id: "human-intent-change" },
  }];
  await stageGap(2);
  const changed = await h.manager.retryEvidenceReadiness(runId, reused.value.submission.id, "intent-change", 3);
  assert.equal(changed.ok, true);
  if (!changed.ok) return;
  assert.equal(compactionCount(runId), 1, "a later decision must not buy a second compaction");
  assert.equal(reconciliationCount(runId), 0);
  const changedContext = WorkflowContextSnapshotSchema.parse(changed.value.submission.context);
  assert.equal(changedContext.compaction.reusedFromSubmissionId, submitted.value.submission.id);
  assert.deepEqual(
    changedContext.canonicalCriteria,
    reusedContext.canonicalCriteria,
    "the criteria a submission is judged by never move inside a run",
  );

  // Both refinements still carry the original intent identity despite the new decision.
  assert.deepEqual(
    new Set(h.store.listSubmissions(runId)
      .map((row) => WorkflowContextSnapshotSchema.parse(row.context).intentFingerprint)),
    new Set([changedContext.intentFingerprint]),
    "every submission of the run carries one intent identity",
  );
});

test("automatic readiness sweep does not join a live manual preflight capture", async (t) => {
  let holdCapture = false;
  let liveCaptureCalls = 0;
  let signalCaptureStarted!: () => void;
  const captureStarted = new Promise<void>((resolve) => { signalCaptureStarted = resolve; });
  let releaseCapture!: () => void;
  const captureReleased = new Promise<void>((resolve) => { releaseCapture = resolve; });
  const h = await harness(t, "live-evidence-preflight", async () => {
    if (!holdCapture) return;
    liveCaptureCalls += 1;
    signalCaptureStarted();
    await captureReleased;
  });
  const execution = {
    kind: "command" as const,
    clientItemId: "live-browser-run",
    command: "npx playwright test focused.spec.ts",
    exitCode: 0,
    output: "1 passed\n",
    caption: "Focused browser flow passed",
    repositoryScope: "all" as const,
  };
  const claim = {
    clientCriterionId: "live-rendered-state",
    criterion: "Rendered workflow state is inspectable",
    proofClass: "visual" as const,
    repositoryScope: "all" as const,
    links: [{ clientItemId: execution.clientItemId, role: "execution" as const }],
  };
  await h.manager.stageAgentEvidence("live-evidence-preflight", {
    images: [],
    commandOutputs: [execution],
    coverage: [claim],
  });
  const submitted = await h.manager.submit(h.binding.id, { requestId: "live-wait" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  await waitFor(
    () => h.store.getRun(submitted.value.run.id)?.status === "waiting_for_evidence_readiness",
    "run did not wait for evidence readiness",
  );

  const rendered = {
    ...execution,
    clientItemId: "live-rendered-result",
    command: "capture rendered workflow",
    output: "rendered\n",
    caption: "Rendered workflow state",
  };
  await h.manager.stageAgentEvidence("live-evidence-preflight", {
    images: [],
    commandOutputs: [
      { ...execution, clientItemId: "live-repair-execution" },
      rendered,
    ],
    coverage: [{
      ...claim,
      clientCriterionId: "live-rendered-state-repair",
      links: [
        { clientItemId: "live-repair-execution", role: "execution" as const },
        { clientItemId: rendered.clientItemId, role: "rendered_output" as const },
      ],
    }],
  });

  holdCapture = true;
  const retry = h.manager.retryEvidenceReadiness(
    submitted.value.run.id,
    submitted.value.submission.id,
    "live-manual-retry",
  );
  await captureStarted;
  const replay = h.manager.retryEvidenceReadiness(
    submitted.value.run.id,
    submitted.value.submission.id,
    "live-manual-retry",
  );
  const replaySettledWhileCaptureWasLive = await Promise.race([
    replay.then(() => true),
    new Promise<false>((resolve) => setImmediate(() => resolve(false))),
  ]);
  const fullRunReads = t.mock.method(h.store, "getRun");
  const sweep = h.manager.sweepResumptions(Date.now() + 60_000);
  const settledWhileCaptureWasLive = await Promise.race([
    sweep.then(() => true),
    new Promise<false>((resolve) => setImmediate(() => resolve(false))),
  ]);
  const hydratedDuringSweep = fullRunReads.mock.callCount();
  fullRunReads.mock.restore();
  releaseCapture();
  const [retried, replayed] = await Promise.all([retry, replay, sweep]);

  assert.equal(
    replaySettledWhileCaptureWasLive,
    true,
    "an idempotent request replay must not join its own live evidence capture",
  );
  assert.equal(
    settledWhileCaptureWasLive,
    true,
    "the sweep must not wait behind an evidence capture that is still live in this process",
  );
  assert.equal(retried.ok, true);
  assert.equal(replayed.ok, true);
  if (replayed.ok) assert.equal(replayed.idempotent, true);
  assert.equal(hydratedDuringSweep, 0, "the sweep hydrated a frozen intent while capture was owned");
  assert.equal(liveCaptureCalls, 1, "only the first request may enter evidence capture");
});

test("operator deferral supersedes the held readiness snapshot without skipping the Persona", async (t) => {
  const { registerDeferredCriterionRoutes } = await import("../src/server/workflows/deferred-criterion-routes.ts");
  const { TaskManager } = await import("../src/server/tasks.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const id = "post-deploy-alert";
  const text = "Show a receipt proving the monitor delivered its alert after deployment";
  const h = await harness(t, id, undefined, {
    compactContext: async (raw) => compactWorkflowContext(raw, {
      runner: "claude", model: "fake", execute: async () => ({ kind: "ok", value: {
        constraints: [], acceptanceCriteria: [text], canonicalCriteria: [{ text, material: true, suggestedProofClass: null }],
        criterionMappings: [],
      } }),
    }),
  });
  const followUp = mkTask({ id: `${id}-deploy`, title: "Deploy monitor", status: "backlog" });
  const downstream = mkTask({ id: `${id}-signoff`, title: "Rollout sign-off", status: "backlog" });
  h.registry.upsertTasks([followUp, downstream]);
  const tasks = new TaskManager(h.registry);
  const app = new Hono();
  registerDeferredCriterionRoutes(app, h.registry, tasks, () => h.manager);
  applyFeatureFlagIntent({ kind: "flag", id: "deferred-workflow-criterion", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "deferred-workflow-criterion", enabled: false }));

  const submitted = await h.manager.submit(h.binding.id, { requestId: "no-receipt" });
  assert.ok(submitted.ok);
  const { run, submission } = submitted.value;
  await waitFor(() => h.store.getRun(run.id)?.status === "waiting_for_evidence_readiness", "expected missing proof hold");
  const criterion = h.store.getRun(run.id)?.criteria?.canonicalCriteria[0];
  assert.ok(criterion);
  const path = `/api/workflow-runs/${run.id}/deferred-criterion`;
  const move = () => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    criterionId: criterion.id, followUpTaskId: followUp.id, downstreamTaskId: downstream.id,
    actor: "Release operator", owner: "SRE on call",
    requirement: { monitor: "replicas", alert: "replica unavailable", environment: "prod",
      deployment: "deploy-91", destination: "operations", source: "monitoring" },
  }) });
  const dependency = { type: "task" as const, taskId: downstream.id };
  assert.equal((await tasks.update(followUp.id, { dependencies: [dependency] })).ok, true);
  const cycle = await move();
  assert.equal(cycle.status, 409);
  assert.match(await cycle.text(), /dependency cycle/);
  assert.equal(h.store.deferredCriterion(run.id), null);
  assert.equal((await tasks.update(followUp.id, { dependencies: [] })).ok, true);
  const response = await move();
  assert.equal(response.status, 201, await response.text());
  const cyclicEdit = await tasks.update(followUp.id, { dependencies: [dependency] });
  assert.equal(cyclicEdit.ok, false);
  if (!cyclicEdit.ok) assert.match(cyclicEdit.error ?? "", /cycle/);
  assert.deepEqual(h.registry.getTask(followUp.id)?.dependencies, []);
  const visible = await app.request(`/api/tasks/${followUp.id}/deferred-criteria`);
  assert.match(await visible.text(), /SRE on call/);
  const refused = await tasks.dispatch(downstream.id);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.error, /Deployment proof/);
  const retry = await h.manager.retryEvidenceReadiness(run.id, submission.id, "apply-operator-move");
  assert.ok(retry.ok, !retry.ok ? retry.message : undefined);
  assert.equal(retry.value.submission.readiness?.status, "ready");
  assert.equal(h.store.getSubmission(submission.id)?.readiness?.status, "gaps");
  await waitFor(() => h.store.listAttempts(retry.value.submission.id).some((attempt) => attempt.nodeId === "persona"), "expected substantive review");
  assert.ok(tasks.dependencyBlockers(downstream).some((blocker) => blocker.title.includes(text)));
});

test("enforced gaps wait, and in-round capture and override replays recover activation", async (t) => {
  const h = await harness(t, "evidence-preflight");
  const execution = {
    kind: "command" as const,
    clientItemId: "browser-run",
    command: "npx playwright test focused.spec.ts",
    exitCode: 0,
    output: "1 passed\n",
    caption: "Focused browser flow passed",
    repositoryScope: "all" as const,
  };
  const claim = {
    clientCriterionId: "rendered-state",
    criterion: "Rendered workflow state is inspectable",
    proofClass: "visual" as const,
    repositoryScope: "all" as const,
    links: [{ clientItemId: execution.clientItemId, role: "execution" as const }],
  };
  await h.manager.stageAgentEvidence("evidence-preflight", {
    images: [],
    commandOutputs: [execution],
    coverage: [claim],
  });
  const submitted = await h.manager.submit(h.binding.id, { requestId: "wait" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_evidence_readiness",
    "run did not wait for evidence readiness",
  );
  assert.equal(h.store.listAttempts(submitted.value.submission.id).length, 0);
  const unchangedRetry = await h.manager.retryEvidenceReadiness(
    runId,
    submitted.value.submission.id,
    "unchanged-retry",
  );
  assert.equal(unchangedRetry.ok, false);
  if (!unchangedRetry.ok) assert.equal(unchangedRetry.reason, "unchanged_evidence");
  assert.equal(h.store.listSubmissions(runId).length, 1);
  assert.deepEqual(h.store.getSubmission(submitted.value.submission.id)?.readiness?.gapCodes, [
    "missing_rendered_output",
  ]);
  const initialEvaluation = h.store.listEvents(runId)
    .find((event) => event.kind === "evidence_readiness_evaluated");
  assert.ok(initialEvaluation, "the activation decision must append its structural evaluation");
  assert.match(JSON.stringify(initialEvaluation.payload), /"status":"gaps"/);
  assert.match(JSON.stringify(initialEvaluation.payload), /"criteriaCount":1/);
  assert.doesNotMatch(
    JSON.stringify(initialEvaluation.payload),
    /Rendered workflow state is inspectable|browser-run|playwright|focused\.spec\.ts/,
    "readiness telemetry must not contain criterion, evidence identity, command or path content",
  );
  await waitFor(
    () => h.store.listDeliveries(runId).some((delivery) => delivery.kind === "evidence_readiness"),
    "readiness delivery was not prepared",
  );
  assert.match(h.store.listDeliveries(runId)[0]?.payload ?? "", /Register and link a gitignored rendered image/);

  const rendered = {
    kind: "command" as const,
    clientItemId: "rendered-result",
    command: "capture rendered workflow",
    exitCode: 0,
    output: "rendered\n",
    caption: "Rendered workflow state",
    repositoryScope: "all" as const,
  };
  await h.manager.stageAgentEvidence("evidence-preflight", {
    images: [],
    commandOutputs: [
      { ...execution, clientItemId: "repair-execution" },
      rendered,
    ],
    coverage: [{
      ...claim,
      clientCriterionId: "rendered-state-repair",
      links: [
        { clientItemId: "repair-execution", role: "execution" as const },
        { clientItemId: rendered.clientItemId, role: "rendered_output" as const },
      ],
    }],
  });
  const captureDriver = h.manager as unknown as {
    captureAndActivate: (...args: unknown[]) => Promise<unknown>;
  };
  const captureAndActivate = captureDriver.captureAndActivate.bind(h.manager);
  let readinessCaptureCalls = 0;
  captureDriver.captureAndActivate = async (...args) => {
    readinessCaptureCalls += 1;
    if (readinessCaptureCalls === 1) {
      throw new Error("simulated interruption after evidence refinement reservation");
    }
    return captureAndActivate(...args);
  };
  await h.manager.sweepResumptions(Date.now() + 60_000);
  const submissions = h.store.listSubmissions(runId);
  assert.equal(submissions.length, 2);
  assert.equal(submissions[1]?.round, submissions[0]?.round);
  assert.equal(submissions[1]?.segment, 1);
  assert.equal(submissions[1]?.parentSubmissionId, submissions[0]?.id);
  assert.equal(submissions[1]?.refinementReason, "evidence_preflight");
  assert.equal(h.store.getRun(runId)?.status, "capturing");
  assert.equal(submissions[1]?.status, "capturing");
  assert.equal(h.store.listAttempts(submissions[1]!.id).length, 0);
  await h.manager.sweepResumptions(Date.now() + 120_000);
  assert.equal(readinessCaptureCalls, 2, "the sweep must re-drive interrupted readiness capture");
  assert.equal(h.store.listSubmissions(runId).length, 2, "capture replay must reuse the reserved child");
  await waitFor(() => h.store.getRun(runId)?.status === "completed", "refined run did not activate");

  await h.manager.stageAgentEvidence("evidence-preflight", {
    images: [],
    commandOutputs: [{ ...execution, clientItemId: "override-run" }],
    coverage: [{
      ...claim,
      clientCriterionId: "override-state",
      links: [{ clientItemId: "override-run", role: "execution" }],
    }],
  });
  const second = await h.manager.submit(h.binding.id, { requestId: "override" });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  await waitFor(
    () => h.store.getRun(second.value.run.id)?.status === "waiting_for_evidence_readiness",
    "override run did not wait",
  );
  const activateSubmission = h.manager.engine.activateSubmission.bind(h.manager.engine);
  let activationCalls = 0;
  h.manager.engine.activateSubmission = (submissionId) => {
    activationCalls += 1;
    if (activationCalls === 1) throw new Error("simulated interruption after override commit");
    activateSubmission(submissionId);
  };
  assert.throws(() => h.manager.overrideEvidenceReadiness(
    second.value.run.id,
    second.value.submission.id,
    "override-request",
    "The operator accepts the missing rendered output for this run.",
    true,
  ), /simulated interruption after override commit/);
  assert.equal(h.store.getRun(second.value.run.id)?.status, "running");
  assert.equal(h.store.listAttempts(second.value.submission.id).length, 0);

  await h.manager.stop();
  h.manager.start();
  await h.manager.sweepResumptions(Date.now() + 180_000);
  assert.equal(activationCalls, 2, "startup recovery must re-drive interrupted override activation");
  await waitFor(
    () => h.store.getRun(second.value.run.id)?.status === "completed",
    "overridden submission did not activate",
  );
  assert.equal(h.store.getSubmission(second.value.submission.id)?.readiness?.status, "overridden");
  assert.deepEqual(h.store.getSubmission(second.value.submission.id)?.readiness?.gapCodes, [
    "missing_rendered_output",
  ]);
  const replay = h.manager.overrideEvidenceReadiness(
    second.value.run.id,
    second.value.submission.id,
    "override-request",
    "The operator accepts the missing rendered output for this run.",
    true,
  );
  assert.equal(replay.ok, true);
  if (replay.ok) assert.equal(replay.idempotent, true);
  assert.equal(activationCalls, 2, "a replay after activation progressed must preserve run state");
  assert.equal(h.store.getRun(second.value.run.id)?.status, "completed");
  assert.deepEqual(h.store.listReadinessOverrides(second.value.run.id).map((entry) => ({
    reason: entry.reason,
    acknowledgedRisk: entry.acknowledgedRisk,
  })), [{
    reason: "The operator accepts the missing rendered output for this run.",
    acknowledgedRisk: true,
  }]);
  assert.equal(
    h.store.listEvents(second.value.run.id)
      .filter((event) => event.kind === "evidence_readiness_overridden").length,
    1,
  );

  await h.manager.stageAgentEvidence("evidence-preflight", {
    images: [],
    commandOutputs: [{ ...execution, clientItemId: "second-override-run" }],
    coverage: [{
      ...claim,
      clientCriterionId: "second-override-state",
      links: [{ clientItemId: "second-override-run", role: "execution" }],
    }],
  });
  const third = await h.manager.submit(h.binding.id, { requestId: "second-override" });
  assert.equal(third.ok, true);
  if (!third.ok) return;
  await waitFor(
    () => h.store.getRun(third.value.run.id)?.status === "waiting_for_evidence_readiness",
    "second override run did not wait",
  );
  const scopedOverride = h.manager.overrideEvidenceReadiness(
    third.value.run.id,
    third.value.submission.id,
    "override-request",
    "The operator accepts the missing rendered output for this separate run.",
    true,
  );
  assert.equal(scopedOverride.ok, true, "the same client request id is reusable on another run");
  if (scopedOverride.ok) assert.equal(scopedOverride.idempotent, false);
  assert.equal(activationCalls, 3);
  await waitFor(
    () => h.store.getRun(third.value.run.id)?.status === "completed",
    "second overridden submission did not activate",
  );
});

test("workflow event ids replay exact writes and reject conflicting reuse", () => {
  const store = new WorkflowStore(openDb());
  const first = store.appendEvent("event-run", "readiness", { status: "waiting" }, 1, "event-1");
  const replay = store.appendEvent("event-run", "readiness", { status: "waiting" }, 2, "event-1");
  assert.equal(replay.id, first.id);
  assert.throws(
    () => store.appendEvent("event-run", "readiness", { status: "different" }, 3, "event-1"),
    /replay conflict/,
  );
});

for (const { round, refinementLimit } of [
  { round: 1, refinementLimit: 5 },
  { round: 2, refinementLimit: 2 },
  { round: 6, refinementLimit: 2 },
  { round: 7, refinementLimit: 2 },
]) for (const manualRetry of [true, false]) test(`round ${round} allows ${refinementLimit + 1} evidence attempts then automatically reviews gaps via ${manualRetry ? "manual retry" : "automatic sweep"}`, async (t) => {
  const sessionId = `capped-evidence-${round}-${manualRetry}`;
  const h = await harness(t, sessionId);
  const criterion = "Rendered workflow state is inspectable";
  const stagePacket = async (ordinal: number, ready: boolean) => {
    const executionId = `capped-execution-${ordinal}`;
    const renderedId = `capped-rendered-${ordinal}`;
    await h.manager.stageAgentEvidence(sessionId, {
      images: [],
      commandOutputs: [
        {
          kind: "command",
          clientItemId: executionId,
          command: `verify packet ${ordinal}`,
          exitCode: 0,
          output: `packet ${ordinal} passed\n`,
          caption: `Packet ${ordinal} execution`,
          repositoryScope: "all",
        },
        ...(ready ? [{
          kind: "command" as const,
          clientItemId: renderedId,
          command: `capture packet ${ordinal}`,
          exitCode: 0,
          output: `packet ${ordinal} rendered\n`,
          caption: `Packet ${ordinal} rendered output`,
          repositoryScope: "all" as const,
        }] : []),
      ],
      coverage: [{
        clientCriterionId: `capped-claim-${ordinal}`,
        criterion,
        proofClass: "visual",
        repositoryScope: "all",
        links: [
          { clientItemId: executionId, role: "execution" },
          ...(ready ? [{ clientItemId: renderedId, role: "rendered_output" as const }] : []),
        ],
      }],
    });
  };

  await stagePacket(0, false);
  const submitted = await h.manager.submit(h.binding.id, { requestId: "capped-root" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_evidence_readiness",
    "the first gapped packet did not wait for evidence readiness",
  );

  // Seed the current workflow round without spending unrelated Persona repair rounds.
  openDb().prepare("UPDATE workflow_submissions SET round = ? WHERE id = ?")
    .run(round, submitted.value.submission.id);

  // Every allowed refinement stays in this round, including the final available retry.
  let parentId = submitted.value.submission.id;
  let lastParentId = parentId;
  for (let ordinal = 1; ordinal <= refinementLimit; ordinal++) {
    await stagePacket(ordinal, false);
    lastParentId = parentId;
    if (manualRetry) {
      const retry = await h.manager.retryEvidenceReadiness(runId, parentId, `capped-${ordinal}`, ordinal);
      assert.equal(retry.ok, true, `refinement ${ordinal} was refused`);
      if (!retry.ok) return;
    } else {
      await h.manager.sweepResumptions(Date.now() + ordinal * 60_000);
    }
    const latest = h.store.latestSubmission(runId)!;
    assert.equal(latest.parentSubmissionId, parentId);
    assert.equal(latest.round, round);
    assert.equal(latest.segment, ordinal);
    parentId = latest.id;
    await waitFor(
      () => h.store.getRun(runId)?.status === (ordinal === refinementLimit
        ? "completed" : "waiting_for_evidence_readiness"),
      `refinement ${ordinal} did not reach its expected state`,
    );
    if (ordinal < refinementLimit) {
      assert.equal(h.store.getRun(runId)?.currentPhase, "evidence_readiness");
      assert.equal(h.store.listAttempts(latest.id).length, 0);
    }
  }
  assert.equal(h.store.listSubmissions(runId).length, refinementLimit + 1);

  // Reopening the store and replaying the final reservation cannot spend another attempt.
  const reopened = new WorkflowStore(openDb());
  const latest = reopened.getSubmission(parentId)!;
  const replay = reopened.reserveEvidenceReadinessRefinement({
    id: `${sessionId}-unused-replay`, runId, waitingSubmissionId: lastParentId,
    triggerKey: latest.triggerKey, manualRetry, now: Date.now(),
  });
  assert.equal(replay.ok, true);
  if (replay.ok) {
    assert.equal(replay.idempotent, true);
    assert.equal(replay.submission.id, parentId);
  }
  assert.equal(reopened.consecutiveEvidencePreflightRefinements(parentId), refinementLimit);

  // No extra upload or operator override is needed to let the judges inspect this packet.
  assert.equal(h.store.getSubmission(parentId)?.readiness?.status, "gaps");
  assert.equal(h.store.listReadinessOverrides(runId).length, 0);
  assert.equal(h.store.listAttempts(parentId).filter((attempt) => attempt.nodeId === "persona").length, 1);
  const event = h.store.listEvents(runId)
    .find((entry) => entry.kind === "evidence_preflight_exhausted_continued");
  assert.ok(event, "the automatic continuation must be recorded on the run timeline");
  assert.deepEqual(event.payload, {
    submissionId: parentId, round, segment: refinementLimit,
    refinements: refinementLimit, limit: refinementLimit,
    gapCodes: h.store.getSubmission(parentId)!.readiness!.gapCodes,
  });
  assert.equal(h.store.listDeliveries(runId).filter((delivery) =>
    delivery.submissionId === parentId && delivery.kind === "evidence_readiness").length, 0);
  await stagePacket(refinementLimit + 1, false);
  await h.manager.sweepResumptions(Date.now() + 60_000);
  assert.equal(h.store.listSubmissions(runId).length, refinementLimit + 1);
  assert.equal(h.store.getRun(runId)?.status, "completed");
  assert.equal(h.store.listEvents(runId)
    .filter((entry) => entry.kind === "evidence_preflight_exhausted_continued").length, 1);
});

/** Recreate an older daemon's final waiting packet through real capture and refinement. */
async function exhaustedWaitingRun(
  t: TestContext, id: string, options: Parameters<typeof harness>[3] = {},
) {
  const h = await harness(t, id, undefined, options);
  const advance = h.store.continueExhaustedEvidenceReadiness.bind(h.store);
  h.store.continueExhaustedEvidenceReadiness = () => false;
  t.after(() => { h.store.continueExhaustedEvidenceReadiness = advance; });
  let runId = "";
  let parentId = "";
  for (let ordinal = 0; ordinal < 3; ordinal++) {
    await h.manager.stageAgentEvidence(id, {
      images: [],
      commandOutputs: [{ kind: "command", clientItemId: `execution-${ordinal}`,
        command: `verify ${ordinal}`, output: "passed", exitCode: 0,
        caption: "Execution without rendered proof", repositoryScope: "all" }],
      coverage: [{ clientCriterionId: `claim-${ordinal}`,
        criterion: "Rendered workflow state is inspectable", proofClass: "visual",
        repositoryScope: "all", links: [{ clientItemId: `execution-${ordinal}`, role: "execution" }] }],
    });
    const result = ordinal === 0
      ? await h.manager.submit(h.binding.id, { requestId: "root" })
      : await h.manager.retryEvidenceReadiness(runId, parentId, `refine-${ordinal}`);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error("evidence capture was refused");
    runId = result.value.run.id;
    parentId = result.value.submission.id;
    if (ordinal === 0) {
      openDb().prepare("UPDATE workflow_submissions SET round = 2 WHERE id = ?").run(parentId);
    }
    await waitFor(() => h.store.listDeliveries(runId).some((delivery) =>
      delivery.submissionId === parentId && delivery.state === "delivered"), "packet was not delivered");
  }
  h.store.continueExhaustedEvidenceReadiness = advance;
  return { ...h, runId, submissionId: parentId };
}

test("exhausted readiness refuses a new deferral and never activates an older unapplied deferral", async (t) => {
  const { createDeferredCriterion } = await import("../src/server/workflows/deferred-criterion.ts");
  const { registerDeferredCriterionRoutes } = await import("../src/server/workflows/deferred-criterion-routes.ts");
  const { TaskManager } = await import("../src/server/tasks.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const h = await exhaustedWaitingRun(t, "exhausted-deferred-criterion");
  const criterion = h.store.getRun(h.runId)?.criteria?.canonicalCriteria[0];
  assert.ok(criterion);
  const followUp = mkTask({ id: "exhausted-deploy" });
  const downstream = mkTask({ id: "exhausted-signoff" });
  h.registry.upsertTasks([followUp, downstream]);
  const move = { criterionId: criterion.id, followUpTaskId: followUp.id, downstreamTaskId: downstream.id,
    actor: "Release operator", owner: "SRE on call",
    requirement: { monitor: "replicas", alert: "replica unavailable", environment: "prod",
      deployment: "deploy-91", destination: "operations", source: "monitoring" } };
  const app = new Hono();
  registerDeferredCriterionRoutes(app, h.registry, new TaskManager(h.registry), () => h.manager);
  applyFeatureFlagIntent({ kind: "flag", id: "deferred-workflow-criterion", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "deferred-workflow-criterion", enabled: false }));
  const refused = await app.request(`/api/workflow-runs/${h.runId}/deferred-criterion`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(move),
  });
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /no evidence readiness refinements remaining/);
  assert.equal(h.store.deferredCriterion(h.runId), null);

  createDeferredCriterion({ runId: h.runId, move, criterion, followUp, downstream });
  h.registry.refreshDeploymentProofs();
  await h.manager.sweepResumptions();
  // The held snapshot cannot apply this older decision. Keep the pending gate visible
  // and leave the run waiting for operator action.
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_evidence_readiness");
  assert.equal(h.store.deferredCriterion(h.runId)?.proof, null);
  assert.deepEqual(h.registry.getTask(downstream.id)?.pendingDeploymentProofs,
    [`Deployment proof: ${criterion.text} (${move.owner}, ${followUp.title})`]);
  assert.deepEqual(h.store.listAttempts(h.submissionId), []);
  assert.equal(h.store.listEvents(h.runId).some((event) => event.kind === "evidence_preflight_exhausted_continued"), false);
});

for (const phase of ["waiting", "blocked", "activating"] as const) {
  test(`exhausted preflight recovers ${phase} state once without new evidence`, async (t) => {
    const h = await exhaustedWaitingRun(t, `recover-exhausted-${phase}`);
    if (phase === "blocked") {
      h.store.setRunState(h.runId, "blocked", "preflight_refinement_exhausted", {
        submissionId: h.submissionId, round: 2, refinements: 2,
      }, Date.now());
    }
    const reopened = new WorkflowStore(openDb());
    const readiness = reopened.getSubmission(h.submissionId)!.readiness;
    const delivery = reopened.listDeliveries(h.runId).findLast((item) => item.submissionId === h.submissionId)!;
    // A sent-but-unconfirmed packet must settle before recovery can take ownership.
    for (const state of ["sending", "uncertain"]) {
      openDb().prepare("UPDATE workflow_deliveries SET state = ? WHERE id = ?").run(state, delivery.id);
      assert.equal(reopened.continueExhaustedEvidenceReadiness(h.runId, h.submissionId, Date.now()), false);
    }
    openDb().prepare("UPDATE workflow_deliveries SET state = 'prepared' WHERE id = ?").run(delivery.id);
    if (phase === "activating") {
      assert.equal(reopened.continueExhaustedEvidenceReadiness(h.runId, h.submissionId, Date.now()), true);
      assert.equal(reopened.getRun(h.runId)?.currentPhase, "activating");
      assert.equal(reopened.listAttempts(h.submissionId).length, 0);
    }
    await h.manager.sweepResumptions();
    await waitFor(() => h.store.getRun(h.runId)?.status === "completed", "recovery did not reach the judge");
    assert.deepEqual(h.store.getSubmission(h.submissionId)?.readiness, readiness);
    assert.equal(h.store.listDeliveries(h.runId).find((item) => item.id === delivery.id)?.state, "cancelled");
    assert.equal(h.store.listSubmissions(h.runId).length, 3);
    assert.equal(h.store.listReadinessOverrides(h.runId).length, 0);
    await h.manager.sweepResumptions();
    assert.equal(h.store.listAttempts(h.submissionId).filter((attempt) => attempt.nodeId === "persona").length, 1);
    assert.equal(h.store.listEvents(h.runId).filter((event) => event.kind === "evidence_preflight_exhausted_continued").length, 1);
    assert.equal(reopened.continueExhaustedEvidenceReadiness(h.runId, h.submissionId, Date.now()), false);
  });
}

test("a judge can reject exhausted evidence, deliver feedback, and automatically open the next repair round", async (t) => {
  const head = { sha: "abc" };
  const h = await exhaustedWaitingRun(t, "exhausted-judge-failure", {
    head,
    runner: { ...passingRunner, async run() {
      return JSON.stringify({ verdict: "fail", summary: "Rendered proof is missing",
        requestedChanges: [{ basis: "substantive", title: "Demonstrate the rendered result",
          rationale: "The available execution output does not show the result.",
          evidence: [{ kind: "goal", quote: "Render the final workflow state" }] }], confidence: 1 });
    } },
  });
  await h.manager.sweepResumptions();
  await waitFor(() => h.store.getRun(h.runId)?.currentPhase === "persona_feedback"
    && h.store.listDeliveries(h.runId).some((delivery) =>
      delivery.kind === "persona_feedback" && delivery.submissionId === h.submissionId && delivery.state === "delivered"),
  "the judge's feedback did not reach the session");
  assert.ok(h.injected.some((packet) => packet.includes("Demonstrate the rendered result")));
  head.sha = "repaired-head";
  h.registry.getSession("exhausted-judge-failure")!.state = "idle";
  await h.manager.sweepResumptions(Date.now() + 60_000);
  const next = h.store.latestSubmission(h.runId)!;
  assert.equal(next.round, 3);
  assert.equal(next.segment, 0);
  assert.equal(next.triggerSource, "session");
  assert.equal(next.status, "waiting_for_evidence_readiness");
  assert.equal(h.store.listAttempts(next.id).length, 0, "the new round gets its own preflight budget");
});

test("a Persona failing a submission the preflight passed records an operator-visible disagreement", async (t) => {
  const failingRunner: LlmRunner = {
    ...passingRunner,
    async run() {
      return JSON.stringify({
        verdict: "fail",
        summary: "No acceptance criterion coverage was declared for this submission",
        requestedChanges: [{ basis: "substantive",
          title: "Declare criterion coverage",
          rationale: "The packet does not link evidence to the acceptance criteria",
          evidence: [{ kind: "goal", quote: "Render the final workflow state" }],
        }],
        confidence: 1,
      });
    },
  };
  const readyPacket = async (h: Awaited<ReturnType<typeof harness>>, id: string) => {
    await h.manager.stageAgentEvidence(id, {
      images: [],
      commandOutputs: [
        {
          kind: "command",
          clientItemId: "disagreement-execution",
          command: "verify disagreement",
          exitCode: 0,
          output: "passed\n",
          caption: "Focused execution passed",
          repositoryScope: "all",
        },
        {
          kind: "command",
          clientItemId: "disagreement-rendered",
          command: "capture disagreement",
          exitCode: 0,
          output: "rendered\n",
          caption: "Rendered state",
          repositoryScope: "all",
        },
      ],
      coverage: [{
        clientCriterionId: "disagreement-claim",
        criterion: "Rendered workflow state is inspectable",
        proofClass: "visual",
        repositoryScope: "all",
        links: [
          { clientItemId: "disagreement-execution", role: "execution" },
          { clientItemId: "disagreement-rendered", role: "rendered_output" },
        ],
      }],
    });
  };

  const enforced = await harness(t, "disagreement-preflight", undefined, { runner: failingRunner });
  await readyPacket(enforced, "disagreement-preflight");
  const submitted = await enforced.manager.submit(enforced.binding.id, { requestId: "disagree" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  assert.equal(enforced.store.getSubmission(submitted.value.submission.id)?.readiness?.status, "ready");
  await waitFor(
    () => enforced.store.listEvents(runId).some((event) => event.kind === "persona_verdict"),
    "the Persona verdict was never recorded",
  );
  const disagreements = enforced.store.listEvents(runId)
    .filter((event) => event.kind === "readiness_review_disagreement");
  assert.equal(disagreements.length, 1, "a ready-then-failed round must say so exactly once");
  assert.deepEqual(disagreements[0]?.payload, {
    submissionId: submitted.value.submission.id,
    nodeId: "persona",
    persona: "Preflight disagreement-preflight",
    round: 1,
    segment: 0,
    policy: "criterion_mapped_v1",
    evaluatorVersion: "criterion_mapped_v1",
    readiness: "ready",
    summary: "No acceptance criterion coverage was declared for this submission",
  });

  // Advisory readiness gated nothing, but it still ANSWERED `ready` on this submission and a
  // Persona still failed it, which is the same contradiction and just as reachable. The signal
  // fires and its payload names the policy, so a reader can weigh the two differently.
  const advisory = await harness(t, "advisory-preflight", undefined, {
    runner: failingRunner,
    evidenceReadinessPolicy: "off",
  });
  await readyPacket(advisory, "advisory-preflight");
  const advisorySubmitted = await advisory.manager.submit(advisory.binding.id, {
    requestId: "advisory-disagree",
  });
  assert.equal(advisorySubmitted.ok, true);
  if (!advisorySubmitted.ok) return;
  const advisoryRunId = advisorySubmitted.value.run.id;
  assert.equal(
    advisory.store.getSubmission(advisorySubmitted.value.submission.id)?.readiness?.status,
    "ready",
  );
  await waitFor(
    () => advisory.store.listEvents(advisoryRunId).some((event) => event.kind === "persona_verdict"),
    "the advisory Persona verdict was never recorded",
  );
  const advisoryDisagreements = advisory.store.listEvents(advisoryRunId)
    .filter((event) => event.kind === "readiness_review_disagreement");
  assert.equal(advisoryDisagreements.length, 1);
  assert.equal(
    (advisoryDisagreements[0]?.payload as { policy: string })?.policy,
    "off",
    "the advisory disagreement records the policy that did not enforce it",
  );
});

async function stageRecoveryProof(h: Awaited<ReturnType<typeof harness>>, id: string, criterion: string): Promise<void> {
  const result = await h.manager.stageAgentEvidence(id, {
    images: [], commandOutputs: [{ kind: "command", clientItemId: "repair-proof", command: "verify workflow behavior", exitCode: 0, output: "ok - focused behavior", caption: "Focused regression proof", repositoryScope: "all" }],
    coverage: [{ clientCriterionId: "repair-claim", criterion, proofClass: "focused_execution", repositoryScope: "all", links: [{ clientItemId: "repair-proof", role: "execution" }] }],
  });
  assert.equal(result.artifacts.length, 1);
}

for (const invalid of ["uncaptured", "malformed", "inspector_only"] as const) {
  test(`evidence recovery refuses ${invalid} parent context without reserving a child`, async (t) => {
    const h = await harness(t, `invalid-recovery-${invalid}`);
    const created = await h.manager.submit(h.binding.id, { requestId: "source" });
    assert.equal(created.ok, true); if (!created.ok) return;
    const { run, submission } = created.value;
    h.store.setRunState(run.id, "blocked", "evidence_reconciliation_error", { submissionId: submission.id, error: "Unavailable context" });
    if (invalid === "inspector_only") {
      openDb().prepare("UPDATE workflow_submissions SET mode = 'inspector_only' WHERE id = ?").run(submission.id);
    } else {
      h.store.updateSubmissionCapture(submission.id, {
        context: invalid === "uncaptured" ? {} : { evidence: "corrupt" },
        evidence: h.store.getSubmission(submission.id)!.evidence,
      });
    }
    const before = h.store.getSubmission(submission.id);
    assert.equal(h.store.reserveEvidenceRecovery({ id: `refused-${invalid}`, runId: run.id,
      parentId: submission.id, requestId: "retry", reason: "mapping", now: Date.now() }), null);
    const response = await h.manager.recoverEvidence(run.id, submission.id, "retry");
    assert.equal(response.ok, false);
    if (!response.ok) assert.equal(response.reason, "conflict");
    assert.equal(h.store.listSubmissions(run.id).length, 1);
    assert.deepEqual(h.store.getSubmission(submission.id), before);
  });
}

test("failed mapping is infrastructure and explicit recovery freezes a same-round child without live recapture", async (t) => {
  let calls = 0; let recovered = false; let captures = 0;
  const repo = join(realpathSync(home), "mapping-recovery-repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "source.txt"), "required content\n");
  git("add", "."); git("commit", "-qm", "base");
  const report = "docs/reports/recovery/report.html";
  mkdirSync(join(repo, "docs/reports/recovery"), { recursive: true });
  writeFileSync(join(repo, report), "<!doctype html><title>Recovery</title><p>Retained proof.</p>");
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repositoryRoot, realpathSync(repo)] });
  t.after(() => setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repositoryRoot] }));
  const h = await harness(t, "mapping-recovery", undefined, {
    cwd: repo,
    readContextRaw: async (...args) => { captures++; return readWorkflowContextRaw(...args); },
    compactContext: async (raw) => compactWorkflowContext(raw, {
      deferReconciliation: true, execute: async () => ({ kind: "ok", value: { constraints: [], acceptanceCriteria: ["Rendered workflow state is inspectable"], canonicalCriteria: [{ text: "Rendered workflow state is inspectable", material: true, suggestedProofClass: null }] } }),
    }),
    reconcileContext: async () => {
      calls++;
      return recovered ? { kind: "ok", value: { criterionMappings: [{ canonicalCriterionOrdinal: 1, matchedClientCriterionIds: ["repair-claim"] }] } }
        : { kind: "failed", cause: "transport", reason: "mapping timeout" };
    },
  });
  await stageRecoveryProof(h, "mapping-recovery", "The user can inspect the rendered result");
  const created = await h.manager.submit(h.binding.id, { requestId: "mapping-source" });
  assert.equal(created.ok, true); if (!created.ok) return;
  const { run, submission } = created.value;
  assert.equal(h.store.getRun(run.id)?.currentPhase, "evidence_reconciliation_error");
  assert.equal(calls, 2);
  assert.equal(h.store.listAttempts(submission.id).length, 0);
  assert.equal(h.store.listDeliveries(run.id).length, 0);
  const prior = h.store.getSubmission(submission.id)!;
  const beforeCaptures = captures;
  // Reservation normally copies all parent rows. Exercise the capture step with
  // the report still owed, so the reservation's eager copy cannot mask a dropped report.
  const reserve = h.store.reserveEvidenceRecovery.bind(h.store);
  t.mock.method(h.store, "reserveEvidenceRecovery", (input: Parameters<typeof reserve>[0]) => {
    const child = reserve(input);
    assert.ok(child);
    const removed = openDb().prepare("DELETE FROM workflow_submission_text_artifacts WHERE submission_id = ? AND display_name = ?")
      .run(child.submission.id, report);
    assert.equal(removed.changes, 1);
    return child;
  });
  recovered = true;
  const [retry, replay] = await Promise.all([
    h.manager.recoverEvidence(run.id, submission.id, "mapping-retry"),
    h.manager.recoverEvidence(run.id, submission.id, "mapping-retry"),
  ]);
  assert.equal(retry.ok, true); assert.equal(replay.ok, true); if (!retry.ok || !replay.ok) return;
  assert.equal(retry.value.submission.id, replay.value.submission.id);
  await waitFor(() => h.store.getRun(run.id)?.status === "completed", "recovery failed to finish");
  assert.equal(calls, 3); assert.equal(captures, beforeCaptures);
  const rows = h.store.listSubmissions(run.id);
  assert.deepEqual(rows.map((row) => [row.round, row.segment]), [[1, 0], [1, 1]]);
  assert.deepEqual(h.store.getSubmission(submission.id), prior);
  assert.equal(rows[1]?.readiness?.status, "ready");
  assert.equal(h.store.consecutiveEvidencePreflightRefinements(rows[1]!.id), 0);
  assert.equal(h.store.listSubmissionTextArtifacts(rows[1]!.id).length, 2);
  const { workflowPublicationRetained, workflowPublicationTree } = await import("../src/shared/workflow-publication.ts");
  const parentEvidence = WorkflowContextSnapshotSchema.parse(prior.context).evidence;
  const childEvidence = WorkflowContextSnapshotSchema.parse(rows[1]!.context).evidence;
  assert.equal(parentEvidence.publication!.localArtifacts.length, 1);
  assert.deepEqual(childEvidence.publication, parentEvidence.publication);
  assert.equal(workflowPublicationRetained(childEvidence), true,
    "recovery must inherit the retained report bytes before the engine selects a check tree");
  assert.equal(workflowPublicationTree(childEvidence), git("rev-parse", "HEAD^{tree}"));
  assert.notEqual(workflowPublicationTree(childEvidence), childEvidence.contentTreeOid);
  const originalReport = parentEvidence.artifacts!.find(item => item.displayName === report);
  assert.ok(originalReport);
  const restored = childEvidence.artifacts!.find(item => item.displayName === report);
  assert.ok(restored);
  assert.equal(restored.content, originalReport.content);
  const { frozenPersonaCitations } = await import("../src/server/workflows/persona-citations.ts");
  assert.equal(frozenPersonaCitations(childEvidence).artifact.paths.get(originalReport.id), restored.id);
  assert.equal(restored.id, originalReport.id);
});

test("each explicit mapping recovery gets a fresh bounded operation without spending author repairs", async (t) => {
  let calls = 0;
  const h = await harness(t, "mapping-recovery-budget", undefined, {
    compactContext: async (raw) => compactWorkflowContext(raw, {
      deferReconciliation: true, execute: async () => ({ kind: "ok", value: { constraints: [], acceptanceCriteria: ["Rendered workflow state is inspectable"], canonicalCriteria: [{ text: "Rendered workflow state is inspectable", material: true, suggestedProofClass: null }] } }),
    }),
    reconcileContext: async () => {
      calls++;
      return { kind: "failed", cause: "transport", reason: "mapping timeout" };
    },
  });
  await stageRecoveryProof(h, "mapping-recovery-budget", "The user can inspect the rendered result");
  const created = await h.manager.submit(h.binding.id, { requestId: "source" });
  assert.equal(created.ok, true); if (!created.ok) return;
  const { run } = created.value;
  let parentId = created.value.submission.id;
  let lastParentId = parentId;
  for (let attempt = 1; attempt <= 4; attempt++) {
    lastParentId = parentId;
    const result = await h.manager.recoverEvidence(run.id, parentId, `retry-${attempt}`);
    assert.equal(result.ok, true); if (!result.ok) return;
    parentId = result.value.submission.id;
    assert.equal(h.store.getRun(run.id)?.currentPhase, "evidence_reconciliation_error");
  }
  const replay = await h.manager.recoverEvidence(run.id, lastParentId, "retry-4");
  assert.equal(replay.ok, true);
  if (replay.ok) assert.equal(replay.idempotent, true);
  const reopened = new WorkflowStore(openDb());
  const storedReplay = reopened.reserveEvidenceRecovery({ id: "unused-replay", runId: run.id,
    parentId: lastParentId, requestId: "retry-4", reason: "mapping", now: Date.now() });
  assert.equal(storedReplay?.idempotent, true);
  assert.equal(storedReplay?.submission.id, parentId);
  assert.equal(reopened.listSubmissions(run.id).length, 5);
  assert.equal(calls, 10, "each click permits two calls; replay permits none");
  await h.manager.sweepResumptions(Date.now() + 60_000);
  assert.equal(calls, 10, "polling must not start another recovery");
  assert.equal(reopened.consecutiveEvidencePreflightRefinements(parentId), 0);
  assert.equal(reopened.getRun(run.id)?.status, "blocked");
  assert.equal(reopened.listDeliveries(run.id).length, 0);
  const detail = h.manager.run(run.id);
  assert.equal(detail.kind, "found");
  if (detail.kind === "found") assert.equal(detail.detail.evidenceRecovery?.kind, "mapping");
});

// A new operator intent must not inherit the provider budget of a failed earlier round.
// Automatic capture without a grant still preserves that budget.
for (const action of ["resubmit", "grant", "automatic"] as const) test(`mapping budget follows the ${action} operation boundary`, async (t) => {
  let calls = 0;
  const head = { sha: "abc" };
  const id = `mapping-operation-${action}`;
  const h = await harness(t, id, undefined, {
    head,
    compactContext: async (raw) => compactWorkflowContext(raw, {
      deferReconciliation: true, execute: async () => ({ kind: "ok", value: {
        constraints: [], acceptanceCriteria: ["Rendered workflow state is inspectable"],
        canonicalCriteria: [{ text: "Rendered workflow state is inspectable", material: true, suggestedProofClass: null }],
      } }),
    }),
    reconcileContext: async () => { calls++; return { kind: "failed", cause: "transport", reason: "mapping unavailable" }; },
  });
  await stageRecoveryProof(h, id, "The user can inspect the rendered result");
  const created = await h.manager.submit(h.binding.id, { requestId: "source" });
  assert.equal(created.ok, true); if (!created.ok) return;
  const { run, submission } = created.value;
  const initialRound = action === "grant" ? 2 : 1;
  if (action === "grant") {
    openDb().prepare("UPDATE workflow_submissions SET round = 2 WHERE id = ?").run(submission.id);
  }
  const original = h.store.getSubmission(submission.id)!;
  assert.equal(calls, 2);
  if (action === "resubmit") {
    const [fresh, replay] = await Promise.all([
      h.manager.resubmit(run.id, { requestId: "explicit-retry", resubmitUnchanged: true }),
      h.manager.resubmit(run.id, { requestId: "explicit-retry", resubmitUnchanged: true }),
    ]);
    assert.equal(fresh.ok, true); assert.equal(replay.ok, true);
    if (fresh.ok && replay.ok) assert.equal(fresh.value.submission.id, replay.value.submission.id);
  } else {
    // Recreate an automatic repair about to capture unchanged mapping inputs on a new tree.
    h.store.setRunState(run.id, "waiting_for_session", "persona_feedback", null, Date.now());
    if (action === "grant") {
      openDb().prepare("UPDATE workflow_runs SET max_repair_rounds = 1 WHERE id = ?").run(run.id);
      h.store.blockForRoundLimit(h.store.getRun(run.id)!);
      const grant = h.manager.grantRepairRounds(run.id, { requestId: "explicit-grant", rounds: 2 });
      assert.equal(grant.ok, true);
    }
    head.sha = "changed-tree";
    h.registry.getSession(id)!.state = "idle";
    await h.manager.sweepResumptions(Date.now() + 60_000);
  }
  const latest = h.store.latestSubmission(run.id)!;
  assert.equal(latest.round, initialRound + 1);
  assert.equal(calls, action === "automatic" ? 2 : 4);
  assert.equal(h.store.getRun(run.id)?.currentPhase, "evidence_reconciliation_error");
  assert.deepEqual(h.store.getSubmission(submission.id), original, "earlier failure remains immutable");
  if (action !== "automatic") {
    // The observer must finish an orphaned root capture from its exhausted checkpoint.
    openDb().prepare("UPDATE workflow_submissions SET status = 'capturing', completed_at = NULL WHERE id = ?").run(latest.id);
    h.store.setRunState(run.id, "capturing", "evidence_readiness_capture", null);
    await h.manager.sweepResumptions(Date.now() + 90_000);
    assert.equal(calls, 4, "a manual trigger must not reset its own saved checkpoint");
    assert.equal(h.store.latestSubmission(run.id)?.id, latest.id);
    assert.equal(h.store.getRun(run.id)?.currentPhase, "evidence_reconciliation_error");
  }
  if (action === "grant") {
    const replay = h.manager.grantRepairRounds(run.id, { requestId: "explicit-grant", rounds: 2 });
    assert.equal(replay.ok, true);
    assert.equal(replay.idempotent, true);
    // The same grant must not keep resetting every later automatic round.
    h.store.setRunState(run.id, "waiting_for_session", "persona_feedback", null, Date.now());
    head.sha = "another-tree";
    await h.manager.sweepResumptions(Date.now() + 120_000);
    assert.equal(h.store.latestSubmission(run.id)?.round, initialRound + 2);
    assert.equal(calls, 4);
  }
});

for (const action of ["resubmit", "grant"] as const) {
  for (const interruptedAttempt of [1, 2]) test(`restart resumes ${action} mapping checkpoint ${interruptedAttempt} without refilling its budget`, async (t) => {
    let calls = 0;
    let release!: () => void;
    const interrupted = new Promise<void>((resolve) => { release = resolve; });
    t.after(() => release());
    const head = { sha: "abc" };
    const id = `mapping-restart-${action}-${interruptedAttempt}`;
    const h = await harness(t, id, undefined, {
      head,
      compactContext: async (raw) => compactWorkflowContext(raw, {
        deferReconciliation: true, execute: async () => ({ kind: "ok", value: {
          constraints: [], acceptanceCriteria: ["Rendered workflow state is inspectable"],
          canonicalCriteria: [{ text: "Rendered workflow state is inspectable", material: true, suggestedProofClass: null }],
        } }),
      }),
      reconcileContext: async () => {
        calls++;
        if (calls === 2 + interruptedAttempt) await interrupted;
        if (interruptedAttempt === 1 && calls === 4) {
          return { kind: "ok", value: { criterionMappings: [{ canonicalCriterionOrdinal: 1, matchedClientCriterionIds: ["repair-claim"] }] } };
        }
        return { kind: "failed", cause: "transport", reason: "mapping unavailable" };
      },
    });
    await stageRecoveryProof(h, id, "The user can inspect the rendered result");
    const created = await h.manager.submit(h.binding.id, { requestId: "source" });
    assert.equal(created.ok, true); if (!created.ok) return;
    const { run } = created.value;
    if (action === "grant") {
      h.store.setRunState(run.id, "waiting_for_session", "persona_feedback", null, Date.now());
      openDb().prepare("UPDATE workflow_submissions SET round = 2 WHERE id = ?").run(created.value.submission.id);
      openDb().prepare("UPDATE workflow_runs SET max_repair_rounds = 1 WHERE id = ?").run(run.id);
      h.store.blockForRoundLimit(h.store.getRun(run.id)!);
      assert.equal(h.manager.grantRepairRounds(run.id, { requestId: "grant", rounds: 2 }).ok, true);
      head.sha = "changed-tree";
      h.registry.getSession(id)!.state = "idle";
    }
    const capture = action === "resubmit"
      ? h.manager.resubmit(run.id, { requestId: "retry", resubmitUnchanged: true })
      : h.manager.sweepResumptions(Date.now() + 60_000);
    await waitFor(() => calls === 2 + interruptedAttempt, "retry never reached its checkpoint");
    const checkpoint = h.store.latestSubmission(run.id)!;
    assert.equal(checkpoint.triggerSource, action === "resubmit" ? "manual" : "session");
    assert.equal(checkpoint.segment, 0);
    assert.equal(WorkflowContextSnapshotSchema.parse(checkpoint.context).reconciliation?.attempts, interruptedAttempt);
    await h.manager.stop();
    h.manager.start();
    assert.equal(h.store.getRun(run.id)?.currentPhase, "capture_interrupted");
    // Let the stopped owner's fake call settle before the new observer resumes its row.
    release();
    await capture;
    await h.manager.sweepResumptions(Date.now() + 120_000);
    if (interruptedAttempt === 1) {
      await waitFor(() => h.store.getRun(run.id)?.status === "completed", "remaining mapping attempt did not activate review");
    } else {
      assert.equal(h.store.getRun(run.id)?.currentPhase, "evidence_reconciliation_error");
    }
    assert.equal(h.store.latestSubmission(run.id)?.id, checkpoint.id);
    assert.equal(h.store.listSubmissions(run.id).length, 2);
    assert.equal(calls, 4, "restart must spend only the original operation's remaining calls");
    await h.manager.sweepResumptions(Date.now() + 180_000);
    if (action === "grant" && interruptedAttempt === 2) {
      assert.equal(calls, 6, "a settled automatic run may reserve a separate bounded recovery operation");
      assert.equal(h.store.latestSubmission(run.id)?.refinementReason, "evidence_recovery");
      assert.equal(WorkflowContextSnapshotSchema.parse(h.store.getSubmission(checkpoint.id)!.context).reconciliation?.attempts, 2,
        "the exhausted checkpoint itself must never refill");
    } else {
      assert.equal(calls, 4, "a completed or busy session cannot start another recovery");
    }
  });
}

async function interruptReportRepair(t: TestContext, id: string) {
  const repo = join(realpathSync(home), id);
  seedGitRepo(repo, { files: { README: "base" } });
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repositoryRoot, repo] });
  t.after(() => setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repositoryRoot] }));
  let calls = 0;
  let release!: () => void;
  const interrupted = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const transcriptPath = join(home, id + ".jsonl");
  const turn = (text: string) => JSON.stringify({ type: "user", uuid: text, message: { role: "user", content: text } }) + "\n";
  writeFileSync(transcriptPath, turn("Original checkpoint turn"));
  const h = await harness(t, id, undefined, {
    cwd: repo, transcriptPath, boundaryChanged: captureBoundaryChanged, readContextRaw: readWorkflowContextRaw,
    compactContext: async raw => compactWorkflowContext(raw, {
      deferReconciliation: true, execute: async () => ({ kind: "ok", value: { constraints: [],
        acceptanceCriteria: ["Rendered workflow state is inspectable"],
        canonicalCriteria: [{ text: "Rendered workflow state is inspectable", material: true, suggestedProofClass: null }] } }),
    }),
    reconcileContext: async () => {
      calls++;
      if (calls < 3) return { kind: "failed", cause: "transport", reason: "mapping unavailable" };
      if (calls === 3) await interrupted;
      return { kind: "ok", value: { criterionMappings: [{ canonicalCriterionOrdinal: 1, matchedClientCriterionIds: ["repair-claim"] }] } };
    },
  });
  await stageRecoveryProof(h, id, "The user can inspect the rendered result");
  const source = await h.manager.submit(h.binding.id, { requestId: "initial" });
  assert.ok(source.ok);
  const runId = source.value.run.id;
  const path = "docs/reports/result/report.html";
  mkdirSync(join(repo, "docs/reports/result"), { recursive: true });
  writeFileSync(join(repo, path), "<!doctype html><title>Original</title>");
  const repair = h.manager.resubmit(runId, { requestId: "repair", resubmitUnchanged: true });
  await waitFor(() => calls === 3, "repair did not reach reconciliation");
  const checkpoint = h.store.latestSubmission(runId)!;
  const frozen = WorkflowContextSnapshotSchema.parse(checkpoint.context).evidence;
  const report = frozen.artifacts!.find(item => item.displayName === path);
  assert.ok(report);
  assert.ok(frozen.publication);
  await h.manager.stop();
  appendFileSync(transcriptPath, turn("Progress after checkpoint"));
  async function resume() {
    h.manager.start();
    assert.equal(h.store.getRun(runId)?.currentPhase, "capture_interrupted");
    release();
    await repair;
    await h.manager.sweepResumptions(Date.now() + 120_000);
    return calls;
  }
  return { store: h.store, manager: h.manager, repo, path, runId, checkpoint, frozen, report, resume, transcriptPath, sourceId: source.value.submission.id };
}

function removeCheckpointSeal(store: InstanceType<typeof WorkflowStore>, submissionId: string) {
  openDb().prepare(`UPDATE workflow_submissions SET context_json = json_remove(context_json, '$.evidence.transcriptSeal'),
    evidence_json = json_remove(evidence_json, '$.transcriptSeal') WHERE id = ?`).run(submissionId);
  const legacy = store.getSubmission(submissionId)!;
  assert.equal(WorkflowContextSnapshotSchema.parse(legacy.context).evidence.transcriptSeal, undefined);
  assert.ok(legacy.evidence && typeof legacy.evidence === "object" && !Object.hasOwn(legacy.evidence, "transcriptSeal"));
}

for (const format of ["sealed", "legacy"] as const) test(`an interrupted repair resumes the same submission and report citation from a ${format} checkpoint`, async t => {
  const { store, runId, checkpoint, frozen, report, resume, sourceId } = await interruptReportRepair(t, `unchanged-report-${format}`);
  if (format === "legacy") {
    removeCheckpointSeal(store, checkpoint.id);
  }
  const parent = store.getSubmission(sourceId)!;
  assert.equal(await resume(), 4, "reconciliation ran its remaining attempt");
  await waitFor(() => store.getRun(runId)?.status === "completed", "resumed reconciliation did not reach review completion");
  const resumed = store.latestSubmission(runId)!;
  assert.equal(resumed.id, checkpoint.id);
  assert.deepEqual(store.getSubmission(parent.id)!.context, parent.context);
  const context = WorkflowContextSnapshotSchema.parse(resumed.context);
  assert.equal(context.reconciliation?.status, "complete");
  assert.deepEqual(context.evidence.transcript, frozen.transcript);
  assert.equal(context.evidence.transcriptAnchor, frozen.transcriptAnchor);
  assert.deepEqual(context.evidence, frozen, "the upgraded proof covers the original checkpoint bytes and evidence");
  assert.deepEqual(context.evidence.publication, frozen.publication);
  assert.deepEqual(context.evidence.artifacts?.find(item => item.id === report.id), report);
  const { frozenPersonaCitations } = await import("../src/server/workflows/persona-citations.ts");
  assert.equal(frozenPersonaCitations(context.evidence).artifact.paths.get(report.id), report.id);
});

test("a legacy checkpoint rejects changed retained turns before reconciliation", async t => {
  const { store, runId, checkpoint, resume, transcriptPath } = await interruptReportRepair(t, "legacy-checkpoint-edit");
  removeCheckpointSeal(store, checkpoint.id);
  const historical = store.getSubmission(checkpoint.id)!.context;
  const bytes = readFileSync(transcriptPath, "utf8").replaceAll("Original checkpoint turn", "Revised! checkpoint turn");
  writeFileSync(transcriptPath, bytes);
  assert.equal(await resume(), 3);
  assert.equal(store.getRun(runId)?.currentPhase, "stale_capture");
  assert.match(JSON.stringify(store.getRun(runId)?.gateState), /checkpoint transcript contents/);
  assert.deepEqual(store.getSubmission(checkpoint.id)!.context, historical);
});

test("an interrupted repair rejects replacement of the checkpoint transcript before spending a retry", async t => {
  const { store, runId, checkpoint, frozen, resume, transcriptPath } = await interruptReportRepair(t, "replaced-checkpoint-transcript");
  const replacement = transcriptPath + ".new";
  writeFileSync(replacement, "replacement");
  renameSync(replacement, transcriptPath);
  assert.equal(await resume(), 3);
  assert.equal(store.getRun(runId)?.currentPhase, "stale_capture");
  assert.match(JSON.stringify(store.getRun(runId)?.gateState), /transcript file identity/);
  assert.deepEqual(WorkflowContextSnapshotSchema.parse(store.getSubmission(checkpoint.id)!.context).evidence, frozen);
});

test("an interrupted repair stops before reconciliation when a tracked edit changes the tree at the same HEAD", async (t) => {
  const { store, repo, runId, checkpoint, frozen, resume } = await interruptReportRepair(t, "interrupted-tracked-edit");
  const head = gitIn(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "README"), "uncommitted update\n");

  const { captureWorkflowPublication } = await import("../src/server/workflows/publication.ts");
  const current = await captureWorkflowPublication(repo);
  assert.equal(current.headOid, head);
  assert.ok(frozen.contentTreeOid);
  assert.notEqual(current.contentTreeOid, frozen.contentTreeOid);
  assert.deepEqual(current.publication.localArtifacts, frozen.publication!.localArtifacts);

  assert.equal(await resume(), 3, "the changed tree must stop the remaining reconciliation attempt");
  assert.equal(store.getRun(runId)?.currentPhase, "stale_capture");
  assert.deepEqual(WorkflowContextSnapshotSchema.parse(store.getSubmission(checkpoint.id)!.context).evidence, frozen);
});

test("an interrupted repair stops before reconciliation after an empty commit changes only HEAD", async (t) => {
  const { store, repo, runId, checkpoint, frozen, report, resume } = await interruptReportRepair(t, "interrupted-empty-commit");
  assert.ok(frozen.headSha);
  const originalHead = gitIn(repo, "rev-parse", frozen.headSha);
  gitIn(repo, "commit", "--allow-empty", "-qm", "Advance HEAD");

  const { captureWorkflowPublication } = await import("../src/server/workflows/publication.ts");
  const current = await captureWorkflowPublication(repo);
  assert.equal(current.headOid, gitIn(repo, "rev-parse", "HEAD"));
  assert.notEqual(current.headOid, originalHead);
  assert.equal(current.contentTreeOid, frozen.contentTreeOid);
  assert.equal(current.publication.treeOid, frozen.publication!.treeOid);
  assert.equal(current.artifacts.find(item => item.displayName === report.displayName)?.sha256, report.sha256);

  assert.equal(await resume(), 3, "the changed HEAD must stop the remaining reconciliation attempt");
  assert.equal(store.getRun(runId)?.currentPhase, "stale_capture");
  assert.deepEqual(WorkflowContextSnapshotSchema.parse(store.getSubmission(checkpoint.id)!.context).evidence, frozen);
});

test("an interrupted repair requires a fresh submission after its frozen report is edited and committed", async (t) => {
  const { store, manager, repo, path, runId, checkpoint, frozen, report, resume } = await interruptReportRepair(t, "interrupted-report");
  writeFileSync(join(repo, path), "<!doctype html><title>Replacement</title>");
  gitIn(repo, "add", "--", path);
  gitIn(repo, "commit", "-qm", "Publish replacement");
  assert.equal(await resume(), 3);
  assert.equal(store.getRun(runId)?.currentPhase, "stale_capture");
  assert.deepEqual(WorkflowContextSnapshotSchema.parse(store.getSubmission(checkpoint.id)!.context).evidence, frozen);
  const fresh = await manager.resubmit(runId, { requestId: "fresh", resubmitUnchanged: true });
  assert.ok(fresh.ok);
  const evidence = WorkflowContextSnapshotSchema.parse(store.getSubmission(fresh.value.submission.id)!.context).evidence;
  assert.notEqual(fresh.value.submission.id, checkpoint.id);
  assert.equal(evidence.publication!.treeOid, gitIn(repo, "rev-parse", "HEAD^{tree}"));
  const { frozenPersonaCitations } = await import("../src/server/workflows/persona-citations.ts");
  assert.equal(frozenPersonaCitations(evidence).artifact.paths.has(report.id), false);
});

test("manual resubmission keeps a successful no-match mapping cached", async (t) => {
  let calls = 0;
  const h = await harness(t, "mapping-success-cache", undefined, {
    compactContext: async (raw) => compactWorkflowContext(raw, {
      deferReconciliation: true, execute: async () => ({ kind: "ok", value: {
        constraints: [], acceptanceCriteria: ["Rendered workflow state is inspectable"],
        canonicalCriteria: [{ text: "Rendered workflow state is inspectable", material: true, suggestedProofClass: null }],
      } }),
    }),
    reconcileContext: async () => { calls++; return { kind: "ok", value: { criterionMappings: [] } }; },
  });
  await stageRecoveryProof(h, "mapping-success-cache", "The user can inspect the rendered result");
  const created = await h.manager.submit(h.binding.id, { requestId: "source" });
  assert.equal(created.ok, true); if (!created.ok) return;
  const { run, submission } = created.value;
  const before = WorkflowContextSnapshotSchema.parse(h.store.getSubmission(submission.id)!.context);
  assert.equal(before.reconciliation?.status, "complete");
  h.store.setRunState(run.id, "waiting_for_session", "persona_feedback", null);
  const fresh = await h.manager.resubmit(run.id, { requestId: "retry", resubmitUnchanged: true });
  assert.equal(fresh.ok, true); if (!fresh.ok) return;
  assert.equal(calls, 1, "a completed mapping is a result, not a failed operation to retry");
  const after = WorkflowContextSnapshotSchema.parse(h.store.getSubmission(fresh.value.submission.id)!.context);
  assert.deepEqual(after.reconciliation, before.reconciliation);
  assert.deepEqual(after.criterionMappings, before.criterionMappings);
  assert.equal(h.store.getRun(run.id)?.status, "waiting_for_evidence_readiness");
});

for (const scenario of ["registration", "mixed", "parse"] as const) test(`Persona ${scenario} correction has one durable budget and emits no false repair`, async (t) => {
  let calls = 0;
  const h = await harness(t, `contract-${scenario}`, undefined, { runner: { ...passingRunner, async run(prompt) {
    calls++;
    assert.match(prompt, /Daemon structural result/);
    assert.match(prompt, /"status":"ready"/);
    if (scenario === "parse" && calls === 1) return "invalid JSON";
    const changes = [{ basis: "coverage_registration", title: "Declare coverage", rationale: "Missing declaration", evidence: [{ kind: "goal", quote: "Render the final workflow state" }] }];
    if (scenario === "mixed") changes.push({ ...changes[0]!, basis: "substantive", title: "Fix implementation" });
    if (scenario === "registration" && calls === 2) return passingRunner.run(prompt);
    return JSON.stringify({ verdict: "fail", summary: "Repair coverage", requestedChanges: changes, confidence: 1 });
  } } });
  await stageRecoveryProof(h, `contract-${scenario}`, "Rendered workflow state is inspectable");
  const created = await h.manager.submit(h.binding.id, { requestId: "contract-source" });
  assert.equal(created.ok, true); if (!created.ok) return;
  await waitFor(() => ["blocked", "completed"].includes(h.store.getRun(created.value.run.id)?.status ?? ""), "review never settled");
  assert.equal(calls, 2);
  const attempts = h.store.listAttempts(created.value.submission.id).filter((item) => item.persona);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.reviewInput?.status, "ready");
  assert.ok(attempts[0]?.reviewRejections?.length);
  assert.equal(h.store.listReceipts(created.value.submission.id).some((receipt) => receipt.edgeId === "repair"), false);
  assert.equal(h.store.getRun(created.value.run.id)?.status, scenario === "registration" ? "completed" : "blocked");
  assert.equal(h.store.listSubmissions(created.value.run.id).length, 1);
});

test("sequential A and B preflight repairs retain A's winner through real frozen inheritance", async (t) => {
  const h = await harness(t, "sequential-coverage", undefined, { compactContext: async (raw) => compactWorkflowContext(raw, {
    deferReconciliation: true, execute: async () => ({ kind: "ok", value: {
      constraints: [], acceptanceCriteria: ["Verify A", "Verify B"], canonicalCriteria: ["A", "B"].map((id) => ({ text: `Verify ${id}`, material: true, suggestedProofClass: null })),
    } }),
  }) });
  const stage = (rows: Array<{ id: string; criterion: string; ready: boolean }>) => h.manager.stageAgentEvidence("sequential-coverage", {
    images: [], commandOutputs: [{ kind: "command", clientItemId: "proof", command: "test A and B", exitCode: 0, output: "both behaviors passed", caption: "Shared focused execution", repositoryScope: "all" }],
    coverage: rows.map((row) => ({ clientCriterionId: row.id, criterion: `Verify ${row.criterion}`, proofClass: row.ready ? "focused_execution" : "visual", repositoryScope: "all", links: [{ clientItemId: "proof", role: "execution" }] })),
  });
  await stage([{ id: "a0", criterion: "A", ready: false }, { id: "b0", criterion: "B", ready: false }]);
  const source = await h.manager.submit(h.binding.id, { requestId: "sequential-source" });
  assert.equal(source.ok, true); if (!source.ok) return;
  await stage([{ id: "a1", criterion: "A", ready: true }]);
  const a = await h.manager.retryEvidenceReadiness(source.value.run.id, source.value.submission.id, "repair-a");
  assert.equal(a.ok, true); if (!a.ok) return;
  await stage([{ id: "b1", criterion: "B", ready: true }]);
  const b = await h.manager.retryEvidenceReadiness(source.value.run.id, a.value.submission.id, "repair-b");
  assert.equal(b.ok, true); if (!b.ok) return;
  await waitFor(() => h.store.getRun(source.value.run.id)?.status === "completed", "B repair regressed A");
  const current = h.store.getSubmission(b.value.submission.id)!;
  assert.deepEqual(current.readiness?.criteria.map((row) => row.matchedClientCriterionId), ["a1", "b1"]);
  assert.equal(current.readiness?.status, "ready");
  assert.equal(h.store.listSubmissionCoverage(current.id).length, 4);
  const { submissionCoverageSelection } = await import("../src/server/workflows/coverage-selection.ts");
  // Legacy rows have no winner metadata. Replay the immutable declaration provenance.
  for (const row of h.store.listSubmissions(source.value.run.id)) {
    const ctx = WorkflowContextSnapshotSchema.parse(row.context); delete ctx.coverageSelection;
    openDb().prepare("UPDATE workflow_submissions SET context_json = ? WHERE id = ?").run(JSON.stringify(ctx), row.id);
  }
  assert.deepEqual(submissionCoverageSelection(h.store, h.store.getSubmission(current.id)!)?.criteria.map((row) => row.matchedClientCriterionIds), [["a1"], ["b1"]]);
});

async function captureFailureHarness(t: TestContext, id: string, options: Parameters<typeof harness>[3] & {
  failure?: "changed" | "missing" | "invalid_utf8";
  coverage?: WorkflowEvidenceCoverageClaim[];
} = {}) {
  const { failure = "changed", coverage, ...workflowOptions } = options;
  const h = await harness(t, id, undefined, { evidenceReadinessPolicy: "off", ...workflowOptions });
  mkdirSync(join(repositoryRoot, ".evidence"), { recursive: true });
  const dir = mkdtempSync(join(repositoryRoot, ".evidence", "capture-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "handoff.md");
  const imagePath = join(dir, "retained.png");
  writeFileSync(imagePath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  await h.manager.stageAgentEvidence(id, { images: [{ kind: "agent", clientItemId: "retained-image",
    path: relative(repositoryRoot, imagePath), caption: "Valid proof frozen before text capture failed", repositoryScope: "all" }] });
  const register = async (clientItemId: string, claims?: WorkflowEvidenceCoverageClaim[]) => {
    const staged = await h.manager.stageAgentEvidence(id, {
      images: [], artifacts: [{ kind: "text", clientItemId, path: relative(repositoryRoot, path),
        caption: "Handoff proof", repositoryScope: "all" }],
      coverage: claims,
    });
    assert.ok(staged.artifacts?.some((item) => item.clientItemId === clientItemId));
  };
  writeFileSync(path, "Original handoff\n");
  await register("original-handoff", coverage);
  switch (failure) {
    case "missing": rmSync(path); break;
    case "invalid_utf8": writeFileSync(path, Buffer.from([0xff, 0xfe])); break;
    case "changed":
      writeFileSync(path, "Corrected handoff with focused rollback evidence\n");
      await register("corrected-handoff");
      break;
  }
  const result = await h.manager.submit(h.binding.id, { requestId: "capture-failure" });
  assert.equal(result.ok, false);
  const run = h.store.activeRunForBinding(h.binding.id)!;
  assert.equal(run.currentPhase, options.uncertainDelivery ? "delivery_uncertain" : "image_evidence_capture");
  return { ...h, run, path, register };
}

for (const failure of ["missing", "invalid_utf8"] as const) {
  test(`capture repair replaces ${failure} agent proof and activates review`, async (t) => {
    const id = `capture-repair-${failure}`;
    const h = await captureFailureHarness(t, id, { failure });
    const original = h.store.latestSubmission(h.run.id)!;
    const reservations = h.store.listReservedWorkflowEvidence(original.id);
    const captureFailure = workflowCaptureFailure({
      status: h.run.status, phase: h.run.currentPhase, gateState: h.run.gateState,
    });
    assert.ok(captureFailure);
    assert.equal(captureFailure.code, failure === "missing" ? "artifact_path" : "artifact_encoding");
    assert.equal(captureFailure.itemClientId, "original-handoff");
    assert.equal(h.store.listAttempts(original.id).length, 0);
    await waitFor(() => h.store.listDeliveries(h.run.id).some((delivery) =>
      delivery.kind === "evidence_capture_repair" && delivery.state === "delivered"), "repair was not delivered");
    const packet = h.injected[0]!;
    assert.equal(h.injected.length, 1);
    assert.match(packet, /original-handoff: handoff\.md/);
    assert.ok(packet.includes(relative(repositoryRoot, h.path)));
    assert.match(packet, failure === "missing" ? /path does not exist/ : /must be valid UTF-8/);
    assert.match(packet, /Regenerate missing or invalid proof/);
    assert.match(packet, /NEW item id/);

    writeFileSync(h.path, "Regenerated valid handoff proof\n");
    await h.register("replacement-handoff");
    h.registry.getSession(id)!.state = "idle";
    await h.manager.sweepResumptions(Date.now() + 60_000);
    await waitFor(() => h.store.getRun(h.run.id)?.status === "completed", "replacement proof did not reach review");
    const child = h.store.latestSubmission(h.run.id)!;
    assert.equal(child.round, original.round);
    assert.equal(child.segment, original.segment + 1);
    assert.equal(child.refinementReason, "evidence_capture_repair");
    assert.equal(h.store.listAttempts(child.id).filter((attempt) => attempt.persona).length, 1);
    assert.deepEqual(h.store.listSubmissionTextArtifacts(child.id).map((artifact) => artifact.content),
      ["Regenerated valid handoff proof\n"]);
    assert.equal(h.store.listReservedWorkflowEvidence(child.id).some((item) => item.clientItemId === "original-handoff"), false);
    assert.deepEqual(h.store.getSubmission(original.id), original);
    assert.deepEqual(h.store.listReservedWorkflowEvidence(original.id), reservations);
  });
}

async function secondaryCaptureFailureHarness(t: TestContext, id: string, uncertainDelivery = false) {
  const h = await harness(t, id, undefined, { uncertainDelivery });
  const canonical = join(realpathSync(home), `${id}-canonical`);
  const checkout = join(realpathSync(home), `${id}-worktree`);
  execFileSync("git", ["init", "-q", "-b", "main", canonical]);
  writeFileSync(join(canonical, ".gitignore"), "proof.log\n");
  execFileSync("git", ["-C", canonical, "add", ".gitignore"]);
  execFileSync("git", ["-C", canonical, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "commit", "-qm", "fixture"]);
  execFileSync("git", ["-C", canonical, "worktree", "add", "-q", "-b", "repair", checkout]);
  const task = mkTask({ id: `${id}-task`, sessionId: id, status: "running",
    repoRoot: repositoryRoot, worktreePath: repositoryRoot,
    extraRepos: [{ repoRoot: canonical, worktreePath: checkout, baseSha: null,
      branch: "repair", provider: "git", worktreeLeaseId: null, prUrl: null, prState: null, mergedAt: null }] });
  h.registry.upsertTask(task);
  const secondary = h.store.insertBinding({ ...h.binding, id: `${id}-binding`,
    sessionId: id, sessionAgent: "claude", sessionName: id,
    repoRoot: canonical, sessionRepoRoot: canonical, sessionCwd: checkout, now: Date.now() });
  const stage = (clientItemId: string) => h.manager.stageAgentEvidence(id, {
    images: [], artifacts: [{ kind: "text", clientItemId, path: "proof.log",
      caption: "Secondary capture proof", repositoryScope: "repo-02" }],
    coverage: [{ clientCriterionId: "claim-0", criterion: "Rendered workflow state is inspectable",
      proofClass: "focused_execution", repositoryScope: "repo-02", links: [{ clientItemId, role: "execution" }] }],
  });
  writeFileSync(join(canonical, "proof.log"), "Canonical checkout must not supply the proof\n");
  writeFileSync(join(checkout, "proof.log"), "Original proof\n");
  await stage("original-secondary-proof");
  rmSync(join(checkout, "proof.log"));
  const result = await h.manager.submit(secondary.id, { requestId: `${id}-source` });
  assert.equal(result.ok, false);
  const run = h.store.activeRunForBinding(secondary.id)!;
  const parent = h.store.latestSubmission(run.id)!;
  const failure = h.store.evidencePreparationFailure(parent.id);
  assert.equal(failure?.itemClientId, "original-secondary-proof");
  await waitFor(() => h.store.listDeliveries(run.id).some(delivery =>
    delivery.kind === "evidence_capture_repair" && delivery.state === (uncertainDelivery ? "uncertain" : "delivered")),
  "secondary capture repair did not reach the injected delivery boundary");
  assert.equal(h.injected.length, 1);
  return { ...h, secondary, task, canonical, checkout, run, parent, stage };
}

test("secondary capture repair uses its issued worktree generation and freezes corrected proof through the manager", async (t) => {
  const id = "secondary-capture-repair";
  const h = await secondaryCaptureFailureHarness(t, id);
  h.registry.getSession(id)!.state = "idle";
  await h.manager.sweepResumptions(Date.now() + 60_000);
  assert.equal(h.store.listSubmissions(h.run.id).length, 1, "unchanged proof cannot spend a repair segment");
  assert.equal(h.injected.length, 1, "unchanged proof cannot send another repair packet");

  const corrected = "Corrected proof from the issued secondary worktree\n";
  writeFileSync(join(h.checkout, "proof.log"), corrected);
  const registered = await h.stage("corrected-secondary-proof");
  assert.ok(registered.generation > h.parent.stagedImageGeneration!);
  assert.equal(h.store.workflowEvidenceGeneration(h.binding.noteKey, h.checkout), registered.generation);
  assert.equal(h.store.workflowEvidenceGeneration(h.binding.noteKey, h.canonical), 0);
  await h.manager.sweepResumptions(Date.now() + 120_000);
  await waitFor(() => h.store.getRun(h.run.id)?.status === "completed", "secondary corrected proof did not reach review");
  const child = h.store.latestSubmission(h.run.id)!;
  assert.equal(child.round, h.parent.round);
  assert.equal(child.segment, h.parent.segment + 1);
  assert.equal(child.refinementReason, "evidence_capture_repair");
  assert.equal(child.stagedImageGeneration, registered.generation);
  assert.equal(child.triggerKey, `evidence-capture-repair:${h.parent.id}:${registered.generation}`);
  assert.deepEqual(h.store.listSubmissionTextArtifacts(child.id).map(artifact => artifact.content), [corrected]);
  assert.deepEqual(h.store.submissionFrozenEvidenceIdentities(child.id).map(item => item.clientItemId),
    ["corrected-secondary-proof"]);
  assert.equal(child.readiness?.status, "ready");
  assert.equal(h.store.listAttempts(child.id).filter(attempt => attempt.persona).length, 1);
  assert.deepEqual(h.store.getSubmission(h.parent.id), h.parent, "the failed capture remains immutable");
});

for (const changed of ["worktree", "repository", "released", "detached", "primary-cwd", "conversation", "uncertain"] as const) {
  test(`secondary capture repair refuses ${changed} ownership or delivery`, async (t) => {
    const id = `secondary-capture-${changed}`;
    const h = await secondaryCaptureFailureHarness(t, id, changed === "uncertain");
    writeFileSync(join(h.checkout, "proof.log"), "Corrected secondary proof\n");
    await h.stage("corrected-secondary-proof");
    const session = h.registry.getSession(id)!;
    session.state = "idle";
    if (changed === "primary-cwd") session.cwd = `${repositoryRoot}-moved`;
    else if (changed === "conversation") session.agentSessionId = "replacement-conversation";
    else if (changed === "worktree") {
      // Persisted assignment wins even while the Registry still has its old projection.
      openDb().prepare("UPDATE task_repos SET worktree_path = ? WHERE task_id = ?")
        .run(`${h.checkout}-reissued`, h.task.id);
    } else if (changed !== "uncertain") {
      const entry = h.task.extraRepos[0]!;
      h.registry.upsertTask({ ...h.task, extraRepos: changed === "detached" ? [] : [{ ...entry,
        ...(changed === "released" ? { worktreePath: null } : { repoRoot: `${h.canonical}-different` }),
      }] });
    }
    await h.manager.sweepResumptions(Date.now() + 60_000);
    assert.equal(h.store.listSubmissions(h.run.id).length, 1, "stale authority cannot reserve a new segment");
    assert.equal(h.store.listSubmissionTextArtifacts(h.parent.id).length, 0);
    assert.equal(h.injected.length, 1);
    if (changed === "uncertain") assert.equal(h.store.listDeliveries(h.run.id)[0]?.state, "uncertain");
  });
}

for (const staleLink of [false, true]) {
  test(`capture repair enforces readiness with ${staleLink ? "a stale" : "a replacement"} coverage link`, async (t) => {
    const id = `capture-repair-coverage-${staleLink}`;
    const originalClaim: WorkflowEvidenceCoverageClaim = {
      clientCriterionId: "claim-0",
      criterion: "Rendered workflow state is inspectable",
      proofClass: "rendered_artifact",
      repositoryScope: "all",
      links: [{ clientItemId: "original-handoff", role: "deliverable" }],
    };
    const h = await captureFailureHarness(t, id, {
      evidenceReadinessPolicy: "criterion_mapped_v1", coverage: [originalClaim],
    });
    const original = h.store.latestSubmission(h.run.id)!;
    const originalCoverage = h.store.listSubmissionCoverage(original.id);
    await waitFor(() => h.store.listDeliveries(h.run.id).some((delivery) =>
      delivery.kind === "evidence_capture_repair" && delivery.state === "delivered"), "capture repair was not delivered");
    assert.match(h.injected[0]!, /Update coverage links to the replacement ids/);
    await h.register("replacement-handoff", [{
      ...originalClaim, clientCriterionId: "replacement-claim",
      links: [{ clientItemId: staleLink ? "original-handoff" : "replacement-handoff", role: "deliverable" }],
    }]);
    h.registry.getSession(id)!.state = "idle";
    await h.manager.sweepResumptions(Date.now() + 60_000);
    await waitFor(() => h.store.getRun(h.run.id)?.status ===
      (staleLink ? "waiting_for_evidence_readiness" : "completed"), "capture repair did not reach enforced readiness");
    const child = h.store.latestSubmission(h.run.id)!;
    assert.equal(child.round, original.round);
    assert.equal(child.segment, original.segment + 1);
    assert.equal(child.refinementReason, "evidence_capture_repair");
    assert.equal(h.store.listSubmissionTextArtifacts(child.id).length, 1);
    assert.equal(h.store.listReservedWorkflowEvidence(child.id).some((item) => item.clientItemId === "original-handoff"), false);
    assert.deepEqual(h.store.getSubmission(original.id), original);
    assert.deepEqual(h.store.listSubmissionCoverage(original.id), originalCoverage);

    if (staleLink) {
      assert.equal(child.readiness?.status, "gaps");
      assert.deepEqual(child.readiness.gapCodes, ["missing_deliverable_or_rendered_output"]);
      assert.equal(h.store.listAttempts(child.id).length, 0, "a stale link cannot activate reviewers");
      assert.equal(h.store.listSubmissionCoverage(child.id).some((claim) => claim.clientCriterionId === "replacement-claim"), false);
      await waitFor(() => h.store.listDeliveries(h.run.id).some((delivery) => delivery.submissionId === child.id
        && delivery.kind === "evidence_readiness" && delivery.state === "delivered"), "coverage repair was not delivered");
      const criterionId = child.readiness.criteria[0]!.criterionId;
      // The unresolved claim stayed staged, so its links can be corrected under the same id.
      const staged = await h.manager.stageAgentEvidence(id, { images: [], coverage: [{
        ...originalClaim, clientCriterionId: "replacement-claim", criterionId,
        links: [{ clientItemId: "replacement-handoff", role: "deliverable" }],
      }] });
      assert.ok(staged.coverage?.some((claim) => claim.clientCriterionId === "replacement-claim"));
      h.registry.getSession(id)!.state = "idle";
      await h.manager.sweepResumptions(Date.now() + 120_000);
      await waitFor(() => h.store.getRun(h.run.id)?.status === "completed", "corrected coverage did not activate review");
      assert.deepEqual(h.store.getSubmission(child.id), child, "coverage repair must retain the gapped snapshot");
    }
    const reviewed = h.store.latestSubmission(h.run.id)!;
    assert.equal(reviewed.round, original.round);
    assert.equal(reviewed.segment, staleLink ? 2 : 1);
    assert.equal(reviewed.readiness?.status, "ready");
    assert.deepEqual(reviewed.readiness.gapCodes, []);
    assert.equal(reviewed.readiness.criteria[0]?.matchedClientCriterionId, "replacement-claim");
    assert.equal(h.store.listAttempts(reviewed.id).filter((attempt) => attempt.persona).length, 1);
    assert.deepEqual(h.store.listSubmissionCoverage(reviewed.id).find((claim) =>
      claim.clientCriterionId === "replacement-claim")?.links, [{ clientItemId: "replacement-handoff", role: "deliverable" }]);
  });
}

test("capture repair delivers once across restart, excludes stale reservations and activates review in the same round", async (t) => {
  const id = "capture-repair-complete";
  const h = await captureFailureHarness(t, id);
  await waitFor(() => h.store.listDeliveries(h.run.id).some((d) => d.state === "delivered"), "repair was not delivered");
  const original = h.store.latestSubmission(h.run.id)!;
  const oldReservations = h.store.listReservedWorkflowEvidence(original.id);
  assert.equal(h.store.listAttempts(original.id).length, 0);
  assert.equal(h.injected.length, 1);
  assert.match(h.injected[0]!, /original-handoff/);
  assert.match(h.injected[0]!, /NEW item id/);
  assert.match(h.injected[0]!, /same round/);
  h.registry.getSession(id)!.state = "idle";
  await h.manager.sweepResumptions(Date.now() + 60_000);
  assert.equal(h.store.listSubmissions(h.run.id).length, 1, "idle alone must not retry stale proof");
  await h.manager.stop(); h.manager.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.injected.length, 1, "restart must not resend confirmed delivery");
  await h.register("replacement-handoff");
  await h.manager.sweepResumptions(Date.now() + 120_000);
  await waitFor(() => h.store.getRun(h.run.id)?.status === "completed", "corrected proof did not reach reviewers");
  const child = h.store.latestSubmission(h.run.id)!;
  assert.equal(child.round, 1);
  assert.equal(child.segment, 1);
  assert.equal(child.refinementReason, "evidence_capture_repair");
  assert.deepEqual(h.store.getSubmission(original.id), original);
  assert.deepEqual(h.store.listReservedWorkflowEvidence(original.id), oldReservations);
  assert.equal(h.store.listSubmissionTextArtifacts(original.id).length, 0);
  assert.equal(h.store.listSubmissionTextArtifacts(child.id).length, 1);
  assert.equal(h.store.listSubmissionImages(original.id).length, 1);
  assert.equal(h.store.listSubmissionImages(child.id)[0]?.sha256, h.store.listSubmissionImages(original.id)[0]?.sha256);
  assert.deepEqual(h.store.listReservedWorkflowEvidence(child.id).map((item) => item.clientItemId).sort(), ["replacement-handoff", "retained-image"]);
  assert.equal(h.store.listSubmissions(h.run.id).length, 2);
});

test("capture repair holds a blocked session and resumes once its blocker is cleared", async (t) => {
  const id = "capture-repair-blocked";
  const h = await captureFailureHarness(t, id);
  await waitFor(() => h.store.listDeliveries(h.run.id).some((d) => d.state === "delivered"), "repair was not delivered");
  h.registry.getSession(id)!.state = "idle";
  await h.register("replacement-handoff");
  const reported = h.registry.reportBlocker(id, {
    kind: "service", reason: "Staging is down", waitingOn: "Infra on-call", resumeWhen: "Staging is back",
    referenceUrl: null, details: null,
  });
  assert.equal(reported.ok, true);
  await h.manager.sweepResumptions(Date.now() + 120_000);
  assert.equal(h.store.listSubmissions(h.run.id).length, 1, "a blocked session's corrected proof was resubmitted");

  h.registry.clearBlocker(id, "operator");
  await h.manager.sweepResumptions(Date.now() + 180_000);
  await waitFor(() => h.store.getRun(h.run.id)?.status === "completed", "clearing the blocker did not release recovery");
  const child = h.store.latestSubmission(h.run.id)!;
  assert.equal(child.refinementReason, "evidence_capture_repair");
  assert.equal(h.store.listSubmissions(h.run.id).length, 2);
});

test("capture repair holds a session with an outstanding request_input question until it is answered (async-input)", async (t) => {
  const id = "capture-repair-asked";
  const h = await captureFailureHarness(t, id);
  await waitFor(() => h.store.listDeliveries(h.run.id).some((d) => d.state === "delivered"), "repair was not delivered");
  h.registry.getSession(id)!.state = "idle";
  await h.register("replacement-handoff");
  const reviews = new ReviewManager(h.registry);
  // Message mode, snoozed: in neither count and not amber, so only the completion hold sees it.
  const question = reviews.create(id, "input", "Which linter?", "Which linter?", [
    { id: "q", question: "Which linter?", options: [{ id: "o0", label: "biome" }, { id: "o1", label: "eslint" }] },
  ], { snoozable: true, waitMode: "message" });
  reviews.snooze(question.id, 60 * 60_000);
  await h.manager.sweepResumptions(Date.now() + 120_000);
  assert.equal(h.store.listSubmissions(h.run.id).length, 1, "corrected proof was prepared around an outstanding question");

  reviews.resolve(question.id, "answer", "eslint", "human");
  await h.manager.sweepResumptions(Date.now() + 180_000);
  await waitFor(() => h.store.getRun(h.run.id)?.status === "completed", "answering the question did not release recovery");
  assert.equal(h.store.listSubmissions(h.run.id).length, 2);
});

for (const options of [{ resumptionPolicy: "manual" as const }, { deliveryMode: "preview" as const }]) {
  test(`capture repair respects ${JSON.stringify(options)}`, async (t) => {
    const id = `capture-boundary-${Object.values(options)[0]}`;
    const h = await captureFailureHarness(t, id, options);
    h.registry.getSession(id)!.state = "idle";
    await h.register("replacement");
    await h.manager.sweepResumptions(Date.now() + 120_000);
    assert.equal(h.injected.length, 0);
    assert.equal(h.store.listSubmissions(h.run.id).length, 1);
  });
}

test("capture repair is bounded and cancellation cannot revive it", async (t) => {
  const id = "capture-repair-exhaustion";
  const h = await captureFailureHarness(t, id);
  h.registry.getSession(id)!.state = "idle";
  for (let attempt = 1; attempt <= 3; attempt++) {
    await waitFor(() => h.store.listDeliveries(h.run.id).filter((d) => d.state === "delivered").length === attempt, "missing repair packet");
    await h.register(`still-changing-${attempt}`);
    writeFileSync(h.path, `The file moved again ${attempt}\n`);
    await h.manager.sweepResumptions(Date.now() + 120_000);
  }
  const failure = h.store.getRun(h.run.id)!;
  assert.match(JSON.stringify(failure.gateState), /"state":"exhausted"/);
  await h.register("finally-stable");
  await h.manager.stop(); h.manager.start();
  await h.manager.sweepResumptions(Date.now() + 240_000);
  assert.equal(h.store.listSubmissions(h.run.id).length, 4);
  assert.equal(h.injected.length, 3);
  assert.equal(h.store.listAttempts(h.store.latestSubmission(h.run.id)!.id).length, 0);
  h.store.cancelRun(h.run.id, "cancelled:test");
  await h.manager.sweepResumptions(Date.now() + 300_000);
  assert.equal(h.store.getRun(h.run.id)?.status, "cancelled");
});

async function assertPreparationSkipsPayload(t: TestContext, work: () => Promise<void>) {
  const db = openDb();
  const reads = t.mock.method(db, "prepare");
  try {
    await work();
    const submissionReads = reads.mock.calls.map(call => call.arguments[0])
      .filter(sql => /^\s*SELECT/i.test(sql) && /FROM workflow_submissions\b/i.test(sql));
    assert.doesNotMatch(submissionReads.join("\n"), /SELECT\s+(?:\w+\.)?\*|context_json|evidence_json/i);
  } finally {
    reads.mock.restore();
  }
}

for (const succeeds of [false, true]) test(`automatic mapping recovery ${succeeds ? "succeeds" : "exhausts"} with a durable delay and frozen evidence`, async (t) => {
  let calls = 0;
  const id = `automatic-mapping-${succeeds}`;
  const h = await harness(t, id, undefined, {
    compactContext: async (raw) => compactWorkflowContext(raw, {
      deferReconciliation: true, execute: async () => ({ kind: "ok", value: {
        constraints: [], acceptanceCriteria: ["Rendered workflow state is inspectable"],
        canonicalCriteria: [{ text: "Rendered workflow state is inspectable", material: true, suggestedProofClass: null }],
      } }),
    }),
    reconcileContext: async () => {
      calls++;
      return succeeds && calls > 2
        ? { kind: "ok", value: { criterionMappings: [{ canonicalCriterionOrdinal: 1, matchedClientCriterionIds: ["repair-claim"] }] } }
        : { kind: "failed", cause: "transport", reason: "mapping unavailable" };
    },
  });
  await stageRecoveryProof(h, id, "The user can inspect the rendered result");
  const created = await h.manager.submit(h.binding.id, { requestId: "source" });
  assert.equal(created.ok, true); if (!created.ok) return;
  const { run, submission } = created.value;
  const original = h.store.getSubmission(submission.id);
  h.registry.getSession(id)!.state = "idle";
  const { workflowPreparationRecovery } = await import("../src/shared/workflow-lifecycle.ts");
  const recovery = () => { const current = h.store.getRun(run.id)!; return workflowPreparationRecovery({ status: current.status, phase: current.currentPhase, gateState: current.gateState }); };
  const first = recovery()!;
  assert.equal(first.attempts, 0);
  assert.equal(calls, 2);
  await assertPreparationSkipsPayload(t, async () => {
    const now = first.retryAt! - 1;
    assert.equal(h.store.reserveEvidenceRecovery({ id: "early-child", runId: run.id, parentId: submission.id,
      requestId: "early", reason: "automatic_mapping_recovery", automatic: true, now }), null);
    await h.manager.sweepResumptions(now);
  });
  assert.equal(calls, 2);
  await h.manager.stop(); h.manager.start();
  assert.deepEqual(recovery(), first, "restart cannot reset the delay or allowance");
  if (succeeds) {
    // A newer malformed gate is visited before the healthy recovery on this sweep.
    const db = openDb();
    const malformed = run.id + "-malformed";
    db.prepare(`INSERT INTO workflow_runs(id,binding_id,workflow_version_id,status,current_phase,max_repair_rounds,
      trigger_source,trigger_key,started_at,updated_at,gate_state_json)
      SELECT ?,binding_id,workflow_version_id,'blocked','evidence_reconciliation_error',max_repair_rounds,
        trigger_source,?,started_at,updated_at+1,'{' FROM workflow_runs WHERE id=?`).run(malformed, malformed, run.id);
    t.after(() => db.prepare("DELETE FROM workflow_runs WHERE id=?").run(malformed));
  }
  await h.manager.sweepResumptions(first.retryAt! + 60_000);
  if (succeeds) {
    await waitFor(() => h.store.getRun(run.id)?.status === "completed", "mapping recovery did not activate reviewers");
    assert.equal(calls, 3);
  } else {
    const second = recovery()!;
    assert.equal(second.attempts, 1);
    await h.manager.sweepResumptions(second.retryAt! - 1);
    assert.equal(calls, 4);
    await h.manager.sweepResumptions(second.retryAt! + 60_000);
    assert.equal(calls, 6);
    assert.equal(recovery()?.state, "exhausted");
    await h.manager.sweepResumptions(Date.now() + 600_000);
    assert.equal(calls, 6);
  }
  assert.equal(h.injected.length, 0, "system mapping failure must not ask the agent to edit proof");
  assert.deepEqual(h.store.getSubmission(submission.id), original);
  assert.equal(h.store.latestSubmission(run.id)?.round, 1);
  assert.deepEqual(h.store.listSubmissionTextArtifacts(h.store.latestSubmission(run.id)!.id).map((v) => v.sha256),
    h.store.listSubmissionTextArtifacts(submission.id).map((v) => v.sha256));
});

test("uncertain capture repair cannot recapture until the operator confirms delivery", async (t) => {
  const id = "capture-uncertain";
  const h = await captureFailureHarness(t, id, { uncertainDelivery: true });
  await waitFor(() => h.store.listDeliveries(h.run.id).some((d) => d.state === "uncertain"), "delivery was not uncertain");
  h.registry.getSession(id)!.state = "idle";
  await h.register("replacement");
  await h.manager.sweepResumptions(Date.now() + 120_000);
  assert.equal(h.store.listSubmissions(h.run.id).length, 1);
  const delivery = h.store.listDeliveries(h.run.id)[0]!;
  const confirmed = h.store.resolveUncertainDelivery(delivery.id, "mark_delivered", "operator-resolution");
  assert.ok(confirmed);
  assert.equal(confirmed.rearmed, null);
  assert.equal(h.store.getRun(h.run.id)?.currentPhase, "image_evidence_capture");
  assert.match(JSON.stringify(h.store.getRun(h.run.id)?.gateState), /original-handoff/);
  await h.manager.sweepResumptions(Date.now() + 180_000);
  await waitFor(() => h.store.getRun(h.run.id)?.status === "completed", "confirmed repair did not continue");
  assert.equal(h.injected.length, 1);
});

test("unchanged, busy and stalled capture repairs keep multi-MB submissions unopened", async (t) => {
  const id = "capture-no-progress";
  const h = await captureFailureHarness(t, id);
  await waitFor(() => h.store.listDeliveries(h.run.id).some((d) => d.state === "delivered"), "no delivery");
  openDb().prepare(`UPDATE workflow_submissions SET context_json=context_json || printf('%1200000s',''),
    evidence_json=evidence_json || printf('%1200000s','')
    WHERE run_id=?`).run(h.run.id);
  const session = h.registry.getSession(id)!;
  const idleAt = Date.now() + 60_000;
  session.state = "working";
  await assertPreparationSkipsPayload(t, () => h.manager.sweepResumptions(idleAt - 1));
  session.state = "idle";
  await assertPreparationSkipsPayload(t, () => h.manager.sweepResumptions(idleAt));
  await h.manager.stop(); h.manager.start();
  await h.manager.sweepResumptions(idleAt + 15 * 60_000 - 1);
  assert.match(JSON.stringify(h.store.getRun(h.run.id)?.gateState), /"state":"pending"/);
  await h.manager.sweepResumptions(idleAt + 15 * 60_000);
  assert.match(JSON.stringify(h.store.getRun(h.run.id)?.gateState), /"state":"stalled"/);
  await assertPreparationSkipsPayload(t, async () => {
    await h.manager.sweepResumptions(idleAt + 16 * 60_000);
    await h.manager.sweepResumptions(idleAt + 17 * 60_000);
  });
  assert.equal(h.store.listSubmissions(h.run.id).length, 1);
  assert.equal(h.injected.length, 1);
});

for (const heldBy of ["working", "permission"] as const) {
  test(`capture repair idle allowance excludes time ${heldBy === "working" ? "working" : "awaiting permission"}`, async (t) => {
    const id = `capture-idle-${heldBy}`;
    const h = await captureFailureHarness(t, id);
    await waitFor(() => h.store.listDeliveries(h.run.id).some((d) => d.state === "delivered"), "no delivery");
    const session = h.registry.getSession(id)!;
    const hold = () => {
      session.state = heldBy === "working" ? "working" : "idle";
      session.pendingReviews = heldBy === "permission" ? 1 : 0;
    };
    const settle = () => { session.state = "idle"; session.pendingReviews = 0; };
    const started = Date.now() + 60_000;
    hold();
    await h.manager.sweepResumptions(started);
    await h.manager.sweepResumptions(started + 20 * 60_000);
    settle();
    await h.manager.sweepResumptions(started + 21 * 60_000);
    assert.match(JSON.stringify(h.store.getRun(h.run.id)?.gateState), /"state":"pending"/,
      "the first eligible sweep must not count working or permission time");
    await h.manager.sweepResumptions(started + 30 * 60_000);
    hold();
    await h.manager.sweepResumptions(started + 31 * 60_000);
    await h.manager.stop(); h.manager.start();
    await h.manager.sweepResumptions(started + 50 * 60_000);
    settle();
    await h.manager.sweepResumptions(started + 51 * 60_000);
    await h.manager.sweepResumptions(started + 66 * 60_000 - 1);
    assert.match(JSON.stringify(h.store.getRun(h.run.id)?.gateState), /"state":"pending"/,
      "a busy or permission interval must reset the idle allowance, including across restart");
    await h.manager.sweepResumptions(started + 66 * 60_000);
    assert.match(JSON.stringify(h.store.getRun(h.run.id)?.gateState), /"state":"stalled"/);
    assert.equal(h.store.listSubmissions(h.run.id).length, 1);
    assert.equal(h.injected.length, 1);
  });
}

test("capture repair observes intervening activity even when the session settles between sweeps", async (t) => {
  const id = "capture-idle-intervening-activity";
  const h = await captureFailureHarness(t, id);
  await waitFor(() => h.store.listDeliveries(h.run.id).some((d) => d.state === "delivered"), "no delivery");
  const session = h.registry.getSession(id)!;
  const idleAt = Date.now() + 60_000;
  session.state = "idle";
  await h.manager.sweepResumptions(idleAt);
  session.lastActivity = idleAt + 10 * 60_000;
  await h.manager.sweepResumptions(idleAt + 20 * 60_000);
  assert.match(JSON.stringify(h.store.getRun(h.run.id)?.gateState), /"state":"pending"/);
  await h.manager.sweepResumptions(idleAt + 35 * 60_000);
  assert.match(JSON.stringify(h.store.getRun(h.run.id)?.gateState), /"state":"stalled"/);
});

for (const replace of [false, true]) test(`unrelated evidence preserves capture repair ${replace ? "until relevant proof arrives" : "until the idle deadline"}`, async (t) => {
  const id = `capture-unrelated-evidence-${replace}`;
  const h = await captureFailureHarness(t, id);
  await waitFor(() => h.store.listDeliveries(h.run.id).some((d) => d.state === "delivered"), "no delivery");
  const parent = h.store.latestSubmission(h.run.id)!;
  const idleAt = Date.now() + 60_000;
  h.registry.getSession(id)!.state = "idle";
  await h.manager.sweepResumptions(idleAt);
  const unrelatedPath = join(h.path, "..", "unrelated.md");
  writeFileSync(unrelatedPath, "Unrelated artifact\n");
  for (let i = 1; i <= 3; i++) {
    await h.manager.stageAgentEvidence(id, {
      images: [], commandOutputs: i === 1 ? [{ kind: "command", clientItemId: "unrelated-command",
        command: `check unrelated ${i}`, output: "passed", exitCode: 0,
        caption: "Unrelated verification", repositoryScope: "all" }] : [],
      artifacts: i === 2 ? [{ kind: "text", clientItemId: "unrelated-file", path: relative(repositoryRoot, unrelatedPath),
        caption: "Unrelated file", repositoryScope: "all" }] : [],
      coverage: i === 3 ? [{ clientCriterionId: "unrelated-claim", criterion: "Unrelated behavior",
        proofClass: "focused_execution", repositoryScope: "all",
        links: [{ clientItemId: "unrelated-command", role: "execution" }] }] : [],
    });
    assert.ok(h.store.workflowEvidenceGeneration(h.binding.noteKey, repositoryRoot) > parent.stagedImageGeneration!);
    await h.manager.sweepResumptions(idleAt + i * 60_000);
    assert.equal(h.store.listSubmissions(h.run.id).length, 1, "unrelated proof cannot spend a repair attempt");
  }
  if (replace) {
    await h.register("replacement-after-unrelated");
    await h.manager.sweepResumptions(idleAt + 4 * 60_000);
    await waitFor(() => h.store.getRun(h.run.id)?.status === "completed", "relevant replacement did not reach review");
    assert.equal(h.store.listSubmissions(h.run.id).length, 2);
    assert.equal(h.store.latestSubmission(h.run.id)?.segment, 1);
  } else {
    await h.manager.sweepResumptions(idleAt + 15 * 60_000);
    assert.match(JSON.stringify(h.store.getRun(h.run.id)?.gateState), /"state":"stalled"/);
  }
  assert.equal(h.injected.length, 1);
});

test("restart resumes an atomically reserved capture child without spending a second segment", async (t) => {
  const id = "capture-reserved-restart";
  const h = await captureFailureHarness(t, id);
  await waitFor(() => h.store.listDeliveries(h.run.id).some((d) => d.state === "delivered"), "no delivery");
  await h.register("replacement");
  const parent = h.store.latestSubmission(h.run.id)!;
  const child = h.store.reserveEvidenceCaptureRepair({ id: "reserved-capture-child", runId: h.run.id, parentId: parent.id, now: Date.now() });
  assert.ok(child);
  await h.manager.stop(); h.manager.start();
  await h.manager.sweepResumptions(Date.now() + 60_000);
  await waitFor(() => h.store.getRun(h.run.id)?.status === "completed", "orphaned child did not resume");
  assert.equal(h.store.latestSubmission(h.run.id)?.id, child.id);
  assert.equal(h.store.listSubmissions(h.run.id).length, 2);
  assert.equal(h.injected.length, 1);
});

test("restaging the already-correct registration repairs capture without changing its bytes or generation", async (t) => {
  const id = "capture-restage-identical";
  const h = await captureFailureHarness(t, id);
  await waitFor(() => h.store.listDeliveries(h.run.id).some((d) => d.state === "delivered"), "no delivery");
  const parent = h.store.latestSubmission(h.run.id)!;
  await h.register("corrected-handoff");
  assert.equal(h.store.workflowEvidenceGeneration(h.binding.noteKey, repositoryRoot), parent.stagedImageGeneration);
  h.registry.getSession(id)!.state = "idle";
  await h.manager.sweepResumptions(Date.now() + 60_000);
  await waitFor(() => h.store.getRun(h.run.id)?.status === "completed", "restaging unchanged correct proof was missed");
  const child = h.store.latestSubmission(h.run.id)!;
  assert.equal(child.round, parent.round);
  assert.equal(h.store.listSubmissionTextArtifacts(child.id).length, 1);
  assert.equal(h.store.listReservedWorkflowEvidence(child.id).some((v) => v.clientItemId === "original-handoff"), false);
});

test("registration rejects unknown ids atomically and freezes an authoritative repair id", async (t) => {
  const id = "authoritative-registration";
  const h = await harness(t, id);
  await h.manager.stageAgentEvidence(id, { images: [], commandOutputs: [{ kind: "command", clientItemId: "execution",
    command: "verify behavior", exitCode: 0, output: "passed", caption: "Focused check", repositoryScope: "all" }],
    coverage: [{ clientCriterionId: "claim-0", criterion: "Rendered workflow state is inspectable",
      proofClass: "visual", repositoryScope: "all", links: [{ clientItemId: "execution", role: "execution" }] }] });
  const submitted = await h.manager.submit(h.binding.id, { requestId: "source" });
  assert.equal(submitted.ok, true); if (!submitted.ok) return;
  const source = h.store.getSubmission(submitted.value.submission.id)!;
  const canonical = source.readiness!.criteria[0]!.criterionId;
  const claim = { clientCriterionId: "pinned-repair", criterion: "Different words with an explicit binding",
    proofClass: "focused_execution" as const, repositoryScope: "all" as const,
    links: [{ clientItemId: "execution", role: "execution" as const }] };
  const before = h.store.listWorkflowEvidence(h.binding.noteKey);
  await assert.rejects(h.manager.stageAgentEvidence(id, { images: [], coverage: [{ ...claim, criterionId: "withdrawn-superseded-by-v2" }] }),
    (error: unknown) => error instanceof WorkflowImageEvidenceError && error.code === "unknown_criterion_id");
  assert.deepEqual(h.store.listWorkflowEvidence(h.binding.noteKey), before);
  await h.manager.stageAgentEvidence(id, { images: [], coverage: [{ ...claim, criterionId: canonical, supersedes: ["claim-0"] }] });
  const retried = await h.manager.retryEvidenceReadiness(submitted.value.run.id, source.id, "pinned-repair");
  assert.equal(retried.ok, true); if (!retried.ok) return;
  const frozen = h.store.listSubmissionCoverage(retried.value.submission.id);
  assert.deepEqual(frozen.map(c => c.clientCriterionId), ["pinned-repair"]);
  assert.equal(frozen[0]!.criterionId, canonical);
  assert.equal(h.store.getSubmission(retried.value.submission.id)!.readiness?.status, "ready");
});

for (const withdraw of [false, true]) test(`an existing ambiguous_mapping snapshot recovers ${withdraw ? "after withdrawing a duplicate" : "with its frozen valid evidence"}`, async (t) => {
  const id = `legacy-ambiguity-recheck-${withdraw}`;
  const h = await harness(t, id);
  await stageRecoveryProof(h, id, "Rendered workflow state is inspectable");
  await h.manager.stageAgentEvidence(id, { images: [], coverage: [{
    clientCriterionId: "repair-claim-v2", criterion: "Rendered workflow state is inspectable",
    proofClass: "focused_execution", repositoryScope: "all", links: [{ clientItemId: "repair-proof", role: "execution" }],
  }] });
  const submitted = await h.manager.submit(h.binding.id, { requestId: "legacy-source" });
  assert.equal(submitted.ok, true); if (!submitted.ok) return;
  const { run, submission } = submitted.value;
  await waitFor(() => h.store.getRun(run.id)?.status === "completed", "fixture review did not complete");
  const source = h.store.getSubmission(submission.id)!;
  const legacy = { ...source.readiness!, status: "gaps", warningCodes: [], gapCodes: ["ambiguous_mapping"],
    criteria: source.readiness!.criteria.map(row => ({ ...row, matchedClientCriterionId: null, links: [],
      gaps: ["ambiguous_mapping"], warnings: [] })) };
  // Reproduce an immutable packet written by the old evaluator, without spending model tokens.
  openDb().prepare("UPDATE workflow_submissions SET readiness_json = ?, status = 'waiting_for_evidence_readiness' WHERE id = ?")
    .run(JSON.stringify(legacy), source.id);
  openDb().prepare("UPDATE workflow_runs SET status = 'waiting_for_evidence_readiness', current_phase = 'evidence_readiness', completed_at = NULL WHERE id = ?")
    .run(run.id);
  const parent = h.store.getSubmission(source.id)!;
  const originalProof = h.store.listSubmissionTextArtifacts(source.id);
  if (withdraw) {
    await h.manager.stageAgentEvidence(id, { images: [], withdrawClientCriterionIds: ["repair-claim-v2"],
      commandOutputs: [{ kind: "command", clientItemId: "later-proof", command: "check later work", exitCode: 0,
        output: "passed", caption: "Evidence staged after the reviewed snapshot", repositoryScope: "all" }] });
  }
  const generation = h.store.workflowEvidenceGeneration(h.binding.noteKey, repositoryRoot);
  const recovered = await h.manager.recoverEvidence(run.id, source.id, "recheck");
  assert.equal(recovered.ok, true, JSON.stringify(recovered)); if (!recovered.ok) return;
  const current = h.store.getSubmission(recovered.value.submission.id)!;
  assert.deepEqual(h.store.listSubmissionCoverage(current.id).map(claim => claim.clientCriterionId).sort(),
    withdraw ? ["repair-claim"] : ["repair-claim", "repair-claim-v2"]);
  assert.deepEqual(WorkflowContextSnapshotSchema.parse(current.context).coverageSelection?.criteria[0]?.matchedClientCriterionIds,
    withdraw ? ["repair-claim"] : ["repair-claim", "repair-claim-v2"]);
  assert.equal(current.stagedImageGeneration, generation, "recovery observes withdrawals already committed when it is reserved");
  assert.equal(current.readiness?.status, "ready");
  assert.deepEqual(current.readiness?.warningCodes, withdraw ? ["model_proof_class_disagreement"] : ["ambiguous_mapping", "model_proof_class_disagreement"]);
  assert.equal(current.readiness?.criteria[0]?.links.length, 1);
  assert.deepEqual(h.store.listSubmissionTextArtifacts(current.id).map(item => [item.sha256, item.content]),
    originalProof.map(item => [item.sha256, item.content]), "recovery retains the parent's frozen proof without capturing later staged evidence");
  assert.deepEqual(h.store.getSubmission(source.id), parent, "recovery never rewrites the old packet");
  if (withdraw) assert.deepEqual(h.store.listWorkflowEvidence(h.binding.noteKey).artifacts.map(item => item.clientItemId), ["later-proof"]);
});

for (const publicationAction of [true, false]) {
  test(`PR criterion ${publicationAction ? "defers to the pinned action" : "still blocks without a publication action"}`, async (t) => {
    const id = `publication-readiness-${publicationAction}`;
    const h = await harness(t, id, undefined, {
      publicationAction,
      compactContext: (raw) => compactWorkflowContext(raw, {
        deferReconciliation: true,
        execute: async () => ({ kind: "ok", value: {
          constraints: [], acceptanceCriteria: ["Implementation verified", "Pull request opened documenting implementation, verification, and deviations"],
          canonicalCriteria: [
            { text: "Implementation verified", material: true, suggestedProofClass: "focused_execution" },
            { text: "Pull request opened documenting implementation, verification, and deviations", material: true,
              suggestedProofClass: "state_confirmation", fulfilledByAction: "pull_request" },
          ],
        } }),
      }),
      reconcileContext: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
    });
    await h.manager.stageAgentEvidence(id, {
      images: [], commandOutputs: [{ kind: "command", clientItemId: "tests", command: "node --test focused.test.ts",
        exitCode: 0, output: "ok 1 - implementation verified", caption: "Focused verification", repositoryScope: "all" }],
      coverage: [{ clientCriterionId: "implementation", criterion: "Implementation verified", proofClass: "focused_execution",
        repositoryScope: "all", links: [{ clientItemId: "tests", role: "execution" }] }],
    });
    const result = await h.manager.submit(h.binding.id, { requestId: id });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const submission = h.store.getSubmission(result.value.submission.id)!;
    assert.equal(submission.readiness?.status, publicationAction ? "ready" : "gaps");
    const row = submission.readiness?.criteria[1];
    assert.equal(row?.material, true);
    assert.equal(row?.deferredToAction, publicationAction ? "pull_request" : undefined);
    assert.deepEqual(row?.gaps, publicationAction ? [] : ["missing_coverage"]);
    if (publicationAction) {
      await waitFor(() => h.store.listAttempts(submission.id).some((attempt) => attempt.reviewInput !== undefined), "Reviewer should start without override");
      const review = h.store.listAttempts(submission.id).find((attempt) => attempt.reviewInput)?.reviewInput;
      assert.equal(review?.criteria[1]?.deferredToAction, "pull_request");
      assert.deepEqual(h.store.listReadinessOverrides(result.value.run.id), []);
    } else {
      assert.equal(h.store.listAttempts(submission.id).length, 0);
    }
  });
}

for (const priorOverride of [false, true]) test(`existing eight-criterion run recovers publication timing without repeated overrides (prior override: ${priorOverride})`, async (t) => {
  const id = `legacy-publication-${priorOverride}`;
  const texts = [...Array.from({ length: 7 }, (_, i) => `Implementation requirement ${i + 1} verified`),
    "Pull request opened documenting implementation, verification, and deviations"];
  let classify = false; let classifications = 0; let compactions = 0;
  let legacyCriteria: import("../src/shared/workflow.ts").WorkflowRunCriteria;
  const h = await harness(t, id, undefined, {
    publicationAction: true, deliveryMode: "preview",
    runner: { ...passingRunner, async run() { return JSON.stringify({ verdict: "fail", summary: "Repair an implementation detail",
      requestedChanges: [{ title: "Repair implementation", rationale: "A substantive repair is needed", basis: "substantive",
        evidence: [{ kind: "goal", quote: texts[0] }] }], confidence: 1 }); } },
    compactContext: async (raw) => {
      compactions++;
      const context = await compactWorkflowContext(raw, { deferReconciliation: true, execute: async () => ({ kind: "ok", value: {
        constraints: [], acceptanceCriteria: texts,
        canonicalCriteria: texts.map((text) => ({ text, material: true, suggestedProofClass: null })),
      } }) });
      // A real pre-upgrade payload has no timing field, even for ordinary requirements.
      context.canonicalCriteria = context.canonicalCriteria?.map(({ fulfilledByAction: _timing, ...criterion }) => criterion);
      return context;
    },
    classifyCriterionFulfillment: async (prompt) => {
      classifications++;
      if (!classify) return { kind: "failed", cause: "transport", reason: "Classifier unavailable" };
      assert.match(prompt, /Do not recompact or rewrite/);
      for (const criterion of legacyCriteria!.canonicalCriteria) assert.ok(prompt.includes(criterion.id));
      return { kind: "ok", value: { classifications: legacyCriteria!.canonicalCriteria.map((criterion, i) => ({
        criterionId: criterion.id, fulfilledByAction: i === 7 ? "pull_request" : null,
      })) } };
    },
    reconcileContext: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
  });
  await h.manager.stageAgentEvidence(id, { images: [], commandOutputs: [{ kind: "command", clientItemId: "tests",
    command: "node --test implementation.test.ts", exitCode: 0, output: "7 requirements verified", caption: "Implementation proof", repositoryScope: "all" }],
    coverage: texts.slice(0, 7).map((criterion, i) => ({ clientCriterionId: `implementation-${i}`, criterion,
      proofClass: "focused_execution", repositoryScope: "all", links: [{ clientItemId: "tests", role: "execution" }] })),
  });
  const created = await h.manager.submit(h.binding.id, { requestId: "source" });
  assert.equal(created.ok, true); if (!created.ok) return;
  const { run, submission } = created.value;
  legacyCriteria = h.store.getRun(run.id)!.criteria!;
  assert.equal(legacyCriteria.canonicalCriteria.length, 8);
  assert.ok(legacyCriteria.canonicalCriteria.every((criterion) => criterion.fulfilledByAction === undefined));
  assert.deepEqual(h.store.getSubmission(submission.id)?.readiness?.gapCodes, ["missing_coverage"]);
  if (priorOverride) {
    assert.equal(h.manager.overrideEvidenceReadiness(run.id, submission.id, "prior-override", "Defer only the PR URL to the Pull Request action", true).ok, true);
    await waitFor(() => h.store.getRun(run.id)?.status === "waiting_for_session", "review should request a substantive repair");
  }
  const historical = h.store.getSubmission(submission.id)!;
  const overrides = h.store.listReadinessOverrides(run.id);
  const detail = h.manager.run(run.id);
  assert.equal(detail.kind, "found");
  if (detail.kind === "found") assert.equal(detail.detail.evidenceRecovery?.kind, "publication");
  classify = true;
  const [recovery, replay] = await Promise.all([
    h.manager.recoverEvidence(run.id, submission.id, "classify-publication"),
    h.manager.recoverEvidence(run.id, submission.id, "classify-publication"),
  ]);
  assert.equal(recovery.ok, true); assert.equal(replay.ok, true); if (!recovery.ok || !replay.ok) return;
  assert.equal(recovery.value.submission.id, replay.value.submission.id);
  await waitFor(() => h.store.getRun(run.id)?.status === "waiting_for_session", "recovered review should run");
  const child = h.store.getSubmission(recovery.value.submission.id)!;
  assert.equal(child.readiness?.status, "ready");
  assert.equal(child.readiness?.criteria[7]?.deferredToAction, "pull_request");
  assert.deepEqual(h.store.getSubmission(submission.id), historical);
  assert.deepEqual(h.store.listReadinessOverrides(run.id), overrides);
  const reopened = new WorkflowStore(openDb());
  const upgraded = reopened.getRun(run.id)!.criteria!;
  assert.deepEqual(upgraded.canonicalCriteria.map(({ fulfilledByAction: _timing, ...criterion }) => criterion), legacyCriteria.canonicalCriteria);
  assert.deepEqual(upgraded.canonicalCriteria.map((criterion) => criterion.fulfilledByAction), [null, null, null, null, null, null, null, "pull_request"]);
  for (const round of [2, 3]) {
    const next = await h.manager.resubmit(run.id, { requestId: `repair-${round}`, resubmitUnchanged: true });
    assert.equal(next.ok, true); if (!next.ok) return;
    await waitFor(() => h.store.getRun(run.id)?.status === "waiting_for_session", "later review should run");
    assert.equal(next.value.submission.round, round);
    assert.equal(h.store.getSubmission(next.value.submission.id)?.readiness?.status, "ready");
  }
  assert.equal(compactions, 1, "the frozen rubric is never recompacted");
  assert.equal(classifications, 2, "one failed call, one durable success, then reuse across rounds");
  assert.deepEqual(h.store.listReadinessOverrides(run.id), overrides);
  assert.equal(h.store.listEvents(run.id).filter((event) => event.kind === "criterion_fulfillment_classified").length, 1);
  // A racing/replayed classifier cannot reverse the first persisted answer.
  const raced = reopened.freezeRunCriterionFulfillment({ runId: run.id, source: legacyCriteria,
    classifications: legacyCriteria.canonicalCriteria.map((criterion) => ({ criterionId: criterion.id, fulfilledByAction: null })),
    submissionId: child.id, now: Date.now() });
  assert.deepEqual(raced, upgraded);
  assert.throws(() => reopened.freezeRunCriterionFulfillment({ runId: run.id,
    source: { ...legacyCriteria, acceptanceCriteria: ["foreign intent"] }, classifications: [], submissionId: child.id, now: Date.now() }), /does not match/);
});

test("draft PR evidence reaches review before publication and survives a Persona repair round", async (t) => {
  const id = "draft-pr-before-publication";
  const head = { sha: "abc" };
  let compactions = 0;
  let reviews = 0;
  const criterion = "Draft PR title and deviation notes meet the requested content requirements";
  const h = await harness(t, id, undefined, {
    head,
    humanDecisions: () => [{ decision: "Open a PR titled fix: preserve drafts, include deviation notes and return the PR URL",
      rationale: null, source: { kind: "review", id: "pr-requirements" } }],
    compactContext: async (raw) => compactWorkflowContext(raw, {
      deferReconciliation: true,
      execute: async (prompt) => {
        compactions++;
        assert.match(prompt, /Draft PR title and body content/);
        assert.match(prompt, /Preserve publication-only outcomes as canonical criteria/);
        assert.match(prompt, /Record publication details in constraints/);
        assert.doesNotMatch(prompt, /Do not make a published PR URL.*canonicalCriteria/);
        assert.match(prompt, /Do not defer implementation, tests/);
        assert.match(prompt, /Requests to inspect an existing PR still require the requested inspection evidence/);
        assert.match(prompt, /fix: preserve drafts/);
        // Tool-less model fixture: pin the extraction contract, then exercise the real
        // readiness, freezing, feedback and round transitions without model tokens.
        return { kind: "ok", value: {
          constraints: ["At the Pull Request action, verify the published title, deviation notes and URL"],
          acceptanceCriteria: [criterion],
          canonicalCriteria: [{ text: criterion, material: true, suggestedProofClass: "focused_execution" }],
        } };
      },
    }),
    runner: { ...passingRunner, async run(prompt) {
      reviews++;
      assert.match(prompt, /Review draft PR title and body content/);
      assert.match(prompt, /Do not demand a published PR URL/);
      if (reviews === 1) return JSON.stringify({ verdict: "fail", summary: "Draft omits a deviation",
        requestedChanges: [{ basis: "substantive", title: "Describe the deviation in the draft",
          rationale: "Content review still applies before publication.",
          evidence: [{ kind: "goal", quote: "include deviation notes" }] }], confidence: 1 });
      return JSON.stringify({ verdict: "pass", summary: "Draft content is complete",
        approvalDetails: { reason: "The draft now describes the deviation.", evidence: [] }, confidence: 1 });
    } },
  });
  const stage = (clientItemId: string, output: string) => h.manager.stageAgentEvidence(id, {
    images: [], commandOutputs: [{ kind: "command", clientItemId, command: "check draft-pr.md",
      exitCode: 0, output, caption: "Draft content validation, no published PR", repositoryScope: "all" }],
    coverage: [{ clientCriterionId: "draft-content", criterion, proofClass: "focused_execution",
      repositoryScope: "all", links: [{ clientItemId, role: "execution" }] }],
  });
  await stage("draft-check-1", "Title: fix: preserve drafts; deviation notes checked");
  const submitted = await h.manager.submit(h.binding.id, { requestId: "draft-first" });
  assert.equal(submitted.ok, true); if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(() => h.store.listDeliveries(runId).some(d => d.kind === "persona_feedback" && d.state === "delivered"),
    "draft content must reach Persona review without a PR URL");
  const first = h.store.latestSubmission(runId)!;
  assert.equal(first.readiness?.status, "ready");
  await stage("draft-check-2", "Title: fix: preserve drafts; deviation notes now describe the repaired behavior");
  head.sha = "repaired-head";
  h.registry.getSession(id)!.state = "idle";
  await h.manager.sweepResumptions(Date.now() + 60_000);
  await waitFor(() => h.store.getRun(runId)?.status === "completed", "repaired draft did not reach review");
  const next = h.store.latestSubmission(runId)!;
  assert.equal(next.round, 2);
  assert.equal(next.readiness?.status, "ready");
  assert.equal(compactions, 1);
  assert.equal(reviews, 2);
  assert.deepEqual(WorkflowContextSnapshotSchema.parse(next.context).canonicalCriteria,
    WorkflowContextSnapshotSchema.parse(first.context).canonicalCriteria);
  assert.equal(h.store.listReadinessOverrides(runId).length, 0);
  assert.equal(h.injected.some(packet => packet.includes("# Evidence preflight needs repair")), false);
});
