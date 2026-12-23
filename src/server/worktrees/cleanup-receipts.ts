import {
  CleanupReceipt, CleanupTargetResult, WORKTREE_CLEANUP_HISTORY_PAGE_SIZE, type CleanupCase, type CleanupPreviewRequest,
} from "@shared/worktree-automatic-cleanup.ts";
import { ArchiveCaptureStore } from "../archives/capture-store.ts";
import { inTransaction, openDb } from "../db.ts";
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
 * proceed independently of a repair or reconcile its own interrupted publication. */
export function unresolvedCleanup(path: string, exceptRequest = "", action?: CleanupPreviewRequest["action"],
  recovery?: CleanupCase): boolean {
  const rows = openDb().prepare(`SELECT action, finished_at, result FROM worktree_cleanup_targets
    JOIN worktree_cleanup_requests USING(request_id)
    WHERE unresolved=1 AND request_id <> ? AND json_extract(result, '$.path')=?
      AND json_extract(result, '$.outcome') IN ('running','uncertain')`).iterate(exceptRequest, path);
  for (const row of rows) {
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
  return inTransaction(() => {
    const receipt = cleanupReceipt(id)!;
    if (receipt.targets.some(t => t.outcome === "pending" || t.outcome === "running")) {
      throw new Error("Unfinished cleanup positions");
    }
    const unresolved = receipt.targets.some(t => t.outcome === "uncertain");
    openDb().prepare("UPDATE worktree_cleanup_requests SET finished_at=?, unresolved=? WHERE request_id=?")
      .run(now, Number(unresolved), id);
    prune(now);
    return { ...receipt, finishedAt: now };
  });
}

/** Called once under daemon state ownership, before accepting requests. Never
 * infer an effect from a reused name, or convert an interrupted write to a retry. */
export function recoverCleanupReceipts(now = Date.now()) {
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
