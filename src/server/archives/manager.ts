import { artifactDigests, matchesRecoveredBundle, matchingSubmission, stageSubmission, submissionDetails } from "./submission-recovery.ts";
import type { CleanupPreviewRequest } from "@shared/worktree-automatic-cleanup.ts";
import { verifyArchiveBundle } from "./bundle.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, stat, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { OpenTargetId } from "@shared/open-targets.ts";
import {
  ARCHIVE_FORMAT_VERSION,
  ARCHIVE_PRIMARY_ARTIFACT_ID,
  ARCHIVE_PRIMARY_REPORT_PATH,
  ARCHIVE_REPORT_DIR,
  ARCHIVE_TEXT_LIMITS,
  archiveArtifactId,
  archiveKey,
  archiveRepoSlot,
  formatArchiveDigest,
  decodeArchiveCursor,
  isArchiveId,
  parseArchiveKey,
  validateArchivePath,
  type ArchiveArtifactView,
  type ArchiveCaptureStatus,
  type ArchiveDetail,
  type ArchiveIdentity,
  type ArchiveManifest,
  type ArchiveManifestArtifact,
  type ArchiveManifestMissing,
  type ArchivePage,
  type ArchiveSearchQuery,
  type ArchiveSummary,
} from "@shared/archives.ts";
import { SCOUT_REPORT_PATH_SHAPE, scoutReportDirectory, scoutReportSlug, type ScoutSubmissionInput } from "@shared/scouts.ts";
import type { Session } from "@shared/types.ts";
import { archiveReconcileMs } from "../config.ts";
import { openFile, type OpenFileOutcome } from "../open-targets/index.ts";
import { archiveContentDigest, captureArchive, publishBundle, type ArchiveCaptureOutcome } from "./capture.ts";
import {
  archiveOperationKey,
  captureSourceRepos,
  retryableCheckoutCapture,
  scoutOperationKey,
  ArchiveCaptureStore,
  type ArchiveCaptureJob,
  type ArchiveCaptureScope,
} from "./capture-store.ts";
import { resolveRoots } from "./checkout.ts";
import { unlinkMissingCompanions, validateStaticReportHtml } from "./html.ts";
import { ArchiveLibrary } from "./library.ts";
import { ArchivePathError, archiveDir, caseDistinctPaths, isInside, resolveArchiveFile, statRealDirectory, trashRoot } from "./paths.ts";
import { loadArchiveProducer, type ArchiveProducerIdentity } from "./producer.ts";
import { ArchiveReconciler, type ArchiveReconcilePass } from "./reconciler.ts";
import { ArchiveStore, type ArchiveRow } from "./store.ts";
import { ArchiveTitleStore } from "./titles.ts";
import { discoverPlanCaptureScopes } from "../plans/capture-scopes.ts";
import { managedPlanCaptureScopes } from "../plans/store.ts";
import { allScoutPromptContexts, clearScoutPromptContext } from "../scouts/prompt-context.ts";
import { SUBMIT_SCOUT_ARTIFACTS_TOOL } from "../scouts/submission-tool.ts";
import type { ScoutSubmissionAuthority } from "../scouts/submission-auth.ts";
import { removeTree } from "../util/remove-tree.ts";
import { canonicalWorktreePath } from "../worktrees/path.ts";
import type { ArchiveSubject, ArchiveTaskGateway } from "./task-gateway.ts";

/**
 * The daemon's one owner of the archive library.
 *
 * Routes talk to this and never to the store, the verifier, or the filesystem. That is the
 * boundary that keeps "which archive" and "which file" server-side questions: a request
 * names an opaque archive key and an opaque artifact id, and this class is the only thing
 * that turns them into a path - always by GENERATING the path from a decoded key and
 * re-checking containment, never by trusting a stored or claimed path.
 */

/** The idempotent operation key for one checkout's exact local-only file set. */
function checkoutPreservationKey(input: CheckoutPreservation) {
  const files = [...input.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const digest = createHash("sha256").update(JSON.stringify(files.map((file) => [file.path, file.sha256, file.bytes])))
    .digest("hex");
  return { files, operationKey: JSON.stringify(["checkout-v1", input.taskId, input.checkout, digest]) };
}

/** One orphaned checkout's local-only files, as automatic retention found them. */
export interface CheckoutPreservation {
  taskId: string;
  title: string;
  repoLabel: string | null;
  /** The checkout directory the files live in. Read through `resolveRoots`, never trusted. */
  checkout: string;
  /** The commit the files were compared with, recorded as the repository head. */
  commit: string | null;
  files: readonly { path: string; sha256: string; bytes: number }[];
  /** Recorded as the archive's provenance. Absent means an orphaned checkout. */
  source?: string;
}

export class ArchiveError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 500 = 400,
  ) {
    super(message);
  }
}

/** One artifact, opened for streaming. The caller owns closing the handle. */
export interface ArchiveArtifactBody {
  view: ArchiveArtifactView;
  handle: FileHandle;
  /** The size of the OPEN file, so a Content-Length cannot describe different bytes. */
  bytes: number;
  fileName: string;
}

/** One artifact, resolved to a real file that may be handed to a local application. */
export interface ArchiveArtifactFile {
  view: ArchiveArtifactView;
  /** The verified absolute path. Never leaves the daemon; the browser gets ids. */
  path: string;
  /** The size on disk right now, which is what a Content-Length must report. */
  bytes: number;
  /** A safe download name, built from the archive path rather than from any claim. */
  fileName: string;
}

/** What a submission, a completion gate, or a cleanup guard answers with. */
export type ArchiveCaptureResult =
  | {
      ok: true;
      /** Absent when there was nothing to capture - a ship task, or a task already gone. */
      archive: {
        key: string;
        relativePath: string;
        captureStatus: ArchiveCaptureStatus;
        artifactCount: number;
      } | null;
      replayed: boolean;
    }
  | {
      ok: false;
      /** Every offending path or rule, named, so one round trip fixes all of them. */
      problems: string[];
      /** A final key that already holds different content. Both sides are preserved. */
      conflict: boolean;
    };

/**
 * An agent report's page, offered for publication because the operator pressed Publish as scout.
 * The page is the daemon's own build from the report's stored document; nothing here came from
 * the browser.
 */
export interface ReportPagePublication {
  reportId: string;
  /** When the report was posted. Part of the archive's identity, with the report's id. */
  reportCreatedAt: number;
  title: string;
  page: Buffer;
  /**
   * The files stored with the report's document, by path relative to it. Each is archived beside
   * the page under `report/`. A relative link the page makes to any other file is unlinked and
   * listed as missing.
   */
  companions: ReadonlyArray<{ path: string; bytes: Buffer }>;
  /**
   * The stored document's own file name. A link to `report.html` names the page itself only when
   * the document was `report.html`; from any other document it names a different file, which is
   * never stored (the page takes that name in the archive), so it is unlinked like any other.
   */
  documentName: string;
  /** The session that posted the report, recorded as the archive's source session. */
  session: { id: string; name: string; taskId: string | null };
  /** A label for the report's repository, when it recorded one. Informational. */
  repositoryLabel: string | null;
}

export type ReportPagePublicationResult =
  | { ok: true; key: string; replayed: boolean }
  | { ok: false; status: 409 | 422 | 500 | 503; problems: string[] };

/**
 * The archive id a report publishes under: derived from this producer, the report's id and when
 * it was posted, so pressing Publish as scout twice, or again after a lost response or a restart,
 * reaches the same archive. A database reset that reuses `r-1` for a different report posts it at
 * a different time and so derives a different id. Formatted as a lowercase name-based UUID.
 */
export function reportArchiveId(producerId: string, reportId: string, reportCreatedAt: number): string {
  const hex = createHash("sha256")
    .update(`mission-control/report-archive\0${producerId}\0${reportId}\0${reportCreatedAt}`)
    .digest("hex")
    .slice(0, 32)
    .split("");
  hex[12] = "5";
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const h = hex.join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** A manifest holds at most this many missing entries; past it, the last one counts the rest. */
const MAX_REPORT_MISSING = 64;

/** The manifest's missing entries for the links a published report page had unlinked. */
function reportMissingCompanions(paths: readonly string[]): ArchiveManifestMissing[] {
  const reason = "linked from the report, but not stored with it when it was posted, so the link was removed";
  const listed = paths.length > MAX_REPORT_MISSING ? paths.slice(0, MAX_REPORT_MISSING - 1) : paths;
  const missing: ArchiveManifestMissing[] = listed.map((path) => ({
    kind: "report_companion",
    expectedSource: path.slice(0, 1024),
    reason,
  }));
  if (paths.length > listed.length) {
    missing.push({
      kind: "report_companion",
      expectedSource: null,
      reason: `${paths.length - listed.length} more linked files were not stored with the report, so their links were removed`,
    });
  }
  return missing;
}

export interface ArchiveManagerOptions {
  /** Where new bundles are published. Defaults to the daemon's archive root. */
  root?: string;
  /**
   * Roots that are read but never written - where earlier builds published.
   *
   * Defaults to the daemon's legacy scout root, and to NOTHING when `root` was named
   * explicitly: a caller pointing at its own directory is saying "this is the library", and
   * silently adding the machine's real one would make its reads depend on the disk.
   */
  legacyRoots?: readonly string[];
  store?: ArchiveStore;
  /** Durable local display names. Injectable for focused filesystem tests. */
  titleStore?: ArchiveTitleStore;
  producer?: ArchiveProducerIdentity;
  /** The local capture-job ledger. Defaults to the daemon's database. */
  captureStore?: ArchiveCaptureStore;
  missingSource?: (job: ArchiveCaptureJob) => Promise<boolean>;
  /**
   * How this manager learns what a task is. Absent in the read-only construction the
   * Phase 1 route tests use, which is why every capture entry point degrades to "nothing to
   * do" rather than throwing when it is missing.
   */
  tasks?: ArchiveTaskGateway;
  /** Raised once after a reconciliation batch changed derived state. */
  onChanged?: () => void;
  /** Raised once after a complete reconciliation pass pruned bundles, with exactly their keys. */
  onPruned?: (keys: readonly string[]) => void;
  /** Recurring cadence in ms, or null for trigger-only. Defaults to the shipped cadence. */
  intervalMs?: number | null;
  /** Whether to install a filesystem watcher. Off by default; the daemon turns it on. */
  watch?: boolean;
  /** Injected so a test can prove that a failed publication leaves the archive readable. */
  rename?: (from: string, to: string) => Promise<void>;
  /** Injected so a test can pause an accepted submission before its durable record. */
  afterSubmissionAttribution?: (subject: ArchiveSubject) => Promise<void>;
  /**
   * Injected so a test can assert WHICH path reaches a launcher without spawning one.
   *
   * The launcher hands a path to an application on this machine, so the interesting
   * assertion is exactly the one a real open cannot make: that the path is inside the
   * verified bundle and nowhere else.
   */
  openTarget?: (target: OpenTargetId, path: string) => Promise<OpenFileOutcome>;
  /** Where a background capture failure goes. Defaults to the console. */
  log?: (message: string, detail: Record<string, unknown>) => void;
}

export class ArchiveManager {
  /** Where this daemon publishes. Not the only place it reads - see `library`. */
  readonly libraryPath: string;
  private readonly library: ArchiveLibrary;
  readonly producer: ArchiveProducerIdentity;
  private readonly store: ArchiveStore;
  private readonly titleStore: ArchiveTitleStore;
  private readonly captureStore: ArchiveCaptureStore;
  private readonly missingSource?: (job: ArchiveCaptureJob) => Promise<boolean>;
  private readonly tasks: ArchiveTaskGateway | null;
  private readonly reconciler: ArchiveReconciler;
  private readonly renameDir: (from: string, to: string) => Promise<void>;
  private readonly afterSubmissionAttribution:
    | ((subject: ArchiveSubject) => Promise<void>)
    | undefined;
  private readonly handToTarget: (target: OpenTargetId, path: string) => Promise<OpenFileOutcome>;
  private readonly log: (message: string, detail: Record<string, unknown>) => void;
  private readonly onChanged: () => void;
  /** Per-key tails for filesystem/index mutations that must be observed in one order. */
  private readonly mutationTails = new Map<string, Promise<void>>();
  /**
   * One capture in flight per operation key, chained rather than deduplicated.
   *
   * Chained because a second call may be acting on a NEWER job - a scout correcting an
   * invalid report while the first attempt is still failing - and handing it the first
   * attempt's answer would report the old problem about the new submission. Each link
   * re-reads the job, and publication is idempotent against the filesystem anyway, so the
   * cost of serializing is a wait rather than a wrong answer.
   */
  private readonly captureRuns = new Map<string, Promise<ArchiveCaptureOutcome>>();
  /** Active submissions per work episode, so exit recovery cannot publish ahead of one. */
  private readonly submissionClaims = new Map<
    string,
    { pending: number; settled: Promise<void>; resolve: () => void }
  >();
  private acceptingJobs = true;
  private readonly closingOwners = new Map<string, number>();

  constructor(options: ArchiveManagerOptions = {}) {
    this.library = new ArchiveLibrary({ writeRoot: options.root, legacyRoots: options.legacyRoots });
    this.libraryPath = this.library.writeRoot;
    this.producer = options.producer ?? loadArchiveProducer(undefined, this.libraryPath);
    this.store = options.store ?? new ArchiveStore();
    this.titleStore = options.titleStore ?? new ArchiveTitleStore(this.libraryPath);
    this.captureStore = options.captureStore ?? new ArchiveCaptureStore();
    this.tasks = options.tasks ?? null;
    this.missingSource = options.missingSource;
    this.renameDir = options.rename ?? ((from, to) => rename(from, to));
    this.afterSubmissionAttribution = options.afterSubmissionAttribution;
    this.handToTarget = options.openTarget ?? openFile;
    this.log =
      options.log ??
      ((message, detail) => console.warn(`[archives] ${message}`, JSON.stringify(detail)));
    this.onChanged = options.onChanged ?? ((): void => {});
    this.reconciler = new ArchiveReconciler({
      roots: this.library.roots,
      store: this.store,
      titleFor: (key) => this.titleStore.get(key),
      onChanged: this.onChanged,
      onPruned: options.onPruned,
      intervalMs: options.intervalMs === undefined ? archiveReconcileMs() : options.intervalMs,
      watch: options.watch ?? false,
    });
  }

  /** Begin background discovery. The daemon calls this after it is already serving. */
  start(): void {
    this.reconciler.start();
  }

  stop(): void {
    // New work stops; rows and staging directories are left exactly as they are, so the next
    // start resumes them. Discarding a reserved job on shutdown would be the one way to lose
    // evidence that survived the crash it was written to survive.
    this.acceptingJobs = false;
    this.reconciler.stop();
  }

  /** Run one pass now and wait for it. Tests and the publication path use this. */
  reconcileNow(): Promise<ArchiveReconcilePass> {
    return this.reconciler.settle();
  }

  /** Phase 2's hook: a bundle this daemon just renamed into its final place. */
  notifyPublished(producerId: string, archiveId: string): void {
    this.reconciler.notifyPublished({ producerId, archiveId });
  }

  // -------------------------------------------------------------------------
  // Capture: submission, completion gating, cleanup safety, exit recovery
  // -------------------------------------------------------------------------

  /**
   * The `submit_scout_artifacts` path: attribute, reserve, capture, publish.
   *
   * The caller supplies no identity in its body. The route verifies a signed report
   * credential, and the gateway confirms its live session binding before this derives the
   * episode, checkouts, producer namespace, archive id, and destination. A submission cannot
   * archive on another session's behalf, choose where bytes land, or claim an existing archive.
   *
   * Idempotent by the operation key: an MCP retry, a lost HTTP response, and a duplicate call
   * converge on one job and therefore one archive, and a replay re-verifies the published
   * bundle rather than writing a second one.
   */
  async submit(
    input: {
      authority: ScoutSubmissionAuthority;
      submission: ScoutSubmissionInput;
      /** Delivered under the submission claim, only after a complete capture or verified replay. */
      sendToInbox?: (sessionId: string, scout: { key: string; title: string; summary: string }) => Promise<string>;
    },
  ): Promise<(ArchiveCaptureResult & { reportId?: string }) | { ok: false; status: number; problems: string[] }> {
    if (!this.tasks) {
      return { ok: false, status: 503, problems: ["this build cannot accept scout submissions"] };
    }
    const lookup = this.tasks.subjectForSubmission(input.authority);
    if (!lookup.ok) return { ok: false, status: lookup.status, problems: [lookup.detail] };
    const subject = lookup.subject;
    if (this.closingOwners.has(this.submissionOwnerKey(subject))) {
      return { ok: false, status: 409, problems: ["this work episode is completing or releasing its checkout; retry after that operation settles"] };
    }
    const releaseClaim = this.claimSubmission(subject);
    try {
      if (!this.acceptingJobs) return { ok: false, status: 503, problems: ["Mission Control is shutting down; try again after it restarts"] };
      await this.afterSubmissionAttribution?.(subject);
      return await this.withMutation(`scout-submit:${this.submissionKey(subject)}`, async () => {
        const job = await this.reserveReport(subject, input.submission);
        const recorded = this.captureStore.recordSubmission(job.operationKey, input.submission);
        const outcome = await this.runCapture(job.operationKey);
        if (!recorded && outcome.ok && outcome.captureStatus !== "complete") {
          return { ok: false as const, status: 409, problems: [
            "this report was already published as incomplete and cannot be rewritten; submit the corrected report under a new slug",
          ] };
        }
        const result = this.result(outcome);
        if (!input.sendToInbox || !result.ok || !result.archive) return result;

        // Recheck the signed caller after filesystem work. A replay uses the frozen job's
        // metadata, never a new summary supplied for an already immutable directory.
        const live = this.tasks!.subjectForSubmission(input.authority);
        const captured = recorded ?? job;
        if (!live.ok || !captured.sessionId || live.subject.sessionId !== captured.sessionId ||
            live.subject.episodeId !== subject.episodeId || result.archive.captureStatus !== "complete") {
          return { ok: false as const, status: 409, problems: [
            "The scout was archived, but Inbox delivery requires a complete report and its original live session.",
          ] };
        }
        try {
          const reportId = await input.sendToInbox(captured.sessionId, {
            key: result.archive.key, title: captured.title,
            summary: captured.submission?.summary ?? captured.title,
          });
          return { ...result, reportId };
        } catch (error) {
          this.log("Scout Inbox delivery failed", { error: String(error), key: result.archive.key });
          return { ok: false as const, status: 503, problems: [
            "The scout was archived. Retry the same directory to finish Inbox delivery.",
          ] };
        }
      });
    } finally { releaseClaim(); }
  }

  /** Keep submission admission closed until TaskManager commits the checked completion. */
  async withCompletion<T>(taskId: string, complete: () => Promise<T>): Promise<T> {
    const subject = this.tasks?.subjectForTask(taskId, "scout");
    if (!subject) return complete();
    return this.withSubmissionAdmissionClosed(this.submissionOwnerKey(subject), complete);
  }

  /** Close admission before draining claims, through checkout release or retention. */
  async withCleanup<T>(taskId: string, cleanup: () => Promise<T>): Promise<T> {
    const key = this.submissionOwnerKey({ taskId, sessionId: null });
    return this.withSubmissionAdmissionClosed(key, async () => {
      // Claims are attributed synchronously, before the durable job necessarily exists.
      // Admission is now closed for every episode of this owner, so this snapshot is final.
      await Promise.all([...this.submissionClaims.entries()]
        .filter(([claimKey]) => JSON.parse(claimKey)[0] === taskId).map(([, claim]) => claim.settled));
      return cleanup();
    });
  }

  /**
   * The completion gate: is every submitted report complete, with at least one report?
   *
   * Called before every transition of a scout to `done`, and it deliberately does not
   * recover. A normal completion with nothing submitted must come back to the agent with the
   * required path, not quietly publish a partial - a partial burns the reserved archive id
   * and would leave a corrected resubmission with nowhere to go, turning "you forgot the
   * report" into "the report can never be archived".
   *
   * A non-scout, an unknown task, and a build with no task gateway all answer "nothing to
   * do", which is what keeps ship completion byte-for-byte what it was.
   */
  async ensureReady(taskId: string): Promise<ArchiveCaptureResult> {
    const subject = this.tasks?.subjectForTask(taskId, "scout");
    if (!subject) return { ok: true, archive: null, replayed: false };
    await this.submissionClaims.get(this.submissionKey(subject))?.settled;
    const jobs = this.jobsForSubject(subject).filter((job) => job.kind === "scout" && job.status !== "deleted");
    const submitted = jobs.filter((job) => job.submission !== null);
    const reports = submitted.length ? submitted : jobs.filter((job) => job.status === "published");
    if (reports.length === 0) return { ok: false, conflict: false, problems: [
      `this scout has not submitted a report yet. Write a self-contained static page at ${SCOUT_REPORT_PATH_SHAPE} and call the ${SUBMIT_SCOUT_ARTIFACTS_TOOL} tool, then mark the task done.`,
    ] };
    let ready: ArchiveCaptureResult = { ok: true, archive: null, replayed: false };
    const problems: string[] = [];
    let conflict = false;
    for (const job of reports) {
      const outcome = await this.runCapture(job.operationKey);
      const label = job.submission?.reportPath ?? job.title;
      if (!outcome.ok) {
        problems.push(...outcome.problems.map((problem) => `${label}: ${problem}`));
        conflict ||= outcome.conflict === true;
      } else if (outcome.captureStatus !== "complete") {
        problems.push(`${label}: this scout's archive is incomplete; its primary HTML report is missing`);
      } else ready = this.result(outcome);
    }
    return problems.length ? { ok: false, conflict, problems } : ready;
  }

  /**
   * The cleanup guard: settle this task's captures before its checkout is destroyed.
   *
   * Reclaim, remove, cancel, reschedule and startup reconciliation all run
   * `git worktree remove --force` or hand a pooled lease back, and every one of them would
   * take unarchived work with it. This is the last point at which the sources still exist.
   *
   * Explicit reports are settled for every kind. Only scouts and plans also discover
   * recovery artifacts, using their existing kind-specific rules.
   */
  async settleBeforeCleanup(taskId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    return this.withCleanup(taskId, () => this.settleTaskArchives(taskId));
  }

  /**
   * Archive an orphaned checkout's local-only files before automatic retention removes it.
   *
   * Idempotent by construction: the operation key is derived from the task, the checkout and
   * the exact file set with its digests, so a retry replays the published bundle's
   * verification rather than publishing a second one, and a set that changed reserves a new
   * job instead of being published under a decision it did not match. A bundle an operator
   * deleted is never recreated here; the checkout stays held. Errors are bounded and carry no
   * path, because they are persisted as the retention blocker.
   */
  async preserveCheckoutFiles(input: CheckoutPreservation): Promise<{ ok: true } | { ok: false; error: string }> {
    if (input.files.length === 0) return { ok: true };
    const { files, operationKey } = checkoutPreservationKey(input);
    const slot = archiveRepoSlot(1);
    let job: ArchiveCaptureJob;
    try {
      job = this.captureStore.reserve({
        operationKey,
        kind: "checkout",
        taskId: input.taskId,
        sessionId: null,
        episodeId: null,
        producerId: this.producer.id,
        title: input.title,
        question: null,
        prompts: null,
        origin: { agent: null, model: null, source: input.source ?? "orphaned-checkout" },
        repos: [{ slot, label: input.repoLabel, root: input.checkout, head: input.commit, primary: true }],
        scope: { slot, directory: ".", files },
      });
    } catch {
      return { ok: false, error: "local-only files could not be reserved for archiving" };
    }
    if (job.status === "deleted") {
      return { ok: false, error: "the archive of this checkout's local-only files was deleted" };
    }
    const outcome = await this.captureUnlessDeleted(operationKey);
    if (!outcome) return { ok: false, error: "the archive of this checkout's local-only files was deleted" };
    if (!outcome.ok) {
      console.warn(`[archives] could not archive an orphaned checkout's local-only files: ${outcome.problems.join("; ")}`);
      return { ok: false, error: "local-only files in the orphaned checkout could not be archived" };
    }
    return { ok: true };
  }

  /**
   * Run `removal` while the archive holding these local-only files is guaranteed to exist.
   *
   * It takes the archive's own mutation lock - the one an operator's delete takes - so a
   * delete that arrives while the checkout is being removed waits until removal has finished.
   * Under that lock it re-reads the job and re-verifies the bundle from disk, including that
   * every file is in its manifest with the digest the removal decision saw. Throws, without
   * calling `removal`, if any of that is not so.
   */
  async withCheckoutFilesHeld<T>(input: CheckoutPreservation, removal: (key?: string) => Promise<T>): Promise<T> {
    const { files, operationKey } = checkoutPreservationKey(input);
    const job = this.captureStore.get(operationKey);
    if (!job || job.status !== "published") {
      throw new Error("local-only files in the orphaned checkout are not archived");
    }
    const identity = { producerId: job.producerId, archiveId: job.archiveId };
    return this.withMutation(archiveKey(identity.producerId, identity.archiveId), async () => {
      if (this.captureStore.get(operationKey)?.status !== "published") {
        throw new Error("the archive of this checkout's local-only files was deleted");
      }
      const root = await realpath(this.libraryPath).catch(() => null);
      const read = root ? await verifyArchiveBundle(root, identity) : null;
      if (read?.kind !== "verified") {
        throw new Error("the archive of this checkout's local-only files could not be verified");
      }
      const archived = new Map(read.bundle.manifest.artifacts.map((artifact) => [artifact.originalPath, artifact.sha256]));
      if (files.some((file) => archived.get(file.path) !== formatArchiveDigest(file.sha256))) {
        throw new Error("the archive of this checkout's local-only files does not hold them");
      }
      return removal(archiveKey(identity.producerId, identity.archiveId));
    });
  }

  private async settleTaskArchives(taskId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const kind = this.tasks?.captureKind(taskId) ?? null;
    for (const job of this.captureStore.forTask(taskId).filter((entry) => entry.kind === "scout" && entry.submission !== null)) {
      const outcome = await this.captureUnlessDeleted(job.operationKey);
      if (!outcome) continue;
      if (!outcome.ok) return { ok: false, error: `${job.submission!.reportPath}: ${outcome.problems.join("; ")}` };
      if (outcome.captureStatus !== "complete") return { ok: false,
        error: `${job.submission!.reportPath}: this explicitly submitted report's archive is incomplete; retaining its source checkout` };
    }
    if (kind === null) return { ok: true };
    const result = await (kind === "plan" ? this.settlePlan(taskId) : this.settleScout(taskId));
    if (result.ok && !this.tasks?.awaitsAgent(taskId)) {
      for (const job of this.captureStore.forTask(taskId)) {
        if (job.episodeId) clearScoutPromptContext(taskId, job.episodeId);
      }
    }
    return result;
  }

  /**
   * Publish every plan this task wrote, before its checkout is destroyed.
   *
   * The same last-chance guarantee a scout gets, reached through the same five teardown paths,
   * with two differences that both follow from what a plan is.
   *
   * **Nothing to capture is a success.** A scout's normal completion requires an archive, so
   * a scout reaching cleanup with no evidence is a real anomaly. A plan task can legitimately
   * finish having written nothing - the human read it, said no, and stopped - and the naive
   * generalization, reusing the scout refusal, would wedge that task's worktree permanently
   * with no way for anyone to clear it. So an empty discovery reserves nothing and returns
   * ok. What is refused is a capture that was reserved because artifacts WERE found and then
   * failed, which is the case an operator can retry.
   *
   * **One archive per plan directory.** A bundle has exactly one primary artifact, so merging
   * two plans into one would make one plan's page the primary for the other's files. Each
   * touched directory gets its own job, keyed by its own scope, so the reservations are
   * idempotent per directory across repeated settles.
   */
  private async settlePlan(taskId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const subject = this.tasks!.subjectForTask(taskId, "plan", "cleanup");
    if (!subject) return { ok: true };

    // Existing jobs first, keyed so a re-reservation of the same directory collapses onto the
    // row already there. A published one stays in the list for the reason a scout's does: a
    // ledger row is not evidence that the bundle still exists and verifies, and this is the
    // last moment the sources are around to rebuild it from.
    const jobs = new Map<string, ArchiveCaptureJob>();
    for (const job of this.captureStore.forTask(taskId)) {
      if (job.kind === "plan" && job.episodeId === subject.episodeId) jobs.set(job.operationKey, job);
    }
    try {
      for (const job of await this.reservePlanJobs(subject)) jobs.set(job.operationKey, job);
    } catch (error) {
      return { ok: false, error: `Plan capture could not be reserved: ${String(error)}` };
    }

    for (const job of jobs.values()) {
      const outcome = await this.captureUnlessDeleted(job.operationKey);
      if (!outcome) continue;
      if (!outcome.ok) {
        return {
          ok: false,
          error: `this plan's archive could not be published: ${outcome.problems.join("; ")}`,
        };
      }
    }
    return { ok: true };
  }

  /**
   * Publish this scout's capture before its checkout is destroyed.
   *
   * Publishes what is there - a complete recovery when exactly one conventional report can be
   * attributed, an honest partial otherwise - and REFUSES the cleanup when it cannot, so the
   * resources stay tracked and the operator can retry rather than losing the evidence to a
   * transient I/O error.
   *
   * A scout that completed normally already has its bundle, so this replays a verification
   * and returns; that is the common path and it is cheap.
   */
  private async settleScout(taskId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const subject = this.tasks!.subjectForTask(taskId, "scout", "cleanup");
    if (!subject) return { ok: true };
    await this.submissionClaims.get(this.submissionKey(subject))?.settled;
    const current = this.jobsForSubject(subject);

    // A prior episode's immutable archive answers that attempt only. If the current episode
    // has no job, reserve it now while its sources still exist. Published current jobs stay
    // in the list: a ledger row is not evidence that the bundle still exists and verifies,
    // so cleanup must replay verification before it destroys the last usable checkout.
    if (current.length === 0) {
      if (!subject.repos.some((repo) => repo.root !== null)) return { ok: true };
      current.push(this.reserve(subject));
    }

    for (const job of current) {
      const outcome = await this.captureUnlessDeleted(job.operationKey);
      if (!outcome) continue;
      if (!outcome.ok) {
        return {
          ok: false,
          error: `this scout's archive could not be published: ${outcome.problems.join("; ")}`,
        };
      }
    }
    return { ok: true };
  }

  /**
   * Resume explicit reports and reserve scout recovery on `Registry.onSessionExit`.
   *
   * SYNCHRONOUS up to the durable row and asynchronous after it, and the split is the whole
   * design. `beginEviction` gives a session a few seconds before its row disappears, and it
   * runs listeners inline - so the reservation, which needs the session, the task binding and
   * the worktree paths, happens now, while they can still be derived; the capture, which needs
   * only what was just persisted, happens afterwards and cannot delay eviction or throw into
   * it.
   *
   * Automatic recovery discovery remains scout-only. A plan must not be discovered here
   * while its task is still live, because an archive cannot be rewritten.
   */
  reserveOnExit(session: Session): void {
    if (!this.tasks || !this.acceptingJobs) return;
    try {
      const explicit = this.captureStore.forSession(session.id).filter((job) => job.kind === "scout" && job.submission !== null && job.status !== "deleted");
      for (const job of explicit) {
        const claimed = this.submissionClaims.get(this.submissionKey(job))?.settled;
        void Promise.resolve(claimed).then(() => this.runCapture(job.operationKey));
      }
      const exiting = this.tasks.subjectForExitingSession(session);
      if (!exiting || exiting.kind !== "scout") return;
      const subject = exiting.subject;
      // Already archived for THIS attempt: this is an ordinary scout finishing and its
      // session going away. A superseded episode's archive must not suppress reservation of
      // the checkout that is about to disappear.
      const jobs = this.jobsForSubject(subject);
      if (jobs.some((job) => job.submission !== null || job.status === "published" || job.status === "deleted")) return;
      const job = this.reserve(subject);
      const activeSubmission = this.submissionClaims.get(this.submissionKey(subject))?.settled;
      if (activeSubmission) {
        void activeSubmission.then(() => this.runCapture(job.operationKey));
      } else {
        void this.runCapture(job.operationKey);
      }
    } catch (error) {
      // A listener that threw would abandon the rest of `beginEviction`, taking task settling
      // and review orphaning with it. The job is durable or it is not; either way the failure
      // is a log line, and the next cleanup guard or restart retries.
      this.log("could not reserve a capture on session exit", {
        sessionId: session.id,
        error: describeError(error),
      });
    }
  }

  /**
   * Resume every capture this daemon owes, at startup.
   *
   * Deliberately skips an UNSUBMITTED job whose task is still waiting on its agent: a
   * `reserved` row for a live scout means the daemon died between reserving and recording a
   * submission, and publishing a partial for it would burn the archive id the scout is about
   * to submit against. Once a submission is durable, startup must resume it even while the
   * scout is live; otherwise a crash after `recordSubmission` strands its accepted report.
   *
   * A plan job never carries a submission, so it is held back by the same rule while its task
   * is live - which is the right answer for a different reason. A bundle is immutable, and a
   * plan is only reserved once its work is over, so a plan job found beside a running task
   * means a restart raced the reconciliation that ends it. Capturing then would freeze a draft
   * as the archive of a plan still being written.
   */
  async recoverJobs(): Promise<void> {
    if (!this.tasks) return;
    for (const job of this.captureStore.unfinished()) {
      if (!this.acceptingJobs) return;
      if (job.sourceUnavailable) continue;
      if (job.submission === null && job.taskId && this.tasks.awaitsAgent(job.taskId)) continue;
      const outcome = await this.captureUnlessDeleted(job.operationKey);
      if (outcome && !outcome.ok && !this.captureStore.get(job.operationKey)?.sourceUnavailable) {
        this.log("could not resume a capture job", {
          taskId: job.taskId,
          operationKey: job.operationKey,
          problems: outcome.problems,
        });
      }
    }
  }

  /** The capture job for one task, for tests and diagnostics. Never a durable read path. */
  captureJobsForTask(taskId: string): ArchiveCaptureJob[] {
    return this.captureStore.forTask(taskId);
  }

  /** An Inbox retry uses the original frozen file digests, just like startup recovery. */
  async retryCheckoutCapture(operationKey: string, taskId: string, path: string): Promise<boolean> {
    const job = this.captureStore.get(operationKey);
    if (!job || !retryableCheckoutCapture(job, taskId, path)) return false;
    return (await this.captureUnlessDeleted(operationKey))?.ok === true;
  }

  /** Only the selected checkout action can settle its own failed capture before cleanup. */
  hasUnfinishedCapture(path: string, retryTaskId?: string): boolean {
    const checkout = canonicalWorktreePath(path);
    return this.captureStore.unfinished().some(job =>
      !(retryTaskId && retryableCheckoutCapture(job, retryTaskId, path)) &&
      captureSourceRepos(job).some(repo => repo.root && canonicalWorktreePath(repo.root) === checkout));
  }

  /**
   * One reserved job per plan directory this task's own diff touched.
   *
   * The discovery is what keeps the central promise of plan capture: an unrelated plan
   * directory sitting in the same checkout is never reserved, because it is not in the diff.
   * A checkout that cannot answer what it changed contributes NOTHING rather than a guess -
   * capturing every `docs/plans/*` there would archive somebody else's work, and unlike a
   * scout's untracked report a plan's own files are committed and reach the pull request
   * regardless. That trade is recorded here as a log line rather than made silently.
   */
  private async reservePlanJobs(subject: ArchiveSubject): Promise<ArchiveCaptureJob[]> {
    const roots = await resolveRoots(subject.repos);
    const discovery = await discoverPlanCaptureScopes(roots);
    const managed = managedPlanCaptureScopes(subject.taskId, subject.episodeId);
    discovery.scopes = [...managed, ...discovery.scopes.filter((scope) => !managed.some((m) => m.slot === scope.slot && m.directory === scope.directory))];
    for (const entry of discovery.unreadable) {
      this.log("a plan task's checkout could not report what it changed, so nothing was captured from it", {
        taskId: subject.taskId,
        slot: entry.slot,
        reason: entry.reason,
      });
    }
    return discovery.scopes.map((scope) =>
      this.captureStore.reserve({
        kind: "plan",
        taskId: subject.taskId,
        sessionId: subject.sessionId,
        episodeId: subject.episodeId,
        producerId: this.producer.id,
        // The plan names itself; the task's title is the fallback. With one job per directory
        // the task title alone would give two bundles from one task the same name.
        title: scope.title ?? subject.title,
        question: subject.question,
        prompts: null,
        origin: subject.origin,
        repos: subject.repos,
        scope: { slot: scope.slot, directory: scope.directory, ...(scope.managed ? { managed: scope.managed } : {}) },
      }),
    );
  }

  private jobsForSubject(subject: ArchiveSubject): ArchiveCaptureJob[] {
    return (subject.taskId ? this.captureStore.forTask(subject.taskId!) : this.captureStore.forSession(subject.sessionId!))
      .filter((job) => job.taskId === subject.taskId && (
        job.episodeId === subject.episodeId || (
          job.episodeId === null && subject.episodeId !== null &&
          subject.episodeStartedAt != null && job.createdAt >= subject.episodeStartedAt &&
          job.sessionId === subject.sessionId
        )
      ));
  }

  private async reserveReport(subject: ArchiveSubject, submission: ScoutSubmissionInput): Promise<ArchiveCaptureJob> {
    const directory = scoutReportDirectory(submission.reportPath);
    const primary = subject.repos.find((repo) => repo.primary);
    if (!directory || !primary) throw new ArchiveError(`the report must be at ${SCOUT_REPORT_PATH_SHAPE} in this session's checkout`);
    const scope: ArchiveCaptureScope = { slot: primary.slot, directory };
    const operationKey = scoutOperationKey(subject, scope);
    const existing = this.captureStore.get(operationKey);
    if (existing) return existing;
    const jobs = this.jobsForSubject(subject);
    const early = jobs.find((job) => job.kind === "scout" && job.episodeId === null &&
      job.scope?.slot === scope.slot && job.scope.directory === scope.directory);
    if (early) return early;
    const deleted = jobs.find((job) => job.kind === "scout" && job.status === "deleted"
      && job.scope?.slot === scope.slot && job.scope.directory === scope.directory);
    if (deleted) return deleted;
    const legacy = jobs.find((job) => job.kind === "scout" && job.scope === null);
    if (legacy) {
      // An unpublished reservation without a recorded path cannot identify this report.
      // Reuse legacy identity only when its submission or verified bundle matches.
      if (legacy.submission?.reportPath === submission.reportPath) return legacy;
      if (!legacy.submission && legacy.status === "published") {
        const root = await realpath(this.libraryPath).catch(() => null);
        const bundle = root ? await verifyArchiveBundle(root, legacy) : null;
        if (bundle?.kind === "verified" && bundle.bundle.manifest.artifacts.some((artifact) =>
          artifact.role === "primary_report" && artifact.repoSlot === primary.slot && artifact.originalPath === submission.reportPath)) return legacy;
      }
    }
    const prompts = subject.prompts ?? this.tasks?.scoutPromptTrailFor(subject) ?? null;
    const suffix = ` / ${scoutReportSlug(submission.reportPath)}`;
    const fallbackTitle = subject.title.slice(0, ARCHIVE_TEXT_LIMITS.title - suffix.length) + suffix;
    return this.captureStore.reserve({
      ...subject, kind: "scout", scope, operationKey, producerId: this.producer.id,
      title: submission.title ?? fallbackTitle,
      prompts,
    });
  }

  /** Prompt journals outlive the first report, but not a durably removed session. */
  sessionRemoved(sessionId: string): void {
    for (const context of allScoutPromptContexts().filter((entry) => entry.sessionId === sessionId)) {
      const claimed = this.submissionClaims.get(this.submissionKey(context))?.settled;
      void Promise.resolve(claimed).then(() => clearScoutPromptContext(context.taskId, context.episodeId));
    }
  }

  /** A restart can miss session_remove; prune only episodes whose trail is already frozen. */
  reconcilePromptContexts(liveSessionIds: ReadonlySet<string>): void {
    for (const context of allScoutPromptContexts()) {
      if (context.sessionId && liveSessionIds.has(context.sessionId)) continue;
      const frozen = this.captureStore.forTask(context.taskId).some((job) => job.episodeId === context.episodeId);
      if (frozen) {
        const claimed = this.submissionClaims.get(this.submissionKey(context))?.settled;
        void Promise.resolve(claimed).then(() => clearScoutPromptContext(context.taskId, context.episodeId));
      }
    }
  }

  private reserve(subject: ArchiveSubject): ArchiveCaptureJob {
    const existing = this.captureStore.get(
      archiveOperationKey(subject.taskId!, subject.episodeId),
    );
    // Prompt collection can walk a long transcript. A reservation is immutable, so an
    // existing row already holds the only trail this operation may publish and must never
    // trigger a fresh read whose result would be discarded by the store's CAS.
    const prompts = existing
      ? existing.prompts
      : (subject.prompts ?? this.tasks?.scoutPromptTrailFor(subject) ?? null);
    const job = this.captureStore.reserve({
      // Conservative scout recovery reserves a legacy singleton before a report is known.
      // Explicit submissions use reserveReport and their directory-scoped operation key.
      kind: "scout",
      taskId: subject.taskId,
      sessionId: subject.sessionId,
      episodeId: subject.episodeId,
      producerId: this.producer.id,
      title: subject.title,
      question: subject.question,
      prompts,
      origin: subject.origin,
      repos: subject.repos,
    });
    return job;
  }

  private submissionKey(subject: Pick<ArchiveSubject, "taskId" | "sessionId" | "episodeId">): string {
    return JSON.stringify([subject.taskId ?? `session:${subject.sessionId}`, subject.episodeId]);
  }

  private submissionOwnerKey(subject: Pick<ArchiveSubject, "taskId" | "sessionId">): string {
    return JSON.stringify(subject.taskId ? ["task", subject.taskId] : ["session", subject.sessionId]);
  }

  private async withSubmissionAdmissionClosed<T>(key: string, operation: () => Promise<T>): Promise<T> {
    this.closingOwners.set(key, (this.closingOwners.get(key) ?? 0) + 1);
    try { return await operation(); }
    finally {
      // Completion, capture settlement and checkout cleanup may nest or overlap. Only the
      // last boundary to finish can reopen admission for their shared owner.
      const remaining = this.closingOwners.get(key)! - 1;
      if (remaining) this.closingOwners.set(key, remaining);
      else this.closingOwners.delete(key);
    }
  }

  /**
   * Claim one attributed submission until its durable record and capture have settled.
   *
   * The exit listener stays synchronous through reservation, but defers publication through
   * this promise. A request that already proved which live scout it belongs to therefore gets
   * to record its submitted report before recovery can burn the episode's immutable archive.
   */
  private claimSubmission(subject: ArchiveSubject): () => void {
    const key = this.submissionKey(subject);
    let claim = this.submissionClaims.get(key);
    if (!claim) {
      let resolve!: () => void;
      const settled = new Promise<void>((done) => {
        resolve = done;
      });
      claim = { pending: 0, settled, resolve };
      this.submissionClaims.set(key, claim);
    }
    claim.pending += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      claim!.pending -= 1;
      if (claim!.pending > 0) return;
      if (this.submissionClaims.get(key) === claim) this.submissionClaims.delete(key);
      claim!.resolve();
    };
  }

  private runCapture(operationKey: string): Promise<ArchiveCaptureOutcome> {
    const previous = this.captureRuns.get(operationKey) ?? Promise.resolve(null);
    const run: Promise<ArchiveCaptureOutcome> = previous
      .catch(() => null)
      .then(() => {
        const job = this.captureStore.get(operationKey);
        if (!job) return this.captureOnce(operationKey);
        // Deletion and publication share one identity lock. Re-read the ledger inside it,
        // so neither a queued retry nor a capture already in flight can undo deletion.
        return this.withMutation(archiveKey(job.producerId, job.archiveId), () => this.captureOnce(operationKey));
      });
    const tracked = run.finally(() => {
      if (this.captureRuns.get(operationKey) === tracked) this.captureRuns.delete(operationKey);
    });
    this.captureRuns.set(operationKey, tracked);
    return tracked;
  }

  /** Deletion cancels capture obligations, including work queued before the deletion. */
  private async captureUnlessDeleted(operationKey: string): Promise<ArchiveCaptureOutcome | null> {
    const outcome = await this.runCapture(operationKey);
    return this.captureStore.get(operationKey)?.status === "deleted" ? null : outcome;
  }

  /** A crash may have left the immutable bundle in place before the ledger
   * advanced. Only offer review for an empty destination or the exact copy. */
  async canRecoverSubmission(job: ArchiveCaptureJob, copy: NonNullable<CleanupPreviewRequest["copy"]>) {
    try {
      const destination = archiveDir(this.libraryPath, job.producerId, job.archiveId);
      const present = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!present) return matchingSubmission(job, copy);
      const existing = await verifyArchiveBundle(await realpath(this.libraryPath), job);
      return existing.kind === "verified" && matchingSubmission(job, copy, existing.bundle.manifest);
    } catch {
      return false;
    }
  }

  /** Same per-archive exclusion as ordinary capture and deletion. A replay is
   * accepted only when the verified final manifest describes these exact bytes. */
  async recoverSubmission(job: ArchiveCaptureJob, copy: NonNullable<CleanupPreviewRequest["copy"]>,
    current: () => boolean): Promise<boolean> {
    const { producerId, archiveId, operationKey } = job;
    const valid = () => {
      const live = this.captureStore.get(operationKey);
      return !!live && submissionDetails(live)?.fingerprint === copy.fingerprint && current();
    };
    return this.withMutation(archiveKey(producerId, archiveId), async () => {
      if (!valid()) return false;
      const result = await stageSubmission(job, copy, async (staged, digests) => {
        const matches = (manifest: ArchiveManifest) => matchesRecoveredBundle(job, digests, manifest);
        const outcome = await captureArchive(staged, {
          libraryRoot: this.libraryPath, producerLabel: this.producer.label, rename: this.renameDir,
          beforePublish: manifest => matches(manifest) && valid(),
        });
        if (!outcome.ok) return false;
        const final = await verifyArchiveBundle(await realpath(this.libraryPath), { producerId, archiveId });
        if (final.kind !== "verified" || !matches(final.bundle.manifest) || !valid()) return false;
        const published = this.captureStore.markPublished(operationKey, outcome.relativePath, "complete", job);
        if (published?.status !== "published" || published.sourceUnavailable) return false;
        this.notifyPublished(producerId, archiveId);
        return true;
      });
      return result === true;
    });
  }

  private async captureOnce(operationKey: string): Promise<ArchiveCaptureOutcome> {
    const job = this.captureStore.get(operationKey);
    if (!job) return { ok: false, problems: ["that capture job is no longer on this machine"] };
    if (job.status === "deleted") return { ok: false, conflict: true, problems: [
      "this report was deleted; submit a replacement under a new slug",
    ] };
    if (!job.sourceUnavailable && job.status === "failed" && job.submission && this.missingSource &&
        await this.missingSource(job)) this.captureStore.holdUnavailable(job);
    if (this.captureStore.get(operationKey)?.sourceUnavailable) {
      return { ok: false, problems: ["Source unavailable. Review archive recovery in Worktrees."] };
    }
    this.captureStore.noteAttempt(operationKey);
    let outcome: ArchiveCaptureOutcome;
    try {
      outcome = await captureArchive(job, {
        libraryRoot: this.libraryPath,
        producerLabel: this.producer.label,
        rename: this.renameDir,
        beforePublish: manifest => {
          if (job.submission?.files) this.captureStore.rememberDigests(job, artifactDigests(manifest));
          const current = this.captureStore.get(operationKey);
          return current?.submissionRevision === job.submissionRevision && !current.sourceUnavailable;
        },
      });
    } catch (error) {
      outcome = { ok: false, problems: [describeError(error)] };
    }
    if (!outcome.ok) {
      // A correction accepted during staging owns its own attempt and failure state.
      if (this.captureStore.get(operationKey)?.submissionRevision === job.submissionRevision) {
        this.captureStore.markFailed(operationKey, outcome.problems.join("; "));
      }
      return outcome;
    }
    if (this.captureStore.markPublished(operationKey, outcome.relativePath, outcome.captureStatus)?.status !== "published") {
      return { ok: false, problems: ["Capture ownership changed during publication"] };
    }
    // Optimistic, and fire-and-forget on purpose: the bundle is already durable and verified,
    // so readiness does not wait on a row. A pass that fails here is retried by the recurring
    // cadence, which is the difference between "the index is behind" and "the evidence is gone".
    this.notifyPublished(outcome.identity.producerId, outcome.identity.archiveId);
    return outcome;
  }

  private result(outcome: ArchiveCaptureOutcome): ArchiveCaptureResult {
    if (!outcome.ok) {
      return { ok: false, problems: outcome.problems, conflict: outcome.conflict ?? false };
    }
    return {
      ok: true,
      archive: {
        key: archiveKey(outcome.identity.producerId, outcome.identity.archiveId),
        relativePath: outcome.relativePath,
        captureStatus: outcome.captureStatus,
        artifactCount: outcome.artifactCount,
      },
      replayed: outcome.replayed,
    };
  }

  // -------------------------------------------------------------------------
  // Publish as scout: an agent report's document, on the operator's press only
  // -------------------------------------------------------------------------

  /**
   * Whether `key` still names a bundle directory in this manager's library: one `stat`, no
   * manifest read and no digesting. This is the one check a report's recorded key is held
   * against, at startup, on a Publish press, after a DELETE and for a pass's pruned keys. A key
   * is cleared only when its bundle is absent; a bundle that is present but no longer verifies
   * keeps its key and shows as unreadable on the Scouts page, where it can be deleted.
   *
   * Answers false only for an absence (`ENOENT`/`ENOTDIR`, from the library root or the bundle).
   * Any other error - permission, descriptor exhaustion, I/O - is thrown, so a library that
   * cannot be read right now is never taken for one whose bundles are gone. A root that is
   * missing, or an empty mount point, is indistinguishable from a deleted library and counts as
   * absent; a later press restores the key through `publishReportPage`'s replay.
   */
  async archivePresent(key: string): Promise<boolean> {
    const identity = parseArchiveKey(key);
    if (!identity) return false;
    const root = await realpath(this.libraryPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (!root) return false;
    return (await statRealDirectory(archiveDir(root, identity.producerId, identity.archiveId))) !== null;
  }

  /**
   * Publish one report page as a `scout` archive. The only caller is the operator's Publish as
   * scout route; nothing in the capture ledger, recovery, exit or cleanup paths reaches it, so a
   * report is never archived unless the operator asked.
   *
   * The bundle is an ordinary version 1 scout bundle with one file, `report/report.html`: no
   * prompt trail, no `artifacts/` half and no checkout read. The page must pass the same static
   * checker every bundle passes; a refused page answers with every problem named and writes
   * nothing. Identity comes from `reportArchiveId`, so a repeated publish re-verifies and returns
   * the archive already there rather than writing a second one, and an archive at that key holding
   * a different page is a conflict, never overwritten.
   */
  async publishReportPage(input: ReportPagePublication): Promise<ReportPagePublicationResult> {
    if (!this.acceptingJobs) {
      return { ok: false, status: 503, problems: ["Mission Control is shutting down; try again after it restarts"] };
    }
    let html: string;
    try {
      html = new TextDecoder("utf-8", { fatal: true }).decode(input.page);
    } catch {
      return { ok: false, status: 422, problems: ["the document is not UTF-8 text"] };
    }
    // The page sits at `report/report.html` with the files stored beside the report's document. A
    // relative link to any other file is unlinked and named as missing rather than refusing the
    // page: the file was never stored, so no later press could publish it either.
    const primaryName = ARCHIVE_PRIMARY_REPORT_PATH.slice(ARCHIVE_REPORT_DIR.length + 1);
    // Case-folded throughout: on a case-insensitive volume `Report.html` is the page's own path,
    // and companions whose paths collide there (the same path in another case, or a file where
    // another needs a directory) cannot all be written. `caseDistinctPaths` keeps one of each.
    const eligible = input.companions.filter((companion) => {
      const key = companion.path.toLowerCase();
      return key !== primaryName && !key.startsWith(`${primaryName}/`)
        && validateArchivePath(`${ARCHIVE_REPORT_DIR}/${companion.path}`) !== null;
    });
    const distinct = caseDistinctPaths(eligible.map((companion) => companion.path));
    const seen = new Set<string>();
    const companions = eligible.filter((companion) => {
      if (!distinct.has(companion.path) || seen.has(companion.path)) return false;
      seen.add(companion.path);
      return true;
    });
    // The page links to itself by its stored document's name. That name is the page's archive
    // name when it folds to `report.html` (`Report.html` names the page on a case-insensitive
    // volume): `report.html` is then a target, and a link spelled as the document's own name is
    // rewritten to `report.html`, so it resolves in the archive instead of being unlinked.
    const documentIsPage = input.documentName.toLowerCase() === primaryName;
    const targets = new Set([
      ...(documentIsPage ? [primaryName] : []),
      ...companions.map((companion) => companion.path),
    ]);
    const aliases = documentIsPage && input.documentName !== primaryName
      ? new Map([[input.documentName, primaryName]])
      : undefined;
    const unlinked = unlinkMissingCompanions(html, targets, aliases);
    const checked = validateStaticReportHtml(unlinked.html, targets);
    if (!checked.ok) return { ok: false, status: 422, problems: checked.problems.map((problem) => problem.message) };
    const page = unlinked.html !== html ? Buffer.from(unlinked.html, "utf8") : input.page;
    const missing = reportMissingCompanions(unlinked.unlinked);

    const identity: ArchiveIdentity = {
      producerId: this.producer.id,
      archiveId: reportArchiveId(this.producer.id, input.reportId, input.reportCreatedAt),
    };
    const key = archiveKey(identity.producerId, identity.archiveId);
    const sha256 = formatArchiveDigest(createHash("sha256").update(page).digest("hex"));
    if (!sha256) return { ok: false, status: 500, problems: ["the page could not be digested"] };

    return this.withMutation(key, async () => {
      // Only a library that is not there counts as holding no bundle (ENOENT/ENOTDIR), as in
      // `archivePresent`. A library that cannot be read right now (permissions, descriptor
      // exhaustion, I/O) is reported, never taken for an empty one: a press then would stage over a
      // bundle it could not see instead of replaying it.
      let existing: Awaited<ReturnType<typeof verifyArchiveBundle>> | null;
      try {
        const root = await realpath(this.libraryPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
          throw error;
        });
        existing = root ? await verifyArchiveBundle(root, identity) : null;
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        return { ok: false as const, status: 500 as const, problems: [`could not read the archive library: ${why}`] };
      }
      if (existing?.kind === "verified") {
        const manifest = existing.bundle.manifest;
        const primary = manifest.artifacts.find((artifact) => artifact.role === "primary_report");
        if (primary?.sha256 === sha256) return { ok: true as const, key, replayed: true };
        // The id is derived from this producer, the report id and its posting time, so a verified
        // report bundle from the same session is this report's own archive even when the page
        // built now differs: a Markdown page is re-rendered on every press, and a renderer or
        // style change since the first publish must not turn the report's own archive into a
        // conflict. It is returned as it is, never rewritten.
        if (manifest.origin.source === "report" && manifest.origin.session?.id === input.session.id) {
          return { ok: true as const, key, replayed: true };
        }
        return { ok: false as const, status: 409 as const, problems: [
          `an archive already exists at ${key} that this report did not publish; delete it from the Scouts page, then publish again`,
        ] };
      }
      // A bundle is at this key but does not verify (edited or damaged on disk). It is never
      // renamed over or rewritten: say so, and leave it for the operator to delete.
      if (existing && existing.kind !== "absent") {
        return { ok: false as const, status: 409 as const, problems: [
          `an archive already exists at ${key} but does not verify (${existing.reason}); delete it from the Scouts page, then publish again`,
        ] };
      }
      const outcome = await publishBundle(identity, { libraryRoot: this.libraryPath, rename: this.renameDir }, async (stageDir) => {
        const target = join(stageDir, ...ARCHIVE_PRIMARY_REPORT_PATH.split("/"));
        await mkdir(join(target, ".."), { recursive: true, mode: 0o700 });
        await writeFile(target, page, { mode: 0o600, flag: "wx" });
        const artifacts: ArchiveManifestArtifact[] = [{
          id: ARCHIVE_PRIMARY_ARTIFACT_ID,
          role: "primary_report",
          repoSlot: null,
          originalPath: null,
          archivePath: ARCHIVE_PRIMARY_REPORT_PATH,
          mediaType: null,
          bytes: page.byteLength,
          sha256,
        }];
        for (const [index, companion] of companions.entries()) {
          const archivePath = `${ARCHIVE_REPORT_DIR}/${companion.path}`;
          const companionTarget = join(stageDir, ...archivePath.split("/"));
          await mkdir(join(companionTarget, ".."), { recursive: true, mode: 0o700 });
          await writeFile(companionTarget, companion.bytes, { mode: 0o600, flag: "wx" });
          artifacts.push({
            id: archiveArtifactId(index + 1),
            role: "report_companion",
            repoSlot: null,
            originalPath: null,
            archivePath,
            mediaType: null,
            bytes: companion.bytes.byteLength,
            sha256: formatArchiveDigest(createHash("sha256").update(companion.bytes).digest("hex"))!,
          });
        }
        // Both times are the report's own posting time, never the clock, so publishing the same
        // page under the same key always writes a byte-identical manifest. A republish after the
        // bundle was removed by hand, before a reconciliation pass pruned its index row, then
        // matches the digest the index kept, instead of reading as a rewrite of an immutable key.
        const at = new Date(input.reportCreatedAt).toISOString();
        const manifest: ArchiveManifest = {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          kind: "scout",
          producer: { id: identity.producerId, label: this.producer.label },
          archive: {
            id: identity.archiveId,
            createdAt: at,
            completedAt: at,
            captureStatus: missing.length > 0 ? "partial" : "complete",
            title: input.title.slice(0, ARCHIVE_TEXT_LIMITS.title),
            question: null,
            prompts: null,
            summary: null,
            tags: [],
          },
          origin: {
            session: {
              id: input.session.id,
              name: input.session.name.slice(0, ARCHIVE_TEXT_LIMITS.label),
              taskId: input.session.taskId,
              episodeId: null,
            },
            agent: null,
            model: null,
            source: "report",
            repositories: input.repositoryLabel
              ? [{ slot: "repo-01", label: input.repositoryLabel.slice(0, ARCHIVE_TEXT_LIMITS.label), head: null }]
              : [],
          },
          primaryArtifactId: ARCHIVE_PRIMARY_ARTIFACT_ID,
          artifacts,
          missing,
          contentDigest: archiveContentDigest(artifacts),
        };
        return { ok: true, manifest };
      });
      // The checker already passed the page above, so a failure here is the library's own:
      // staging, writing, renaming or the post-write verification. A 500, never the 422 a
      // checker refusal gets, so the operator does not go looking for a fault in the document.
      if (!outcome.ok) {
        return { ok: false as const, status: outcome.conflict ? 409 as const : 500 as const, problems: outcome.problems };
      }
      this.notifyPublished(outcome.identity.producerId, outcome.identity.archiveId);
      return { ok: true as const, key, replayed: false };
    });
  }

  /** One bounded page of archives, with a snippet per row when the query searched. */
  list(query: ArchiveSearchQuery): ArchivePage {
    // Decoded HERE so an unusable cursor is refused rather than silently read as "start from
    // the beginning". Paging through the wrong window without noticing is worse than an
    // error the caller can see, and the store below takes a decoded cursor so there is no
    // string left for a second layer to reinterpret.
    const cursor = query.cursor === null ? null : decodeArchiveCursor(query.cursor);
    if (query.cursor !== null && cursor === null) {
      throw new ArchiveError("that page cursor is not usable", 400);
    }
    const { rows, nextCursor } = this.store.list({ ...query, producer: query.producer ?? (query.session ? this.producer.id : null), cursor });
    return {
      archives: rows.map((row) => this.summary(row, query.q)),
      nextCursor,
      libraryPath: this.libraryPath,
    };
  }

  /** Everything about one archive except artifact bodies. */
  detail(key: string): ArchiveDetail | null {
    const identity = parseArchiveKey(key);
    if (!identity) return null;
    const row = this.store.get(key);
    if (!row) return null;
    return {
      ...this.summary(row, null),
      formatVersion: row.formatVersion,
      contentDigest: row.contentDigest,
      // The row's OWN root, not the write root: a bundle published before archives declared
      // a kind is still in the library it was written to, and an operator following this
      // path has to arrive at the directory that actually holds the files.
      bundlePath: join(row.libraryRoot, identity.producerId, identity.archiveId),
      relativePath: row.relativePath,
      primaryArtifactId: row.primaryArtifactId,
      prompts: row.prompts,
      artifacts: this.store.artifacts(key),
      missing: row.missing,
    };
  }

  /**
   * Rename the archive as this machine displays it, without rewriting portable evidence.
   *
   * The sidecar is committed before the disposable index changes. A database loss between
   * those two steps therefore heals on the next reconciliation instead of losing the name.
   */
  async renameArchive(key: string, rawTitle: string): Promise<{ ok: true; title: string }> {
    const identity = parseArchiveKey(key);
    if (!identity) throw new ArchiveError("no such archive", 404);
    return this.withMutation(key, async () => {
      // Recheck both projections after waiting. A managed delete ahead of this rename removes
      // the row, while an external filesystem removal can leave that disposable row behind
      // until reconciliation. Neither case may create metadata that a later same-key bundle
      // would inherit.
      if (!this.store.get(key)) throw new ArchiveError("no such archive", 404);
      await this.resolveBundleDir(identity.producerId, identity.archiveId);
      let title: string;
      try {
        title = await this.titleStore.set(key, rawTitle);
      } catch (error) {
        throw new ArchiveError(
          `could not save the archive name: ${error instanceof Error ? error.message : String(error)}`,
          500,
        );
      }
      if (this.store.renameTitle(key, title) === null) {
        // Reconciliation is independent of route mutations and may have pruned a bundle
        // while the durable sidecar write was in flight. Compensate before returning 404 so
        // a future bundle that reuses this key cannot inherit the abandoned local name.
        try {
          await this.titleStore.remove(key);
        } catch (error) {
          throw new ArchiveError(
            `the archive disappeared while its display name was being saved, and the new display name could not be removed: ${error instanceof Error ? error.message : String(error)}`,
            500,
          );
        }
        throw new ArchiveError("no such archive", 404);
      }
      this.onChanged();
      return { ok: true, title };
    });
  }

  /**
   * Resolve one artifact to a file on disk.
   *
   * Four separate facts have to line up, and each is checked here rather than assumed: the
   * key decodes to generated identity components, the index knows the artifact, the bundle
   * directory still resolves inside the library, and the stored archive path still lands on
   * a regular file inside that bundle. The stored path is an input to the last check, never
   * an authority for it - a row written before a symlink was swapped in is exactly the case
   * `resolveArchiveFile` re-resolves for.
   */
  async artifactFile(key: string, artifactId: string): Promise<ArchiveArtifactFile> {
    const identity = parseArchiveKey(key);
    if (!identity) throw new ArchiveError("no such archive", 404);
    const view = this.store.artifact(key, artifactId);
    if (!view) throw new ArchiveError("no such artifact", 404);
    const bundle = await this.resolveBundleDir(identity.producerId, identity.archiveId);
    const path = await resolveArchiveFile(bundle.dir, view.archivePath);
    const info = await stat(path).catch(() => null);
    if (!info) throw new ArchiveError("archived file is unavailable", 404);
    return { view, path, bytes: info.size, fileName: downloadName(view.archivePath) };
  }

  /**
   * Open one artifact for reading, returning the HANDLE rather than a path.
   *
   * The difference matters. Resolving a path and then reopening it by name reintroduces
   * exactly the window the containment check closed: swap the verified file for a symlink in
   * between and the daemon serves whatever it points at, under the archive's own content
   * type - and the size taken from the earlier `stat` no longer describes the bytes, so the
   * response is truncated or over-long as well. So the caller streams from this handle, the
   * length comes from `fstat` on the same open file, and `O_NOFOLLOW` refuses outright if
   * the final component became a link after the check.
   */
  async artifactBody(key: string, artifactId: string): Promise<ArchiveArtifactBody> {
    const file = await this.artifactFile(key, artifactId);
    const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
      throw new ArchiveError("archived file is unavailable", 404);
    });
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new ArchiveError("archived file is unavailable", 404);
      return { view: file.view, handle, bytes: info.size, fileName: file.fileName };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  /** Hand a verified artifact to a registered "Open in" target. */
  async openArtifact(key: string, artifactId: string, target: OpenTargetId): Promise<OpenFileOutcome> {
    const file = await this.artifactFile(key, artifactId);
    return this.handToTarget(target, file.path);
  }

  /**
   * Delete exactly one local bundle and its derived rows.
   *
   * Ordered so the durable half happens first and the recoverable half can be retried: the
   * bundle is atomically renamed under `.trash`, THEN its local display name and index rows
   * go, then the trash entry is removed. A display-name failure is reported and leaves the
   * row as a retry marker; the sidecar itself authorizes cleanup if reconciliation prunes
   * that row first. A crash after the rename leaves an archive that is gone from the library
   * and whose rows the next complete pass prunes; a crash before it leaves the archive intact.
   * There is no window in which the index says an archive exists and its bundle is half
   * deleted.
   *
   * `confirmKey` must equal the route's key exactly, and the path is GENERATED from the
   * decoded key rather than read from the row - so a bundle whose manifest cannot be parsed
   * is still deletable, and a manifest cannot nominate what gets removed.
   */
  async delete(key: string, confirmKey: string): Promise<{ ok: true; deletedBundle: boolean }> {
    if (confirmKey !== key) {
      throw new ArchiveError("the confirmed archive key does not match this archive", 409);
    }
    const identity = parseArchiveKey(key);
    if (!identity) throw new ArchiveError("no such archive", 404);
    return this.withMutation(key, () => this.deleteLocked(key, identity));
  }

  /** The delete transaction after this key's earlier mutations have settled. */
  private async deleteLocked(
    key: string,
    identity: ArchiveIdentity,
  ): Promise<{ ok: true; deletedBundle: boolean }> {
    const indexed = this.store.get(key) !== null;
    // The sidecar is durable independently of the disposable index. If a prior deletion
    // moved the bundle but could not remove this name, the typed-key retry must still reach
    // cleanup after reconciliation or a restart has pruned the stale row.
    const hasLocalTitle = this.titleStore.get(key) !== null;
    // A prior attempt may already have completed the durable rename before display-name or
    // trash cleanup failed. Those exact-key graves are both work still owed and sufficient
    // authority for the operator's typed-key retry after the index and sidecar are gone.
    const graves = await this.trashEntriesFor(key);

    // The SAME resolution every read goes through, rather than a bare join - which is what
    // this used to do, and which made delete the one place a key became a filesystem
    // mutation without the containment check. A symlinked producer namespace pointing out of
    // the library turned an ordinary delete into a recursive removal of whatever it pointed
    // at. A 403 from here propagates: "this key resolves somewhere I will not touch" must
    // never be flattened into "there is nothing here", which would report success and drop
    // the rows.
    let bundle: { root: string; dir: string } | null;
    try {
      bundle = await this.resolveBundleDir(identity.producerId, identity.archiveId);
    } catch (error) {
      if (error instanceof ArchiveError && error.status === 404) bundle = null;
      else throw error;
    }
    if (!indexed && !bundle && !hasLocalTitle && graves.length === 0) {
      throw new ArchiveError("no such archive", 404);
    }

    // Persist intent before moving any bytes. A crash or later deletion error must not
    // turn the missing bundle into an instruction to recapture the operator's report.
    // The existing typed-key retry still removes any bundle or sidecar left behind.
    // A recovered legacy job may have no submission locator. Keep its verified directory
    // in the tombstone before losing the bundle, so a same-directory retry keeps that identity.
    const job = this.captureStore.forArchive(identity);
    let recoveredScope: ArchiveCaptureScope | null = null;
    if (job?.kind === "scout" && !job.scope && !job.submission && bundle) {
      const verified = await verifyArchiveBundle(bundle.root, identity).catch(() => null);
      const primary = verified?.kind === "verified"
        ? verified.bundle.manifest.artifacts.find((artifact) => artifact.role === "primary_report") : null;
      const directory = primary?.originalPath ? scoutReportDirectory(primary.originalPath) : null;
      if (directory && primary?.repoSlot) recoveredScope = { slot: primary.repoSlot, directory };
    }
    this.captureStore.markDeleted(identity, recoveredScope);

    let deletedBundle = false;
    if (bundle) {
      // Trashed inside the root that holds it, so the durable step stays a rename within one
      // directory tree rather than a move that could cross a filesystem.
      const trash = trashRoot(bundle.root);
      await mkdir(trash, { recursive: true, mode: 0o700 });
      const grave = join(trash, `${archiveKey(identity.producerId, identity.archiveId)}.${randomUUID()}`);
      try {
        await this.renameDir(bundle.dir, grave);
        deletedBundle = true;
        graves.push(grave);
      } catch (error) {
        throw new ArchiveError(
          `could not remove the archive directory: ${error instanceof Error ? error.message : String(error)}`,
          500,
        );
      }
    }

    try {
      await this.titleStore.remove(key);
    } catch (error) {
      this.log("could not remove an archive display name after deletion", {
        archiveKey: key,
        error: error instanceof Error ? error.message : String(error),
      });
      // Keep the index row as an in-process retry marker. If reconciliation removes it, the
      // durable sidecar itself remains enough for a later typed-key cleanup-only retry.
      throw new ArchiveError(
        `the archive bundle was removed, but its display name could not be removed; retry deletion: ${error instanceof Error ? error.message : String(error)}`,
        500,
      );
    }
    this.store.remove(key);
    this.reconciler.forget(key);

    for (const grave of graves) {
      try {
        await removeTree(grave);
      } catch (error) {
        // The bundle is already outside discovery and the index/name cleanup is complete.
        // Its exact-key grave therefore authorizes another cleanup-only retry.
        throw new ArchiveError(
          `the archive was removed, but its trashed bundle could not be removed; retry deletion: ${error instanceof Error ? error.message : String(error)}`,
          500,
        );
      }
    }
    // Tidy an emptied producer namespace. `rmdir` refuses a non-empty directory, so this can
    // never take a sibling archive with it.
    if (bundle) await rmdir(join(bundle.root, identity.producerId)).catch(() => {});
    return { ok: true, deletedBundle };
  }

  /** Discover only interrupted deletion graves that were generated for this exact key. */
  private async trashEntriesFor(key: string): Promise<string[]> {
    const prefix = `${key}.`;
    const graves: string[] = [];
    for (const root of this.library.roots) {
      const trash = trashRoot(root);
      let info;
      try {
        info = await lstat(trash);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw new ArchiveError(
          `could not inspect interrupted archive deletions: ${error instanceof Error ? error.message : String(error)}`,
          500,
        );
      }
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new ArchiveError("could not inspect interrupted archive deletions: archive trash is not a directory", 500);
      }

      let entries;
      try {
        entries = await readdir(trash, { withFileTypes: true });
      } catch (error) {
        throw new ArchiveError(
          `could not inspect interrupted archive deletions: ${error instanceof Error ? error.message : String(error)}`,
          500,
        );
      }
      for (const entry of entries) {
        if (!entry.name.startsWith(prefix) || !isArchiveId(entry.name.slice(prefix.length))) continue;
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          throw new ArchiveError("could not remove an interrupted archive deletion: its trash entry is not a directory", 500);
        }
        graves.push(join(trash, entry.name));
      }
    }
    return graves;
  }

  /**
   * Serialize durable mutations for one archive while leaving unrelated keys independent.
   *
   * Each stored tail resolves only when its owner releases it. A later operation captures
   * that tail before publishing its own, so it cannot pass the earlier operation between a
   * filesystem write and the matching index update. Tails never reject and the final owner
   * removes its entry, which keeps failures from poisoning later work or leaking keys.
   */
  private async withMutation<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.mutationTails.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.mutationTails.get(key) === tail) this.mutationTails.delete(key);
    }
  }

  /**
   * The one way an archive key becomes a directory on disk.
   *
   * The check is EQUALITY, not containment: the bundle's realpath must be exactly
   * `<realpath of the library>/<producer-id>/<archive-id>`. Containment alone would accept a
   * symlinked producer namespace pointing at another archive in the same library, so a
   * request naming key A could act on the bundle of key B - and outside the library entirely
   * if the link led there. Equality means every component of the path is a real directory
   * that the server itself generated, and there is nothing left for a link to redirect.
   *
   * Used by every read, every open, and the delete, so there is exactly one answer to "which
   * directory is this key" rather than a strict one for reads and a looser one for the
   * operation that removes files.
   */
  private async resolveBundleDir(
    producerId: string,
    archiveId: string,
  ): Promise<{ root: string; dir: string }> {
    let refused: ArchiveError | null = null;
    let reachedARoot = false;
    for (const candidate of this.library.roots) {
      let root: string;
      try {
        root = await realpath(candidate);
      } catch {
        // A root that does not exist is an empty one, not a failure: the legacy root is
        // absent on a machine that never ran an older build.
        continue;
      }
      reachedARoot = true;
      const dir = archiveDir(root, producerId, archiveId);
      if (!(await statRealDirectory(dir))) continue;
      const real = await realpath(dir).catch(() => null);
      if (!real || real !== dir || !isInside(root, real)) {
        // Remembered rather than thrown: a key that resolves badly under one root may be a
        // perfectly ordinary bundle under another, and "I will not touch this" must still
        // be the answer if no root holds a usable one.
        refused ??= new ArchiveError("this archive does not resolve to a bundle in the library", 403);
        continue;
      }
      return { root, dir: real };
    }
    if (refused) throw refused;
    if (!reachedARoot) throw new ArchiveError("the archive library is unavailable", 404);
    throw new ArchiveError("this archive is no longer in the library", 404);
  }

  private summary(row: ArchiveRow, query: string | null): ArchiveSummary {
    return {
      key: row.key,
      producerId: row.producerId,
      producerLabel: row.producerLabel,
      archiveId: row.archiveId,
      kind: row.kind,
      status: row.status,
      captureStatus: row.captureStatus,
      title: row.title,
      question: row.question,
      summary: row.summary,
      tags: row.tags,
      agent: row.agent,
      model: row.model,
      source: row.source,
      repositories: row.repositories,
      sourceSession: row.sourceSession,
      createdAt: row.createdAt,
      completedAt: row.completedAt,
      indexedAt: row.indexedAt,
      artifactCount: row.artifactCount,
      bytes: row.bytes,
      hasPrimaryReport: row.primaryArtifactId !== null,
      missingCount: row.missing.length,
      error: row.error,
      snippet: query ? this.store.snippet(row.key, query) : null,
    };
  }
}

/** Map a `ArchivePathError` onto the manager's own error type so routes see one shape. */
export function archiveErrorStatus(error: unknown): { message: string; status: 400 | 403 | 404 | 409 | 500 } {
  if (error instanceof ArchiveError) return { message: error.message, status: error.status };
  if (error instanceof ArchivePathError) {
    const status = error.status === 403 ? 403 : error.status === 404 ? 404 : 400;
    return { message: error.message, status };
  }
  // A file that vanished between the containment check and the open. Rare, and the honest
  // answer is the same one a missing artifact gets - not a 500, which would send somebody
  // looking for a daemon fault over a bundle an operator deleted a millisecond ago.
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return { message: "archived file is unavailable", status: 404 };
  }
  return { message: "could not read this archive", status: 500 };
}

/**
 * A safe download filename.
 *
 * Built from the archive path's last segment, which `validateArchivePath` has already
 * proved contains no separator, control character, or quote. Anything left that a header
 * cannot carry is replaced rather than escaped, because a `Content-Disposition` that a
 * browser parses differently from this code is a filename somebody else chose.
 */
function downloadName(archivePath: string): string {
  const base = archivePath.split("/").pop() ?? "artifact";
  const safe = base.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  return safe === "" ? "artifact" : safe;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
