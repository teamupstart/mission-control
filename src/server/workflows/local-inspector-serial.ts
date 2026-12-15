import type { InspectorSeverity } from "@shared/types.ts";
import { INSPECTOR_UNIT_CONFIRMATIONS, type InspectorUnit, type LocalInspectorFinding } from "@shared/inspector-review.ts";
import { INSPECTOR_UNIT_CAPABILITY, isRepositoryReviewProvider, type InspectorOldRanges } from "@shared/repository-access.ts";
import type { WorkflowCommandArtifactService } from "./command-artifacts.ts";
import type { liveInspectorExecution } from "../inspector/config.ts";
import { buildInspectorUnitPrompt } from "../inspector/prompt.ts";
import { fingerprint } from "../inspector/marker.ts";
import { planLocalReview } from "../inspector/verdict.ts";
import type { ReviewScheduler } from "../llm/review-scheduler.ts";
import { ProviderFailure } from "../llm/provider-failure.ts";
import { run } from "../util/exec.ts";
import { FULL_SHA } from "./commit-id.ts";
import { credentialRefusalRepair, ReviewCredentialMemory } from "./persona-workload/credentials.ts";
import type { RepositoryReview } from "./repository-review.ts";
import type { ReviewComparison } from "./review-comparison.ts";
import type { WorkflowStore } from "./store.ts";
import { planLocalInspector } from "./local-inspector-plan.ts";
import { InventoryGap, type Entry } from "./local-inspector-inventory.ts";
import { openInspectorLedger, digest, ReviewGap, type Role } from "./local-inspector-ledger.ts";
import { contentItem, type Assignment, type ReviewCapacity } from "./local-inspector-assignment.ts";
import { safeText, verifyInspectorUnit } from "./local-inspector-evidence.ts";
import { sha256 } from "./repository-artifact/format.ts";

export interface SerialReviewInput {
  goal: string;
  previous: readonly LocalInspectorFinding[];
  comparison: ReviewComparison;
  publicationTree: string;
  timeoutMs: number;
  threshold: InspectorSeverity;
}

export interface SerialInspectorOptions {
  context: 0 | 3;
  capacity?: ReviewCapacity;
}

interface Runtime extends SerialInspectorOptions {
  store: WorkflowStore;
  commandArtifacts?: WorkflowCommandArtifactService;
  review: RepositoryReview;
  schedule: ReviewScheduler;
  resolve: () => ReturnType<typeof liveInspectorExecution>;
  signal: AbortSignal;
  authorized: () => boolean;
  runId: string;
  nodeId: string;
  attemptId: string;
  submissionId: string;
  repoRoot: string;
  round: number;
  segment: number;
}

type Ledger = ReturnType<typeof openInspectorLedger>;
type Inventory = Exclude<Awaited<ReturnType<typeof planLocalInspector>>, { kind: "refused" }>;
type Verified = ReturnType<typeof verifyInspectorUnit>;

type Edge = Verified["edges"][number];

function overlaps(a: Edge["range"], b: Edge["range"]) {
  if (a.kind === "byte" && b.kind === "byte")
    return a.startByte < b.endByteExclusive && b.startByte < a.endByteExclusive;
  const left = a.kind === "line" ? a : a.lines;
  const right = b.kind === "line" ? b : b.lines;
  if (!left || !right) throw new ReviewGap("audit");
  return left.startLine < right.endLineExclusive && right.startLine < left.endLineExclusive;
}

type Content = ReturnType<typeof contentItem>;
type AssessedSource = { assessment: string } & (Content | Pick<Child, "id" | "anchor" | "summary" | "sources">);

interface Child extends Assignment {
  call: string;
  receipt: string;
  summary: string;
  sources: AssessedSource[];
  edges: Verified["edges"];
  findings: InspectorUnit["findings"];
  resolved: Verified["resolutions"];
}

// Only verified content leaves grant access to sealed base bytes. Build the
// grant from the same source tree the synthesis prompt and unit digest bind.
function synthesisRanges(items: (Content | Child)[]) {
  const ranges: InspectorOldRanges = [];
  function collect(source: AssessedSource) {
    if ("sources" in source) {
      for (const child of source.sources) collect(child);
    } else {
      for (const [side, start, end, digest] of source.ranges)
        if (side === "old") ranges.push({ path: source.anchor.path, start, end, digest });
    }
  }
  for (const item of items) if ("receipt" in item) for (const source of item.sources) collect(source);
  return ranges.length ? ranges : undefined;
}

const fanIn = 4;
const maxFindingsBytes = 4 << 20;

// Only a synthetic review commit can be outside the sealed object store. Phase 1
// checks its exact object id, tree and parent before exposing any of its inputs.
async function syntheticCommit(repo: string, head: string) {
  if (!FULL_SHA.test(head)) throw new ReviewGap("incompatible");
  const result = await run("git", ["-C", repo, "--no-replace-objects", "cat-file", "commit", head], {
    timeoutMs: 5000, maxBuffer: 1 << 20, env: { GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.allow", GIT_CONFIG_VALUE_0: "never" },
  });
  if (result.code || result.overflowed || result.outcomeUnknown || result.stderr) throw new ReviewGap("incompatible");
  return Buffer.from(result.stdout);
}

export async function runSerialInspector(runtime: Runtime, input: SerialReviewInput) {
  const { store, review, runId, nodeId, attemptId, submissionId, repoRoot, round, segment, context } = runtime;
  const { goal, previous: open, comparison, publicationTree, timeoutMs, threshold } = input;
  const deadline = Date.now() + timeoutMs;
  const signal = AbortSignal.any([runtime.signal, AbortSignal.timeout(timeoutMs)]);
  function authorize() {
    if (signal.aborted || !runtime.authorized()) return false;
    return store.transact(db => Boolean(db.prepare(`SELECT 1 FROM workflow_node_attempts a
      JOIN workflow_submissions s ON s.id=a.submission_id JOIN workflow_runs r ON r.id=s.run_id
      JOIN workflow_bindings b ON b.id=r.binding_id
      JOIN workflow_repository_snapshot_claims c ON c.submission_id=s.id AND c.state='active'
      JOIN workflow_repository_artifacts p ON p.digest=c.digest AND p.state='ready'
      WHERE a.id=? AND a.node_id=? AND a.check_run_slot='inspector' AND a.state='running'
        AND s.id=? AND s.round=? AND s.segment=? AND s.status='running' AND r.id=? AND r.status='running'
        AND b.session_repo_root=? AND c.digest=coalesce(?,c.digest) AND s.local_inspector_comparison_json=?`)
      .get(attemptId, nodeId, submissionId, round, segment, runId, repoRoot, snapshot ?? null, JSON.stringify(comparison))));
  }
  let snapshot: string | undefined;
  let ledger: Ledger | undefined;
  let lease: Awaited<ReturnType<RepositoryReview["inspectorLease"]>> | undefined;
  let plan: Inventory | undefined;
  try {
    const resolved = await runtime.resolve();
    const provider = resolved.runner.id;
    if (!review.supportsInspectorUnits() || !comparison.head || resolved.runner.unknown || !isRepositoryReviewProvider(provider))
      throw new ReviewGap("capability");
    const execution = { provider, model: resolved.model.id, effort: resolved.effort };
    await review.confirmCancellations(runId, nodeId);
    lease = await review.inspectorLease(submissionId, attemptId, signal, authorize);
    snapshot = lease.identity.digest;
    const inventory = await planLocalInspector({
      lease, submissionId, artifactDigest: snapshot, comparison, publicationTree, reviewedCommit: comparison.head,
      snapshotCommit: comparison.head === lease.descriptor.head ? undefined : await syntheticCommit(repoRoot, comparison.head),
      goal, open, round, signal, model: execution.model, context, serial: true, capacity: runtime.capacity,
    });
    if (inventory.kind === "refused") throw new ReviewGap(inventory.reason, inventory.entryId);
    plan = inventory;
    const identity = digest({ version: 1, prompt: 9, repoRoot, runId, nodeId, attemptId, submissionId, round, segment,
      snapshot, comparison, publicationTree, inventory: plan.root, policy: lease.descriptor.policyVersion,
      goal: digest(goal), prior: digest(open), execution, threshold, timeoutMs, context });
    ledger = openInspectorLedger(store, {
      attempt: attemptId, identity, root: plan.root, snapshot, deadline, workLimit: plan.unitCount * 2 + 1,
      authorize,
    });
    const changed = new Set<string>();
    let pageNumber = 0;
    for (const page of plan.pages()) {
      const pageId = digest([plan.root, ++pageNumber]);
      const hash = digest(page);
      if (!ledger.lookup(pageId, "page", hash))
        ledger.save(pageId, "page", hash, null, JSON.stringify({ pageNumber, count: page.length, hash }));
      for (const entry of page) {
        if (entry.gap || !entry.path) throw new ReviewGap(entry.gap ?? "policy", entry.id);
        changed.add(entry.path);
      }
    }
    if (plan.gaps || changed.size !== plan.count || !plan.unitCount || !changed.size) throw new ReviewGap("inventory");
    const driver = serialDriver(runtime, input, ledger, identity, execution, snapshot, changed, signal, plan);
    const root = await driver.reduce();
    plan.close();
    plan = undefined;
    await lease.release();
    lease = undefined;
    ledger.current();
    const aggregate = driver.aggregate(root);
    let retained;
    if (aggregate.findings.length) {
      if (!runtime.commandArtifacts) throw new ReviewGap("retention", root.id);
      try {
        retained = runtime.commandArtifacts.retainVerifiedInspectorFindings({ runId, submissionId, attemptId }, aggregate.findings);
      } catch {
        throw new ReviewGap("retention", root.id);
      }
    }
    const canPublish = ledger.publish({ root: root.id, blocked: aggregate.blocked, count: aggregate.findings.length,
      body: retained?.sha256 ?? null, artifact: retained?.id ?? null });
    return { kind: "accepted" as const, plan: aggregate, artifacts: retained ? [retained] : [], canPublish };
  } catch (error) {
    const gap = error instanceof ReviewGap ? error : error instanceof InventoryGap ? new ReviewGap(error.reason, error.entryId)
      : new ReviewGap(signal.aborted ? "interrupted" : "unverified");
    const id = ledger?.incomplete(gap) ?? digest([attemptId, gap.code, gap.item]);
    const repair = gap.code === "authentication" && typeof gap.detail === "string" ? gap.detail : undefined;
    return { kind: "incomplete" as const, reason: gap.code, gapIds: [id], repair };
  } finally {
    plan?.close();
    await lease?.release();
  }
}

function serialDriver(runtime: Runtime, input: SerialReviewInput, ledger: Ledger, identity: string,
  execution: import("@shared/repository-access.ts").PersonaWorkloadRequest["execution"], snapshot: string,
  changed: Set<string>, signal: AbortSignal, plan: Inventory) {
  const { store, runId, submissionId, attemptId, round } = runtime;
  const { goal, previous: open } = input;
  const credentials = new ReviewCredentialMemory();
  const edits = new Map<string, Set<number>>();
  const dispositions = new Map<string, Edge[]>();
  let findingCount = 0, findingBytes = 0;

  async function perform(role: Role, frame: string, items: (Content | Child)[]): Promise<Child> {
    const unit = digest([identity, role, sha256(frame), items]);
    const rendered = plan.assignmentFor(frame, role, items, unit);
    if (rendered.gap) throw new ReviewGap(rendered.gap, unit);
    const prompt = safeText(rendered.prompt);
    const oldRanges = synthesisRanges(items);
    const hash = sha256(prompt);
    let accepted: Child | undefined;
    function accept(call: string, raw: string, replay?: string) {
      const audits = store.inspectorAudits(call);
      const { reply, edges, resolutions } = verifyInspectorUnit({ unit, call, attempt: attemptId, snapshot, raw, items, audits, changed, prior: open });
      for (const edge of edges) {
        const blocks = edits.get(edge.assignmentId);
        if (!blocks) throw new ReviewGap("assignment", unit);
        for (const block of blocks) {
          const key = digest([edge.source, block, edge.path]);
          const prior = dispositions.get(key) ?? [];
          if (prior.some(other => other.disposition !== edge.disposition && overlaps(other.range, edge.range)))
            throw new ReviewGap("conflict", unit);
          prior.push(edge);
          dispositions.set(key, prior);
        }
      }
      for (const finding of reply.findings) {
        findingBytes += Buffer.byteLength(JSON.stringify(finding));
        if (++findingCount > 2000 || findingBytes > maxFindingsBytes) throw new ReviewGap("findings_quota", unit);
      }
      // A group becomes one item in its parent. Every inherited interaction must
      // still be confirmable there. The full rendered prompt is bounded in perform.
      const children = items.filter((item): item is Child => "receipt" in item);
      const linked = [...edges, ...children.flatMap(child => child.edges)];
      if (role === "group" && linked.length > INSPECTOR_UNIT_CONFIRMATIONS)
        throw new ReviewGap("synthesis_capacity", unit);
      const receipt = JSON.stringify({ reply, audits: digest(audits), sources: items.map(item => item.id) });
      if (replay === undefined) {
        ledger.save(unit, role, hash, call, receipt);
        store.finishLlmCall(call, "succeeded", Buffer.byteLength(raw), null);
      } else if (receipt !== replay) throw new ReviewGap("stale", unit);
      // Replies can reorder assignments. Bind by verified ID and retain the source
      // tree through integration. Interactions, findings and resolutions travel once outside it.
      const assessments = new Map(reply.items.map(item => [item.id, item.assessment]));
      const sources = items.map(item => {
        const assessment = assessments.get(item.id)!;
        if (!("receipt" in item)) return { ...item, assessment };
        const { id, anchor, summary, sources } = item;
        return { id, anchor, summary, sources, assessment };
      });
      accepted = { id: unit, anchor: items[0]!.anchor, searches: [], call, receipt: sha256(receipt),
        sources, summary: reply.summary,
        edges: linked, findings: [...children.flatMap(child => child.findings), ...reply.findings],
        resolved: [...resolutions, ...children.flatMap(child => child.resolved)] };
    }
    const saved = ledger.lookup(unit, role, hash);
    if (saved?.call_id) {
      accept(saved.call_id, JSON.stringify(JSON.parse(saved.receipt_json).reply), saved.receipt_json);
    } else {
      // Requeue even the one credential reread. No parent holds a model slot.
      while (!accepted) {
        await runtime.schedule(async () => {
          const purpose = "inspector_review";
          const { id, number } = ledger.claim(unit, (id, number) => store.insertLlmCall({
            id, runId, submissionId, nodeAttemptId: attemptId, purpose, runner: execution.provider, model: execution.model,
            effort: execution.effort, attempt: number, state: "running", startedAt: Date.now(), finishedAt: null,
            durationMs: null, inputBytes: Buffer.byteLength(prompt), outputBytes: 0, costUsd: null, errorCode: null,
          }));
          try {
            await runtime.review.run({
              attemptId, submissionId, execution, prompt, images: [], deadline: ledger.deadline,
              accounting: { runId, callId: id, attempt: number, purpose },
              inspectorUnit: { capability: INSPECTOR_UNIT_CAPABILITY, operation: identity, generation: ledger.generation, unitId: unit, role, oldRanges },
              commitUnit: raw => accept(id, raw),
            }, signal, credentials);
          } catch (error) {
            const auth = error instanceof ProviderFailure && error.kind === "authentication";
            // Only daemon-authored instructions may reach the Command. The provider
            // diagnostic can contain arbitrary text, including the rejected credential.
            const gap = auth ? new ReviewGap("authentication", unit, credentialRefusalRepair(execution.provider, credentials))
              : error instanceof ReviewGap ? error : new ReviewGap("workload", unit);
            const code = auth ? "provider_authentication_required" : "inspector_review_unavailable";
            if (!ledger.failed(id, gap, code, auth && credentials.takeRetry())) throw gap;
          }
        });
      }
    }
    return accepted!;
  }

  async function* content() {
    function* entries() { for (const page of plan.pages()) yield* page; }
    const rows = entries();
    let current: Entry | undefined;
    let changedBytes = { old: 0, new: 0 };
    for await (const unit of plan.units()) {
      const items = unit.ids.map(id => {
        if (current?.id !== id) {
          current = rows.next().value ?? undefined;
          changedBytes = { old: 0, new: 0 };
        }
        if (current?.id !== id) throw new ReviewGap("manifest", id);
        const item = contentItem(unit, current);
        // Verified ranges partition each side in order. Subtract earlier edits
        // to count only unchanged bytes before this block. Both replacement
        // sides and every split piece share that offset. Context advances it.
        const blocks = new Set<number>();
        for (const [side, start, end] of item.ranges) {
          blocks.add(start - changedBytes[side]);
          changedBytes[side] += end - start;
        }
        if (!blocks.size) blocks.add(0); // Mode-only or empty file.
        edits.set(item.id, blocks);
        return item;
      });
      yield await perform(plan.unitCount === 1 ? "single" : "content", unit.prompt, items);
    }
    if (!rows.next().done) throw new ReviewGap("manifest");
  }
  // A large set of child findings may make the usual four-way frame unsafe.
  // Reduce smaller batches first, preserving child identities in every parent.
  async function combine(frame: string, group: Child[], final: boolean): Promise<Child> {
    if (group.length === 1) return group[0]!;
    const role = final ? "integration" : "group";
    // Each child has its own confirmation list. Only a group forwarded to
    // another call needs to fit its combined interactions into one list.
    if (group.length > 2 && plan.assignmentFor(frame, role, group).gap === "capacity") {
      const mid = Math.ceil(group.length / 2);
      const left = await combine(frame, group.slice(0, mid), false);
      const right = await combine(frame, group.slice(mid), false);
      return combine(frame, [left, right], final);
    }
    return perform(role, frame, group);
  }

  async function* synthesize(children: AsyncIterable<Child>, final: boolean): AsyncGenerator<Child> {
    const frame = buildInspectorUnitPrompt({ goal, round, open, diff: "", changedPaths: [] });
    let group: Child[] = [];
    for await (const child of children) {
      group.push(child);
      if (group.length === fanIn) {
        yield await combine(frame, group, final);
        group = [];
      }
    }
    if (group.length) yield await combine(frame, group, final);
  }
  return {
    async reduce() {
      let stream: AsyncIterable<Child> = content();
      for (let count = plan.unitCount; count > 1; count = Math.ceil(count / fanIn))
        stream = synthesize(stream, count <= fanIn);
      let root: Child | undefined;
      for await (const node of stream) root = node;
      if (!root) throw new ReviewGap("integration");
      return root;
    },
    aggregate(root: Child) {
      // The root carries every child finding in review order, followed by its own.
      const { findings } = root;
      if (findings.length !== findingCount) throw new ReviewGap("hole", root.id);
      const resolved = new Set(root.resolved.map(link => link.fingerprint));
      for (const finding of findings)
        if (resolved.has(fingerprint(finding.path, finding.title))) throw new ReviewGap("resolution_conflict");
      return planLocalReview({ verdict: { summary: root.summary, findings, resolved: [...resolved] },
        previous: open, prompted: new Set(open.map(p => p.fingerprint)), changedPaths: changed, blockingSeverity: input.threshold });
    },
  };
}
