import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { managedResumeRoot } from "./harness/resume.ts";
import { isResumeLeaseId, readResumeAgentLaunch, readResumeLease, resumeLeaseStatus, revokeResumeLease } from "./terminal/resume-lease.ts";
import { listProcessesSnapshot } from "./discovery/processes.ts";
import { realpathSync } from "node:fs";
import { supportsGuardedEpisodeReturn } from "./worktrees/episode-admission.ts";
import { worktreeCleanupReserved } from "./worktrees/use-reservation.ts";
import { taskCheckoutIdentities } from "./task-resource-generation.ts";
import { taskRepoRefs, type TaskRepoRef } from "@shared/task-repos.ts";
import { AGENT_TYPES, managedEndDisposition, type ManagedEpisodeView, type Session, type Task } from "@shared/types.ts";
import { harnessFor } from "./harness/index.ts";
import { SYSTEM_RESIDENT_RUNS_SQL, recordManagedPrObservation, getTask, rebindWorkEpisodeSession, inTransaction, openDb, sessionWorkEpisodeFor, taskWorkEpisodeForTask, upsertTask } from "./db.ts";
import { hibernatedTaskOwningAny, hibernatedWorktreeRefusal } from "./hibernation/worktree-guard.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import { recordCompletionOutcome } from "./outcome-ledger/record.ts";
import { carrySessionRetroCorrection } from "./outcome-ledger/store.ts";
import { OUTCOME_LEDGER_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { ResumeSource } from "./harness/resume.ts";
import type { StateOwnership } from "./state-ownership.ts";
import { processBirth, processGone, psStartUpperBound } from "./util/process-birth.ts";
import { confirmRetiredSdkProcessAbsence, retiredSdkChildrenDeparted } from "./sdk/child-lifetime.ts";
import { getSdkSession, getSdkSessionProcess, recoverRetiredSdkDrivers, sdkRuntimeClosed } from "./sdk/store.ts";
import { providerOwnsTaskCompletion } from "@shared/task.ts";
import { directoryIdentity, type DirectoryGrant } from "./terminal/directory-grant.ts";
import { transferForSource, type SessionTransfer } from "./session-transfers/store.ts";

function checkoutGenerations(task: Task): string[] {
  return taskCheckoutIdentities(task).map(identity => JSON.stringify([task.dispatchedAt, ...identity]));
}

export interface ManagedEpisode extends ManagedEpisodeView {
  source: ResumeSource & { pid?: number; startedAt?: number | null };
  grants: DirectoryGrant[];
  receipt: string | null;
  provisionalCompletedAt: number | null;
  claimState: string | null;
  launcher: string | null;
  joined: number;
}
// Only the process that entered the backend call can report that the submitter has joined.
const launcherIncarnation = randomUUID();
const columns = `id, session_id AS sessionId, task_id AS taskId, name, refusal,
  provisional_completed_at AS provisionalCompletedAt, state, disposition, hold_reason AS holdReason, delivery_outcome AS deliveryOutcome, observed_pr_state AS observedPrState, source, grants, attachments, receipt, claim_state AS claimState, launcher, launcher_joined AS joined`;
const select = `SELECT ${columns} FROM managed_episodes`;
function decodeEpisode(row: Record<string, unknown>): ManagedEpisode {
  return {
    ...row, source: JSON.parse(String(row.source)), grants: JSON.parse(String(row.grants)),
    checkouts: (JSON.parse(String(row.attachments)) as TaskRepoRef[]).flatMap(ref => ref.worktreePath ?? []),
    receiptPending: !!row.receipt
  } as unknown as ManagedEpisode;
}

export function managedEpisode(id: string): ManagedEpisode | null {
  const row = openDb().prepare(select + " WHERE id=? AND state <> 'superseded'").get(id);
  return row ? decodeEpisode(row) : null;
}
export function episodeView(e: ManagedEpisode): ManagedEpisodeView {
  const { id, sessionId, taskId, name, refusal, state, disposition, receiptPending, deliveryOutcome, observedPrState, checkouts, holdReason } = e;
  return { id, sessionId, taskId, name, refusal, state, disposition, receiptPending, deliveryOutcome, observedPrState, checkouts, holdReason };
}
/** Called once after acquiring the state-home lock, before any SDK driver can launch.
 * All existing in-process drivers belonged to the previous daemon. A later adoption
 * replaces driver_instance and clears this receipt in the same upsert.
 */
export function confirmPreviousDaemonRuntimeClosures(readBirth = processBirth,
  owner?: Pick<StateOwnership, "previousOwnerStartedAt" | "previousOwner" | "lockCreatedAt">): void {
  const sessions = openDb().prepare(`SELECT DISTINCT session_id FROM managed_episodes
    WHERE refusal IS NULL AND state IN ('live','recoverable','ending') AND json_extract(source,'$.runtime')='sdk'`).all();
  recoverRetiredSdkDrivers(sessions.map(row => String(row.session_id)),
    AGENT_TYPES.filter(agent => harnessFor(agent).sdk?.runsInDaemon), readBirth, owner);
}
/**
 * Close managed episodes belonging to already-ended system resident runs (Copilot) that an older
 * build left live or recoverable without a disposition. Runs at startup before `prepareRestore`
 * so a leaked old Copilot session is not restored as a ghost driver, and transitions those
 * episodes into `ending` so the startup closure sweep verifies departure and settles them to
 * `ended` without leaving a Recoverable card in Session history.
 */
export function retireEndedSystemResidentEpisodes(): number {
  const db = openDb();
  const rows = db.prepare(`SELECT e.id, e.session_id AS sessionId, e.delivery_outcome AS deliveryOutcome
    FROM managed_episodes e
    JOIN (${SYSTEM_RESIDENT_RUNS_SQL}) sr ON sr.task_id = e.task_id
    LEFT JOIN resident_runs u ON u.id = sr.id
    LEFT JOIN tasks t ON t.id = e.task_id
    WHERE e.refusal IS NULL AND e.disposition IS NULL AND e.state IN ('live', 'recoverable')
      AND (u.ended_at IS NOT NULL OR t.status IN ('done', 'cancelled', 'failed'))
      AND COALESCE(t.outcome, '') <> 'Copilot was turned off.'
      AND e.id = (
        SELECT latest.id FROM managed_episodes latest
        WHERE latest.session_id = e.session_id AND latest.refusal IS NULL AND latest.state <> 'superseded'
        ORDER BY latest.rowid DESC LIMIT 1
      )
      AND NOT EXISTS (
        SELECT 1 FROM tasks other WHERE other.session_id = e.session_id AND other.id <> e.task_id
      )`).all() as Array<{
    id: string;
    sessionId: string;
    deliveryOutcome: string | null;
  }>;
  const now = Date.now();
  return inTransaction(() => {
    let retired = 0;
    for (const row of rows) {
      const disposition = row.deliveryOutcome ? "Completed" : "Ended without shipping";
      const changed = db.prepare(`UPDATE managed_episodes
        SET disposition = ?, ended_at = ?, end_session_id = session_id, state = 'ending',
            receipt = CASE WHEN claim_state = 'unsubmitted' THEN NULL ELSE receipt END,
            claim_state = CASE WHEN claim_state = 'unsubmitted' THEN NULL ELSE claim_state END
        WHERE id = ? AND disposition IS NULL AND state IN ('live', 'recoverable')`).run(disposition, now, row.id);
      if (changed.changes) {
        db.prepare("UPDATE managed_episode_checkouts SET end_requested_at = ?, end_session_id = ? WHERE episode_id = ?")
          .run(now, row.sessionId, row.id);
        retired += 1;
      }
    }
    // Also retire any live SDK session rows left behind by an ended system resident run (for
    // example when managed-session-completion was off on an older build) so restore never
    // relaunches an invisible orphan Copilot driver, while preserving flag-off and reassigned
    // sessions owned by another task.
    db.prepare(`UPDATE sdk_sessions SET status = 'exited', turn_in_progress = 0
      WHERE status IN ('starting', 'running', 'suspended') AND task_id IN (
        SELECT sr.task_id FROM (${SYSTEM_RESIDENT_RUNS_SQL}) sr
        LEFT JOIN resident_runs u ON u.id = sr.id
        LEFT JOIN tasks t ON t.id = sr.task_id
        WHERE (u.ended_at IS NOT NULL OR t.status IN ('done', 'cancelled', 'failed'))
          AND COALESCE(t.outcome, '') <> 'Copilot was turned off.'
      )
      AND NOT EXISTS (
        SELECT 1 FROM tasks other WHERE other.session_id = sdk_sessions.id AND other.id <> sdk_sessions.task_id
      )`).run();
    return retired;
  });
}
export function cancelAbandonedPreparations(): void {
  openDb().prepare(`UPDATE managed_episodes SET receipt=NULL,claim_state=NULL WHERE claim_state='unsubmitted'
    AND launcher<>?`).run(launcherIncarnation);
}
export function activeManagedEpisodes(): ManagedEpisode[] {
  return openDb().prepare(select + " WHERE refusal IS NULL AND state IN ('live','ending','recoverable')").all().map(decodeEpisode);
}
export function episodeForTask(task: Task): ManagedEpisode | null {
  const binding = taskWorkEpisodeForTask(task.id);
  if (!binding || binding.sessionId !== task.sessionId) return null;
  const episode = managedEpisode(binding.episodeId);
  return episode && !episode.refusal && episode.taskId === task.id && episode.sessionId === task.sessionId ? episode : null;
}
export function recordManagedLaunch(home: string, extraDirs: readonly string[] = []): void {
  if (featureEnabled("managed-session-completion") || openDb().prepare("SELECT 1 FROM managed_episodes WHERE receipt=?").get(basename(home))) openDb().prepare("INSERT OR IGNORE INTO managed_launches(home,extra_dirs) VALUES (?,?)").run(home, JSON.stringify(extraDirs));
}
export function witnessManagedLaunch(home: string, session: Pick<Session, "id" | "pid" | "startedAt">): void {
  if (!session.startedAt || session.pid <= 0) return;
  openDb().prepare("UPDATE managed_launches SET session_id=?,pid=?,started_at=? WHERE home=? AND session_id IS NULL")
    .run(session.id, session.pid, session.startedAt, home);
}

export function observeManagedEpisode(s: Session, bound: Task | undefined,
  {capability = supportsGuardedEpisodeReturn}: {capability?: (ref: TaskRepoRef) => boolean} = {}
): ManagedEpisodeView | undefined {
  const episode = enrollManagedEpisode(s, bound, capability);
  return episode ? episodeView(episode) : undefined;
}

function enrollManagedEpisode(s: Session, bound: Task | undefined, capability: (ref: TaskRepoRef) => boolean): ManagedEpisode | undefined {
  const binding = sessionWorkEpisodeFor(s.id);
  if (!binding || binding.awaitingAgentRebind || binding.agentSessionId !== s.agentSessionId) return;
  const previous = managedEpisode(binding.episodeId);
  if (previous) {
    if (previous.sessionId !== s.id || previous.source.agentSessionId !== s.agentSessionId ||
        previous.source.runtime !== s.runtime || (s.runtime === "terminal" &&
        (s.pid !== previous.source.pid || s.startedAt !== previous.source.startedAt))) return;
    // Verified adoption makes the successor live before its guard releases the receipt.
    // Discovery can report the mode and model separately, so retain each last known value.
    const permissionMode = s.permissionMode ?? previous.source.permissionMode;
    const modelId = s.meta?.modelId || previous.source.meta?.modelId;
    if (!previous.disposition && (!previous.receipt || previous.state === "live") && s.state !== "exited" &&
        (previous.source.permissionMode !== permissionMode || previous.source.meta?.modelId !== modelId)) {
      previous.source = {...previous.source, permissionMode, meta: {modelId}};
      openDb().prepare("UPDATE managed_episodes SET source=? WHERE id=?").run(JSON.stringify(previous.source), previous.id);
    }
    if (previous.taskId === (bound?.id ?? null)) {
      if (previous.state === "recoverable" && s.state !== "exited" && !previous.receipt && !previous.disposition) {
        openDb().prepare("UPDATE managed_episodes SET state='live' WHERE id=? AND state='recoverable' AND receipt IS NULL AND disposition IS NULL").run(previous.id);
        return { ...previous, state: "live" };
      }
      return previous;
    }
    // A handoff temporarily detaches the task before its source stops.
    if (!bound && previous.taskId && transferForSource(s.id)?.taskId === previous.taskId) return previous;
    if (previous.state !== "live" || previous.disposition || previous.source.cwd !== s.cwd) return;
  }
  if (s.state === "exited" || bound?.status === "done" || !s.cwd) return;
  if ((!previous || previous.refusal) && !featureEnabled("managed-session-completion")) return;
  if (s.runtime === "terminal" && !(Number.isSafeInteger(s.pid) && s.pid > 0)) return;
  const sdk = s.runtime === "sdk" ? getSdkSession(s.id) : null;
  const launch = openDb().prepare("SELECT home,extra_dirs FROM managed_launches WHERE session_id=? AND pid=? AND started_at=?").get(s.id, s.pid, s.startedAt);
  if ((!bound && !sdk && !launch) || (sdk?.taskId && sdk.taskId !== bound?.id) ||
    (bound && (bound.sessionId !== s.id || taskWorkEpisodeForTask(bound.id)?.episodeId !== binding.episodeId))) return;
  const refs = bound ? taskRepoRefs(bound).filter(ref => ref.worktreePath || ref.provider) : [];
  const paths = [...new Set([s.cwd, ...(sdk?.extraDirs ?? (launch ? JSON.parse(String(launch.extra_dirs)) as string[] : [])), ...refs.flatMap(ref => ref.worktreePath ?? [])])];
  const ownedPath = openDb().prepare(`SELECT path, provider FROM (SELECT path, 'mission' AS provider FROM worktree_slots UNION
    SELECT worktree_path, provider FROM tasks UNION SELECT worktree_path, provider FROM task_repos)
    WHERE path IS NOT NULL AND (? = path OR substr(?,1,length(path)+1)=path||'/') LIMIT 1`);
  const foreignProviders = paths.flatMap(path => {
    let actual: string;
    try { actual = realpathSync(path); } catch { actual = path; }
    const row = ownedPath.get(actual, actual);
    return row && !refs.some(ref => ref.worktreePath === row.path) ? [String(row.provider ?? "unknown provider")] : [];
  });
  const unsupported = refs.filter(ref => !ref.worktreePath || !capability(ref));
  const refusedProviders = new Set([...unsupported.map(ref => ref.provider ?? "unknown provider"), ...foreignProviders]);
  const refusal = refusedProviders.size ? `Guarded checkout recovery unavailable for ${[...refusedProviders].join(", ")}.`
    : sdk?.extraDirs === null ? "The saved directory grants are unreadable." : null;
  const source: ManagedEpisode["source"] = {
    pid: s.pid, startedAt: s.startedAt, id: s.id, agent: s.agent, agentSessionId: s.agentSessionId, cwd: s.cwd,
    permissionMode: s.permissionMode, runtime: s.runtime, meta: { modelId: s.meta?.modelId }
  };
  inTransaction(() => {
    if (!refusal && bound && refs.length) {
      const competing = openDb().prepare(`WITH legacy(task_id) AS (
        SELECT task_id FROM task_worktree_retention WHERE claim_token IS NOT NULL UNION SELECT task_id FROM task_worktree_returns
      ), paths(task_id,path) AS (SELECT id,worktree_path FROM tasks UNION ALL SELECT task_id,worktree_path FROM task_repos)
      SELECT 1 FROM legacy JOIN paths USING(task_id) WHERE paths.path=?
      UNION ALL SELECT 1 FROM managed_episode_checkouts WHERE path=? LIMIT 1`);
      if (worktreeCleanupReserved(paths) || refs.some(ref => competing.get(ref.worktreePath!,ref.worktreePath!))) return;
    }
    openDb().prepare("UPDATE managed_episodes SET state='superseded' WHERE session_id=? AND id<>? AND state='live'").run(s.id, binding.episodeId);
    // Preserve the original identity of a retained directory when attaching a task.
    const grants = paths.map(path => previous?.grants.find(grant => grant.path === path) ?? {path, identity: directoryIdentity(path)});
    const enrolled = openDb().prepare(`INSERT INTO managed_episodes(id,session_id,task_id,source,name,grants,attachments,provenance,refusal,state)
      VALUES (?,?,?,?,?,?,?,?,?,'live') ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,
      grants=excluded.grants,attachments=excluded.attachments,provenance=excluded.provenance,refusal=excluded.refusal WHERE state='live' AND disposition IS NULL`)
      .run(binding.episodeId, s.id, bound?.id ?? null, JSON.stringify(source), s.name,
        JSON.stringify(grants), JSON.stringify(refs),
        bound ? "task" : sdk ? "sdk" : String(launch?.home), refusal);
    if (!enrolled.changes) return;
    if (binding.prUrl && binding.prUrl === s.prUrl && s.prState) recordManagedPrObservation(binding.prUrl, s.prState, binding);
    if (!refusal && bound) for (const ref of refs) {
      openDb().prepare("INSERT INTO managed_episode_checkouts(episode_id,repo_root,path,generation) VALUES(?,?,?,?)")
        .run(binding.episodeId, ref.repoRoot, ref.worktreePath!, checkoutGenerations(bound)[ref.position]!);
    }
  });
  return managedEpisode(binding.episodeId) ?? undefined;
}

export function managedDeparture(sessionId: string): void {
  openDb().prepare(`UPDATE managed_episodes SET state='recoverable'
    WHERE session_id=? AND state='live' AND refusal IS NULL
      AND (task_id IS NULL OR NOT EXISTS (SELECT 1 FROM tasks WHERE id=managed_episodes.task_id AND status='hibernated'))`).run(sessionId);
}
/**
 * Claim a recoverable episode for an in-place SDK reopen by the daemon itself. The claim is the
 * episode going back to `live`, which takes it out of history's Resume and Complete. It fails if
 * an operator action already owns the episode. A reopen that does not adopt hands it back with
 * `managedDeparture`, and a reopen that adopts is enrolled as this same live episode.
 */
export function claimEpisodeInPlaceReopen(id: string): boolean {
  return !!openDb().prepare(`UPDATE managed_episodes SET state='live' WHERE id=? AND state='recoverable'
    AND receipt IS NULL AND disposition IS NULL AND refusal IS NULL`).run(id).changes;
}
export function confirmManagedShutdown(id: string, sessionId: string): void {
  inTransaction(() => {
    const now = Date.now();
    const episode = managedEpisode(id);
    if (!episode || (episode.checkouts.length && !ownedGenerationsMatch(episode))) return;
    const changed = openDb().prepare(`UPDATE managed_episodes SET state='ended',hold_reason=NULL,shutdown_at=?,shutdown_session_id=session_id,grants='[]'
    WHERE id=? AND session_id=? AND state='ending' AND receipt IS NULL`).run(now, id, sessionId);
    if (changed.changes) openDb().prepare("UPDATE managed_episode_checkouts SET shutdown_at=?,shutdown_session_id=? WHERE episode_id=? AND end_requested_at IS NOT NULL").run(now, sessionId, id);
  });
}
export function endManagedEpisode(id: string, reason?: string) {
  return inTransaction(() => endManagedEpisodeInTransaction(id, reason));
}

export function endManagedEpisodeInTransaction(id: string, reason?: string) {
  if (!openDb().isTransaction) throw new Error("Ending a managed episode requires a transaction");
  const e = managedEpisode(id);
  if (!e || e.refusal) throw new Error("Episode is unavailable");
  if (e.disposition) return null;
  if (sessionWorkEpisodeFor(e.sessionId)?.episodeId !== id) throw new Error("Episode incarnation changed");
  const hibernated = hibernatedTaskOwningAny({ taskId: e.taskId, paths: e.checkouts });
  if (hibernated) throw new Error(hibernatedWorktreeRefusal(hibernated));
  const task = e.taskId ? getTask(e.taskId) : null;
  if (e.taskId && (!task || episodeForTask(task)?.id !== id)) throw new Error("The task binding changed");
  const disposition = managedEndDisposition(e);
  const now = Date.now();
  openDb().prepare(`UPDATE managed_episodes SET disposition=?,ended_at=?,end_session_id=session_id,state='ending',
    receipt=CASE WHEN claim_state='unsubmitted' THEN NULL ELSE receipt END,
    claim_state=CASE WHEN claim_state='unsubmitted' THEN NULL ELSE claim_state END WHERE id=?`).run(disposition, now, id);
  openDb().prepare("UPDATE managed_episode_checkouts SET end_requested_at=?,end_session_id=? WHERE episode_id=?").run(now, e.sessionId, id);
  if (!task || (task.status === "done" && e.deliveryOutcome) || providerOwnsTaskCompletion(task.kind)) return null;
  const updated: Task = { ...task, status: "done", outcome: reason ? `${disposition}: ${reason}` : disposition, error: null, completedAt: now, updatedAt: now };
  const displaced = upsertTask(updated);
  // The second writer of `done` shares the one ledger write, in this same transaction.
  recordCompletionOutcome(updated, task);
  return { updated, displaced };
}

export function validateEpisodeResume(e: ManagedEpisode): void {
  if (sessionWorkEpisodeFor(e.sessionId)?.episodeId !== e.id) throw new Error("Episode incarnation changed");
  if (e.state !== "recoverable" || e.receipt || e.refusal || e.disposition) throw new Error("This episode cannot start another resume");
  if (!e.source.agentSessionId || ![e.source.cwd, ...e.checkouts].every(path => e.grants.some(g => g.path === path)) ||
      e.grants.some(g => !g.identity || directoryIdentity(g.path) !== g.identity))
    throw new Error("The conversation or its original directory grant is unavailable");
  if (!ownedGenerationsMatch(e)) throw new Error("The task binding or reserved checkout generation changed");
}

/** Recovery capture rechecks that this exact owned generation is still the episode's, at this path. */
export function ownedCheckoutCurrent(episodeId: string, repoRoot: string, path: string, generation: string): boolean {
  const e = managedEpisode(episodeId);
  if (!e?.taskId || !ownedGenerationsMatch(e)) return false;
  if (hibernatedTaskOwningAny({ taskId: e.taskId, paths: [path] })) return false;
  const task = getTask(e.taskId)!;
  const ref = taskRepoRefs(task).find(r => r.repoRoot === repoRoot && r.worktreePath === path);
  return !!ref && checkoutGenerations(task)[ref.position] === generation;
}

/**
 * Whether an end obligation's checkout may proceed past shutdown: the episode ended, its launch
 * receipt is resolved, and the shutdown verified for this checkout belongs to the same session
 * incarnation that requested the end. Recovery capture and guarded return both ask this one owner;
 * each keeps its own hold handling.
 */
export function endObligationShutdownVerified(checkout: {
  episode_id: string; shutdown_at: number | null; shutdown_session_id: string | null; end_session_id: string | null;
}): boolean {
  const episode = openDb().prepare("SELECT state, receipt, end_session_id FROM managed_episodes WHERE id=?").get(checkout.episode_id);
  return !!episode && episode.state === "ended" && !episode.receipt && !!checkout.shutdown_at &&
    checkout.shutdown_session_id === checkout.end_session_id && checkout.end_session_id === episode.end_session_id;
}

/**
 * Guarded return's ownership check for one reserved checkout: the task is still this episode's,
 * this exact generation is still reserved and unreturned, and the task binds that generation at
 * this repository and path. Each checkout is judged on its own, so a sibling whose reference was
 * kept for a replacement at its old path cannot hold this one.
 */
export function reservedCheckoutCurrent(episodeId: string, repoRoot: string, path: string, generation: string): boolean {
  const e = managedEpisode(episodeId);
  if (!e?.taskId) return false;
  if (hibernatedTaskOwningAny({ taskId: e.taskId, paths: [path] })) return false;
  const task = getTask(e.taskId);
  if (!task || episodeForTask(task)?.id !== e.id) return false;
  const reserved = openDb().prepare(`SELECT 1 FROM managed_episode_checkouts WHERE episode_id=? AND repo_root=? AND generation=?
    AND return_state IS NULL`).get(episodeId, repoRoot, generation);
  return !!reserved && taskCheckoutGeneration(task, repoRoot, path) === generation;
}

/** The generation a task currently binds at this repository and path, or null when it binds none. */
export function taskCheckoutGeneration(task: Task, repoRoot: string, path: string): string | null {
  const ref = taskRepoRefs(task).find(r => r.repoRoot === repoRoot && r.worktreePath === path);
  return ref ? checkoutGenerations(task)[ref.position] ?? null : null;
}

function ownedGenerationsMatch(e: ManagedEpisode): boolean {
  if (!e.taskId) return e.checkouts.length === 0;
  const task = getTask(e.taskId);
  if (!task || episodeForTask(task)?.id !== e.id) return false;
  const identities = checkoutGenerations(task);
  // A settled return released its generation; only the checkouts still reserved must match.
  const held = openDb().prepare("SELECT generation FROM managed_episode_checkouts WHERE episode_id=? AND return_state IS NULL").all(e.id);
  return held.length === taskRepoRefs(task).filter(ref => ref.worktreePath).length &&
    held.every(row => identities.includes(String(row.generation)));
}
export function claimEpisodeLaunch(id: string, receipt: string): boolean {
  return !!openDb().prepare(`UPDATE managed_episodes SET receipt=?,launcher=?,claim_state='unsubmitted',launcher_joined=0,submitted_at=NULL,resume_hook_at=NULL
    WHERE id=? AND state='recoverable' AND disposition IS NULL AND refusal IS NULL AND receipt IS NULL`).run(receipt, launcherIncarnation, id).changes;
}
export function authorizeEpisodeSubmission(id: string, receipt: string): boolean {
  const episode = managedEpisode(id);
  if (!episode || episode.receipt !== receipt || episode.claimState !== "unsubmitted") return false;
  validateEpisodeResume({ ...episode, receipt: null });
  return !!openDb().prepare(`UPDATE managed_episodes SET claim_state='uncertain',submitted_at=? WHERE id=? AND receipt=?
    AND state='recoverable' AND disposition IS NULL AND claim_state='unsubmitted' AND launcher=?`).run(Date.now(), id, receipt, launcherIncarnation).changes;
}
export function joinEpisodeLauncher(id: string, receipt: string): void {
  openDb().prepare("UPDATE managed_episodes SET launcher_joined=1 WHERE id=? AND receipt=? AND launcher=?").run(id, receipt, launcherIncarnation);
}
function managedRestoreOwner(sessionId: string) {
  return openDb().prepare("SELECT id, state FROM managed_episodes WHERE session_id=? AND refusal IS NULL AND state<>'superseded' ORDER BY rowid DESC LIMIT 1").get(sessionId);
}
export function managedRestoreState(sessionId: string): string | undefined {
  const owner = managedRestoreOwner(sessionId);
  return owner && String(owner.state);
}

/** A delivered episode may still be the task's binding after another episode took over the session. */
export function ownsDeliveredEpisode(sessionId: string, taskId: string, episodeId: string, state: "live" | "recoverable"): boolean {
  const owner = managedRestoreOwner(sessionId);
  if (owner?.id !== episodeId || owner.state !== state) return false;
  const episode = managedEpisode(episodeId);
  return !!episode && episode.taskId === taskId && !!episode.deliveryOutcome
    && !episode.receipt && !episode.claimState && !episode.disposition;
}

export const RECENT_CLOSED_EPISODE_LIMIT = 50;
/** An accepted episode in `ended`, looked up by id, not limited to the recent history window. */
export function episodeEnded(id: string): boolean {
  return !!openDb().prepare("SELECT 1 FROM managed_episodes WHERE id=? AND refusal IS NULL AND state='ended'").get(id);
}
export function episodeHistory(): ManagedEpisodeView[] {
  const db = openDb();
  // System residents (Copilot) stay out of fleet surfaces and cannot continue in a terminal,
  // so their episodes never surface in Session history or displace operator sessions from the window.
  // The daemon recovers or ends every other resident itself, so one that owns no checkout has
  // nothing to show either. One that does stays, marked, because its checkout may hold work.
  const residentEpisode = "COALESCE((SELECT kind FROM tasks WHERE id=task_id),'')='resident'";
  const nonSystem = `AND (task_id IS NULL OR task_id NOT IN (SELECT task_id FROM (${SYSTEM_RESIDENT_RUNS_SQL})))
    AND (task_id IS NULL OR NOT EXISTS (SELECT 1 FROM tasks WHERE id=task_id AND status='hibernated'))
    AND NOT (${residentEpisode} AND attachments='[]')`;
  const history = `SELECT ${columns}, ${residentEpisode} AS resident FROM managed_episodes`;
  const pending = db.prepare(`${history} WHERE refusal IS NULL AND state IN ('ending','recoverable') ${nonSystem} ORDER BY rowid DESC`).all();
  const closed = db.prepare(`${history} WHERE refusal IS NULL AND state='ended' ${nonSystem} ORDER BY shutdown_at DESC,rowid DESC LIMIT ?`)
    .all(RECENT_CLOSED_EPISODE_LIMIT);
  return [...pending, ...closed].map(row => {
    const view = episodeView(decodeEpisode(row));
    return row.resident ? { ...view, resident: true as const } : view;
  });
}
// Legacy SDK sessions can predate managed episodes. The SDK departure proofs
// use the durable driver identity for the session, independent of enrollment.
export async function runtimeDeparted(e: ManagedEpisode | { sessionId: string; source: { runtime: "sdk" } }, processSnapshot = listProcessesSnapshot,
  onPossibleChild?: Parameters<typeof confirmRetiredSdkProcessAbsence>[2],
  readOrigins?: Parameters<typeof confirmRetiredSdkProcessAbsence>[3]): Promise<boolean> {
  if (e.source.runtime === "sdk") {
    const departed = await retiredSdkChildrenDeparted(e.sessionId, processSnapshot);
    if (departed !== null) return departed;
    if (sdkRuntimeClosed(e.sessionId)) return true;
  }
  const expected = e.source.runtime === "sdk" ? getSdkSessionProcess(e.sessionId)
    : { pid: e.source.pid, startMs: e.source.startedAt };
  if (!expected?.pid || expected.pid <= 0) {
    if (e.source.runtime !== "sdk") return false;
    return confirmRetiredSdkProcessAbsence(e.sessionId, processSnapshot, onPossibleChild, readOrigins);
  }
  const snapshot = await processSnapshot();
  if (snapshot.unknownReason) return false;
  const proc = snapshot.processes.find(p => p.pid === expected.pid);
  if (!proc) return !snapshot.incompleteLifetimes;
  // A terminal can be discovered before its birth is readable. Its PID can
  // still prove exit by absence or zombie state, but cannot prove reuse alone.
  return proc.zombie === true || (expected.startMs != null && expected.startMs > 0 &&
    proc.startMs > 0 && proc.startMs !== expected.startMs);
}
/**
 * Whether the guard that claimed a resume lease has verifiably exited. Only absence of its PID
 * is proof: a PID that still answers holds, including a reused PID and an unreaped zombie on
 * macOS. On Linux `processGone` also counts an unreaped zombie as gone.
 */
export type ResumeGuardGone = (owner: { pid: number; startMs: number }) => boolean;
const resumeGuardGone: ResumeGuardGone = owner => processGone(owner.pid);

/** The receipt's lease once it may be reconciled, or null while its submitter can still return. */
function receiptLease(e: ManagedEpisode) {
  if (!e.receipt || !e.launcher) return null;
  // Only one daemon owns the state home. An old incarnation cannot call the backend
  // again. Any command it already handed off can only run this lease's one-use guard.
  // A submitter in this incarnation must still return, even if the guard has finished.
  const retired = e.launcher !== launcherIncarnation;
  if (!retired && !e.joined) return null;
  const lease = readResumeLease(managedResumeRoot(), e.receipt);
  if (lease.conversation !== `${e.source.agent}:${e.source.agentSessionId}`) return null;
  return { lease, retired, status: resumeLeaseStatus(lease) };
}

function releaseReceipt(e: ManagedEpisode): void {
  openDb().prepare(`UPDATE managed_episodes SET receipt=NULL,claim_state=NULL
    WHERE id=? AND receipt=? AND launcher=? AND (launcher_joined=1 OR launcher<>?)`)
    .run(e.id, e.receipt, e.launcher, launcherIncarnation);
}

/** Only the guarded backend can prove that a queued command can no longer start. */
export function reconcileManagedReceipt(e: ManagedEpisode): void {
  const reconciled = receiptLease(e);
  if (!reconciled) return;
  const { lease, retired, status } = reconciled;
  const expired = status.state === "pending" && status.deadline !== null && status.deadline <= Date.now();
  const mayRevoke = e.disposition || expired || (retired && status.state === "preparing");
  if (status.state !== "completed" && status.state !== "revoked" && !(mayRevoke && revokeResumeLease(lease))) return;
  releaseReceipt(e);
}

const RECEIPT_WAIT = "Waiting for the resume launcher and terminal guard to finish";

/**
 * Settle an ending episode's receipt whose lease its guard claimed but never completed, or say
 * what it still waits for. Returns null once the receipt is released.
 *
 * The claim is the lease's one-use decision, so once its guard has exited nothing can start
 * from it again. The guard completes its lease only when it can account for every descendant,
 * so a closed terminal, a killed guard or a descendant it could not rule out leaves the lease
 * claimed with nobody left to finish it. The agent the guard started may still be running
 * without having been adopted, and then the episode still names its earlier runtime, whose
 * departure proves nothing about this one. A complete inventory, with births read in UTC, must
 * show neither the agent the guard recorded when it spawned it (its PID, born no earlier than the
 * clock the guard read before that spawn) nor a live process that names the conversation's native id in its argv and
 * started after the lease. Every harness's `resumeArgvFor` passes that id, but an agent may
 * retitle itself (Pi reports `pi`), so the recorded PID is the identity that survives; the argv
 * match covers a guard that died before its record was written. Only the receipt is
 * released. The lease and its prepared home stay as the guard left them, and shutdown still
 * verifies the episode's own runtime departure and checkout occupancy before confirming.
 */
export async function settleAbandonedManagedReceipt(e: ManagedEpisode, processSnapshot = listProcessesSnapshot,
  guardGone: ResumeGuardGone = resumeGuardGone): Promise<string | null> {
  let reconciled;
  try { reconciled = receiptLease(e); } catch { return RECEIPT_WAIT; } // Retained for inspection.
  if (!e.disposition || !reconciled || reconciled.status.state !== "claimed" || !reconciled.status.owner) return RECEIPT_WAIT;
  const { lease, status } = reconciled;
  const guard = status.owner!.pid;
  if (!guardGone(status.owner!)) {
    return `Waiting for the terminal guard (PID ${guard}) of the resumed session to exit. Close the resumed agent in its terminal, then retry shutdown.`;
  }
  const nativeId = e.source.agentSessionId;
  let agent;
  try { agent = readResumeAgentLaunch(lease); } catch { return RECEIPT_WAIT; } // Retained for inspection.
  // UTC births: a local wall-clock read is ambiguous in the repeated hour of a DST change.
  const snapshot = await processSnapshot(undefined, {utcStart: true});
  if (!nativeId || snapshot.unknownReason || snapshot.incompleteLifetimes) {
    return `The terminal guard (PID ${guard}) of the resumed session exited, but the process list was incomplete, so the resumed agent's exit is not verified. Retry shutdown.`;
  }
  // ps rounds births down to whole seconds (on Linux, by up to two), so compare upper bounds.
  // The guard read its spawn time before spawning, so its agent cannot have started earlier.
  const bornBy = (p: { startMs: number }, at: number) => p.startMs <= 0 || psStartUpperBound(p.startMs) >= at;
  const survivor = snapshot.processes.find(p => !p.zombie && ((agent && p.pid === agent.pid && bornBy(p, agent.spawnedAt))
    || (bornBy(p, lease.createdAt) && p.command.includes(nativeId))));
  if (survivor) {
    return `The terminal guard (PID ${guard}) of the resumed session exited, but its agent (PID ${survivor.pid}) is still running. Close it in its terminal, then retry shutdown.`;
  }
  console.warn(`[managed episode] resume guard PID ${guard} for receipt ${lease.id} exited without completing`
    + ` its lease and no resumed agent remains; releasing the receipt of episode ${e.id} and retaining the lease for inspection`);
  releaseReceipt(e);
  return null;
}
// Emulator hooks may precede discovery and carry no pane handle. Pair their exact native
// identity with the claimed backend wrapper before attaching them to a discovered process.
export function witnessEpisodeResume(agent: string, nativeId: string, cwd: string, at: number): void {
  const db = openDb();
  const rows = db.prepare(`SELECT id FROM managed_episodes WHERE claim_state='uncertain'
    AND submitted_at<=? AND json_extract(source,'$.agent')=? AND json_extract(source,'$.agentSessionId')=?
    AND json_extract(source,'$.cwd')=?`).all(at, agent, nativeId, cwd);
  if (rows.length === 1) db.prepare("UPDATE managed_episodes SET resume_hook_at=? WHERE id=?").run(at, String(rows[0]!.id));
}

export function adoptManagedReceipt(session: Session, home: string, observedOwner: { pid: number; startMs: number } | undefined) {
  const receipt = basename(home);
  if (!isResumeLeaseId(receipt)) return null;
  const row = openDb().prepare("SELECT id,resume_hook_at FROM managed_episodes WHERE receipt=? AND claim_state='uncertain'").get(receipt);
  if (!row) return null;
  const e = managedEpisode(String(row.id));
  const nativeId = session.agentSessionId ?? (row.resume_hook_at ? e?.source.agentSessionId : null);
  if (!e || !nativeId || e.sessionId === session.id || e.source.agentSessionId !== nativeId ||
    e.source.agent !== session.agent || e.source.cwd !== session.cwd || sessionWorkEpisodeFor(session.id)) return null;
  const lease = readResumeLease(managedResumeRoot(), receipt);
  const backend = resumeLeaseStatus(lease);
  if (home !== lease.home || backend.state !== "claimed" || !observedOwner || backend.owner?.pid !== observedOwner.pid
    || backend.owner.startMs !== observedOwner.startMs) return null;
  return inTransaction(() => {
    const task = e.taskId ? getTask(e.taskId) : null;
    if (sessionWorkEpisodeFor(e.sessionId)?.episodeId !== e.id || (e.taskId && (!task || episodeForTask(task)?.id !== e.id))) return null;
    const changes = moveManagedEpisode(e, session, nativeId);
    if (task) {
      const updated = {...task, sessionId: session.id, updatedAt: Date.now()};
      changes.push({updated, displaced: upsertTask(updated)});
    }
    return { nativeId, changes };
  });
}

/** Only the verified transfer adopter or receipt owner may move a managed runtime. */
function moveManagedEpisode(e: ManagedEpisode, successor: Session, nativeId: string) {
  const changes = rebindWorkEpisodeSession(e.id, e.sessionId, successor.id, nativeId, e.taskId);
  const source = {...e.source, id: successor.id, runtime: successor.runtime, pid: successor.pid, startedAt: successor.startedAt};
  openDb().prepare(`UPDATE managed_episodes SET session_id=?,source=?,state=CASE WHEN disposition IS NULL THEN 'live' ELSE 'ending' END WHERE id=?`)
    .run(successor.id, JSON.stringify(source), e.id);
  // The outcome ledger's durable correction signal follows the conversation to its new session,
  // in this same transaction, so a completion before the next transcript scan is not read clean.
  if (featureEnabled(OUTCOME_LEDGER_FLAG_ID)) carrySessionRetroCorrection(e.sessionId, successor.id);
  return changes;
}

export function managedTransferSource(transfer: SessionTransfer): ManagedEpisode | null {
  const episode = transfer.facts.sourceEpisodeId ? managedEpisode(transfer.facts.sourceEpisodeId) : null;
  return episode && !episode.refusal && episode.sessionId === transfer.sourceSessionId ? episode : null;
}

export function adoptManagedTransfer(transfer: SessionTransfer, successor: Session) {
  const episode = managedTransferSource(transfer);
  if (!episode) return [];
  // The transfer coordinator only detaches active tasks. A verified task can still
  // own its episode and reserved checkout after delivery, until explicit Complete.
  const settled = episode.taskId && !transfer.taskId ? getTask(episode.taskId) : null;
  const carriesSettledTask = settled?.status === "done" && ownedGenerationsMatch(episode);
  if (episode.receipt || episode.disposition || (episode.taskId !== transfer.taskId && !carriesSettledTask) ||
      episode.source.agentSessionId !== successor.agentSessionId || sessionWorkEpisodeFor(successor.id)) {
    throw new Error("The managed work episode changed before terminal adoption");
  }
  const changes = moveManagedEpisode(episode, successor, transfer.facts.nativeId);
  if (carriesSettledTask) {
    const updated = {...settled, sessionId: successor.id, updatedAt: Date.now()};
    changes.push({updated, displaced: upsertTask(updated)});
  }
  return changes;
}

export function recordProvisionalCompletion(id: string, completedAt: number | null): void {
  openDb().prepare("UPDATE managed_episodes SET provisional_completed_at=? WHERE id=?").run(completedAt, id);
}

export function managedTransferRefusal(sourceId: string, taskId: string | null): string | null {
  const binding = sessionWorkEpisodeFor(sourceId);
  const episode = binding && managedEpisode(binding.episodeId);
  if (!episode || episode.sessionId !== sourceId || episode.refusal) return null;
  if (episode.disposition || episode.receipt) return "The managed episode is already ending or resuming";
  if (episode.taskId !== taskId) {
    const settled = episode.taskId && getTask(episode.taskId);
    if (taskId || !settled || settled.status !== "done" || !ownedGenerationsMatch(episode))
      return "The managed task binding is unavailable for terminal handoff";
  }
  return null;
}

export function recordEpisodeDelivery(id: string, task: Task): void {
  const changed = openDb().prepare(`UPDATE managed_episodes SET provisional_completed_at=NULL,delivery_at=?,delivery_outcome=?
    WHERE id=? AND session_id=? AND task_id=? AND refusal IS NULL AND state <> 'superseded'`)
    .run(task.completedAt, task.outcome, id, task.sessionId, task.id);
  if (!changed.changes) throw new Error("Episode changed before delivery could be recorded");
}

/** A successor awaiting passive conversation identity must not start a second work episode. */
export function awaitingReceiptAdoption(sessionId: string): boolean {
  return !!openDb().prepare(`SELECT 1 FROM managed_launches l JOIN managed_episodes e
    ON substr(l.home, -length(e.receipt)-1)='/'||e.receipt
    WHERE l.session_id=? AND e.session_id<>? AND e.claim_state='uncertain'`).get(sessionId, sessionId);
}

export function holdManagedShutdown(id: string, reason: string): void {
  openDb().prepare("UPDATE managed_episodes SET hold_reason=? WHERE id=? AND state='ending' AND hold_reason IS NOT ?")
    .run(reason, id, reason);
}
