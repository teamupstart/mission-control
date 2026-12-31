import { hasInspectorObligations, INSPECTOR_UNIT_SATURATION, InspectorUnitSchema, type InspectorUnit, type LocalInspectorFinding } from "@shared/inspector-review.ts";
import { INSPECTOR_UNIT_QUERY_BYTES, REPOSITORY_DEFAULT_BUDGETS, RepositoryOperationSchemas, repositoryAuditPolicy, type RepositoryQueryAuditMetadata as Audit } from "@shared/repository-access.ts";
import { approvedPath } from "@shared/repository-policy.ts";
import { holdsSecretShape } from "@shared/secret-shapes.ts";
import { locateExecutable } from "../executables/locator.ts";
import { scrubCodeSecrets } from "../util/scrub-secrets.ts";
import { inspectorPromptJson, type Anchor, type Assignment, type Source } from "./local-inspector-assignment.ts";
import { AssignmentGap, digest, ReviewGap } from "./local-inspector-ledger.ts";
import type { RepositoryViewLease } from "./persona-workload/contracts.ts";
import { createRepositoryReader } from "./persona-workload/reader.ts";

export interface MissingConsumer {
  handle: string;
  source?: string;
  edit?: number;
}

export class MissingConsumerGap extends ReviewGap {
  constructor(unit: string, readonly missing: MissingConsumer[]) {
    // Keep the stored diagnostic compact without truncating recovery obligations.
    super("missing_consumer", unit, missing.slice(0, 16));
  }
}

export function safeText(raw: string) {
  if (holdsSecretShape(raw) || scrubCodeSecrets(raw) !== raw) throw new ReviewGap("redaction");
  return raw;
}

// Reserve at least half of both limits for the reviewer's own investigation.
// Actual usage, including the rendered rows, determines what remains for MCP.
export async function readPriorLocations(lease: RepositoryViewLease, call: string,
  prior: readonly LocalInspectorFinding[], queryBytes: number, deadline: number, signal: AbortSignal) {
  const git = await locateExecutable("git");
  if (!git) throw new ReviewGap("workload");
  const audits: Audit[] = [];
  const attemptCalls = Math.floor(REPOSITORY_DEFAULT_BUDGETS.attemptCalls / 2);
  const attemptBytes = Math.floor(queryBytes / 2);
  const reader = createRepositoryReader({
    view: lease.descriptor, objectDirectory: lease.objectDirectory, gitBinary: git.path,
    workloadId: call, attemptId: lease.identity.attemptId, signal, requireUnredactedLines: true,
    budgets: { attemptCalls, attemptBytes, callBytes: attemptBytes, attemptMs: Math.max(1, deadline - Date.now()) },
    audit: async audit => { audits.push(audit); },
  });
  const rows: string[] = [];
  let bytes = 0, rendered = 0;
  const start = "\n<untrusted-prior-reads>\n[", end = "]\n</untrusted-prior-reads>";
  const seen = new Set<string>();
  for (const { path, line, fingerprint } of prior) {
    signal.throwIfAborted();
    if (audits.length >= attemptCalls || bytes + 2048 > attemptBytes || Date.now() >= deadline) break;
    const location = JSON.stringify([path, line ?? 1]);
    if (seen.has(location)) continue;
    seen.add(location);
    const result = await reader.query("read", { path, layer: "worktree", unit: "line",
      start: (line ?? 1) - 1, length: 1, verifyAbsence: true });
    if (result.code === "audit_unavailable") throw new ReviewGap("audit");
    bytes += result.bytes;
    const item = result.items[0];
    if (result.status !== "ok" || !item) continue;
    const row = inspectorPromptJson({ fingerprint, path, line: line ?? 1, ...(
      item.metadata?.absent === true ? { absent: true, operationId: result.operationId }
        : { text: item.text, evidenceHandleId: item.evidenceHandleId }) });
    const size = Buffer.byteLength(row) + 1;
    const overBudget = result.truncated || rendered + size + start.length + end.length > attemptBytes;
    if (overBudget || holdsSecretShape(row) || scrubCodeSecrets(row) !== row) {
      // The reader succeeded but the prompt cannot deliver this result. Charge
      // the read and record the refusal without a citable handle or absence.
      const audit = audits.at(-1)!;
      audit.status = overBudget ? "failed" : "denied";
      audit.code = overBudget ? "budget_exhausted" : "denied_path";
      audit.items = 0;
      audit.handles = [];
      delete audit.absentWorktreePath;
      continue;
    }
    rendered += size;
    rows.push(row);
  }
  const text = start + rows.join(",") + end;
  return { audits, text, remaining: queryBytes - Math.max(bytes, Buffer.byteLength(text)) };
}

function matchesAnchor(audits: Audit[], anchor: Anchor, ref: string) {
  const { path, byte } = anchor;
  if (byte === "absence") return audits.some(a => a.operationId === ref && a.absentWorktreePath === path);
  if (byte === "empty") return !/[*?]/.test(path) && audits.some(a =>
    a.operation === "glob" && a.operationId === ref && a.items === 1 && a.inputHash === digest({ glob: path }));
  return audits.some(a => a.readLayer === "worktree" && a.handles.some(h =>
    h.evidenceHandleId === ref && h.path === path && h.range.kind === "byte" &&
    h.range.startByte === byte && h.range.endByteExclusive === byte + 1));
}

interface QueryJournal {
  unit: string;
  call: string;
  attempt: string;
  snapshot: string;
  audits: Audit[];
  queryBytes?: number;
  reviewer?: boolean;
}

// Receipt acceptance and recovery must agree on the usable evidence. Keep
// the original journal intact for accounting and replay.
export function inspectorQueryEvidence(input: QueryJournal): Audit[] | ReviewGap {
  const { unit } = input;
  const queryBytes = input.queryBytes ?? INSPECTOR_UNIT_QUERY_BYTES;
  const policy = repositoryAuditPolicy(REPOSITORY_DEFAULT_BUDGETS.attemptCalls, true);
  if ((input.reviewer ? input.audits.some((a, i) => !policy.accepts(i, a)) : input.audits.length > REPOSITORY_DEFAULT_BUDGETS.attemptCalls) ||
      input.audits.reduce((sum, a) => sum + a.bytes, 0) > queryBytes)
    return new ReviewGap("query_budget", unit);
  // Only later, complete evidence for the same operation and normalized inputs
  // can discharge a failure in this ordered, sealed journal.
  const searches = new Map<string, string[]>();
  const reads = new Map<string, string[]>();
  const audits: Audit[] = [];
  for (const audit of input.audits) {
    if (audit.workloadId !== input.call || audit.attemptId !== input.attempt ||
        audit.snapshotDigest !== input.snapshot)
      return new ReviewGap("audit", unit);
    // Only a call-scoped cancellation leaves the workload available to retry.
    if (audit.code === "audit_unavailable" ||
        ((audit.status === "cancelled" || audit.code === "cancelled") && audit.cancellationScope !== "call"))
      return new ReviewGap("audit", unit);
    const ok = audit.status === "ok" && !audit.code;
    // A successful lookup can establish that no callers matched. Its operation
    // ID remains citable even though there are no individual result handles.
    if (input.reviewer) {
      if (ok) audits.push(audit);
      continue;
    }
    const paged = Boolean(audit.truncated || audit.hasNextPage || audit.continued);
    if (audit.readLayer === "base" && (!ok || paged || !audit.items || audit.handles.length !== audit.items))
      return new ReviewGap("old_evidence", unit, { operation: audit.operationId });
    const pending = audit.operation === "search" ? searches : audit.readLayer === "worktree" ? reads : undefined;
    if (!pending && (audit.code === "unavailable" || audit.code === "timeout" || audit.code === "budget_exhausted"))
      return new ReviewGap("audit", unit, { operation: audit.operationId });
    if (pending) {
      const covered = audit.handles.length === audit.items || !!audit.absentWorktreePath;
      if (!ok || !covered) {
        const failed = pending.get(audit.inputHash) ?? [];
        failed.push(audit.operationId);
        pending.set(audit.inputHash, failed);
        continue;
      }
      // An empty or partial page cannot replace a refused search or worktree read.
      if (!paged && (audit.operation === "search" || audit.items > 0)) pending.delete(audit.inputHash);
    }
    if (ok) audits.push(audit);
  }
  for (const [code, pending] of [["search", searches], ["worktree_evidence", reads]] as const) {
    if (pending.size) return new ReviewGap(code, unit, [...pending].map(([hash, operations]) => ({ hash, operations })));
  }
  return audits;
}

// Top-level receipts own confirmations and anchors. Only their verified
// content leaves identify a particular edit for a newly discovered link.
export function assignedSources(items: readonly Source[]) {
  const sources = new Map<string, { path: string; edits: Set<number> }>();
  function indexSource(item: Source) {
    if (item.sources) {
      for (const child of item.sources) indexSource(child);
    } else {
      if (sources.has(item.id)) throw new AssignmentGap(item.id, "duplicate_source", 1, 2);
      if (!item.ranges) return;
      // An empty or mode-only file has one implicit edit and no byte ranges.
      const edits = item.ranges.length ? item.ranges.map(range => range[4]) : [0];
      sources.set(item.id, { path: item.anchor.path, edits: new Set(edits) });
    }
  }
  for (const item of items) indexSource(item);
  return sources;
}

export function verifyInspectorUnit(input: QueryJournal & {
  items: Assignment[]; raw: string; changed: ReadonlySet<string>; prior: readonly LocalInspectorFinding[];
  hasUnitAudit?: boolean;
  onParsed?: (reply: InspectorUnit) => void;
}) {
  const { unit, items, changed } = input;
  // Scan decoded fields too. JSON escapes can hide a credential in the raw input.
  let decoded: unknown;
  try {
    decoded = JSON.parse(safeText(input.raw),
      (_key, value: unknown) => typeof value === "string" ? safeText(value) : value);
  } catch (error) {
    if (error instanceof SyntaxError) throw new ReviewGap("invalid_verdict", unit);
    throw error;
  }
  const parsed = InspectorUnitSchema.safeParse(decoded);
  if (!parsed.success) throw new ReviewGap("invalid_verdict", unit, hasInspectorObligations(decoded) ? "obligations" : undefined);
  const reply = parsed.data;
  // Recovery needs the original obligations even when assignment or evidence
  // checks below fail. Never let a malformed payload supply those obligations.
  input.onParsed?.(reply);
  if (!input.reviewer && input.hasUnitAudit === false) throw new ReviewGap("workload", unit);
  if (reply.unitId !== unit) throw new AssignmentGap(unit, "unit_id", items.length, reply.items.length);
  if (reply.items.length !== items.length) throw new AssignmentGap(unit, "item_count", items.length, reply.items.length);
  const unique = new Set(reply.items.map(item => item.id)).size;
  if (unique !== items.length) throw new AssignmentGap(unit, "duplicate_item", items.length, unique);
  if (reply.saturated || [reply.findings, reply.resolved, reply.interactions].some(list => list.length >= INSPECTOR_UNIT_SATURATION))
    throw new ReviewGap("saturation", unit);
  for (const finding of reply.findings) {
    if (!changed.has(finding.path)) throw new ReviewGap("finding_path", unit);
  }
  const assigned = new Map(items.map(item => [item.id, item]));
  for (const gap of reply.gaps) if (!assigned.has(gap.item)) throw new AssignmentGap(unit, "gap_item", items.length, reply.items.length);
  if (reply.gaps.length && !input.reviewer) throw new ReviewGap("requested", reply.gaps[0]!.item, reply.gaps);
  const audits = inspectorQueryEvidence(input);
  if (audits instanceof ReviewGap) throw audits;

  const reported = new Map<string, Map<string, Set<number>>>();
  for (const link of reply.interactions) {
    const handles = reported.get(link.source) ?? new Map<string, Set<number>>();
    const edits = handles.get(link.consumer) ?? new Set<number>();
    if (edits.has(link.edit)) throw new ReviewGap("duplicate", link.source);
    edits.add(link.edit);
    handles.set(link.consumer, edits);
    reported.set(link.source, handles);
  }
  for (const { id, evidence, confirmed } of reply.items) {
    const item = assigned.get(id);
    if (!item) throw new AssignmentGap(id, "unassigned_item", items.length, reply.items.length);
    const cited = input.reviewer
      ? audits.some(a => a.operationId === evidence || a.handles.some(h => h.evidenceHandleId === evidence))
      : matchesAnchor(audits, item.anchor, evidence);
    // A refusal can explain an evidence request, never a pass or resolution.
    const request = input.reviewer && reply.gaps.length && input.audits.some(a => a.operationId === evidence);
    // Even a real citation from the daemon's prior reads cannot replace
    // the reviewer's own query. Keep the parsed issues for correction.
    if (input.hasUnitAudit === false || (!cited && !request))
      throw new ReviewGap(input.reviewer ? "invalid_verdict" : "anchor", id);
    const inherited = new Set(item.edges?.map(edge => edge.id));
    if (confirmed.some(key => !inherited.delete(key)) || inherited.size) throw new ReviewGap("disagreement", id);
    for (const [i, query] of item.searches.entries()) {
      const hash = digest(RepositoryOperationSchemas.search.parse({ query, caseSensitive: true }));
      // Equal search terms can produce separate handles for different assignments.
      // Require a whole, untruncated result for this source, never a union of partial reports.
      const matches = audits.filter(a => a.operation === "search" && a.inputHash === hash
        && !a.truncated && !a.hasNextPage && !a.continued);
      if (!matches.length) throw new ReviewGap("search", id, { hash });
      // A single-edit assignment fixes the edit even for a module search.
      // In mixed assignments only the indexed declarations prescribe edits.
      const required = item.searchEdits?.[i] ?? [item.ranges?.[0]?.[4] ?? 0];
      let best: MissingConsumer[] | undefined;
      for (const match of matches) {
        const missing: MissingConsumer[] = [];
        for (const { evidenceHandleId: handle } of match.handles) {
          const edits = reported.get(id)?.get(handle);
          if (!required.length && !edits) missing.push({ source: id, handle });
          for (const edit of required) if (!edits?.has(edit)) missing.push({ source: id, handle, edit });
        }
        if (!best || missing.length < best.length) best = missing;
        if (!best.length) break;
      }
      if (best?.length) throw new MissingConsumerGap(unit, best);
    }
  }

  // Exploratory searches the reviewer initiates beyond item.searches are allowed to paginate
  // and need not enumerate every match in interactions. Any interaction the reviewer does
  // report is still strictly verified against the audited handles below.
  const sources = assignedSources(items);
  const edges = reply.interactions.map(link => {
    const source = sources.get(link.source);
    const query = audits.find(a => a.handles.some(h => h.evidenceHandleId === link.consumer));
    const handle = query?.handles.find(h => h.evidenceHandleId === link.consumer);
    if (!source?.edits.has(link.edit) || !handle || handle.range.kind === "diff" ||
        (query?.operation !== "search" && query?.readLayer !== "worktree") || !approvedPath(handle.path))
      throw new ReviewGap("interaction", link.source);
    if (link.disposition === "uncertain") throw new ReviewGap("uncertain", link.source, link);
    if (link.disposition === "defect" && !reply.findings.some(f => f.path === source.path || f.path === handle.path))
      throw new ReviewGap("unsupported_defect", link.source);
    return { id: digest([unit, link.source, link.edit, link.consumer]), assignmentId: link.source,
      edit: link.edit, source: source.path,
      path: handle.path, range: handle.range, disposition: link.disposition, reason: link.reason };
  });

  const resolutions = reply.resolved.map(({ fingerprint, evidence }) => {
    const prior = input.prior.find(p => p.fingerprint === fingerprint);
    if (!prior) throw new ReviewGap("resolution", unit);
    const source = { fingerprint, evidence, path: prior.path, unit, call: input.call };
    for (const audit of audits) {
      if (audit.operation !== "read" || audit.readLayer !== "worktree") continue;
      const { operationId } = audit;
      if (operationId === evidence && audit.absentWorktreePath === prior.path)
        return { ...source, operationId, range: "absence" as const };
      const handle = audit.handles.find(h => h.evidenceHandleId === evidence && h.path === prior.path);
      const range = handle?.range;
      if (range?.kind === "line" && (prior.line === null ||
          (range.startLine <= prior.line && range.endLineExclusive > prior.line)))
        return { ...source, operationId, range };
    }
    throw new ReviewGap("resolution", unit);
  });
  return { reply, edges, resolutions };
}
