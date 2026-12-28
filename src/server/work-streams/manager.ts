import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { CompleteWorkStream, CreateWorkStream, UpdateWorkStream } from "@shared/protocol.ts";
import { reportBucket } from "@shared/session.ts";
import { taskKindCreator } from "@shared/task.ts";
import { isVoicePracticeTask } from "@shared/voice-practice.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import type { ServerEvent, Session, Task, TaskStatus } from "@shared/types.ts";
import {
  EMPTY_WORK_STREAM_TASK_COUNTS,
  WORK_STREAM_ARCHIVED_NAME_GUIDANCE,
  WORK_STREAM_OPEN_CAP,
  WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT,
  WORK_STREAM_SNAPSHOT_OPEN_LIMIT,
  WORK_STREAM_TASKS_PAGE_LIMIT,
  formatAutoReopenMessage,
  shouldAutoReopenWorkStream,
  validateWorkStreamName,
  workStreamCompletionReadiness,
  type WorkStreamAutoReopenReason,
  type WorkStreamBacklogTaskRef,
  type WorkStreamCancelFailure,
  type WorkStreamCompleteResult,
  type WorkStreamCompletionBlocker,
  type WorkStreamDefaultCounts,
  type WorkStreamDeleteResult,
  type WorkStreamDetail,
  type WorkStreamOpenSession,
  type WorkStreamPage,
  type WorkStreamRecord,
  type WorkStreamReferenceDescriptor,
  type WorkStreamSessionCloseFailure,
  type WorkStreamSnapshot,
  type WorkStreamStatus,
  type WorkStreamSummary,
  type WorkStreamTaskHistoryPage,
} from "@shared/work-stream.ts";
import {
  getTask,
  inTransaction,
  mutateTaskWorkStreamInTx,
  openDb,
  setTaskWriteObserver,
  type TaskWriteTxEvent,
} from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { listScheduleWorkStreamReferences } from "../schedules/store.ts";
import { listTaskSourceWorkStreamReferences } from "../task-sources/config.ts";
import {
  WorkStreamReferenceCheckError,
  aggregateAllTaskCounts,
  aggregateTaskCountsForStream,
  archiveWorkStreamRow,
  computeStreamMembershipFingerprint,
  countWorkStreamsByStatus,
  decodeStreamTasksCursor,
  decodeWorkStreamListCursor,
  deleteWorkStreamRow,
  getSessionBoundTask,
  getWorkStreamByNameKey,
  getWorkStreamRow,
  insertWorkStreamRow,
  listAllOpenWorkStreams,
  listArchivedWorkStreamsPage,
  listEnsembleLaunchReferences,
  listOpenWorkStreamIds,
  listOpenWorkStreamsPage,
  listSessionBoundTasks,
  listStreamNonTerminalTaskMembers,
  listStreamTaskHistoryPage,
  listTouchedReposForStream,
  mintWorkStreamId,
  movePrunedTaskMembership,
  reconcileNonTerminalArchivedStreamsInTx,
  reopenWorkStreamRow,
  streamHasAnyTaskRow,
  updateWorkStreamRow,
  validateExplicitWorkStreamSelection,
  type ArchivedStreamCursor,
  type BoundTaskSessionRow,
  type DetailedTaskCounts,
  type OpenStreamCursor,
} from "./store.ts";

type WorkStreamMoveResult = { taskId: string } & (
  | { status: "moved" | "already_there" | "not_found" }
  | { status: "refused"; reason: string }
);

export type WorkStreamEventEmitter = (event: ServerEvent) => void;

export interface WorkStreamRegistryPort {
  sessionList(): Session[];
  getSession(id: string): Session | undefined;
  getTask(id: string): Task | undefined;
  publishPersistedTask(task: Task, displaced: readonly string[]): void;
  refreshSessionWorkStream?(sessionId: string, taskId: string, workStreamId: string | null): void;
  resyncAllSessionTasks?(): void;
  emitWorkStreamEvent(event: ServerEvent): void;
}

export interface WorkStreamManagerOptions {
  /** Override feature flag check in unit tests if needed; defaults to `featureEnabled(WORK_STREAMS_FLAG_ID)`. */
  isEnabled?: () => boolean;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /**
   * Transactional reference checker invoked inside `DELETE /api/work-streams/:id` before deleting.
   * Phase 3 plugs in recurring missions and task sources (including paused/disabled ones).
   */
  checkReferences?: (d: DatabaseSync, streamId: string) => WorkStreamReferenceDescriptor[];
  /**
   * Optional test hook invoked inside the reconciliation transaction to verify rollback/retry behavior.
   */
  beforeReconcileCommit?: (d: DatabaseSync) => void;
  /**
   * Optional test hook invoked before computing a live snapshot projection to verify
   * post-commit failure containment and full-window recovery.
   */
  beforeSnapshotCompute?: () => void;
}

export type WorkStreamSessionCloser = (
  session: Session,
  expectedTaskId: string,
) => Promise<{ ok: true } | { ok: false; error: string }>;

export type WorkStreamTaskCanceller = (
  taskId: string,
) => Promise<{ ok: boolean; error?: string }>;

export type WorkStreamCreateOutcome =
  | { ok: true; stream: WorkStreamSummary }
  | { ok: false; status: 400 | 404 | 409; reason: "disabled" | "invalid_name" | "duplicate_name" | "archived_name" | "open_cap"; error: string; existingId?: string };

export type WorkStreamUpdateOutcome =
  | { ok: true; stream: WorkStreamSummary }
  | { ok: false; status: 400 | 404 | 409; reason: "disabled" | "not_found" | "invalid_name" | "duplicate_name" | "archived_name"; error: string; existingId?: string };

export type WorkStreamReopenOutcome =
  | { ok: true; stream: WorkStreamSummary }
  | { ok: false; status: 404 | 409; reason: "disabled" | "not_found" | "already_open" | "open_cap"; error: string };

interface SessionLiveFact {
  streamId: string | null;
  needsYou: boolean;
}

function summarizeCounts(detailed: DetailedTaskCounts | undefined) {
  if (!detailed) return { ...EMPTY_WORK_STREAM_TASK_COUNTS };
  return {
    backlog: detailed.backlog,
    active: detailed.active,
    hibernated: detailed.hibernated,
    done: detailed.done,
    failed: detailed.failed,
    cancelled: detailed.cancelled,
  };
}

function isSystemResidentSession(session: Session, registry: WorkStreamRegistryPort): boolean {
  if (session.task?.kind === "resident") {
    const task = registry.getTask(session.task.id);
    if (task?.systemResident) return true;
  }
  return false;
}

/**
 * Daemon owner of Work streams: lifecycle, durable membership reconciliation, safe completion,
 * bounded reconnect projection, and transactional auto-reopen.
 */
export class WorkStreamManager {
  private readonly isEnabled: () => boolean;
  private readonly now: () => number;
  private checkReferences: (d: DatabaseSync, streamId: string) => WorkStreamReferenceDescriptor[];
  private beforeReconcileCommit?: (d: DatabaseSync) => void;
  private beforeSnapshotCompute?: () => void;

  private projectionReady = false;
  private pendingLiveSeed = false;
  private reconciling = false;
  private lastSessionRecoveryAttemptAt = -Infinity;
  private deferredReopens = new Map<string, WorkStreamAutoReopenReason>();
  private cachedSnapshot: WorkStreamSnapshot | null = null;
  private lastPublishedSnapshot: WorkStreamSnapshot | null = null;
  private boundBySessionCache: Map<string, BoundTaskSessionRow> | null = null;
  private liveSessions = new Map<string, SessionLiveFact>();

  // Transaction-scoped staging buffer flushed only after outermost COMMIT, cleared on ROLLBACK.
  private pendingDirty = new Set<string | null>();
  private pendingReopens = new Map<string, WorkStreamAutoReopenReason>();
  private pendingSessionBindingInvalidated = false;

  private readonly detachObserver: () => void;

  constructor(
    private readonly registry: WorkStreamRegistryPort,
    options: WorkStreamManagerOptions = {},
  ) {
    this.isEnabled = options.isEnabled ?? (() => featureEnabled(WORK_STREAMS_FLAG_ID));
    this.now = options.now ?? (() => Date.now());
    this.checkReferences = options.checkReferences ?? (() => []);
    this.beforeReconcileCommit = options.beforeReconcileCommit;
    this.beforeSnapshotCompute = options.beforeSnapshotCompute;

    this.detachObserver = setTaskWriteObserver({
      onWrite: (d, event) => this.handleTaskWriteInTx(d, event),
      onCommit: () => this.handleTransactionCommit(),
      onRollback: () => this.handleTransactionRollback(),
    });
  }

  /** Stop observing DB writes (used during daemon shutdown or test cleanup). */
  dispose(): void {
    this.detachObserver();
  }

  /** Plug in a transactional reference checker (used by Phase 3 schedules/task sources and unit tests). */
  setReferenceChecker(
    checker: (d: DatabaseSync, streamId: string) => WorkStreamReferenceDescriptor[],
  ): void {
    this.checkReferences = checker;
  }

  /** Whether the `work-streams` preview flag is currently active. */
  enabled(): boolean {
    return this.isEnabled();
  }

  /**
   * Reconcile durable archived streams with non-terminal tasks on daemon startup when enabled.
   * When disabled, does nothing and leaves reconciliation deferred until the flag is enabled.
   */
  reconcileOnStartup(): void {
    if (!this.isEnabled()) {
      this.projectionReady = false;
      this.pendingLiveSeed = false;
      this.deferredReopens.clear();
      this.cachedSnapshot = null;
      this.lastPublishedSnapshot = null;
      return;
    }
    this.reconcileNow(false);
  }

  /**
   * Respond to live `work-streams` feature flag changes across open windows.
   * - Turning OFF clears cached projection and notifies all windows with `flag_disabled`.
   * - Turning ON reconciles non-terminal archived streams in SQLite before seeding all windows,
   *   emitting one-time `autoReopen` notices for any streams reopened by that transition.
   *   If reconciliation rolls back, `pendingLiveSeed` stays armed so the subsequent retry
   *   publishes the live seed, reconciliation notices, and session summary resync once commit succeeds.
   */
  handleFeatureFlagChanged(): void {
    if (!this.isEnabled()) {
      const wasReady =
        this.projectionReady || this.cachedSnapshot !== null || this.lastPublishedSnapshot !== null;
      this.projectionReady = false;
      this.pendingLiveSeed = false;
      this.deferredReopens.clear();
      this.cachedSnapshot = null;
      this.lastPublishedSnapshot = null;
      this.boundBySessionCache = null;
      this.liveSessions.clear();
      if (wasReady) {
        this.registry.emitWorkStreamEvent({
          type: "work_stream_remove",
          id: "*",
          reason: "flag_disabled",
        });
      }
      this.registry.resyncAllSessionTasks?.();
      return;
    }
    if (this.projectionReady) return;
    this.pendingLiveSeed = true;
    this.reconcileNow(true);
  }

  /**
   * Gate stream reads and snapshot publication until reconciliation has succeeded.
   * If a prior reconciliation rolled back, this retries from durable SQLite state.
   */
  ensureReady(): boolean {
    if (!this.isEnabled()) {
      this.projectionReady = false;
      this.pendingLiveSeed = false;
      this.deferredReopens.clear();
      this.cachedSnapshot = null;
      this.lastPublishedSnapshot = null;
      return false;
    }
    if (this.projectionReady && this.cachedSnapshot !== null) return true;
    this.reconcileNow(this.pendingLiveSeed);
    return this.projectionReady;
  }

  private reconcileNow(emitLiveSeed: boolean): void {
    const shouldEmitLiveSeed = emitLiveSeed || this.pendingLiveSeed;
    const now = this.now();
    this.reconciling = true;
    try {
      const transitions = inTransaction(() => {
        const d = openDb();
        const reopened = reconcileNonTerminalArchivedStreamsInTx(d, now);
        this.beforeReconcileCommit?.(d);
        return reopened;
      });

      // Stage committed reconciliation transitions BEFORE resync/snapshot computation so a
      // post-commit failure cannot lose their one-time auto-reopen notices on a later retry.
      for (const item of transitions) {
        if (this.deferredReopens.has(item.streamId)) continue;
        this.deferredReopens.set(item.streamId, {
          kind: "reconciled",
          streamId: item.streamId,
          streamName: item.streamName,
          taskId: item.taskId,
          taskTitle: item.taskTitle,
          message: formatAutoReopenMessage(item.streamName, item.taskTitle, "reconciled"),
        });
      }

      this.boundBySessionCache = null;
      if (shouldEmitLiveSeed) {
        this.registry.resyncAllSessionTasks?.();
      }
      const prevPublished = this.lastPublishedSnapshot;
      const next = this.computeSnapshot();
      this.projectionReady = true;
      this.pendingLiveSeed = false;
      const reopenMap = new Map(this.deferredReopens);
      this.deferredReopens.clear();
      this.cachedSnapshot = next;
      this.lastPublishedSnapshot = next;

      if (!shouldEmitLiveSeed) {
        if (reopenMap.size === 0) return;
        const windowById = new Map<string, WorkStreamSummary>();
        for (const s of [...next.open, ...next.archived]) windowById.set(s.id, s);
        const envelope = this.windowEnvelope(next);
        for (const autoReopen of reopenMap.values()) {
          const summary = windowById.get(autoReopen.streamId);
          this.registry.emitWorkStreamEvent({
            type: "work_stream_upsert",
            ...(summary ? { stream: summary } : {}),
            affectedId: autoReopen.streamId,
            ...envelope,
            invalidatePages: true,
            autoReopen,
          });
        }
        return;
      }

      this.publishWindowDiff(prevPublished, next, reopenMap, { fullWindow: true });
    } finally {
      this.reconciling = false;
    }
  }

  // ---- transactional task write observer ----

  private handleTaskWriteInTx(d: DatabaseSync, event: TaskWriteTxEvent): void {
    this.pendingDirty.add(event.oldWorkStreamId);
    this.pendingDirty.add(event.newWorkStreamId);
    this.pendingSessionBindingInvalidated = true;

    if (!this.isEnabled() || event.deleted || !event.newWorkStreamId || !event.newStatus) {
      return;
    }

    const row = getWorkStreamRow(event.newWorkStreamId, d);
    if (!row) return;

    if (!shouldAutoReopenWorkStream(row.status, event.newStatus, event.isNew)) {
      return;
    }

    const reopened = reopenWorkStreamRow(d, row.id, event.now);
    if (reopened && !this.pendingReopens.has(row.id)) {
      const kind = event.isNew ? "task_inherited" : "task_resumed";
      this.pendingReopens.set(row.id, {
        kind,
        streamId: row.id,
        streamName: row.name,
        taskId: event.taskId,
        taskTitle: event.taskTitle,
        message: formatAutoReopenMessage(row.name, event.taskTitle, kind),
      });
    }
  }

  private handleTransactionCommit(): void {
    const dirty = new Set(this.pendingDirty);
    const reopens = new Map(this.pendingReopens);
    const bindingChanged = this.pendingSessionBindingInvalidated;
    this.pendingDirty.clear();
    this.pendingReopens.clear();
    this.pendingSessionBindingInvalidated = false;

    if (bindingChanged) {
      this.boundBySessionCache = null;
    }
    if (!this.isEnabled()) return;
    if (dirty.size === 0 && reopens.size === 0) return;
    this.tryRefreshAndEmit(dirty, reopens);
  }

  /**
   * Contain post-commit projection refresh and reconciliation failures so already-committed
   * durable mutations (task writes, stream CRUD/completion, session updates) are never
   * misreported as failed. Preserves deferred auto-reopen notices and schedules a full-window
   * resync diffed against `lastPublishedSnapshot` once projection recovers.
   */
  private tryRefreshAndEmit(
    dirty: Set<string | null>,
    reopens: Map<string, WorkStreamAutoReopenReason>,
  ): void {
    if (!this.isEnabled()) return;
    if (!this.projectionReady) {
      for (const [id, reason] of reopens) {
        if (!this.deferredReopens.has(id)) {
          this.deferredReopens.set(id, reason);
        }
      }
      try {
        this.reconcileNow(false);
      } catch (err) {
        console.error("[work-streams] post-commit reconciliation retry failed:", err);
      }
      return;
    }
    try {
      this.refreshAndEmit(dirty, reopens);
    } catch (err) {
      console.error("[work-streams] post-commit projection refresh failed:", err);
      for (const [id, reason] of reopens) {
        if (!this.deferredReopens.has(id)) {
          this.deferredReopens.set(id, reason);
        }
      }
      this.projectionReady = false;
      this.pendingLiveSeed = true;
      this.cachedSnapshot = null;
    }
  }

  private cachedLiveSessionCountsFor(streamId: string): { openSessions: number; needsYou: number } {
    let openSessions = 0;
    let needsYou = 0;
    for (const fact of this.liveSessions.values()) {
      if (fact.streamId !== streamId) continue;
      openSessions += 1;
      if (fact.needsYou) needsYou += 1;
    }
    return { openSessions, needsYou };
  }

  private buildCommittedSummary(
    record: WorkStreamRecord,
    counts: DetailedTaskCounts,
  ): WorkStreamSummary {
    const sc = this.cachedLiveSessionCountsFor(record.id);
    return {
      id: record.id,
      name: record.name,
      color: record.color,
      status: record.status,
      firstTaskAt: record.firstTaskAt,
      createdAt: record.createdAt,
      archivedAt: record.archivedAt,
      updatedAt: record.updatedAt,
      counts: summarizeCounts(counts),
      openSessions: sc.openSessions,
      needsYou: sc.needsYou,
    };
  }

  private readCommittedSummary(id: string, fallback: WorkStreamSummary): WorkStreamSummary {
    if (!this.isEnabled() || !this.projectionReady) return fallback;
    try {
      return this.getDetail(id)?.stream ?? fallback;
    } catch {
      return fallback;
    }
  }

  private handleTransactionRollback(): void {
    this.pendingDirty.clear();
    this.pendingReopens.clear();
    this.pendingSessionBindingInvalidated = false;
  }

  // ---- live session / attention observation ----

  /**
   * Called by Registry on `session_upsert`. Performs O(1) check against cached session facts
   * so unchanged session heartbeats never touch SQLite or emit SSE frames.
   * When projection is unready after a failed refresh, triggers a rate-limited recovery retry
   * so open-session and needs-you counts do not stay stale until the next task write.
   */
  observeSessionUpsert(session: Session): void {
    if (!this.isEnabled()) return;
    if (!this.projectionReady) {
      this.tryBoundedSessionRecovery();
      return;
    }
    if (session.state === "exited" || isSystemResidentSession(session, this.registry)) {
      this.observeSessionRemove(session.id);
      return;
    }
    const allSessions = this.registry.sessionList();
    const binding = this.resolveVerifiedSessionBinding(session);
    const streamId = binding?.workStreamId ?? null;
    const needsYou = reportBucket(session, allSessions) === "needs-you";
    const prev = this.liveSessions.get(session.id);
    if (prev && prev.streamId === streamId && prev.needsYou === needsYou) {
      return;
    }
    this.liveSessions.set(session.id, { streamId, needsYou });
    const dirty = new Set<string | null>([streamId]);
    if (prev) dirty.add(prev.streamId);
    this.tryRefreshAndEmit(dirty, new Map());
  }

  /** Called by Registry on `session_remove`. */
  observeSessionRemove(sessionId: string): void {
    if (!this.isEnabled()) {
      this.liveSessions.delete(sessionId);
      return;
    }
    if (!this.projectionReady) {
      this.liveSessions.delete(sessionId);
      this.tryBoundedSessionRecovery();
      return;
    }
    const prev = this.liveSessions.get(sessionId);
    if (!prev) return;
    this.liveSessions.delete(sessionId);
    this.tryRefreshAndEmit(new Set<string | null>([prev.streamId]), new Map());
  }

  private tryBoundedSessionRecovery(): void {
    if (this.reconciling) return;
    const now = this.now();
    if (now - this.lastSessionRecoveryAttemptAt < 2_000) return;
    this.lastSessionRecoveryAttemptAt = now;
    this.tryRefreshAndEmit(new Set(), new Map());
  }

  private boundBySession(): Map<string, BoundTaskSessionRow> {
    if (!this.boundBySessionCache) {
      const map = new Map<string, BoundTaskSessionRow>();
      for (const row of listSessionBoundTasks()) {
        map.set(row.sessionId, row);
      }
      this.boundBySessionCache = map;
    }
    return this.boundBySessionCache;
  }

  /**
   * Single authoritative verified session-to-task binding resolver used by session counts,
   * completion dialog open-session lists, and post-archive session close revalidation.
   *
   * - Excludes system residents and resident-kind tasks (always Default, never close-eligible).
   * - Prefers authoritative durable `tasks.session_id` bindings over potentially stale
   *   `session.task` summaries (critical when a pruned terminal task moves between streams).
   * - Never infers membership from `cwd`.
   */
  private resolveVerifiedSessionBinding(
    session: Session,
    options: { fresh?: boolean } = {},
  ): {
    taskId: string;
    taskTitle: string;
    taskStatus: TaskStatus;
    workStreamId: string | null;
    repoRoot: string | null;
  } | null {
    if (isSystemResidentSession(session, this.registry)) return null;
    const durable = options.fresh
      ? getSessionBoundTask(session.id)
      : this.boundBySession().get(session.id) ?? null;
    if (durable) {
      const liveTask = this.registry.getTask(durable.taskId);
      if (liveTask?.kind === "resident" || session.task?.kind === "resident") return null;
      return {
        taskId: durable.taskId,
        taskTitle: liveTask?.title ?? durable.title,
        taskStatus: liveTask?.status ?? durable.status,
        workStreamId: durable.workStreamId,
        repoRoot: session.repoRoot ?? liveTask?.repoRoot ?? durable.repoRoot ?? null,
      };
    }
    if (session.task?.boundToSession) {
      if (session.task.kind === "resident") return null;
      const liveTask = this.registry.getTask(session.task.id);
      if (!liveTask || liveTask.kind === "resident" || liveTask.sessionId !== session.id) return null;
      return {
        taskId: liveTask.id,
        taskTitle: liveTask.title,
        taskStatus: liveTask.status,
        workStreamId: liveTask.workStreamId ?? null,
        repoRoot: session.repoRoot ?? liveTask.repoRoot ?? null,
      };
    }
    return null;
  }

  private liveSessionAggregates(): Map<string | null, { openSessions: number; needsYou: number }> {
    const counts = new Map<string | null, { openSessions: number; needsYou: number }>();
    const allSessions = this.registry.sessionList();
    const nextLive = new Map<string, SessionLiveFact>();

    for (const session of allSessions) {
      if (session.state === "exited" || isSystemResidentSession(session, this.registry)) continue;
      const binding = this.resolveVerifiedSessionBinding(session);
      const streamId = binding?.workStreamId ?? null;
      const needsYou = reportBucket(session, allSessions) === "needs-you";
      nextLive.set(session.id, { streamId, needsYou });
      let bucket = counts.get(streamId);
      if (!bucket) {
        bucket = { openSessions: 0, needsYou: 0 };
        counts.set(streamId, bucket);
      }
      bucket.openSessions += 1;
      if (needsYou) bucket.needsYou += 1;
    }
    this.liveSessions = nextLive;
    return counts;
  }

  // ---- snapshot & projection ----

  /**
   * Bounded reconnect snapshot (`<= 72 KiB` UTF-8 JSON), or `undefined` when disabled.
   * Serves directly from the maintained in-memory cache with zero per-session DB scans.
   */
  snapshot(): WorkStreamSnapshot | undefined {
    if (!this.ensureReady()) return undefined;
    return this.cachedSnapshot ?? undefined;
  }

  private buildSummary(
    record: WorkStreamRecord,
    taskCounts: Map<string | null, DetailedTaskCounts>,
    sessionCounts: Map<string | null, { openSessions: number; needsYou: number }>,
  ): WorkStreamSummary {
    const sc = sessionCounts.get(record.id);
    return {
      id: record.id,
      name: record.name,
      color: record.color,
      status: record.status,
      firstTaskAt: record.firstTaskAt,
      createdAt: record.createdAt,
      archivedAt: record.archivedAt,
      updatedAt: record.updatedAt,
      counts: summarizeCounts(taskCounts.get(record.id)),
      openSessions: sc?.openSessions ?? 0,
      needsYou: sc?.needsYou ?? 0,
    };
  }

  private buildDefaultCounts(
    taskCounts: Map<string | null, DetailedTaskCounts>,
    sessionCounts: Map<string | null, { openSessions: number; needsYou: number }>,
  ): WorkStreamDefaultCounts {
    const sc = sessionCounts.get(null);
    return {
      ...summarizeCounts(taskCounts.get(null)),
      openSessions: sc?.openSessions ?? 0,
      needsYou: sc?.needsYou ?? 0,
    };
  }

  private computeOffPageNeedsYou(
    openWindowIds: Set<string>,
    sessionCounts: Map<string | null, { openSessions: number; needsYou: number }>,
    d: DatabaseSync = openDb(),
  ): number {
    const allOpenIds = listOpenWorkStreamIds(d);
    let total = 0;
    for (const id of allOpenIds) {
      if (openWindowIds.has(id)) continue;
      total += sessionCounts.get(id)?.needsYou ?? 0;
    }
    return total;
  }

  private computeSnapshot(d: DatabaseSync = openDb()): WorkStreamSnapshot {
    this.beforeSnapshotCompute?.();
    const taskCounts = aggregateAllTaskCounts(d);
    const sessionCounts = this.liveSessionAggregates();
    const totals = countWorkStreamsByStatus(d);
    const openPage = listOpenWorkStreamsPage(null, WORK_STREAM_SNAPSHOT_OPEN_LIMIT, d);
    const archivedPage = listArchivedWorkStreamsPage(null, WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT, d);
    const open = openPage.records.map((r) => this.buildSummary(r, taskCounts, sessionCounts));
    const archived = archivedPage.records.map((r) => this.buildSummary(r, taskCounts, sessionCounts));
    const openWindowIds = new Set(open.map((s) => s.id));
    const offPageNeedsYou = this.computeOffPageNeedsYou(openWindowIds, sessionCounts, d);
    return {
      open,
      archived,
      defaultCounts: this.buildDefaultCounts(taskCounts, sessionCounts),
      totals,
      openCursor: openPage.nextCursor,
      archivedCursor: archivedPage.nextCursor,
      offPageNeedsYou,
    };
  }

  private windowEnvelope(snapshot: WorkStreamSnapshot) {
    return {
      defaultCounts: snapshot.defaultCounts,
      totals: snapshot.totals,
      openCursor: snapshot.openCursor,
      archivedCursor: snapshot.archivedCursor,
      offPageNeedsYou: snapshot.offPageNeedsYou,
    };
  }

  /**
   * Single live-window reconciliation publisher shared by ordinary delta refreshes
   * (`refreshAndEmit`) and full-window live seeds / recovery (`reconcileNow`).
   *
   * Ordering invariant:
   * 1. Emit `work_stream_remove` for ids in `prev` absent from `next` (evicted or deleted).
   * 2. Emit `work_stream_upsert` for status-changing transitions BEFORE steady/new refills so
   *    browser reducers vacate departing status windows before applying the 50/20 cap.
   * 3. Emit one-time off-page `autoReopen` notices (`!nextById.has(id)`).
   * 4. Emit off-page dirty invalidations or an empty/envelope-only upsert when needed.
   */
  private publishWindowDiff(
    prev: WorkStreamSnapshot | null,
    next: WorkStreamSnapshot,
    reopens: Map<string, WorkStreamAutoReopenReason>,
    options: { fullWindow: boolean; dirty?: Set<string | null> },
  ): void {
    const prevById = new Map<string, WorkStreamSummary>();
    if (prev) {
      for (const s of prev.open) prevById.set(s.id, s);
      for (const s of prev.archived) prevById.set(s.id, s);
    }
    const nextById = new Map<string, WorkStreamSummary>();
    for (const s of next.open) nextById.set(s.id, s);
    for (const s of next.archived) nextById.set(s.id, s);

    const envelope = this.windowEnvelope(next);
    const envelopeChanged =
      !prev ||
      JSON.stringify(prev.defaultCounts) !== JSON.stringify(next.defaultCounts) ||
      prev.totals.open !== next.totals.open ||
      prev.totals.archived !== next.totals.archived ||
      prev.openCursor !== next.openCursor ||
      prev.archivedCursor !== next.archivedCursor ||
      prev.offPageNeedsYou !== next.offPageNeedsYou;

    const membershipChanged =
      options.fullWindow ||
      !prev ||
      prev.totals.open !== next.totals.open ||
      prev.totals.archived !== next.totals.archived ||
      prev.openCursor !== next.openCursor ||
      prev.archivedCursor !== next.archivedCursor;

    const emittedIds = new Set<string>();
    let emittedAny = false;

    // 1. Removals FIRST (evictions and deletions), so reducers enforce caps cleanly before upserts.
    if (prev) {
      for (const id of prevById.keys()) {
        if (nextById.has(id)) continue;
        const stillExists = getWorkStreamRow(id) !== null;
        this.registry.emitWorkStreamEvent({
          type: "work_stream_remove",
          id,
          reason: stillExists ? "evicted" : "deleted",
          ...envelope,
          invalidatePages: true,
        });
        emittedIds.add(id);
        emittedAny = true;
      }
    }

    // 2. Upserts for the bounded window, emitting status-changing transitions FIRST so browser
    // reducers vacate departing status windows before refilling cap slots.
    const nextWindowSummaries = [...next.open, ...next.archived];
    const statusTransitions: WorkStreamSummary[] = [];
    const steadyOrNew: WorkStreamSummary[] = [];
    for (const summary of nextWindowSummaries) {
      const before = prevById.get(summary.id);
      if (before && before.status !== summary.status) {
        statusTransitions.push(summary);
      } else {
        steadyOrNew.push(summary);
      }
    }
    for (const summary of [...statusTransitions, ...steadyOrNew]) {
      const before = prevById.get(summary.id);
      const reopen = reopens.get(summary.id);
      const changed =
        options.fullWindow ||
        !before ||
        JSON.stringify(before) !== JSON.stringify(summary) ||
        Boolean(reopen);
      if (!changed) continue;
      this.registry.emitWorkStreamEvent({
        type: "work_stream_upsert",
        stream: summary,
        affectedId: summary.id,
        ...envelope,
        invalidatePages: membershipChanged,
        ...(reopen ? { autoReopen: reopen } : {}),
      });
      emittedIds.add(summary.id);
      emittedAny = true;
    }

    // 3. One-time auto-reopen notices for off-page streams (beyond the first 50 open).
    for (const [id, reopen] of reopens) {
      if (nextById.has(id)) continue;
      this.registry.emitWorkStreamEvent({
        type: "work_stream_upsert",
        affectedId: id,
        ...envelope,
        invalidatePages: true,
        autoReopen: reopen,
      });
      emittedIds.add(id);
      emittedAny = true;
    }

    // 4. Off-page dirty stream invalidations so paged UI lists refresh even if page 1 didn't change.
    if (options.dirty) {
      for (const dirtyId of options.dirty) {
        if (dirtyId === null || nextById.has(dirtyId) || emittedIds.has(dirtyId)) continue;
        this.registry.emitWorkStreamEvent({
          type: "work_stream_upsert",
          affectedId: dirtyId,
          ...envelope,
          invalidatePages: true,
        });
        emittedIds.add(dirtyId);
        emittedAny = true;
      }
    }

    // 5. Empty-window seed or Default/envelope-only delta when no named summary was emitted.
    if (options.fullWindow ? nextWindowSummaries.length === 0 : !emittedAny && envelopeChanged) {
      this.registry.emitWorkStreamEvent({
        type: "work_stream_upsert",
        affectedId: null,
        ...envelope,
        invalidatePages: membershipChanged,
      });
    }
  }

  private refreshAndEmit(
    dirty: Set<string | null>,
    reopens: Map<string, WorkStreamAutoReopenReason>,
  ): void {
    // Never rebuild or publish projections while the preview flag is off (e.g. an in-flight
    // async operation completing after the operator disabled Work streams).
    if (!this.isEnabled()) return;
    const prev = this.cachedSnapshot ?? this.lastPublishedSnapshot;
    const next = this.computeSnapshot();
    this.cachedSnapshot = next;
    this.lastPublishedSnapshot = next;
    this.publishWindowDiff(prev, next, reopens, { fullWindow: false, dirty });
  }

  // ---- explicit target validation (used by TaskManager & EnsembleManager) ----

  /**
   * Validate an explicit operator `workStreamId` selection (Dispatch, Update, Bulk update, Ensemble).
   * - `undefined` means omitted (caller chooses inheritance or Default).
   * - While the flag is off, any explicit selection (`workStreamId !== undefined`) is refused.
   * - While on, `null` selects Default; an id must reference an existing OPEN stream.
   */
  validateExplicitSelection(
    workStreamId: string | null | undefined,
  ): { ok: true; workStreamId: string | null | undefined } | { ok: false; error: string } {
    if (workStreamId === undefined) return { ok: true, workStreamId: undefined };
    const validated = validateExplicitWorkStreamSelection(workStreamId, {
      isEnabled: this.isEnabled,
      ensureReady: () => this.ensureReady(),
    });
    return validated.ok
      ? { ok: true, workStreamId: validated.workStreamId }
      : { ok: false, error: validated.error };
  }

  /**
   * Move a pruned terminal task row (already evicted from Registry.tasks) durably in SQLite
   * without resurrecting worktrees or memory entries. Uses the shared `mutateTaskWorkStreamInTx`
   * writer so `first_task_at`, binding invalidation, and stream event emission run uniformly,
   * and synchronizes any still-open session bound to that pruned task.
   */
  movePrunedTask(
    taskId: string,
    targetWorkStreamId: string | null,
  ): { ok: true } | { ok: false; error: string } {
    return movePrunedTaskMembership({
      taskId,
      targetWorkStreamId,
      now: this.now(),
      isEnabled: this.isEnabled,
      ensureReady: () => {
        this.ensureReady();
      },
      refreshSession: (sessionId, movedTaskId, streamId) => {
        this.registry.refreshSessionWorkStream?.(sessionId, movedTaskId, streamId);
      },
    });
  }

  /**
   * Move exactly the selected tasks, including durable history off the board. A stream
   * assignment changes no work unit or session binding. Commit the eligible moves together
   * and use the same task and session projections as the dashboard.
   */
  moveTasks(taskIds: readonly string[], target: string | null): WorkStreamMoveResult[] {
    this.ensureReady();
    const now = this.now();
    const moved: Array<{ taskId: string; sessionId: string | null }> = [];
    const results = inTransaction(() => {
      const d = openDb();
      const selection = validateExplicitWorkStreamSelection(target, { db: d, isEnabled: this.isEnabled });
      return taskIds.map((taskId): WorkStreamMoveResult => {
        const task = getTask(taskId);
        if (!task) return { taskId, status: "not_found" };
        if (!selection.ok) return { taskId, status: "refused", reason: selection.error };
        if (taskKindCreator(task.kind) === "resident-launch") {
          return { taskId, status: "refused", reason: "Resident tasks stay in Default and cannot be moved." };
        }
        if (isVoicePracticeTask(task)) {
          return { taskId, status: "refused", reason: "Voice practice manages this task." };
        }
        if (task.workStreamId === target) return { taskId, status: "already_there" };
        const updated = mutateTaskWorkStreamInTx(d, { taskId, newWorkStreamId: target, now });
        if (!updated) return { taskId, status: "not_found" };
        moved.push({ taskId, sessionId: updated.sessionId });
        return { taskId, status: "moved" };
      });
    });
    for (const { taskId, sessionId } of moved) {
      const task = this.registry.getTask(taskId);
      if (task) this.registry.publishPersistedTask({ ...task, workStreamId: target, updatedAt: now }, []);
      else if (sessionId) this.registry.refreshSessionWorkStream?.(sessionId, taskId, target);
    }
    return results;
  }

  // ---- operator reads ----

  listPage(
    status: WorkStreamStatus,
    cursorRaw?: string | null,
  ): { ok: true; page: WorkStreamPage } | { ok: false; status: 400; error: string } {
    this.ensureReady();
    let decodedCursor: OpenStreamCursor | ArchivedStreamCursor | null = null;
    if (cursorRaw !== undefined && cursorRaw !== null && cursorRaw !== "") {
      const decoded = decodeWorkStreamListCursor(status, cursorRaw);
      if (!decoded.ok) return { ok: false, status: 400, error: decoded.error };
      decodedCursor = decoded.cursor;
    }
    const d = openDb();
    const taskCounts = aggregateAllTaskCounts(d);
    const sessionCounts = this.liveSessionAggregates();
    const totals = countWorkStreamsByStatus(d);
    const page =
      status === "open"
        ? listOpenWorkStreamsPage(decodedCursor as OpenStreamCursor | null, WORK_STREAM_SNAPSHOT_OPEN_LIMIT, d)
        : listArchivedWorkStreamsPage(
            decodedCursor as ArchivedStreamCursor | null,
            WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT,
            d,
          );
    const firstOpenIds = new Set(
      listOpenWorkStreamsPage(null, WORK_STREAM_SNAPSHOT_OPEN_LIMIT, d).records.map((r) => r.id),
    );
    return {
      ok: true,
      page: {
        status,
        streams: page.records.map((r) => this.buildSummary(r, taskCounts, sessionCounts)),
        nextCursor: page.nextCursor,
        total: status === "open" ? totals.open : totals.archived,
        defaultCounts: this.buildDefaultCounts(taskCounts, sessionCounts),
        totals,
        offPageNeedsYou: this.computeOffPageNeedsYou(firstOpenIds, sessionCounts, d),
      },
    };
  }

  /** Every open work stream summary in canonical order, computed in one pass without cursor paging. */
  listAllOpenSummaries(): WorkStreamSummary[] {
    this.ensureReady();
    const d = openDb();
    const taskCounts = aggregateAllTaskCounts(d);
    const sessionCounts = this.liveSessionAggregates();
    return listAllOpenWorkStreams(d).map((r) => this.buildSummary(r, taskCounts, sessionCounts));
  }

  /**
   * Direct lookup by id, independent of page position in the reconnect snapshot.
   * Returns summary, touched repositories, and fresh Mark complete dialog projection + revision.
   */
  getDetail(id: string): WorkStreamDetail | null {
    this.ensureReady();
    const d = openDb();
    const record = getWorkStreamRow(id, d);
    if (!record) return null;
    const detailedCounts = aggregateTaskCountsForStream(id, d);
    const sessionCounts = this.liveSessionAggregates();
    const sc = sessionCounts.get(id);
    const summary: WorkStreamSummary = {
      id: record.id,
      name: record.name,
      color: record.color,
      status: record.status,
      firstTaskAt: record.firstTaskAt,
      createdAt: record.createdAt,
      archivedAt: record.archivedAt,
      updatedAt: record.updatedAt,
      counts: summarizeCounts(detailedCounts),
      openSessions: sc?.openSessions ?? 0,
      needsYou: sc?.needsYou ?? 0,
    };

    const touchedRepos = listTouchedReposForStream(id, d);
    const nonTerminalMembers = listStreamNonTerminalTaskMembers(id, d);
    const blockers: WorkStreamCompletionBlocker[] = [];
    const backlogTasks: WorkStreamBacklogTaskRef[] = [];
    for (const member of nonTerminalMembers) {
      if (member.status === "running" || member.status === "dispatching" || member.status === "hibernated") {
        blockers.push({
          taskId: member.id,
          title: member.title,
          status: member.status,
          repoRoot: member.repoRoot,
        });
      } else if (member.status === "backlog") {
        backlogTasks.push({
          taskId: member.id,
          title: member.title,
          repoRoot: member.repoRoot,
        });
      }
    }

    const openSessions = this.boundOpenSessionsForStream(id);
    const readiness = workStreamCompletionReadiness({
      running: detailedCounts.running,
      dispatching: detailedCounts.dispatching,
      hibernated: detailedCounts.hibernated,
      backlog: detailedCounts.backlog,
      done: detailedCounts.done,
      failed: detailedCounts.failed,
      cancelled: detailedCounts.cancelled,
      openSessions: openSessions.length,
    });

    const membershipFingerprint = computeStreamMembershipFingerprint(id, d);
    const revision = computeCompletionRevision(
      record,
      detailedCounts,
      membershipFingerprint,
      nonTerminalMembers,
      openSessions,
    );

    return {
      stream: summary,
      touchedRepos,
      completion: {
        revision,
        readiness,
        blockers,
        backlogTasks,
        openSessions,
        touchedRepos,
      },
    };
  }

  private boundOpenSessionsForStream(streamId: string): WorkStreamOpenSession[] {
    const sessions: WorkStreamOpenSession[] = [];
    for (const session of this.registry.sessionList()) {
      if (session.state === "exited") continue;
      const binding = this.resolveVerifiedSessionBinding(session);
      if (!binding || binding.workStreamId !== streamId) continue;
      sessions.push({
        sessionId: session.id,
        name: session.name,
        agent: session.agent,
        state: session.state,
        taskId: binding.taskId,
        taskTitle: binding.taskTitle,
        taskStatus: binding.taskStatus,
        repoRoot: binding.repoRoot,
      });
    }
    sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    return sessions;
  }

  /**
   * On-demand paged task history for `GET /api/work-streams/:id/tasks?cursor=...` (D29, View 15 Option B).
   */
  listTaskHistory(
    id: string,
    cursorRaw?: string | null,
  ):
    | { ok: true; page: WorkStreamTaskHistoryPage }
    | { ok: false; status: 400 | 404; error: string } {
    this.ensureReady();
    const d = openDb();
    const record = getWorkStreamRow(id, d);
    if (!record) return { ok: false, status: 404, error: "no such work stream" };
    let cursor = null;
    if (cursorRaw !== undefined && cursorRaw !== null && cursorRaw !== "") {
      const decoded = decodeStreamTasksCursor(id, cursorRaw);
      if (!decoded.ok) return { ok: false, status: 400, error: decoded.error };
      cursor = decoded.cursor;
    }
    const page = listStreamTaskHistoryPage(id, cursor, WORK_STREAM_TASKS_PAGE_LIMIT, d);
    return {
      ok: true,
      page: {
        streamId: id,
        tasks: page.tasks,
        nextCursor: page.nextCursor,
        total: page.total,
      },
    };
  }

  // ---- operator mutations ----

  create(input: CreateWorkStream): WorkStreamCreateOutcome {
    if (!this.ensureReady()) {
      return { ok: false, status: 404, reason: "disabled", error: "Work streams is disabled." };
    }
    const validated = validateWorkStreamName(input.name);
    if (!validated.ok) {
      return { ok: false, status: 400, reason: "invalid_name", error: validated.error };
    }
    const now = this.now();
    const id = mintWorkStreamId(now);
    const result = inTransaction((): WorkStreamCreateOutcome => {
      const d = openDb();
      const existing = getWorkStreamByNameKey(validated.nameKey, d);
      if (existing) {
        if (existing.status === "archived") {
          return {
            ok: false,
            status: 409,
            reason: "archived_name",
            error: `An archived work stream named "${existing.name}" already exists. ${WORK_STREAM_ARCHIVED_NAME_GUIDANCE}`,
            existingId: existing.id,
          };
        }
        return {
          ok: false,
          status: 409,
          reason: "duplicate_name",
          error: `A work stream named "${existing.name}" already exists.`,
          existingId: existing.id,
        };
      }
      const { open } = countWorkStreamsByStatus(d);
      if (open >= WORK_STREAM_OPEN_CAP) {
        return {
          ok: false,
          status: 409,
          reason: "open_cap",
          error: `You can have at most ${WORK_STREAM_OPEN_CAP} open work streams. Mark one complete before creating another.`,
        };
      }
      const record: WorkStreamRecord = {
        id,
        name: validated.name,
        nameKey: validated.nameKey,
        color: input.color,
        status: "open",
        firstTaskAt: null,
        createdAt: now,
        archivedAt: null,
        updatedAt: now,
      };
      insertWorkStreamRow(d, record);
      return {
        ok: true,
        stream: {
          id: record.id,
          name: record.name,
          color: record.color,
          status: record.status,
          firstTaskAt: null,
          createdAt: now,
          archivedAt: null,
          updatedAt: now,
          counts: { ...EMPTY_WORK_STREAM_TASK_COUNTS },
          openSessions: 0,
          needsYou: 0,
        },
      };
    });
    if (result.ok) {
      this.tryRefreshAndEmit(new Set([result.stream.id]), new Map());
    }
    return result;
  }

  update(id: string, input: UpdateWorkStream): WorkStreamUpdateOutcome {
    if (!this.ensureReady()) {
      return { ok: false, status: 404, reason: "disabled", error: "Work streams is disabled." };
    }
    let validatedName: { name: string; nameKey: string } | null = null;
    if (input.name !== undefined) {
      const checked = validateWorkStreamName(input.name);
      if (!checked.ok) {
        return { ok: false, status: 400, reason: "invalid_name", error: checked.error };
      }
      validatedName = { name: checked.name, nameKey: checked.nameKey };
    }
    const now = this.now();
    const outcome = inTransaction(():
      | { ok: true; record: WorkStreamRecord; counts: DetailedTaskCounts }
      | Exclude<WorkStreamUpdateOutcome, { ok: true }> => {
      const d = openDb();
      const current = getWorkStreamRow(id, d);
      if (!current) {
        return { ok: false, status: 404, reason: "not_found", error: "no such work stream" };
      }
      const nextName = validatedName?.name ?? current.name;
      const nextNameKey = validatedName?.nameKey ?? current.nameKey;
      const nextColor = input.color ?? current.color;
      if (nextNameKey !== current.nameKey) {
        const clash = getWorkStreamByNameKey(nextNameKey, d);
        if (clash && clash.id !== current.id) {
          if (clash.status === "archived") {
            return {
              ok: false,
              status: 409,
              reason: "archived_name",
              error: `An archived work stream named "${clash.name}" already exists. ${WORK_STREAM_ARCHIVED_NAME_GUIDANCE}`,
              existingId: clash.id,
            };
          }
          return {
            ok: false,
            status: 409,
            reason: "duplicate_name",
            error: `A work stream named "${clash.name}" already exists.`,
            existingId: clash.id,
          };
        }
      }
      updateWorkStreamRow(d, id, {
        name: nextName,
        nameKey: nextNameKey,
        color: nextColor,
        updatedAt: now,
      });
      const counts = aggregateTaskCountsForStream(id, d);
      return {
        ok: true,
        record: {
          ...current,
          name: nextName,
          nameKey: nextNameKey,
          color: nextColor,
          updatedAt: now,
        },
        counts,
      };
    });
    if (!outcome.ok) return outcome;
    const fallback = this.buildCommittedSummary(outcome.record, outcome.counts);
    this.tryRefreshAndEmit(new Set([id]), new Map());
    return { ok: true, stream: this.readCommittedSummary(id, fallback) };
  }

  reopen(id: string): WorkStreamReopenOutcome {
    if (!this.ensureReady()) {
      return { ok: false, status: 404, reason: "disabled", error: "Work streams is disabled." };
    }
    const now = this.now();
    const outcome = inTransaction(():
      | { ok: true; record: WorkStreamRecord; counts: DetailedTaskCounts }
      | Exclude<WorkStreamReopenOutcome, { ok: true }> => {
      const d = openDb();
      const current = getWorkStreamRow(id, d);
      if (!current) {
        return { ok: false, status: 404, reason: "not_found", error: "no such work stream" };
      }
      if (current.status === "open") {
        return {
          ok: false,
          status: 409,
          reason: "already_open",
          error: `Work stream "${current.name}" is already open.`,
        };
      }
      const { open } = countWorkStreamsByStatus(d);
      if (open >= WORK_STREAM_OPEN_CAP) {
        return {
          ok: false,
          status: 409,
          reason: "open_cap",
          error: `Manual reopen blocked at ${WORK_STREAM_OPEN_CAP} open streams.`,
        };
      }
      reopenWorkStreamRow(d, id, now);
      const counts = aggregateTaskCountsForStream(id, d);
      return {
        ok: true,
        record: {
          ...current,
          status: "open",
          archivedAt: null,
          updatedAt: now,
        },
        counts,
      };
    });
    if (!outcome.ok) return outcome;
    const fallback = this.buildCommittedSummary(outcome.record, outcome.counts);
    this.tryRefreshAndEmit(new Set([id]), new Map());
    return { ok: true, stream: this.readCommittedSummary(id, fallback) };
  }

  delete(id: string): WorkStreamDeleteResult {
    if (!this.ensureReady()) {
      return { ok: false, reason: "disabled", error: "Work streams is disabled." };
    }
    const outcome = inTransaction((): WorkStreamDeleteResult => {
      const d = openDb();
      const current = getWorkStreamRow(id, d);
      if (!current) {
        return { ok: false, reason: "not_found", error: "no such work stream" };
      }
      if (current.firstTaskAt !== null || streamHasAnyTaskRow(d, id)) {
        return {
          ok: false,
          reason: "has_history",
          error: `Work stream "${current.name}" has task history and cannot be deleted. Mark it complete to archive it instead.`,
          firstTaskAt: current.firstTaskAt ?? current.updatedAt,
        };
      }
      let references: WorkStreamReferenceDescriptor[];
      try {
        references = [
          ...listEnsembleLaunchReferences(d, id),
          ...listScheduleWorkStreamReferences(d, id),
          ...listTaskSourceWorkStreamReferences(d, id),
          ...this.checkReferences(d, id),
        ];
      } catch (error) {
        if (error instanceof WorkStreamReferenceCheckError) {
          return {
            ok: false,
            reason: "unreadable_references",
            error: error.message,
          };
        }
        throw error;
      }
      if (references.length > 0) {
        return {
          ok: false,
          reason: "referenced",
          error: `Work stream "${current.name}" is still selected by ${references.length} ${references.length === 1 ? "source" : "sources"}. Reassign ${references.length === 1 ? "it" : "them"} before deleting.`,
          references,
        };
      }
      deleteWorkStreamRow(d, id);
      return { ok: true, id };
    });
    if (outcome.ok) {
      this.tryRefreshAndEmit(new Set([id]), new Map());
    }
    return outcome;
  }

  /**
   * Safe Mark complete workflow (Step 7, View 18 Option A):
   * - Validates dialog snapshot revision (rejects stale or same-count swaps).
   * - Rejects running, dispatching, or hibernated blockers.
   * - Requires `move-to-default` or `cancel` when backlog tasks remain.
   * - Cancels backlog tasks outside SQLite via TaskManager's reservations and cleanup,
   *   rechecking before each cancel and leaving the stream open with partial results on failure.
   * - Re-validates readiness and expected membership inside the final archive transaction.
   * - After commit, closes confirmed still-bound terminal sessions if requested, preserving
   *   failed/cancelled outcomes and reporting individual close failures without un-archiving.
   */
  async complete(
    id: string,
    input: CompleteWorkStream,
    deps: {
      cancelTask: WorkStreamTaskCanceller;
      closeSession: WorkStreamSessionCloser;
    },
  ): Promise<WorkStreamCompleteResult> {
    if (!this.isEnabled()) {
      return { ok: false, reason: "disabled", error: "Work streams is disabled." };
    }
    this.ensureReady();
    const initial = this.getDetail(id);
    if (!initial) {
      return { ok: false, reason: "not_found", error: "no such work stream" };
    }
    if (initial.stream.status === "archived") {
      return {
        ok: false,
        reason: "already_archived",
        error: `Work stream "${initial.stream.name}" is already archived.`,
        detail: initial,
      };
    }
    if (initial.completion.revision !== input.revision) {
      return {
        ok: false,
        reason: "stale",
        error: "Stream changed since you opened this dialog. Review the updated state and try again.",
        detail: initial,
      };
    }
    if (!initial.completion.readiness.ready) {
      return {
        ok: false,
        reason: "blocked",
        error: `Blocked by ${initial.completion.readiness.reason}.`,
        detail: initial,
      };
    }
    const expectedBacklog = initial.completion.backlogTasks;
    if (expectedBacklog.length > 0 && !input.backlog) {
      return {
        ok: false,
        reason: "backlog_choice_required",
        error: `${expectedBacklog.length} backlog ${expectedBacklog.length === 1 ? "task remains" : "tasks remain"}: choose to move them to Default or cancel them.`,
        detail: initial,
      };
    }

    // Confirmed open sessions from the dialog snapshot, optionally narrowed by `input.sessionIds`.
    const requestedSessionIds = input.sessionIds ? new Set(input.sessionIds) : null;
    const confirmedSessions = input.closeSessions
      ? initial.completion.openSessions.filter(
          (s) =>
            isTerminalTask(s.taskStatus) &&
            (requestedSessionIds === null || requestedSessionIds.has(s.sessionId)),
        )
      : [];

    // 1. If cancelling backlog tasks, run each cancellation OUTSIDE SQLite with pre-checks.
    const cancelledTasks: string[] = [];
    const failedCancellations: WorkStreamCancelFailure[] = [];

    if (expectedBacklog.length > 0 && input.backlog === "cancel") {
      for (const item of expectedBacklog) {
        if (!this.isEnabled()) {
          return {
            ok: false,
            reason: "disabled",
            error: "Work streams was disabled while cancelling backlog tasks. Stream left open.",
            ...(cancelledTasks.length > 0 ? { cancelledTasks } : {}),
            ...(failedCancellations.length > 0 ? { failedCancellations } : {}),
          };
        }
        const d = openDb();
        const streamNow = getWorkStreamRow(id, d);
        if (!streamNow || streamNow.status !== "open") {
          failedCancellations.push({
            taskId: item.taskId,
            title: item.title,
            error: "work stream is no longer open",
          });
          break;
        }
        const taskRow = d
          .prepare(`SELECT status, work_stream_id FROM tasks WHERE id = ?`)
          .get(item.taskId) as { status: string; work_stream_id: string | null } | undefined;
        if (!taskRow || taskRow.work_stream_id !== id || taskRow.status !== "backlog") {
          failedCancellations.push({
            taskId: item.taskId,
            title: item.title,
            error: taskRow
              ? `task is now ${taskRow.status} or moved out of this stream`
              : "task no longer exists",
          });
          break;
        }

        const cancelled = await deps.cancelTask(item.taskId);
        if (!cancelled.ok) {
          // `TaskManager.cancelReserved` can persist `cancelled` before reporting a cleanup failure.
          const persisted = this.registry.getTask(item.taskId) ?? getTask(item.taskId);
          if (persisted?.status === "cancelled") {
            cancelledTasks.push(item.taskId);
          }
          failedCancellations.push({
            taskId: item.taskId,
            title: item.title,
            error: cancelled.error ?? "failed to cancel backlog task",
          });
          break;
        }
        cancelledTasks.push(item.taskId);
      }

      if (!this.isEnabled()) {
        return {
          ok: false,
          reason: "disabled",
          error: "Work streams was disabled while cancelling backlog tasks. Stream left open.",
          ...(cancelledTasks.length > 0 ? { cancelledTasks } : {}),
          ...(failedCancellations.length > 0 ? { failedCancellations } : {}),
        };
      }

      if (failedCancellations.length > 0) {
        const fresh = this.getDetail(id) ?? undefined;
        return {
          ok: false,
          reason: "partial_cancel_failure",
          error: `Cancelled ${cancelledTasks.length} of ${expectedBacklog.length} backlog tasks; "${failedCancellations[0]!.title}" failed: ${failedCancellations[0]!.error}. Stream left open.`,
          cancelledTasks,
          failedCancellations,
          detail: fresh,
        };
      }
    }

    // 2. Final archive transaction: re-read readiness and expected membership atomically.
    const now = this.now();
    const expectedBacklogIds = new Set(expectedBacklog.map((b) => b.taskId));
    const movedToDefault: string[] = [];

    type ArchiveTxResult =
      | { ok: true; record: WorkStreamRecord; counts: DetailedTaskCounts }
      | {
          ok: false;
          reason: "not_found" | "already_archived" | "blocked" | "stale" | "partial_cancel_failure" | "disabled";
          error: string;
        };

    const txResult = inTransaction((): ArchiveTxResult => {
      if (!this.isEnabled()) {
        return {
          ok: false,
          reason: "disabled",
          error: "Work streams was disabled before archiving. Stream left open.",
        };
      }
      const d = openDb();
      const current = getWorkStreamRow(id, d);
      if (!current) return { ok: false, reason: "not_found", error: "no such work stream" };
      if (current.status !== "open") {
        return {
          ok: false,
          reason: "already_archived",
          error: `Work stream "${current.name}" is already archived.`,
        };
      }
      const nonTerminalMembers = listStreamNonTerminalTaskMembers(id, d);
      const counts = aggregateTaskCountsForStream(id, d);
      const readiness = workStreamCompletionReadiness({
        running: counts.running,
        dispatching: counts.dispatching,
        hibernated: counts.hibernated,
        backlog: counts.backlog,
        done: counts.done,
        failed: counts.failed,
        cancelled: counts.cancelled,
        openSessions: 0,
      });
      if (!readiness.ready) {
        return {
          ok: false,
          reason: cancelledTasks.length > 0 ? "partial_cancel_failure" : "blocked",
          error: `Stream changed before archiving: blocked by ${readiness.reason}. Stream left open.`,
        };
      }

      const currentBacklog = nonTerminalMembers.filter((m) => m.status === "backlog");
      if (input.backlog === "move-to-default" && expectedBacklogIds.size > 0) {
        const currentIds = new Set(currentBacklog.map((m) => m.id));
        const sameSet =
          currentIds.size === expectedBacklogIds.size &&
          [...expectedBacklogIds].every((bid) => currentIds.has(bid));
        if (!sameSet) {
          return {
            ok: false,
            reason: "stale",
            error: "Backlog tasks in this stream changed before archiving. Refresh and try again.",
          };
        }
        for (const task of currentBacklog) {
          const moved = mutateTaskWorkStreamInTx(d, {
            taskId: task.id,
            newWorkStreamId: null,
            now,
            expectedCurrentStreamId: id,
            expectedStatus: "backlog",
          });
          if (moved) movedToDefault.push(task.id);
        }
      } else if (currentBacklog.length > 0) {
        return {
          ok: false,
          reason: cancelledTasks.length > 0 ? "partial_cancel_failure" : "stale",
          error: "New backlog tasks appeared in this stream before archiving. Stream left open.",
        };
      }

      archiveWorkStreamRow(d, id, now);
      this.pendingDirty.add(id);
      this.pendingSessionBindingInvalidated = true;
      return {
        ok: true,
        record: {
          ...current,
          status: "archived",
          archivedAt: now,
          updatedAt: now,
        },
        counts: {
          ...counts,
          backlog: Math.max(0, counts.backlog - movedToDefault.length),
        },
      };
    });

    if (!txResult.ok) {
      const fresh = txResult.reason === "disabled" ? undefined : this.getDetail(id) ?? undefined;
      return {
        ok: false,
        reason: txResult.reason,
        error: txResult.error,
        ...(cancelledTasks.length > 0 ? { cancelledTasks } : {}),
        ...(failedCancellations.length > 0 ? { failedCancellations } : {}),
        ...(fresh ? { detail: fresh } : {}),
      };
    }

    // 3. Publish moved backlog tasks to Registry so in-memory cards immediately reflect Default.
    for (const taskId of movedToDefault) {
      const live = this.registry.getTask(taskId);
      if (live && live.workStreamId !== null) {
        this.registry.publishPersistedTask({ ...live, workStreamId: null, updatedAt: now }, []);
      }
    }
    const fallbackSummary = this.buildCommittedSummary(txResult.record, txResult.counts);
    this.tryRefreshAndEmit(
      new Set<string | null>([id, ...(movedToDefault.length > 0 ? [null] : [])]),
      new Map(),
    );

    const committedSummary = this.readCommittedSummary(id, fallbackSummary);

    // 4. After commit, close confirmed still-bound terminal sessions if requested.
    // Revalidate fresh durable binding + current stream membership immediately before EACH await
    // so a task moved to another stream while an earlier close was awaiting is never closed.
    // If Work streams is disabled mid-close, report every skipped confirmed session as a close
    // failure rather than silently dropping it from the result.
    const closedSessions: string[] = [];
    const sessionCloseFailures: WorkStreamSessionCloseFailure[] = [];

    for (const confirmed of confirmedSessions) {
      if (!this.isEnabled()) {
        sessionCloseFailures.push({
          sessionId: confirmed.sessionId,
          taskId: confirmed.taskId,
          error: "Work streams was disabled before this session could be closed",
        });
        continue;
      }
      const liveSession = this.registry.getSession(confirmed.sessionId);
      if (!liveSession || liveSession.state === "exited") continue;
      const binding = this.resolveVerifiedSessionBinding(liveSession, { fresh: true });
      const stillBound =
        binding !== null &&
        binding.taskId === confirmed.taskId &&
        binding.workStreamId === id &&
        isTerminalTask(binding.taskStatus);
      if (!stillBound) {
        sessionCloseFailures.push({
          sessionId: confirmed.sessionId,
          taskId: confirmed.taskId,
          error: "session is no longer bound to a finished task in this stream",
        });
        continue;
      }
      const closeResult = await deps.closeSession(liveSession, confirmed.taskId);
      if (closeResult.ok) {
        closedSessions.push(confirmed.sessionId);
      } else {
        sessionCloseFailures.push({
          sessionId: confirmed.sessionId,
          taskId: confirmed.taskId,
          error: closeResult.error,
        });
      }
    }

    const archivedStream = this.isEnabled()
      ? this.readCommittedSummary(id, committedSummary)
      : committedSummary;
    return {
      ok: true,
      stream: archivedStream,
      movedToDefault,
      cancelledTasks,
      closedSessions,
      sessionCloseFailures,
    };
  }
}

function computeCompletionRevision(
  record: WorkStreamRecord,
  counts: DetailedTaskCounts,
  membershipFingerprint: string,
  nonTerminalMembers: ReturnType<typeof listStreamNonTerminalTaskMembers>,
  openSessions: WorkStreamOpenSession[],
): string {
  const payload = JSON.stringify({
    id: record.id,
    status: record.status,
    updatedAt: record.updatedAt,
    counts: [
      counts.backlog,
      counts.running,
      counts.dispatching,
      counts.hibernated,
      counts.done,
      counts.failed,
      counts.cancelled,
    ],
    membershipFingerprint,
    tasks: nonTerminalMembers.map((m) => [m.id, m.status, m.updatedAt, m.sessionId]),
    sessions: openSessions.map((s) => [s.sessionId, s.taskId, s.taskStatus, s.state]),
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}
