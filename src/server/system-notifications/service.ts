import { SYSTEM_NOTIFICATIONS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  isSystemNotificationId,
  MAX_CONTEXT_BYTES,
  MAX_DETAILS,
  MAX_FINGERPRINT,
  MAX_LABEL,
  MAX_OPEN_SYSTEM_NOTIFICATIONS,
  MAX_SUMMARY,
  MAX_TITLE,
  systemNotificationId,
  SystemNotificationSettingsLinkSchema,
  type SystemNotification,
  type SystemNotificationSettingsLink,
} from "@shared/system-notifications.ts";
import { isActiveTask } from "@shared/task-status.ts";
import type { ServerEvent, Task } from "@shared/types.ts";
import { deleteSystemNotificationAttentionRows } from "../attention-snoozes.ts";
import { BOOT_NOTIFICATIONS_PATH, REMEDIATION_WORKSPACES_DIR, STATE_DIR } from "../config.ts";
import { inTransaction, openDb } from "../db.ts";
import { featureEnabled, onFeatureFlagsChanged } from "../feature-flags/index.ts";
import {
  consumeBootSystemNotifications,
  type RaiseSystemNotificationInput,
} from "./boot-handoff.ts";
import {
  SystemNotificationSourceRegistry,
  type StoredSystemNotification,
  type SystemNotificationRetryResult,
  type SystemNotificationSourceDescriptor,
  type SystemNotificationStatus,
} from "./registry.ts";
import {
  buildRemediationBrief,
  ensureRemediationWorkspace,
  remediationTaskTitle,
} from "./remediation.ts";

const RESOLVED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface SystemNotificationRow {
  id: string;
  source: string;
  dedupe_key: string;
  source_label: string;
  status: string;
  fingerprint: string;
  acknowledged_fingerprint: string | null;
  occurrence_revision: number;
  occurrence_count: number;
  title: string;
  summary: string;
  details: string | null;
  context_json: string | null;
  settings_link_json: string | null;
  can_fix: number;
  remediation_task_id: string | null;
  first_seen_at: number;
  last_seen_at: number;
  acknowledged_at: number | null;
  resolved_at: number | null;
}

/** Deterministic input-validation error (non-retryable during boot-handoff ingestion). */
export class SystemNotificationValidationError extends Error {}

export interface SystemNotificationRegistryPort {
  getTask(id: string): Task | undefined;
  listTasks(): Task[];
  upsertSystemNotification(notification: SystemNotification): void;
  removeSystemNotification(id: string): void;
  emitAttentionDismissalsChanged(): void;
  subscribe(listener: (event: ServerEvent) => void): () => void;
}

export interface SystemNotificationTaskCreator {
  createRemediationChat(input: {
    title: string;
    intent: string;
    workspaceDir: string;
  }): Task;
}

export interface SystemNotificationServiceDeps {
  registry: SystemNotificationRegistryPort;
  tasks: SystemNotificationTaskCreator;
  sources?: SystemNotificationSourceRegistry;
  /** Override feature-flag lookup in unit tests. */
  isEnabled?: () => boolean;
  /** Override feature-flag change subscription in unit tests. */
  onFlagsChanged?: (listener: () => void) => () => void;
  /** Override workspace directory root in unit tests. */
  remediationWorkspacesDir?: string;
  /** Override Mission Control state directory referenced in remediation briefs. */
  stateDir?: string;
  /** Override boot handoff file path in unit tests. */
  bootHandoffPath?: string;
  /** Override wall clock in unit tests. */
  now?: () => number;
}

export type AcknowledgeOutcome =
  | { ok: true }
  | { ok: false; status: 404; error: string };

export type RetryOutcome =
  | { ok: true; status: 200; result: SystemNotificationRetryResult }
  | { ok: false; status: 400 | 404 | 409; error: string };

export type StartFixOutcome =
  | { ok: true; status: 200; task: Task; sessionId: string | null; existing: boolean }
  | { ok: false; status: 400 | 404 | 409 | 503; error: string };

function truncateText(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, maxLength - 1).trimEnd()}…`;
}

function serializeContext(context: unknown): string | null {
  if (context === undefined || context === null) return null;
  let json: string;
  try {
    json = JSON.stringify(context);
  } catch (error) {
    console.warn("[system-notifications] could not serialize context_json:", error);
    return null;
  }
  if (typeof json !== "string") return null;
  if (Buffer.byteLength(json, "utf8") > MAX_CONTEXT_BYTES) {
    console.warn(
      `[system-notifications] context_json exceeded ${MAX_CONTEXT_BYTES} bytes; dropping context`,
    );
    return null;
  }
  return json;
}

function parseContext(json: string | null): unknown {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed === undefined ? null : parsed;
  } catch {
    return null;
  }
}

function parseSettingsLink(json: string | null): SystemNotificationSettingsLink | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    const validated = SystemNotificationSettingsLinkSchema.safeParse(parsed);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

function decodeRow<TContext = Record<string, unknown>>(
  row: SystemNotificationRow,
): StoredSystemNotification<TContext> {
  const status: SystemNotificationStatus =
    row.status === "acknowledged" || row.status === "resolved" ? row.status : "open";
  return {
    id: row.id,
    source: row.source,
    key: row.dedupe_key,
    sourceLabel: row.source_label,
    status,
    fingerprint: row.fingerprint,
    acknowledgedFingerprint: row.acknowledged_fingerprint,
    occurrenceRevision: Number(row.occurrence_revision),
    occurrenceCount: Number(row.occurrence_count),
    title: row.title,
    summary: row.summary,
    details: row.details,
    context: parseContext(row.context_json) as TContext | null,
    settingsLink: parseSettingsLink(row.settings_link_json),
    canFix: Number(row.can_fix) !== 0,
    remediationTaskId: row.remediation_task_id,
    firstSeenAt: Number(row.first_seen_at),
    lastSeenAt: Number(row.last_seen_at),
    acknowledgedAt: row.acknowledged_at !== null ? Number(row.acknowledged_at) : null,
    resolvedAt: row.resolved_at !== null ? Number(row.resolved_at) : null,
  };
}

/**
 * Daemon-owned service managing Mission Control's generic system alerts:
 * durable SQLite lifecycle, repeat/acknowledge suppression, auto-clear on recovery,
 * single-flight server retry, deduplicated repo-less remediation chat sessions,
 * early-boot handoff ingestion, and feature-flag-gated SSE publishing.
 */
export class SystemNotificationService {
  readonly sources: SystemNotificationSourceRegistry;
  private readonly registry: SystemNotificationRegistryPort;
  private readonly tasks: SystemNotificationTaskCreator;
  private readonly isEnabled: () => boolean;
  private readonly remediationWorkspacesDir: string;
  private readonly stateDir: string;
  private readonly bootHandoffPath: string;
  private readonly now: () => number;

  private readonly retriesInFlight = new Map<string, Promise<RetryOutcome>>();
  private readonly fixesInFlight = new Map<string, Promise<StartFixOutcome>>();
  /** Tracks which notification ids were last published to live SSE clients and their last emitted session link. */
  private readonly publishedSessionLinks = new Map<string, string | null>();
  private lastEnabledState: boolean;
  private readonly unsubRegistry: () => void;
  private readonly unsubFlags: () => void;

  constructor(deps: SystemNotificationServiceDeps) {
    this.registry = deps.registry;
    this.tasks = deps.tasks;
    this.sources = deps.sources ?? new SystemNotificationSourceRegistry();
    this.isEnabled = deps.isEnabled ?? (() => featureEnabled(SYSTEM_NOTIFICATIONS_FLAG_ID));
    this.remediationWorkspacesDir = deps.remediationWorkspacesDir ?? REMEDIATION_WORKSPACES_DIR;
    this.stateDir = deps.stateDir ?? STATE_DIR;
    this.bootHandoffPath = deps.bootHandoffPath ?? BOOT_NOTIFICATIONS_PATH;
    this.now = deps.now ?? (() => Date.now());

    this.lastEnabledState = this.isEnabled();
    if (this.lastEnabledState) {
      for (const item of this.listOpen()) {
        this.publishedSessionLinks.set(item.id, item.remediationSessionId);
      }
    }

    this.unsubRegistry = this.registry.subscribe((event) => {
      if (event.type === "task_upsert") {
        this.onTaskUpsert(event.task);
      } else if (event.type === "task_remove") {
        this.onTaskRemove(event.id);
      }
    });

    const subscribeFlags = deps.onFlagsChanged ?? ((listener) => onFeatureFlagsChanged(() => listener()));
    this.unsubFlags = subscribeFlags(() => this.syncFeatureFlagState());
  }

  /** Convenience passthrough to register an error source on this service's source registry. */
  registerSource<TContext = Record<string, unknown>>(
    descriptor: SystemNotificationSourceDescriptor<TContext>,
  ): void {
    this.sources.registerSource(descriptor);
  }

  /** Stop listening to Registry and feature-flag events (for daemon shutdown and test cleanup). */
  stop(): void {
    this.unsubRegistry();
    this.unsubFlags();
  }

  /**
   * Raise or update a system alert by `(source, key)`.
   * Always persists to SQLite even while `system-notifications` is off so enabling the flag later
   * reveals active failures immediately; SSE publishing is gated on the flag.
   */
  raise<TContext = Record<string, unknown>>(
    input: RaiseSystemNotificationInput<TContext>,
  ): SystemNotification {
    if (
      typeof input.source !== "string" ||
      typeof input.key !== "string" ||
      typeof input.fingerprint !== "string" ||
      typeof input.title !== "string" ||
      typeof input.summary !== "string"
    ) {
      throw new SystemNotificationValidationError(
        "System notification requires string source, key, fingerprint, title, and summary",
      );
    }
    if (input.sourceLabel !== undefined && typeof input.sourceLabel !== "string") {
      throw new SystemNotificationValidationError("System notification sourceLabel must be a string");
    }
    if (input.details !== undefined && input.details !== null && typeof input.details !== "string") {
      throw new SystemNotificationValidationError(
        "System notification details must be a string or null",
      );
    }
    if (input.canFix !== undefined && typeof input.canFix !== "boolean") {
      throw new SystemNotificationValidationError("System notification canFix must be a boolean");
    }
    if (
      input.observedAt !== undefined &&
      (typeof input.observedAt !== "number" || !Number.isFinite(input.observedAt))
    ) {
      throw new SystemNotificationValidationError(
        "System notification observedAt must be a finite number",
      );
    }

    let id: string;
    try {
      id = systemNotificationId(input.source, input.key);
    } catch (error) {
      throw new SystemNotificationValidationError(
        error instanceof Error ? error.message : String(error),
      );
    }
    const descriptor = this.sources.getSource(input.source);
    const sourceLabel = truncateText(
      descriptor?.label ?? input.sourceLabel ?? input.source,
      MAX_LABEL,
    );
    const fingerprint = truncateText(input.fingerprint, MAX_FINGERPRINT);
    if (!fingerprint) {
      throw new SystemNotificationValidationError(
        `System notification "${id}" requires a non-empty fingerprint`,
      );
    }
    const title = truncateText(input.title, MAX_TITLE);
    if (!title) {
      throw new SystemNotificationValidationError(
        `System notification "${id}" requires a non-empty title`,
      );
    }
    const summary = truncateText(input.summary, MAX_SUMMARY);
    if (!summary) {
      throw new SystemNotificationValidationError(
        `System notification "${id}" requires a non-empty summary`,
      );
    }
    const details =
      input.details !== undefined && input.details !== null && input.details.trim() !== ""
        ? truncateText(input.details, MAX_DETAILS)
        : null;
    const contextJson = serializeContext(input.context);

    let settingsLinkJson: string | null = null;
    if (input.settingsLink !== undefined && input.settingsLink !== null) {
      const parsed = SystemNotificationSettingsLinkSchema.safeParse(input.settingsLink);
      if (!parsed.success) {
        throw new SystemNotificationValidationError(
          `Invalid settingsLink for system notification "${id}": ${parsed.error.message}`,
        );
      }
      settingsLinkJson = JSON.stringify(parsed.data);
    }

    const canFix = input.canFix === undefined ? true : input.canFix;
    const ts = input.observedAt ?? this.now();

    let shouldPublish = false;
    let shouldClearAttention = false;
    let attentionCleared = false;

    const stored = inTransaction(() => {
      const db = openDb();
      const existingRow = db
        .prepare("SELECT * FROM system_notifications WHERE id = ?")
        .get(id) as unknown as SystemNotificationRow | undefined;

      if (!existingRow) {
        db.prepare(
          `INSERT INTO system_notifications (
            id, source, dedupe_key, source_label, status, fingerprint, acknowledged_fingerprint,
            occurrence_revision, occurrence_count, title, summary, details, context_json,
            settings_link_json, can_fix, remediation_task_id, first_seen_at, last_seen_at,
            acknowledged_at, resolved_at
          ) VALUES (?, ?, ?, ?, 'open', ?, NULL, 1, 1, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL)`,
        ).run(
          id,
          input.source,
          input.key,
          sourceLabel,
          fingerprint,
          title,
          summary,
          details,
          contextJson,
          settingsLinkJson,
          canFix ? 1 : 0,
          ts,
          ts,
        );
        shouldPublish = true;
      } else {
        const existing = decodeRow(existingRow);
        const lastSeenAt = Math.max(existing.lastSeenAt, ts);

        if (existing.status === "open") {
          const fingerprintChanged = existing.fingerprint !== fingerprint;
          const nextRevision = fingerprintChanged
            ? existing.occurrenceRevision + 1
            : existing.occurrenceRevision;
          db.prepare(
            `UPDATE system_notifications
             SET source_label = ?, fingerprint = ?, occurrence_revision = ?, occurrence_count = ?,
                 title = ?, summary = ?, details = ?, context_json = ?, settings_link_json = ?,
                 can_fix = ?, last_seen_at = ?
             WHERE id = ?`,
          ).run(
            sourceLabel,
            fingerprint,
            nextRevision,
            existing.occurrenceCount + 1,
            title,
            summary,
            details,
            contextJson,
            settingsLinkJson,
            canFix ? 1 : 0,
            lastSeenAt,
            id,
          );
          shouldPublish = true;
          shouldClearAttention = fingerprintChanged;
        } else if (existing.status === "acknowledged") {
          const ackedFingerprint = existing.acknowledgedFingerprint ?? existing.fingerprint;
          if (ackedFingerprint === fingerprint) {
            // Identical repeat while acknowledged: update count/timestamps silently.
            db.prepare(
              `UPDATE system_notifications
               SET source_label = ?, occurrence_count = ?, title = ?, summary = ?, details = ?,
                   context_json = ?, settings_link_json = ?, can_fix = ?, last_seen_at = ?
               WHERE id = ?`,
            ).run(
              sourceLabel,
              existing.occurrenceCount + 1,
              title,
              summary,
              details,
              contextJson,
              settingsLinkJson,
              canFix ? 1 : 0,
              lastSeenAt,
              id,
            );
            shouldPublish = false;
          } else {
            // Failure reason changed: bump revision and resurface as open.
            db.prepare(
              `UPDATE system_notifications
               SET source_label = ?, status = 'open', fingerprint = ?, acknowledged_fingerprint = NULL,
                   occurrence_revision = ?, occurrence_count = ?, title = ?, summary = ?, details = ?,
                   context_json = ?, settings_link_json = ?, can_fix = ?, last_seen_at = ?,
                   acknowledged_at = NULL, resolved_at = NULL
               WHERE id = ?`,
            ).run(
              sourceLabel,
              fingerprint,
              existing.occurrenceRevision + 1,
              existing.occurrenceCount + 1,
              title,
              summary,
              details,
              contextJson,
              settingsLinkJson,
              canFix ? 1 : 0,
              lastSeenAt,
              id,
            );
            shouldPublish = true;
            shouldClearAttention = true;
          }
        } else {
          // Previously resolved: start a fresh incident streak with count = 1.
          db.prepare(
            `UPDATE system_notifications
             SET source_label = ?, status = 'open', fingerprint = ?, acknowledged_fingerprint = NULL,
                 occurrence_revision = ?, occurrence_count = 1, title = ?, summary = ?, details = ?,
                 context_json = ?, settings_link_json = ?, can_fix = ?, remediation_task_id = NULL,
                 first_seen_at = ?, last_seen_at = ?, acknowledged_at = NULL, resolved_at = NULL
             WHERE id = ?`,
          ).run(
            sourceLabel,
            fingerprint,
            existing.occurrenceRevision + 1,
            title,
            summary,
            details,
            contextJson,
            settingsLinkJson,
            canFix ? 1 : 0,
            ts,
            ts,
            id,
          );
          shouldPublish = true;
          shouldClearAttention = true;
        }
      }

      if (shouldClearAttention) {
        attentionCleared = deleteSystemNotificationAttentionRows(id) > 0;
      }

      const fresh = db
        .prepare("SELECT * FROM system_notifications WHERE id = ?")
        .get(id) as unknown as SystemNotificationRow;
      return decodeRow(fresh);
    });

    if (attentionCleared) {
      this.registry.emitAttentionDismissalsChanged();
    }

    const projected = this.project(stored);
    if (shouldPublish && this.isEnabled()) {
      this.publishUpsert(projected);
    }
    return projected;
  }

  /**
   * Auto-clear an open or acknowledged alert when the error source reports recovery.
   * Clears any active snooze/dismissal and resets the incident streak for future failures.
   */
  resolve(source: string, key: string): boolean {
    const id = systemNotificationId(source, key);
    const ts = this.now();
    let changed = false;
    let wasOpen = false;
    let attentionCleared = false;

    inTransaction(() => {
      const db = openDb();
      const row = db
        .prepare("SELECT status FROM system_notifications WHERE id = ?")
        .get(id) as unknown as { status: string } | undefined;
      if (!row || row.status === "resolved") return;
      wasOpen = row.status === "open";
      db.prepare(
        `UPDATE system_notifications
         SET status = 'resolved', acknowledged_fingerprint = NULL, acknowledged_at = NULL,
             remediation_task_id = NULL, resolved_at = ?
         WHERE id = ?`,
      ).run(ts, id);
      attentionCleared = deleteSystemNotificationAttentionRows(id) > 0;
      changed = true;
    });

    if (!changed) return false;

    if (attentionCleared) {
      this.registry.emitAttentionDismissalsChanged();
    }
    if (wasOpen && this.isEnabled()) {
      this.publishRemove(id);
    } else {
      this.publishedSessionLinks.delete(id);
    }
    return true;
  }

  /**
   * Acknowledge an alert for its current fingerprint, suppressing identical repeats until
   * the fingerprint changes or the source recovers and fails again.
   */
  acknowledge(id: string): AcknowledgeOutcome {
    if (!isSystemNotificationId(id)) {
      return { ok: false, status: 404, error: "System notification not found" };
    }
    const ts = this.now();
    let found = false;
    let wasOpen = false;
    let attentionCleared = false;

    inTransaction(() => {
      const db = openDb();
      const row = db
        .prepare("SELECT status, fingerprint FROM system_notifications WHERE id = ?")
        .get(id) as unknown as { status: string; fingerprint: string } | undefined;
      if (!row || row.status === "resolved") return;
      found = true;
      wasOpen = row.status === "open";
      db.prepare(
        `UPDATE system_notifications
         SET status = 'acknowledged', acknowledged_fingerprint = ?, acknowledged_at = ?
         WHERE id = ?`,
      ).run(row.fingerprint, ts, id);
      attentionCleared = deleteSystemNotificationAttentionRows(id) > 0;
    });

    if (!found) {
      return { ok: false, status: 404, error: "System notification not found" };
    }

    if (attentionCleared) {
      this.registry.emitAttentionDismissalsChanged();
    }
    if (wasOpen && this.isEnabled()) {
      this.publishRemove(id);
    } else {
      this.publishedSessionLinks.delete(id);
    }
    return { ok: true };
  }

  /**
   * Execute a single-flight server-side retry for a registered source.
   * Returns 404 for unknown/resolved alerts, 400 when no retry handler is registered,
   * and 409 when a retry for this alert is already running.
   */
  async retry(id: string): Promise<RetryOutcome> {
    if (!isSystemNotificationId(id)) {
      return { ok: false, status: 404, error: "System notification not found" };
    }
    const record = this.getStored(id);
    if (!record || record.status === "resolved") {
      return { ok: false, status: 404, error: "System notification not found" };
    }
    const descriptor = this.sources.getSource(record.source);
    if (!descriptor?.retry) {
      return { ok: false, status: 400, error: "This system alert does not support direct retry" };
    }
    if (this.retriesInFlight.has(id)) {
      return { ok: false, status: 409, error: "A retry is already in progress for this system alert" };
    }

    const work = (async (): Promise<RetryOutcome> => {
      try {
        const res = await descriptor.retry!(record);
        const result: SystemNotificationRetryResult = {
          ok: Boolean(res?.ok),
          ...(res?.message ? { message: truncateText(res.message, MAX_SUMMARY) } : {}),
        };
        return { ok: true, status: 200, result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: true,
          status: 200,
          result: { ok: false, message: truncateText(message || "Retry failed", MAX_SUMMARY) },
        };
      }
    })();

    this.retriesInFlight.set(id, work);
    try {
      return await work;
    } finally {
      this.retriesInFlight.delete(id);
    }
  }

  /**
   * Launch (or return an existing active) repo-less remediation chat session for an open alert.
   * Deduplicates both concurrent calls (`fixesInFlight`) and repeated calls while the linked task
   * remains active.
   */
  async startFix(id: string): Promise<StartFixOutcome> {
    if (!isSystemNotificationId(id)) {
      return { ok: false, status: 404, error: "System notification not found" };
    }
    const inFlight = this.fixesInFlight.get(id);
    if (inFlight) {
      const outcome = await inFlight;
      return outcome.ok ? { ...outcome, existing: true } : outcome;
    }

    const work = this.runStartFix(id);
    this.fixesInFlight.set(id, work);
    try {
      return await work;
    } finally {
      this.fixesInFlight.delete(id);
    }
  }

  private async runStartFix(id: string): Promise<StartFixOutcome> {
    const record = this.getStored(id);
    if (!record || record.status === "resolved") {
      return { ok: false, status: 404, error: "System notification not found" };
    }
    if (!record.canFix) {
      return { ok: false, status: 400, error: "This system alert does not support agent troubleshooting" };
    }

    if (record.remediationTaskId) {
      const existingTask = this.registry.getTask(record.remediationTaskId);
      if (existingTask && isActiveTask(existingTask.status)) {
        return {
          ok: true,
          status: 200,
          task: existingTask,
          sessionId: existingTask.sessionId ?? null,
          existing: true,
        };
      }
    }

    const descriptor = this.sources.getSource(record.source);
    const workspaceDir = ensureRemediationWorkspace(record.id, this.remediationWorkspacesDir);

    // Recover an existing active remediation chat targeting this alert's deterministic workspace
    // if a prior launch created the task but crashed or failed before persisting `remediation_task_id`.
    const unlinkedActive = this.registry
      .listTasks()
      .find(
        (candidate) =>
          candidate.kind === "chat" &&
          candidate.workspaceKind === "remediation-workspace" &&
          candidate.repoRoot === workspaceDir &&
          isActiveTask(candidate.status),
      );
    if (unlinkedActive) {
      try {
        const relinked = this.linkRemediationTask(record.id, unlinkedActive.id);
        if (relinked && relinked.status === "open" && this.isEnabled()) {
          this.publishUpsert(this.project(relinked, unlinkedActive));
        }
      } catch (error) {
        console.warn(
          `[system-notifications] could not persist recovered remediation link for "${record.id}":`,
          error,
        );
      }
      return {
        ok: true,
        status: 200,
        task: unlinkedActive,
        sessionId: unlinkedActive.sessionId ?? null,
        existing: true,
      };
    }

    const intent = buildRemediationBrief(record, descriptor, { stateDir: this.stateDir });
    const title = remediationTaskTitle(record);

    let task: Task;
    try {
      task = this.tasks.createRemediationChat({ title, intent, workspaceDir });
    } catch (error) {
      console.warn(
        `[system-notifications] could not start remediation chat for "${record.id}":`,
        error,
      );
      return { ok: false, status: 503, error: "Could not start troubleshooting session" };
    }

    const updated = this.linkRemediationTask(record.id, task.id);

    if (updated && updated.status === "open" && this.isEnabled()) {
      this.publishUpsert(this.project(updated, task));
    }

    return {
      ok: true,
      status: 200,
      task,
      sessionId: task.sessionId ?? null,
      existing: false,
    };
  }

  private linkRemediationTask(notificationId: string, taskId: string): StoredSystemNotification | null {
    return inTransaction(() => {
      const db = openDb();
      db.prepare("UPDATE system_notifications SET remediation_task_id = ? WHERE id = ?").run(
        taskId,
        notificationId,
      );
      const fresh = db
        .prepare("SELECT * FROM system_notifications WHERE id = ?")
        .get(notificationId) as unknown as SystemNotificationRow | undefined;
      return fresh ? decodeRow(fresh) : null;
    });
  }

  /** Read one stored record by id (for diagnostics and tests). */
  getStored(id: string): StoredSystemNotification | null {
    const row = openDb()
      .prepare("SELECT * FROM system_notifications WHERE id = ?")
      .get(id) as unknown as SystemNotificationRow | undefined;
    return row ? decodeRow(row) : null;
  }

  /**
   * Return open system notifications projected with live `canRetry` and `remediationSessionId`,
   * newest first, bounded by `MAX_OPEN_SYSTEM_NOTIFICATIONS`.
   */
  listOpen(): SystemNotification[] {
    const rows = openDb()
      .prepare(
        `SELECT * FROM system_notifications
         WHERE status = 'open'
         ORDER BY last_seen_at DESC, id ASC
         LIMIT ?`,
      )
      .all(MAX_OPEN_SYSTEM_NOTIFICATIONS) as unknown as SystemNotificationRow[];
    return rows.map((row) => this.project(decodeRow(row)));
  }

  /** Prune resolved rows older than 30 days. Safe to call at startup. */
  pruneOldResolved(now: number = this.now()): number {
    const cutoff = now - RESOLVED_RETENTION_MS;
    const res = openDb()
      .prepare(
        "DELETE FROM system_notifications WHERE status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at < ?",
      )
      .run(cutoff);
    return Number(res.changes);
  }

  /**
   * Ingest notifications queued before `openDb()` / service construction (both in-memory buffer
   * and `$MISSION_HOME/diagnostics/boot-notifications.json`, plus any leftover `.consuming-*`
   * files from an interrupted earlier startup). Permanently malformed entries are logged and
   * dropped; transient persistence errors keep entries recoverable for the next attempt.
   */
  ingestBootHandoff(filePath: string = this.bootHandoffPath): number {
    return consumeBootSystemNotifications((entry) => {
      if (
        typeof entry.source !== "string" ||
        typeof entry.key !== "string" ||
        typeof entry.fingerprint !== "string" ||
        typeof entry.title !== "string" ||
        typeof entry.summary !== "string"
      ) {
        console.warn("[system-notifications] skipping incomplete boot handoff entry");
        return "drop";
      }
      try {
        this.raise(entry);
        return "persisted";
      } catch (error) {
        if (error instanceof SystemNotificationValidationError) {
          console.warn("[system-notifications] skipping invalid boot handoff entry:", error);
          return "drop";
        }
        console.warn(
          "[system-notifications] retaining boot handoff entry after transient persistence error:",
          error,
        );
        return "retry";
      }
    }, filePath);
  }

  private project(stored: StoredSystemNotification, knownTask?: Task): SystemNotification {
    const descriptor = this.sources.getSource(stored.source);
    let remediationTaskId: string | null = null;
    let remediationSessionId: string | null = null;
    if (stored.remediationTaskId) {
      const task =
        knownTask && knownTask.id === stored.remediationTaskId
          ? knownTask
          : this.registry.getTask(stored.remediationTaskId);
      if (task && isActiveTask(task.status)) {
        remediationTaskId = task.id;
        remediationSessionId = task.sessionId ?? null;
      }
    }
    return {
      id: stored.id,
      source: stored.source,
      key: stored.key,
      sourceLabel: descriptor?.label ?? stored.sourceLabel,
      title: stored.title,
      summary: stored.summary,
      details: stored.details,
      fingerprint: stored.fingerprint,
      occurrenceRevision: stored.occurrenceRevision,
      occurrenceCount: stored.occurrenceCount,
      firstSeenAt: stored.firstSeenAt,
      lastSeenAt: stored.lastSeenAt,
      settingsLink: stored.settingsLink,
      canFix: stored.canFix,
      canRetry: Boolean(descriptor?.retry),
      remediationTaskId,
      remediationSessionId,
    };
  }

  private publishUpsert(notification: SystemNotification): void {
    this.publishedSessionLinks.set(notification.id, notification.remediationSessionId);
    this.registry.upsertSystemNotification(notification);
  }

  private publishRemove(id: string): void {
    this.publishedSessionLinks.delete(id);
    this.registry.removeSystemNotification(id);
  }

  private onTaskUpsert(task: Task): void {
    const rows = openDb()
      .prepare("SELECT * FROM system_notifications WHERE remediation_task_id = ?")
      .all(task.id) as unknown as SystemNotificationRow[];
    if (rows.length === 0) return;

    if (!isActiveTask(task.status)) {
      const updatedIds: StoredSystemNotification[] = inTransaction(() => {
        const db = openDb();
        db.prepare(
          "UPDATE system_notifications SET remediation_task_id = NULL WHERE remediation_task_id = ?",
        ).run(task.id);
        return rows
          .map((row) => decodeRow({ ...row, remediation_task_id: null }))
          .filter((record) => record.status === "open");
      });
      if (this.isEnabled()) {
        for (const record of updatedIds) {
          this.publishUpsert(this.project(record));
        }
      }
      return;
    }

    if (!this.isEnabled()) return;
    const nextSessionId = task.sessionId ?? null;
    for (const row of rows) {
      const record = decodeRow(row);
      if (record.status !== "open") continue;
      if (this.publishedSessionLinks.get(record.id) === nextSessionId) continue;
      this.publishUpsert(this.project(record, task));
    }
  }

  private onTaskRemove(taskId: string): void {
    const rows = openDb()
      .prepare("SELECT * FROM system_notifications WHERE remediation_task_id = ?")
      .all(taskId) as unknown as SystemNotificationRow[];
    if (rows.length === 0) return;

    const updatedOpen = inTransaction(() => {
      const db = openDb();
      db.prepare(
        "UPDATE system_notifications SET remediation_task_id = NULL WHERE remediation_task_id = ?",
      ).run(taskId);
      return rows
        .map((row) => decodeRow({ ...row, remediation_task_id: null }))
        .filter((record) => record.status === "open");
    });

    if (this.isEnabled()) {
      for (const record of updatedOpen) {
        this.publishUpsert(this.project(record));
      }
    }
  }

  private syncFeatureFlagState(): void {
    const enabled = this.isEnabled();
    if (enabled === this.lastEnabledState) return;
    this.lastEnabledState = enabled;

    if (enabled) {
      for (const notification of this.listOpen()) {
        this.publishUpsert(notification);
      }
    } else {
      const ids = new Set<string>(this.publishedSessionLinks.keys());
      for (const open of this.listOpen()) ids.add(open.id);
      this.publishedSessionLinks.clear();
      for (const id of ids) {
        this.registry.removeSystemNotification(id);
      }
    }
  }
}
