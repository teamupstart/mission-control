import {
  CleanupReceipt, CleanupTargetResult, WORKTREE_CLEANUP_HISTORY_PAGE_SIZE, type CleanupRetry, type CleanupCase, type CleanupPreviewRequest,
} from "@shared/worktree-automatic-cleanup.ts";
import { ArchiveCaptureStore } from "../archives/capture-store.ts";
import { inTransaction, openDb } from "../db.ts";
import { cleanupReviewOverlaps, worktreePathsOverlap } from "./use-reservation.ts";
import { finishRetry, initialRetry, interruptRetry, resumeRetry, startRetry, stopRetry } from "./cleanup-retry-policy.ts";
import { matchesArchiveCase } from "./cleanup-cases.ts";

const MAX_AGE = 30 * 86_400_000;

// The state home belongs to one local operator. Ports and browser tabs are
// ephemeral. A restart must not split that operator's history.
const operator = "local";

export function cleanupRequest(id: string) {
  return openDb().prepare("SELECT * FROM worktree_cleanup_requests WHERE operator=? AND request_id=?")
    .get(operator, id);
}

export function cleanupReceipt(id: string): CleanupReceipt | null {
  const row = cleanupRequest(id);
  if (!row || row.archived) return null;
  const targets = openDb().prepare("SELECT result FROM worktree_cleanup_targets WHERE request_id=? ORDER BY position").all(id);
  return CleanupReceipt.parse({
    requestId: id, action: row.action, startedAt: row.started_at, finishedAt: row.finished_at,
    targets: targets.map(t => JSON.parse(String(t.result))),
  });
}

/** Uncertain operations still fence the checkout. Only archive review can
 * proceed independently of a repair or reconcile its own interrupted publication, and
 * Delete can retry a finished attempt to remove that same checkout. */
export function unresolvedCleanup(path: string, exceptRequest = "", action?: CleanupPreviewRequest["action"],
  recovery?: CleanupCase): boolean {
  const rows = openDb().prepare(`SELECT action, finished_at, result FROM worktree_cleanup_targets
    JOIN worktree_cleanup_requests USING(request_id)
    WHERE unresolved=1 AND request_id <> ? AND json_extract(result, '$.path')=?
      AND json_extract(result, '$.outcome') IN ('running','uncertain')`).iterate(exceptRequest, path);
  for (const row of rows) {
    if (action === "delete" && row.finished_at != null && (row.action === "delete" || row.action === "save")) continue;
    if (action !== "recover" || row.finished_at == null) return true;
    const prior = CleanupTargetResult.parse(JSON.parse(String(row.result)));
    if (prior.outcome !== "uncertain") return true;
    if (row.action === "repair") continue;
    if (row.action !== "recover" || prior.archiveIds?.length !== 1 || !recovery?.submission) return true;
    const archiveId = prior.archiveIds[0]!;
    if (prior.caseId === recovery.caseId && archiveId === recovery.submission.archiveId) continue;
    // Successful receipts can age out. Only the original job's verified publication
    // releases other submissions at this path for their own independent reviews.
    if (!new ArchiveCaptureStore().completedSubmissions(archiveId)
      .some(job => matchesArchiveCase(job, path, prior.caseId))) return true;
  }
  return false;
}

function prune(now: number) {
  const db = openDb();
  // Retain consent digests even for batches displaced by the count limit.
  db.prepare(`UPDATE worktree_cleanup_requests SET archived=1 WHERE unresolved=0 AND archived=0 AND
    request_id NOT IN (SELECT request_id FROM worktree_cleanup_retries) AND
    (finished_at <= ? OR request_id IN (
      SELECT request_id FROM worktree_cleanup_requests WHERE unresolved=0 AND archived=0
      ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET 100))`).run(now - MAX_AGE);
  db.exec(`DELETE FROM worktree_cleanup_targets WHERE request_id IN
    (SELECT request_id FROM worktree_cleanup_requests WHERE archived=1)`);
  db.prepare("DELETE FROM worktree_cleanup_requests WHERE archived=1 AND finished_at <= ?").run(now - MAX_AGE);
}

export function cleanupHistory(offset: number, now = Date.now()) {
  return inTransaction(() => {
    prune(now);
    const rows = openDb().prepare(`SELECT request_id FROM worktree_cleanup_requests
      WHERE operator=? AND archived=0 ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(operator, WORKTREE_CLEANUP_HISTORY_PAGE_SIZE + 1, offset);
    return {
      items: rows.slice(0, WORKTREE_CLEANUP_HISTORY_PAGE_SIZE).map(r => cleanupReceipt(String(r.request_id))!),
      more: rows.length > WORKTREE_CLEANUP_HISTORY_PAGE_SIZE,
    };
  });
}

/** Request uniqueness consumes consent atomically with the complete position list. */
export function acceptCleanup(request: CleanupPreviewRequest, selection: string, consent: string,
  targets: CleanupTargetResult[], now: number) {
  inTransaction(() => {
    const db = openDb();
    db.prepare(`INSERT INTO worktree_cleanup_requests
      (request_id, operator, action, selection_digest, consent_digest, started_at) VALUES (?,?,?,?,?,?)`)
      .run(request.requestId, operator, request.action, selection, consent, now);
    if (request.action !== "ordinary") {
      stopRetries(row => targets.some(t => t.generation === row.target.generation), "reviewed");
    }
    const insert = db.prepare(`INSERT INTO worktree_cleanup_targets(request_id, position, target_id, result) VALUES (?,?,?,?)`);
    targets.forEach((target, i) => insert.run(request.requestId, i, target.id,
      JSON.stringify({ ...target, outcome: "pending", updatedAt: now })));
  });
}

export function recordCleanupTarget(id: string, target: CleanupTargetResult) {
  const result = openDb().prepare("UPDATE worktree_cleanup_targets SET result=? WHERE request_id=? AND target_id=?")
    .run(JSON.stringify(target), id, target.id);
  if (!result.changes) throw new Error("Missing cleanup intent");
}

export function finishCleanup(id: string, now: number) {
  return inTransaction(() => finishReceipt(id, now));
}

function finishReceipt(id: string, now: number) {
  const receipt = cleanupReceipt(id)!;
  if (receipt.targets.some(t => t.outcome === "pending" || t.outcome === "running")) {
    throw new Error("Unfinished cleanup positions");
  }
  const unresolved = receipt.targets.some(t => t.outcome === "uncertain");
  openDb().prepare("UPDATE worktree_cleanup_requests SET finished_at=?, unresolved=? WHERE request_id=?")
    .run(now, Number(unresolved), id);
  prune(now);
  return { ...receipt, finishedAt: now };
}

/** Called once under daemon state ownership, before accepting requests. Never
 * infer an effect from a reused name, or convert an interrupted write to a retry. */
export function recoverCleanupReceipts(now = Date.now()) {
  inTransaction(() => {
    for (const row of activeRetries()) {
      // No review token survives a restart.
      if (row.retry.running) saveInterrupted(row, now);
      else if (row.retry.paused) saveRetry(row, resumeRetry(row.retry, true));
    }
  });
  const rows = openDb().prepare("SELECT request_id FROM worktree_cleanup_requests WHERE finished_at IS NULL").all();
  for (const row of rows) {
    const id = String(row.request_id);
    for (const target of cleanupReceipt(id)!.targets) {
      if (target.outcome === "pending") {
        recordCleanupTarget(id, { ...target, outcome: "skipped", reason: "interrupted", updatedAt: now });
      } else if (target.outcome === "running") {
        recordCleanupTarget(id, { ...target, outcome: "uncertain", reason: "uncertain", presence: "unknown", updatedAt: now });
      }
    }
    finishCleanup(id, now);
  }
  inTransaction(() => prune(now));
}

// Only live ownership needs an index. The receipt remains the single record of
// the clock, claim, budget and individual outcomes after ownership ends.
export function activeRetries() {
  return openDb().prepare(`SELECT request_id, revision, physical, occurrence, result
    FROM worktree_cleanup_retries JOIN worktree_cleanup_targets USING(request_id,target_id)
    JOIN worktree_cleanup_requests USING(request_id)
    WHERE action='ordinary' AND generation=json_extract(result,'$.generation')`).all().map(row => {
    const target = CleanupTargetResult.parse(JSON.parse(String(row.result)));
    return { requestId: String(row.request_id), physical: String(row.physical), revision: String(row.revision),
      occurrence: String(row.occurrence), target, retry: target.retry! };
  });
}

export type RetryOwner = ReturnType<typeof activeRetries>[number];

export function saveRetry(row: RetryOwner, retry: CleanupRetry, target = row.target) {
  const { requestId } = row;
  if (retry.stop && !retry.running) {
    openDb().prepare("DELETE FROM worktree_cleanup_retries WHERE request_id=? AND target_id=?")
      .run(requestId, target.id);
  }
  const saved = { ...target, retry };
  recordCleanupTarget(requestId, saved);
  return { ...row, target: saved, retry };
}

export function stopRetries(matches: (row: RetryOwner) => boolean, reason: NonNullable<CleanupRetry["stop"]>) {
  let changed = false;
  for (const row of activeRetries()) {
    if (!matches(row)) continue;
    const retry = stopRetry(row.retry, reason);
    if (retry === row.retry) continue;
    saveRetry(row, retry);
    changed = true;
  }
  return changed;
}

/** Commit the first failure and its budget together. A crash cannot leave an
 * unexplained temporary refusal or recreate a budget from an old receipt. */
export function recordOrdinaryFailure(requestId: string, target: CleanupTargetResult, info: CleanupCase, revision: string) {
  const retry = initialRetry(target);
  if (!retry || !info.physical ||
      target.generation !== info.generation || cleanupRequest(requestId)?.action !== "ordinary") {
    return recordCleanupTarget(requestId, target);
  }
  inTransaction(() => {
    const inserted = openDb().prepare(`INSERT INTO worktree_cleanup_retries
      (physical,generation,request_id,target_id,revision,occurrence) VALUES (?,?,?,?,?,?)
      ON CONFLICT(physical,generation) DO NOTHING`)
      .run(info.physical, info.generation, requestId, target.id, revision, info.occurrence);
    if (!inserted.changes) return recordCleanupTarget(requestId, target);
    recordCleanupTarget(requestId, { ...target, retry });
  });
}

export function claimRetry(row: RetryOwner, now: number) {
  const { requestId, target } = row;
  const retry = startRetry(row.retry, target, now);
  if (!retry) return null;
  // A crash after this transaction is an interrupted action, never a new deadline.
  openDb().prepare("UPDATE worktree_cleanup_requests SET finished_at=NULL, unresolved=1 WHERE request_id=?").run(requestId);
  return saveRetry(row, retry, { ...target, outcome: "running", updatedAt: now });
}

function saveInterrupted(row: RetryOwner, now: number) {
  saveRetry(row, interruptRetry(row.retry), {
    ...row.target, outcome: "uncertain", reason: "uncertain", presence: "unknown", updatedAt: now,
  });
}

/** Commit the target and parent together. If either write fails, the running
 * claim remains durable for reconciliation, including across a restart. */
export function settleRetry(requestId: string, id: string, result: CleanupTargetResult | null, now: number) {
  return inTransaction(() => {
    const row = activeRetries().find(r => r.requestId === requestId && r.target.id === id);
    if (!row?.retry.running) return cleanupReceipt(requestId);
    if (result) {
      saveRetry(row, finishRetry(row.retry, result, now), { ...result, updatedAt: now });
    } else {
      saveInterrupted(row, now);
    }
    return finishReceipt(requestId, now);
  });
}

/** The background and Settings owners may cover several paths at once. */
export function cleanupOwned(paths: readonly string[]) {
  if (!paths.length) return false;
  if (cleanupReviewOverlaps(paths)) return true;
  const active = openDb().prepare(`SELECT json_extract(result,'$.path') AS path
    FROM worktree_cleanup_retries JOIN worktree_cleanup_targets USING(request_id,target_id)`).all();
  return worktreePathsOverlap(paths, active.map(row => String(row.path)));
}
