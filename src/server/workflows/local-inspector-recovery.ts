import type { DatabaseSync } from "node:sqlite";
import type { InspectorProgress } from "@shared/workflow.ts";
import { INSPECTOR_UNIT_SATURATION, type InspectorUnit } from "@shared/inspector-review.ts";
import type { RepositoryQueryAuditMetadata } from "@shared/repository-access.ts";
import type { Assignment } from "./local-inspector-assignment.ts";
import type { assignedSources, MissingConsumer } from "./local-inspector-evidence.ts";
import { isContextExhaustion, ProviderFailure } from "../llm/provider-failure.ts";
import { sha256 } from "./repository-artifact/format.ts";

// A transport backoff and a restart replacement spend the same unit allowance.
export const INSPECTOR_REPLACEMENT_LIMIT = 2;

// One binary subdivision per content unit. At most 2N leaves, N refused
// parents and 2N-1 reductions. Each gets one clarification, two focused
// reviews and two repeat syntheses. Correction and transport share that scope.
export function recoveryLimits(units: number, timeout: number, now: number) {
  const workLimit = (5 * units - 1) * (6 + 1 + INSPECTOR_REPLACEMENT_LIMIT) + 1;
  const deadline = now + Math.min(7 * 86400_000, workLimit * timeout);
  if (![units, timeout, workLimit, now, deadline].every(Number.isSafeInteger) ||
      units < 1 || units > 100_000 || timeout < 1 || timeout > 7200_000) throw Error("Invalid Inspector allowance");
  return { workLimit, deadline };
}

export class InspectorWaitPersisted extends Error {}

export interface CallerDeclaration {
  item: string;
  symbol: string;
  path: string;
  start: number;
  end: number;
}

export interface FollowUp {
  kind: "focus" | "clarify" | "correct" | "split";
  code: string;
  gaps: InspectorUnit["gaps"];
  // A citation correction can discard the invalid closure, never a new issue.
  findings?: InspectorUnit["findings"];
  // A caller check needs the frozen declaration as well as a fresh
  // search. These coordinates are supplied exclusively by the inventory.
  declarations?: CallerDeclaration[];
  // Only audited coordinates can become mandatory follow-up reads.
  targets: { source?: string; edit?: number; path: string; range: RepositoryQueryAuditMetadata["handles"][number]["range"] }[];
}

export function nextStep(error: unknown, code: string, missing: readonly MissingConsumer[], audits: RepositoryQueryAuditMetadata[],
  raw: InspectorUnit | undefined, expired: boolean, sources: ReturnType<typeof assignedSources>,
  items: Assignment[], changed: ReadonlySet<string>, reviewer: boolean): FollowUp | string {
  let kind: FollowUp["kind"];
  const gaps = raw?.gaps ?? [];
  // Resolution is checked last, after assignment, queries, gaps and links.
  // Recheck only this reviewer. No evidence handle can cross to its replacement.
  const resolution = (reviewer && code === "resolution" && raw?.resolved.length) || code === "resolution_conflict";
  if (expired || (error instanceof ProviderFailure && isContextExhaustion(error.message)) || code === "saturation") kind = "split";
  else if (code === "invalid_verdict" || code === "assignment" || resolution) kind = "correct";
  else if (["missing_consumer", "uncertain", "conflict", "anchor", "disagreement", "requested", "unclarified", "search"].includes(code)) {
    // The driver resolves exact names in the cited source tree before
    // deciding whether this request needs a clarification.
    kind = "focus";
  } else return "not_recoverable";
  // A refused answer must never silently lose a finding, a failed query or
  // a discovered interaction on the way to a later clean answer.
  if (kind === "correct" && raw) {
    // Assignment validation may have failed before any of these checks.
    // Only verified paths and top-level requests can survive a replacement.
    if (raw.saturated || [raw.findings, raw.resolved, raw.interactions].some(list => list.length >= INSPECTOR_UNIT_SATURATION))
      return "saturation";
    if (raw.findings.some(f => !changed.has(f.path))) return "finding_path";
    if (gaps.some(g => !items.some(item => item.id === g.item))) return "gap_item";
    if (raw.interactions.some(i => i.disposition === "defect")) return "defect";
    if (raw.interactions.some(i => !audits.some(a => a.handles.some(h => h.evidenceHandleId === i.consumer))))
      return "interaction_evidence";
    if (raw.resolved.length && !resolution) return "unverified_resolution";
  } else if (raw?.findings.length || raw?.resolved.length || raw?.interactions.some(i => i.disposition === "defect")) {
    return "unverified_obligations";
  }
  if (missing.length >= INSPECTOR_UNIT_SATURATION) return "consumer_limit";
  const targets: FollowUp["targets"] = [];
  for (const audit of reviewer && kind !== "correct" ? [] : audits) for (const handle of audit.handles) {
    const links = raw?.interactions.filter(i => i.consumer === handle.evidenceHandleId) ?? [];
    const owed = missing.filter(m => m.handle === handle.evidenceHandleId);
    const preserveUntruncatedSearch = !reviewer && audit.operation === "search" && !audit.truncated && !audit.hasNextPage
      && !audit.continued && audit.handles.length < INSPECTOR_UNIT_SATURATION && (kind === "correct" || !raw);
    if (!links.length && !owed.length && !preserveUntruncatedSearch) continue;
    // A hit may already have a disposition for another edit. Preserve that
    // link as well as every missing disposition on the same audited handle.
    if (!links.length && !owed.length) targets.push({ path: handle.path, range: handle.range });
    for (const { source, edit } of [...links, ...owed]) {
      // A rejected reply can invent assignment IDs. Retain the audited
      // coordinates even when the source or edit must be supplied afresh.
      const leaf = source && sources.get(source);
      targets.push({ source: leaf ? source : undefined, edit: leaf && edit !== undefined && leaf.edits.has(edit) ? edit : undefined,
        path: handle.path, range: handle.range });
    }
    if (targets.length >= INSPECTOR_UNIT_SATURATION) return "target_limit";
    if (kind === "split") return "split_targets";
  }
  if (kind === "correct" && raw?.findings.length) return { kind, code, gaps, targets, findings: raw.findings };
  if (kind === "split" && gaps.length) return "split_gaps";
  return { kind, code, gaps, targets };
}

export function verifiedDeclaration(
  audits: RepositoryQueryAuditMetadata[], declaration: CallerDeclaration,
) {
  return audits.some(audit => {
    if (audit.readLayer !== "base" || audit.operation !== "read" || audit.status !== "ok") return false;
    let cursor = declaration.start;
    for (const { path, range } of audit.handles) {
      if (path !== declaration.path || range.kind !== "byte" || range.startByte !== cursor) return false;
      cursor = range.endByteExclusive;
    }
    return cursor === declaration.end;
  });
}

// The provider can name a literal search, never a path grant or an operation.
export function subject(missing: string) {
  return /^[a-zA-Z_$][\w.$-]{0,127}$/.test(missing) && !/^(unknown|uncertain|unclear|insufficient|unsure|evidence|review|none)$/i.test(missing)
    ? missing : undefined;
}

export function readStep(db: DatabaseSync, attempt: string, unit: string) {
  const row = db.prepare(`SELECT instruction_json,digest FROM workflow_inspector_retries
    WHERE attempt_id=? AND unit_id=? AND instruction_json IS NOT NULL`).get(attempt, unit);
  if (!row) return;
  if (sha256(String(row.instruction_json)) !== row.digest) throw Error("Invalid recovery instruction");
  return JSON.parse(String(row.instruction_json)) as FollowUp;
}

export function transportWake(error: ProviderFailure, prior: number, now: number, deadline: number) {
  const delay = /retry[- ]after[:= ]+([0-9.]+)\s*(ms|s|minutes?|m)?/i.exec(error.message);
  const floor = delay ? Number(delay[1]) * (delay[2] === "ms" ? 1 : delay[2]?.startsWith("m") ? 60000 : 1000) : 0;
  const wake = Math.ceil(Math.max(now + 1000 * 4 ** prior, now + floor, error.resetAt ?? 0) + Math.random() * 500);
  if (Number.isSafeInteger(wake) && wake < deadline) return wake;
}

export function inspectorProgress(db: DatabaseSync, runId: string): InspectorProgress | undefined {
  const row = db.prepare(`SELECT p.*,o.deadline,o.calls,o.retries,o.state,a.retry_at,a.error,a.finished_at,a.state AS attempt_state,
      CASE WHEN a.state='completed' AND json_extract(a.output_json,'$.localInspector.status')='blocked'
        THEN json_extract(a.output_json,'$.note') END AS evidence_request,
      (SELECT CASE WHEN count(cost_usd)=count(*) THEN sum(cost_usd) END FROM workflow_llm_calls WHERE node_attempt_id=a.id) AS cost
    FROM workflow_inspector_recovery p JOIN workflow_inspector_operations o USING(attempt_id)
    JOIN workflow_node_attempts a ON a.id=o.attempt_id JOIN workflow_submissions s ON s.id=a.submission_id
    WHERE s.run_id=? ORDER BY s.round DESC,s.segment DESC,p.started_at DESC LIMIT 1`).get(runId);
  if (!row) return;
  const stop = row.attempt_state === "error" ? String(row.error).slice(0, 320)
    : row.evidence_request ? String(row.evidence_request).slice(0, 320) : null;
  return { reviewed: Number(row.reviewed), total: Number(row.total), bytes: Number(row.bytes),
    tokenBound: Number(row.token_bound), synthesis: Number(row.synthesis), calls: Number(row.calls),
    retries: Number(row.retries), gaps: Math.max(stop ? 1 : 0, Number(row.pending)),
    retryAt: row.retry_at === null ? null : Number(row.retry_at), deadline: Number(row.deadline),
    costUsd: row.cost === null ? null : Number(row.cost),
    elapsedMs: Math.max(0, Number(row.finished_at ?? Date.now()) - Number(row.started_at)),
    complete: !stop && row.attempt_state === "completed" && row.state === "accepted", stop };
}
