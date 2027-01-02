import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { TERMINAL_TASK_STATUSES } from "@shared/task-status.ts";
import {
  ARCHIVE_KINDS,
  ARCHIVE_TEXT_LIMITS,
  parseArchivePromptTrail,
  type ArchiveCaptureStatus,
  type ArchiveKind,
  type ArchiveIdentity,
  type ArchiveSessionOrigin,
  type ArchiveManifestPromptTrail,
} from "@shared/archives.ts";
import {
  SCOUT_SUBMISSION_LIMITS,
  type ScoutSubmissionInput,
  type ScoutSupportingLocator,
} from "@shared/scouts.ts";
import { openDb } from "../db.ts";

/**
 * The local capture-job ledger: which archives this daemon is producing, and how far each got.
 *
 * The counterpart to `store.ts`, and the opposite kind of table. That one is a projection of
 * the library and can be deleted whole; this one is bookkeeping about work in flight, and
 * deleting it loses the ability to RESUME a capture - never the ability to read a published
 * archive, which is the line the whole design rests on. Nothing a reader of a finished bundle
 * needs is in here.
 *
 * Its one hard job is idempotency. A capture is identified by an operation key that is stable
 * for one task work episode, so an MCP retry, a lost HTTP response, a duplicate completion
 * click, and a daemon restart all converge on the SAME row and therefore on the same archive
 * identity - rather than publishing the same evidence twice under two keys, which nothing
 * downstream could ever de-duplicate because the two bundles would be genuinely different
 * archives.
 */

/**
 * How far one capture got. APPEND-ONLY, and read defensively: a status this build does not
 * recognise is treated as unfinished, because the alternative - reading an unknown value as
 * "done" - would let a newer build's row convince this one that an archive exists.
 */
export const ARCHIVE_CAPTURE_JOB_STATUSES = ["reserved", "submitted", "published", "failed", "deleted"] as const;
export type ArchiveCaptureJobStatus = (typeof ARCHIVE_CAPTURE_JOB_STATUSES)[number];

/**
 * One repository a capture may read from, named by a SERVER-ISSUED slot.
 *
 * The slot is the whole point. A task may have several checkouts attached and an agent
 * cannot be trusted to name one by path - an absolute path is exactly what capture must
 * never accept - so the task's repository manifest issues `repo-01`, `repo-02`, and every
 * locator is a slot plus a path relative to the checkout that slot names.
 *
 * Declared here, beside the job that carries it, rather than in a kind's own module: the
 * capture path resolves these roots for every kind, and a second definition is how one
 * kind's ordering silently stops matching another's.
 */
export interface ArchiveRepoSlot {
  slot: string;
  /** A human name for the repository. Informational; never an identity. */
  label: string | null;
  /**
   * The checkout on THIS machine, or null when the task holds none.
   *
   * Null is ordinary rather than exceptional: a backlog task has no worktree yet, and an
   * ASSIGNED task never gets one - it runs in the checkout the operator's own agent was
   * already standing in, which is why `fallbackRoot` exists on the scout side.
   */
  root: string | null;
  /** The commit the task's branch was cut at, when it is known. Informational. */
  head: string | null;
  primary: boolean;
}

/**
 * WHICH unit of work inside a task's checkouts one job captures.
 *
 * New scout and plan jobs name the repository slot and directory they cover. Legacy scout
 * reservations have no scope and retain their singleton operation key. The scope comes from
 * a validated report path or discovered plan directory; no client chooses an archive id.
 *
 * Frozen at reservation for the reason `kind` is frozen: a capture resumed after a restart
 * must archive what was reserved, not whatever the checkout holds by then.
 */
export interface ArchiveCaptureScope {
  /** Registered plan revisions bypass checkout discovery, never its global safety rules. */
  managed?: { planId: string; revision: number };
  /** The repository slot the directory below lives in. */
  slot: string;
  /** The checkout-relative directory this job captures. */
  directory: string;
  /**
   * `checkout` jobs only: the exact checkout-relative files to preserve and the bytes each
   * must still hold. Frozen at reservation, so a file that changed afterwards is refused
   * rather than archived as something the retention decision never saw.
   */
  files?: ArchiveCaptureScopeFile[];
}

/** One frozen file of a `checkout` capture. */
export interface ArchiveCaptureScopeFile {
  path: string;
  sha256: string;
  bytes: number;
}

/** The identity and source locators one capture works from. All server-derived. */
export interface ArchiveCaptureJob {
  sourceUnavailable?: string | null;
  /** Changes on every accepted submission, even when only the file bytes changed. */
  submissionRevision: number;
  submittedDigests?: string | null;
  operationKey: string;
  taskId: string | null;
  sessionId: string | null;
  episodeId: string | null;
  status: ArchiveCaptureJobStatus;
  /**
   * What this capture will produce. Frozen at reservation, never derived at publish time.
   *
   * A ledger row outlives its task, so re-reading the kind from the task at publication
   * would let a task edited after its agent exited change what its own evidence claims to
   * be. A row written before the discriminator existed reads as `scout`, which is what
   * every such row is.
   */
  kind: ArchiveKind;
  producerId: string;
  archiveId: string;
  /** What the scout submitted, or null when nothing has been submitted yet. */
  submission: ScoutSubmissionInput | null;
  title: string;
  question: string | null;
  /** Frozen portable prompt context, or null for a pre-migration job. */
  prompts: ArchiveManifestPromptTrail | null;
  origin: ArchiveCaptureOrigin;
  repos: ArchiveRepoSlot[];
  /** Which unit of work in those checkouts this job covers, or null for a whole episode. */
  scope: ArchiveCaptureScope | null;
  relativePath: string | null;
  captureStatus: ArchiveCaptureStatus | null;
  error: string | null;
  attempts: number;
  lastAttemptAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** Where the archived work ran, frozen when the job was reserved. */
export interface ArchiveCaptureOrigin {
  session?: ArchiveSessionOrigin;
  agent: string | null;
  model: string | null;
  source: string | null;
}

/** Everything the daemon knows about the work at the moment it reserves its capture. */
export interface ArchiveCaptureReservation {
  /** Existing legacy identity, selected by the manager after matching the report. */
  operationKey?: string;
  kind: ArchiveKind;
  taskId: string | null;
  sessionId: string | null;
  episodeId: string | null;
  /**
   * This machine's producer namespace, frozen onto the job.
   *
   * Recorded rather than re-read at publication time because the identity file can be lost
   * between the two - losing it opens a NEW namespace, and a capture that reserved under the
   * old one must still publish where it reserved. Existing bundles are unaffected either way;
   * this is only about a job that is already in flight.
   */
  producerId: string;
  title: string;
  question: string | null;
  prompts?: ArchiveManifestPromptTrail | null;
  origin: ArchiveCaptureOrigin;
  repos: ArchiveRepoSlot[];
  /** The unit of work this job covers, or null when the whole episode is one archive. */
  scope?: ArchiveCaptureScope | null;
}

/** Only the frozen slot supplies a scoped capture. Legacy jobs can read any manifest entry. */
export function captureSourceRepos({ repos, scope }: Pick<ArchiveCaptureJob, "repos" | "scope">): ArchiveRepoSlot[] {
  return scope ? repos.filter(repo => repo.slot === scope.slot) : repos;
}

/** Only a failed capture of this task's exact checkout can be retried by a row action. */
export function retryableCheckoutCapture(job: ArchiveCaptureJob, taskId: string, path: string): boolean {
  return job.kind === "checkout" && job.status === "failed" && !job.sourceUnavailable &&
    job.taskId === taskId && !!job.scope?.files?.length && captureSourceRepos(job)[0]?.root === path;
}

/**
 * The operation key for one task work episode, and optionally for one unit of work inside it.
 *
 * Task plus episode rather than task alone, because a task can be re-dispatched or reassigned
 * after a failure: that is genuinely new work by a new agent in a new checkout, and it must be
 * allowed to produce its own archive rather than replaying the first attempt's. A task with no
 * episode (an assignment whose binding has not landed, a job reserved from an exit that raced
 * the binding) falls back to a single per-task key, which is the conservative direction - it
 * de-duplicates rather than multiplying archives.
 *
 * A `scope` extends the key rather than replacing part of it, so a scout's key is byte-for-byte
 * the one it has always been and an existing row is still found by it. Scoping is what makes
 * idempotency hold for a kind that reserves several jobs per episode: two settles over the same
 * checkout converge on the same job PER DIRECTORY, rather than on one job for whichever
 * directory happened to be discovered first.
 */
export function archiveOperationKey(
  taskId: string,
  episodeId: string | null,
  scope: ArchiveCaptureScope | null = null,
): string {
  const episode = `${taskId}:${episodeId ?? "-"}`;
  return scope ? `${episode}:${scope.slot}:${scope.directory}` : episode;
}

/** New scout keys are distinct from legacy scout and plan keys. */
export function scoutOperationKey(
  owner: Pick<ArchiveCaptureReservation, "taskId" | "sessionId" | "episodeId">,
  scope: ArchiveCaptureScope,
): string {
  if (!owner.taskId && !owner.sessionId) throw new Error("a report needs a task or session owner");
  return JSON.stringify(["scout-v2", owner.taskId ? "task" : "session",
    owner.taskId ?? owner.sessionId, owner.episodeId, scope.slot, scope.directory]);
}

interface JobRowShape {
  source_unavailable: string | null;
  submission_revision: number;
  submitted_digests: string | null;
  operation_key: string;
  task_id: string | null;
  session_id: string | null;
  episode_id: string | null;
  kind: string;
  status: string;
  producer_id: string | null;
  archive_id: string | null;
  report_path: string | null;
  summary: string | null;
  tags_json: string | null;
  supporting_json: string | null;
  files_json: string | null;
  title: string | null;
  question: string | null;
  prompts_json: string | null;
  origin_json: string | null;
  repos_json: string | null;
  scope_json: string | null;
  relative_path: string | null;
  capture_status: string | null;
  error: string | null;
  attempts: number;
  last_attempt_at: number | null;
  created_at: number;
  updated_at: number;
}

export class ArchiveCaptureStore {
  constructor(
    private readonly db: DatabaseSync = openDb(),
    private readonly now: () => number = Date.now,
  ) {}

  private inTransaction<T>(fn: () => T): T {
    const owns = !this.db.isTransaction;
    if (owns) this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      if (owns) this.db.exec("COMMIT");
      return out;
    } catch (err) {
      if (owns && this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Find or create the job for one task episode, generating its archive identity once.
   *
   * Compare-and-set inside one transaction, which is what makes two concurrent submissions -
   * a completion click racing the agent's own MCP call - agree on one archive id rather than
   * generating two and publishing whichever renamed last. An existing row is returned
   * UNCHANGED except for the locators, which are refreshed while they are still derivable: a
   * job reserved from an exit knows the checkout, and a later submission in the same episode
   * must not lose it. Title, question and prompts are evidence frozen at the first reservation;
   * a retry must never refresh them from a conversation that continued in the meantime.
   */
  reserve(input: ArchiveCaptureReservation): ArchiveCaptureJob {
    const key = input.operationKey ?? (input.kind === "scout" && input.scope
      ? scoutOperationKey(input, input.scope)
      : archiveOperationKey(input.taskId!, input.episodeId, input.scope ?? null));
    return this.inTransaction(() => {
      const existing = this.get(key);
      if (existing) {
        // Never after publication: a published bundle is immutable, and refreshing the
        // locators of a job whose archive already exists could only serve a second capture.
        if (existing.sourceUnavailable || existing.status === "published" || existing.status === "deleted") return existing;
        const at = this.now();
        this.db
          .prepare(
            `UPDATE archive_capture_jobs
                SET session_id = ?, origin_json = ?, repos_json = ?, updated_at = ?
              WHERE operation_key = ?`,
          )
          .run(
            input.sessionId ?? existing.sessionId,
            JSON.stringify(input.origin),
            JSON.stringify(input.repos),
            at,
            key,
          );
        return this.get(key)!;
      }
      const at = this.now();
      this.db
        .prepare(
          `INSERT INTO archive_capture_jobs
             (operation_key, task_id, session_id, episode_id, kind, status, producer_id, archive_id,
              title, question, prompts_json, origin_json, repos_json, scope_json, attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          key,
          input.taskId,
          input.sessionId,
          input.episodeId,
          input.kind,
          input.producerId,
          randomUUID(),
          clip(input.title, ARCHIVE_TEXT_LIMITS.title) ?? untitled(input.kind),
          clip(input.question, ARCHIVE_TEXT_LIMITS.question),
          input.prompts ? JSON.stringify(input.prompts) : null,
          JSON.stringify(input.origin),
          JSON.stringify(input.repos),
          input.scope ? JSON.stringify(input.scope) : null,
          at,
          at,
        );
      return this.get(key)!;
    });
  }

  /**
   * Record an accepted submission against a job that has not published yet.
   *
   * Refused after publication rather than ignored: a scout resubmitting a corrected report
   * over a bundle that already exists is asking for something the format does not allow -
   * archives are immutable - and answering "recorded" would be a lie the operator only
   * discovers when the old report is still there. Before publication a resubmission simply
   * supersedes, which is exactly what a scout fixing an invalid report needs.
   */
  recordSubmission(operationKey: string, submission: ScoutSubmissionInput): ArchiveCaptureJob | null {
    return this.inTransaction(() => {
      const job = this.get(operationKey);
      if (!job || job.sourceUnavailable || job.status === "published" || job.status === "deleted") return null;
      this.db
        .prepare(
          `UPDATE archive_capture_jobs
              SET status = 'submitted', report_path = ?, summary = ?, tags_json = ?,
                  supporting_json = ?, files_json = ?, submission_revision = submission_revision + 1,
                  submitted_digests = NULL, error = NULL, updated_at = ?
            WHERE operation_key = ?`,
        )
        .run(
          submission.reportPath,
          clip(submission.summary, SCOUT_SUBMISSION_LIMITS.summary),
          JSON.stringify(submission.tags),
          JSON.stringify(submission.supporting),
          submission.files === undefined ? null : JSON.stringify(submission.files),
          this.now(),
          operationKey,
        );
      return this.get(operationKey);
    });
  }

  /** Freeze the observed submission. Do not let a stale inspection suspend a corrected one. */
  holdUnavailable(job: ArchiveCaptureJob): boolean {
    return this.inTransaction(() => {
      if (job.kind !== "scout" || !job.submission || job.status !== "failed" ||
          JSON.stringify(this.get(job.operationKey)) !== JSON.stringify(job)) return false;
      // Both startup and cleanup inspect the filesystem asynchronously. A task
      // that resumed during inspection must still be able to correct its report.
      return !!this.db.prepare(`UPDATE archive_capture_jobs SET source_unavailable = 'missing-checkout'
        WHERE operation_key = ? AND status = 'failed' AND kind = 'scout' AND source_unavailable IS NULL
          AND NOT EXISTS (SELECT 1 FROM tasks WHERE id = archive_capture_jobs.task_id
            AND status NOT IN (${TERMINAL_TASK_STATUSES.map(() => "?").join(",")}))`)
        .run(job.operationKey, ...TERMINAL_TASK_STATUSES).changes;
    });
  }

  /** Called inside the slot handoff, while its verified absence and task
   * reference still agree. A submitted capture may still be in flight.
   * Freeze its job before a late failure can lose the last source reference. */
  holdRepairedSource(taskId: string, path: string): void {
    if (!this.db.isTransaction) throw new Error("Missing slot settlement transaction");
    for (const job of this.forTask(taskId)) {
      if (job.kind !== "scout" || !job.submission || job.sourceUnavailable ||
          (job.status !== "submitted" && job.status !== "failed") ||
          !captureSourceRepos(job).some(repo => repo.root === path)) continue;
      if (job.status === "submitted") this.markFailed(job.operationKey, "Source checkout verified missing during record repair");
      if (!this.holdUnavailable(this.get(job.operationKey)!)) throw new Error("Could not preserve the missing submission");
    }
  }

  /** The operator deleted the checkout these unfinished captures still read. None of them can
   * complete now, so they are discarded and never become capture work again. */
  abandonSources(taskId: string, path: string): void {
    for (const job of this.forTask(taskId)) {
      if (job.status === "published" || job.status === "deleted" ||
          !captureSourceRepos(job).some(repo => repo.root === path)) continue;
      this.db.prepare(`UPDATE archive_capture_jobs SET status = 'deleted', source_unavailable = NULL,
        error = NULL, updated_at = ? WHERE operation_key = ?`).run(this.now(), job.operationKey);
    }
  }

  heldForTask(taskId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM archive_capture_jobs WHERE task_id = ?
      AND status = 'failed' AND source_unavailable IS NOT NULL LIMIT 1`).get(taskId);
  }

  rememberDigests(job: ArchiveCaptureJob, digests: string) {
    this.db.prepare(`UPDATE archive_capture_jobs SET submitted_digests = ?
      WHERE operation_key = ? AND submission_revision = ? AND submitted_digests IS NULL AND source_unavailable IS NULL
      AND status IN ('failed', 'submitted') AND report_path = ? AND files_json = ?`)
      .run(digests, job.operationKey, job.submissionRevision, job.submission!.reportPath, JSON.stringify(job.submission!.files));
  }

  /** Count one capture attempt, so a job that keeps failing is visible rather than silent. */
  noteAttempt(operationKey: string): void {
    this.db
      .prepare(
        `UPDATE archive_capture_jobs SET attempts = attempts + 1, last_attempt_at = ?, updated_at = ?
          WHERE operation_key = ? AND status != 'deleted' AND source_unavailable IS NULL`,
      )
      .run(this.now(), this.now(), operationKey);
  }

  /** The durable record that a final bundle exists. Written only after the rename verified. */
  markPublished(
    operationKey: string,
    relativePath: string,
    captureStatus: ArchiveCaptureStatus,
    recovered?: ArchiveCaptureJob,
  ): ArchiveCaptureJob | null {
    if (recovered && (captureStatus !== "complete" || recovered.operationKey !== operationKey ||
        recovered.sourceUnavailable !== "missing-checkout" || JSON.stringify(this.get(operationKey)) !== JSON.stringify(recovered))) {
      return null;
    }
    this.db
      .prepare(
        `UPDATE archive_capture_jobs
            SET status = 'published', source_unavailable = NULL, relative_path = ?, capture_status = ?, error = NULL, updated_at = ?
          WHERE operation_key = ? AND status != 'deleted' AND (source_unavailable IS NULL OR ? = 1)`,
      )
      .run(relativePath, captureStatus, this.now(), operationKey, Number(!!recovered));
    return this.get(operationKey);
  }

  /** A capture that could not finish. Retryable: the sources and the identity both survive. */
  markFailed(operationKey: string, error: string): void {
    this.db
      .prepare(
        `UPDATE archive_capture_jobs SET status = 'failed', error = ?, updated_at = ?
          WHERE operation_key = ? AND status NOT IN ('published', 'deleted') AND source_unavailable IS NULL`,
      )
      .run(clip(error, ARCHIVE_TEXT_LIMITS.error), this.now(), operationKey);
  }

  /** Local deletion intent survives index rebuilds and must never become capture work again. */
  markDeleted(identity: ArchiveIdentity, recoveredScope: ArchiveCaptureScope | null): void {
    this.db.prepare(
      `UPDATE archive_capture_jobs SET status = 'deleted', error = NULL,
        scope_json = COALESCE(scope_json, ?), updated_at = ?
        WHERE producer_id = ? AND archive_id = ? AND status != 'deleted'`,
    ).run(recoveredScope ? JSON.stringify(recoveredScope) : null, this.now(), identity.producerId, identity.archiveId);
  }

  forArchive(identity: ArchiveIdentity): ArchiveCaptureJob | null {
    const row = this.db.prepare(
      "SELECT * FROM archive_capture_jobs WHERE producer_id = ? AND archive_id = ?",
    ).get(identity.producerId, identity.archiveId) as unknown as JobRowShape | undefined;
    return row ? rowToJob(row) : null;
  }

  /** Receipt IDs omit the producer. Callers must also match the original operation.
   * Later library deletion preserves the evidence of a completed publication. */
  completedSubmissions(archiveId: string): ArchiveCaptureJob[] {
    const rows = this.db.prepare(`SELECT * FROM archive_capture_jobs
      WHERE archive_id = ? AND kind = 'scout' AND report_path IS NOT NULL
        AND status IN ('published', 'deleted') AND capture_status = 'complete'
        AND relative_path IS NOT NULL AND source_unavailable IS NULL`).all(archiveId) as unknown as JobRowShape[];
    return rows.map(rowToJob);
  }

  get(operationKey: string): ArchiveCaptureJob | null {
    const row = this.db
      .prepare(`SELECT * FROM archive_capture_jobs WHERE operation_key = ?`)
      .get(operationKey) as unknown as JobRowShape | undefined;
    return row ? rowToJob(row) : null;
  }

  /**
   * Every job for one task, newest first.
   *
   * Plural because a re-dispatched task has one job per episode, and the caller usually wants
   * the CURRENT episode's - but "is any archive published for this task" is also a real
   * question (cleanup asks it), and answering it from one row would miss an earlier episode's
   * evidence.
   */
  forTask(taskId: string): ArchiveCaptureJob[] {
    const rows = this.db
      .prepare(`SELECT * FROM archive_capture_jobs WHERE task_id = ? ORDER BY created_at DESC`)
      .all(taskId) as unknown as JobRowShape[];
    return rows.map(rowToJob);
  }

  forSession(sessionId: string): ArchiveCaptureJob[] {
    const rows = this.db.prepare(
      "SELECT * FROM archive_capture_jobs WHERE session_id = ? ORDER BY created_at DESC",
    ).all(sessionId) as unknown as JobRowShape[];
    return rows.map(rowToJob);
  }

  /** Jobs that still have work to do, oldest first - the restart-recovery worklist. */
  unfinished(): ArchiveCaptureJob[] {
    const rows = this.db
      .prepare(`SELECT * FROM archive_capture_jobs WHERE status NOT IN ('published', 'deleted') ORDER BY created_at`)
      .all() as unknown as JobRowShape[];
    return rows.map(rowToJob);
  }
}

function rowToJob(row: JobRowShape): ArchiveCaptureJob {
  const origin = parseJson<ArchiveCaptureOrigin>(row.origin_json) ?? {
    agent: null,
    model: null,
    source: null,
  };
  const kind = readKind(row.kind);
  return {
    operationKey: row.operation_key,
    sourceUnavailable: row.source_unavailable,
    submissionRevision: row.submission_revision,
    submittedDigests: row.submitted_digests,
    taskId: row.task_id,
    sessionId: row.session_id,
    episodeId: row.episode_id,
    kind,
    status: readStatus(row.status),
    // Written at reservation and never rewritten. The empty-string fallbacks cannot occur for
    // a row this build wrote; they exist so a hand-edited database degrades to "unfinished"
    // rather than throwing on the recovery path.
    producerId: row.producer_id ?? "",
    archiveId: row.archive_id ?? "",
    submission: row.report_path
      ? {
          reportPath: row.report_path,
          summary: row.summary ?? "",
          tags: parseJson<string[]>(row.tags_json) ?? [],
          supporting: parseJson<ScoutSupportingLocator[]>(row.supporting_json) ?? [],
          ...(row.files_json == null ? {} : { files: parseJson<ScoutSupportingLocator[]>(row.files_json) ?? [] }),
        }
      : null,
    title: row.title ?? untitled(kind),
    question: row.question,
    prompts: parsePromptTrail(row.prompts_json),
    origin,
    repos: parseJson<ArchiveRepoSlot[]>(row.repos_json) ?? [],
    scope: readScope(row.scope_json),
    relativePath: row.relative_path,
    captureStatus:
      row.capture_status === "complete" || row.capture_status === "partial" ? row.capture_status : null,
    error: row.error,
    attempts: row.attempts,
    lastAttemptAt: row.last_attempt_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * A persisted kind this build has no name for reads as `scout`.
 *
 * Only reachable through a hand-edited database or a downgrade, and `scout` is the honest
 * answer for both: every row written before the discriminator existed is a scout's, and the
 * capture path refuses a kind it has no planner for anyway, so a wrong guess here cannot
 * publish a bundle claiming to be something it is not.
 */
function readKind(raw: string | null): ArchiveKind {
  return (ARCHIVE_KINDS as readonly string[]).includes(raw ?? "") ? (raw as ArchiveKind) : "scout";
}

/**
 * The scope a row names, or null when it covers its whole episode.
 *
 * Validated rather than cast, because a scope selects the directory a capture READS. A row
 * carrying a shape this build does not recognise reads as unscoped, which the plan planner
 * refuses by name - the safe direction, since the alternative is a capture pointed at a
 * directory nobody derived.
 */
function readScope(raw: string | null): ArchiveCaptureScope | null {
  const parsed = parseJson<Partial<ArchiveCaptureScope>>(raw);
  if (!parsed || typeof parsed.slot !== "string" || typeof parsed.directory !== "string") return null;
  if (parsed.slot === "" || parsed.directory === "") return null;
  const files = parsed.files === undefined ? undefined : readScopeFiles(parsed.files);
  if (files === null) return null;
  return { slot: parsed.slot, directory: parsed.directory, ...(parsed.managed ? { managed: parsed.managed } : {}),
    ...(files ? { files } : {}) };
}

function readScopeFiles(raw: unknown): ArchiveCaptureScopeFile[] | null {
  if (!Array.isArray(raw)) return null;
  const files: ArchiveCaptureScopeFile[] = [];
  for (const entry of raw) {
    const file = entry as Partial<ArchiveCaptureScopeFile> | null;
    if (!file || typeof file.path !== "string" || file.path === "" || typeof file.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(file.sha256) || typeof file.bytes !== "number" || !Number.isSafeInteger(file.bytes) ||
        file.bytes < 0) return null;
    files.push({ path: file.path, sha256: file.sha256, bytes: file.bytes });
  }
  return files;
}

/** The display name a job falls back to when the task it froze had no usable title. */
function untitled(kind: ArchiveKind): string {
  return kind === "plan" ? "Plan" : kind === "checkout" ? "Checkout files" : "Scout";
}

function readStatus(raw: string): ArchiveCaptureJobStatus {
  return (ARCHIVE_CAPTURE_JOB_STATUSES as readonly string[]).includes(raw)
    ? (raw as ArchiveCaptureJobStatus)
    : "reserved";
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parsePromptTrail(raw: string | null): ArchiveManifestPromptTrail | null {
  const parsed = parseJson<unknown>(raw);
  return parsed === null ? null : parseArchivePromptTrail(parsed);
}

function clip(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed.slice(0, max);
}

/** Drop every capture job. For tests that need a clean ledger between cases. */
export function clearArchiveCaptureJobs(db: DatabaseSync): void {
  db.exec("DELETE FROM archive_capture_jobs;");
}
