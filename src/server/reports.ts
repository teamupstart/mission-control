import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join, posix, sep } from "node:path";
import { agentDisplayName, sessionDisplayNameInput, withCurrentReferenceNames } from "@shared/display-name.ts";
import { FOCUSED_INBOX_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  isReportVisibleInInbox as isSharedReportVisibleInInbox,
  projectReportReplyPairs,
  reportMatchesReplyIdentity,
  reportPairSnapshotToken,
  type ReportInboxVisibilityContext,
} from "@shared/inbox/index.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { guardedInboxAnnouncements, type InboxAnnouncements } from "./voice/inbox-port.ts";
import { PostReportBodySchema, type PostReportBody, type ReportReadWithReplyRequest } from "@shared/protocol.ts";
import {
  MISSION_CONTROL_REPORT_AUTHOR,
  MISSION_CONTROL_REPORT_SESSION_ID,
  REPORT_ANNOUNCE_GRACE_MS,
  REPORT_LIMITS,
  REPORT_REQUEST_LINK_SOURCES,
  followUpIntent,
  followUpTitle,
  replyRefusal,
  replyTarget,
  reportAuthorName,
  reportAuthorLabel,
  reportDocumentKind,
  reportId,
  reportReplyText,
  reportToRead,
  residentAuthorKey,
  sessionAuthorKey,
  type ReplyTarget,
  type ReportAnnouncement,
  type ReportAuthor,
  type ReportBrief,
  type ReportDocumentKind,
  type ReportItem,
  type ReportMute,
  type ReportReadBy,
  type ReportRequestLinkSource,
} from "@shared/reports.ts";
import type { ReplyHandledBy, VoiceReplyItem } from "@shared/voice-replies.ts";
import { reportBucket, sessionWorkspaceRoot } from "@shared/session.ts";
import type { PendingTurn, ServerEvent, Session } from "@shared/types.ts";
import { listAttentionDismissals } from "./attention-dismissals.ts";
import { STATE_DIR } from "./config.ts";
import { inTransaction, openDb } from "./db.ts";
import { FollowUps, type FollowUpOwner, type FollowUpStanding, type FollowUpTaskPort } from "./follow-ups.ts";
import { featureEnabled, onFeatureFlagsChanged } from "./feature-flags/index.ts";
import { getUiConfig } from "./ui-config.ts";
import { resolveCheckoutFile } from "./archives/checkout.ts";
import { CaseCollisionGuard } from "./archives/paths.ts";
import type { ReportPagePublication, ReportPagePublicationResult } from "./archives/manager.ts";
import type { Registry } from "./registry.ts";
import {
  buildReportPage,
  linkedCompanionPaths,
  readStoredReportCompanions,
  REPORT_COMPANIONS_DIR,
  reportDocumentDir,
  type ReportCompanion,
} from "./report-document.ts";
import { readFileWithinCap, resolveSessionFilePath, SessionFileError } from "./session-files.ts";
import { unref } from "./util/timers.ts";

/** Title of the retired static Markdown report automatic worktree cleanup used to post. */
export const LEGACY_WORKTREE_CLEANUP_NOTICE_TITLE = "Worktree cleanup needs you";

/**
 * Agent reports: what an agent posts with `post_report` for the operator to read.
 *
 * The one owner of the `reports` table. A report is deliberately not a review: it never enters
 * `reviews`, so it raises no `pendingReviews`, holds no completion, counts toward no question
 * limit, closes on no merge, and Foreman (which reads reviews and registered evidence) never sees
 * it. It is also deliberately not session-scoped state: a session leaving never removes or
 * clears a report, because a report outlives the session that posted it. Everything a report
 * needs to be drawn after its session is gone - the author's name, task, repository and resident
 * profile - is copied onto the row at post time.
 *
 * `markRead` is the one place a report becomes read. The one way back is a follow-up whose launch
 * failed with no session (`FollowUps.reconcile`), so its Retry is offered again. `announce` is the
 * one place a report is stamped `back` or `working`, and the stamp is why this manager watches
 * session events: a post always happens mid-turn, so whether the agent then stopped is only known
 * afterwards.
 */

/**
 * Who a session is, as a report records it: a resident by its profile, anything else by itself.
 * Shared with the Replies owner (`voice-replies.ts`), which copies a Reply's author the same way.
 */
export function sessionReportAuthor(
  registry: Pick<Registry, "listResidentRuns" | "listResidentProfiles">,
  session: Session,
): ReportAuthor {
  const runs = registry.listResidentRuns();
  const run = session.task ? runs.find((candidate) => candidate.taskId === session.task!.id) : undefined;
  const names = withCurrentReferenceNames(runs, registry.listResidentProfiles());
  const fallback = agentDisplayName(sessionDisplayNameInput(session, names)).name;
  const display = agentDisplayName(sessionDisplayNameInput(session, names, true));
  const spoken = display.name;
  const reference = display.source === "reference-name";
  return {
    ...(spoken !== fallback || reference ? { labels: { spoken, fallback } } : {}),
    ...(reference && { referenceNameActive: featureEnabled(VOICE_FLAG) }),
    key: run ? residentAuthorKey(run.profileId) : sessionAuthorKey(session.id),
    // A call sign or reference name names the author only while voice is on.
    name: featureEnabled(VOICE_FLAG) ? spoken : fallback,
    residentProfileId: run?.profileId ?? null,
  };
}

/** A refused post or operator action, with the HTTP status the route answers. */
export class ReportRefusal extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 | 413) {
    super(message);
  }
}

/** The checkout a report's document was read from: its real path and identity at that moment. */
interface CheckoutIdentity {
  real: string;
  dev: number;
  ino: number;
}

/** The checkout's real path and identity, null when it is gone; refuses a post it cannot examine. */
async function checkoutIdentity(root: string): Promise<CheckoutIdentity | null> {
  const absent = (error: NodeJS.ErrnoException): null => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw checkoutUnreadable(error);
  };
  const real = await realpath(root).catch(absent);
  if (!real) return null;
  const info = await stat(real).catch(absent);
  return info ? { real, dev: info.dev, ino: info.ino } : null;
}

function checkoutUnreadable(error: NodeJS.ErrnoException): ReportRefusal {
  return new ReportRefusal(
    `the checkout could not be read to collect the files the document links to (${error.code ?? error.message}); nothing was posted. Post again once it is readable.`,
    409,
  );
}

function checkoutChanged(): ReportRefusal {
  return new ReportRefusal(
    "the checkout was replaced while the report was being posted, so its linked files could not be matched to the document; nothing was posted. Post again.",
    409,
  );
}

/** Why a post was refused: a linked file exists in the checkout but could not be read. */
function unreadableCompanion(path: string, error: NodeJS.ErrnoException): ReportRefusal {
  return new ReportRefusal(
    `${path}, which the document links to, could not be read (${error.code ?? error.message}); nothing was posted. Post again once it is readable, or remove the link.`,
    409,
  );
}

/** What a reply hands the outbox: one operator message for one session. */
export type SubmitOperatorTurn = (sessionId: string, text: string) => { ok: boolean; error?: string; pendingTurn?: PendingTurn };

/** How a follow-up reaches the task manager. One port for reports and Replies (`follow-ups.ts`). */
export type { FollowUpTaskPort } from "./follow-ups.ts";

/** What a follow-up came to. A failed dispatch still names the task it created. */
export type FollowUpOutcome =
  | { ok: true; report: ReportItem; taskId: string }
  | { ok: false; status: 400 | 404 | 409 | 503; error: string; report: ReportItem | null; taskId: string | null };

/**
 * How Publish as scout reaches the archive, so this owner of the `reports` table never writes the
 * archive library itself. The routes build it over `ArchiveManager.publishReportPage`.
 */
export interface ReportPublisherPort {
  publish(input: ReportPagePublication): Promise<ReportPagePublicationResult>;
  /**
   * Whether the archive a report recorded is still in the library. Presence only: a bundle that
   * is there but no longer verifies keeps the report's key rather than being taken for gone.
   */
  exists(key: string): Promise<boolean>;
}

/** What Publish as scout came to. A refused page names every problem the checker found. */
export type PublishOutcome =
  | { ok: true; report: ReportItem; archiveKey: string; replayed: boolean }
  | { ok: false; status: 404 | 409 | 422 | 500 | 503; error: string; problems: string[]; report: ReportItem | null };

interface Row {
  seq: number;
  id: string;
  session_id: string;
  task_id: string | null;
  repository: string | null;
  author_key: string;
  author_name: string;
  author_spoken_name: string | null;
  author_is_reference_name: number;
  author_resident_profile_id: string | null;
  title: string;
  body: string;
  url: string | null;
  document_name: string | null;
  document_kind: string | null;
  root_id: string;
  version: number;
  superseded_by: string | null;
  created_at: number;
  root_created_at: number;
  opened_at: number | null;
  read_at: number | null;
  read_by: string | null;
  follow_up_task_id: string | null;
  announced_as: string | null;
  announced_at: number | null;
  published_archive_key: string | null;
  counted_in_digest_at: number | null;
  request_id: string | null;
  request_link_source: string | null;
  request_conversation_key: string | null;
  brief_json: string | null;
}

/** How many published reports the startup archive check reads per page. */
const PUBLISHED_REPORT_PAGE = 200;

const nullableNumber = (value: number | null): number | null => (value === null ? null : Number(value));

function validRequestLinkSource(value: string | null | undefined): ReportRequestLinkSource | null {
  return REPORT_REQUEST_LINK_SOURCES.find((candidate) => candidate === value) ?? null;
}

interface VerifiedRowLink {
  requestId: string;
  conversationKey: string | null;
}

/**
 * Single verified-link determination over a stored report row: requires `focused-inbox`, a
 * non-Mission-Control author, a stored `request_id`, and a valid `request_link_source`.
 * Shared by `fromRow` (projected `linkedRequestId`) and `post` (replacement inheritance).
 */
function verifiedLinkOf(row: Row): VerifiedRowLink | null {
  if (
    !featureEnabled(FOCUSED_INBOX_FLAG_ID)
    || row.author_key === MISSION_CONTROL_REPORT_AUTHOR.key
    || row.request_id === null
    || validRequestLinkSource(row.request_link_source) === null
  ) {
    return null;
  }
  return { requestId: row.request_id, conversationKey: row.request_conversation_key };
}

/** Internal sentinel used inside `inTransaction` to roll back and return a typed joint-read result. */
class PairReadAbort extends Error {
  constructor(readonly result: ReportPairReadResult) {
    super("pair read aborted");
  }
}

/** A brief as it is stored and shown: the agent's blanks are "none". */
export function storedBrief(input: PostReportBody["brief"]): ReportBrief | null {
  return input ? { outcome: input.outcome, needsYou: input.needsYou || null, watchOut: input.watchOut || null } : null;
}

/** The stored brief. An unreadable one reads as none, so its report or reply is shown as written. */
export function briefOf(row: Pick<Row, "brief_json">): ReportBrief | null {
  if (!row.brief_json) return null;
  try {
    const stored = JSON.parse(row.brief_json) as Partial<Record<keyof ReportBrief, unknown>> | null;
    const line = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
    const outcome = line(stored?.outcome);
    return outcome ? { outcome, needsYou: line(stored?.needsYou), watchOut: line(stored?.watchOut) } : null;
  } catch {
    return null;
  }
}

function fromRow(row: Row): ReportItem {
  const author: ReportAuthor = { key: row.author_key, name: row.author_name, residentProfileId: row.author_resident_profile_id };
  if (row.author_spoken_name) {
    author.labels = { fallback: row.author_name, spoken: row.author_spoken_name };
    if (row.author_is_reference_name) author.referenceNameActive = featureEnabled(VOICE_FLAG);
    author.name = reportAuthorName(author, featureEnabled(VOICE_FLAG));
  }
  const verifiedLink = verifiedLinkOf(row);
  const brief = briefOf(row);
  return {
    id: row.id,
    sessionId: row.session_id,
    taskId: row.task_id,
    repository: row.repository,
    author,
    title: row.title,
    body: row.body,
    ...(brief ? { brief } : {}),
    url: row.url,
    document: row.document_name && row.document_kind
      ? { name: row.document_name, kind: row.document_kind as ReportDocumentKind }
      : null,
    rootId: row.root_id,
    version: Number(row.version),
    supersededBy: row.superseded_by,
    createdAt: Number(row.created_at),
    rootCreatedAt: Number(row.root_created_at),
    openedAt: nullableNumber(row.opened_at),
    readAt: nullableNumber(row.read_at),
    readBy: row.read_by as ReportReadBy | null,
    followUpTaskId: row.follow_up_task_id,
    announcedAs: row.announced_as as ReportItem["announcedAs"],
    announcedAt: nullableNumber(row.announced_at),
    publishedArchiveKey: row.published_archive_key,
    countedInDigestAt: nullableNumber(row.counted_in_digest_at),
    ...(verifiedLink ? {
      linkedRequestId: verifiedLink.requestId,
      ...(verifiedLink.conversationKey ? { linkedConversationKey: verifiedLink.conversationKey } : {}),
    } : {}),
  };
}

function readRow(id: string): Row | undefined {
  return openDb().prepare("SELECT * FROM reports WHERE id = ?").get(id) as Row | undefined;
}

/**
 * Gather the daemon's current Inbox visibility facts (feature flag, UI config, stored dismissals,
 * and legacy report mutes) for the shared `isReportVisibleInInbox` predicate (`@shared/inbox`).
 */
export function readDaemonReportVisibilityContext(): ReportInboxVisibilityContext {
  const ui = getUiConfig(false);
  const inboxRules = featureEnabled(INBOX_TITLE_BAR_FLAG_ID);
  if (inboxRules) {
    const dismissed = new Map<string, string>();
    for (const row of listAttentionDismissals()) dismissed.set(row.itemId, row.occurrence);
    return {
      inboxRules: true,
      categories: ui.inbox.categories,
      dismissed,
    };
  }
  const mutedRows = openDb()
    .prepare("SELECT author_key FROM report_mutes")
    .all() as Array<{ author_key: string }>;
  return {
    inboxRules: false,
    reportsInInbox: ui.alerts.reportsInInbox,
    mutedAuthors: new Set(mutedRows.map((row) => row.author_key)),
  };
}

/**
 * Every currently visible, unread, verified-link Report root matching `requestId`, projected
 * through the canonical `fromRow` mapper and shared `isReportVisibleInInbox` predicate.
 *
 * Single SQL owner for verified-root lookup so `ReportManager.markReadWithReply` and
 * `ReplyManager.visibleBoundReport` agree identically with `foldAttention` on link-source
 * verification, Mission Control notice exclusion, and Inbox visibility.
 */
export function listVisibleVerifiedReportsForRequest(
  requestId: string,
  visibility: ReportInboxVisibilityContext = readDaemonReportVisibilityContext(),
): ReportItem[] {
  if (!featureEnabled(FOCUSED_INBOX_FLAG_ID)) return [];
  const rows = openDb().prepare(
    `SELECT * FROM reports
     WHERE request_id = ? AND read_at IS NULL AND superseded_by IS NULL`,
  ).all(requestId) as unknown as Row[];
  return rows
    .map((row) => fromRow(row))
    .filter((report) =>
      Boolean(report.linkedRequestId)
      && isSharedReportVisibleInInbox(report, visibility),
    );
}

// Where a report's attached document is stored, beside the reader and the page builder that read
// it back.
export { reportDocumentDir };

/** A document read from the session's checkout, ready to be stored with its report. */
interface StagedDocument {
  name: string;
  kind: ReportDocumentKind;
  bytes: Buffer;
  /** The files the document links to inside its own directory, read when it was attached. */
  companions: ReportCompanion[];
}

/** The timer the announce grace period runs on, injectable so a test can own the clock. */
export interface ReportTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const REAL_TIMERS: ReportTimers = {
  set: (fn, ms) => unref(setTimeout(fn, ms)),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * A report waiting for its announce stamp. `working` is what the session was last seen doing:
 * `true` once it has been seen working; `false` when what it was seen doing says nothing (an
 * unconfirmed idle state, as an uninstrumented session always reads); and `null` when its state
 * is to be read at the next sighting - a report found unstamped at startup, whose session has not
 * been seen yet, or one posted while the session was in a state that does say something but not
 * working (confirmed idle, or blocked on you).
 */
interface AnnounceWatch {
  sessionId: string;
  working: boolean | null;
  timer: unknown;
  /**
   * The report's grace period has ended while its session had still not been seen since a
   * restart. The session's first sighting then decides the wording at once.
   */
  deadlinePassed: boolean;
  /**
   * The wording already decided, while its stamp waits to be written again after a failed write.
   * Later sightings and the grace period no longer change it: only the retry stamps it.
   */
  stamping: ReportAnnouncement | null;
  /** How many times writing that stamp has failed. */
  failedWrites: number;
}

/**
 * How long a stamp whose write failed waits before it is written again: 5 s after the first
 * failure, doubling each time up to a minute, so a briefly busy database costs seconds.
 */
const REPORT_STAMP_RETRY_MS = 5_000;
const REPORT_STAMP_RETRY_MAX_MS = 60_000;
/**
 * Failed writes after which a stamp is given up, about two minutes after the first. A failure
 * that lasts that long (a read-only state dir, a full disk) is not a busy database, and the report
 * goes unannounced, as one does when the daemon stops past its deadline: it is still in the
 * inbox, waiting to be read.
 */
const REPORT_STAMP_MAX_FAILED_WRITES = 6;

const isWorking = (session: Session): boolean => reportBucket(session) === "working";

/**
 * Whether a session's state says nothing about stopping: unconfirmed and idle, as an
 * uninstrumented session always reads. Blocked on you (a menu, an open question) is evidence of
 * stopping whatever the hooks say, and a confirmed state is evidence either way.
 */
const saysNothing = (session: Session): boolean => !session.stateConfirmed && reportBucket(session) === "idle";

/** How a watch starts from what its session is seen doing: see `AnnounceWatch.working`. */
const watchStart = (session: Session): boolean | null =>
  isWorking(session) ? true : saysNothing(session) ? false : null;

/** Verified correlation resolved by `ReplyManager` for a Report posted under `focused-inbox`. */
export interface ResolvedReportRequest {
  requestId: string;
  source: ReportRequestLinkSource;
  /** Opaque conversation key (`conv:<hash>` or `req:<hash>`), never raw `caller_identity`. */
  conversationKey: string;
}

/** Inspection of a Reply row inside a joint-read transaction. */
export type PairReplyInspection =
  | { status: "missing" }
  | { status: "expired" }
  | { status: "hidden" }
  | { status: "protected" }
  | { status: "already-handled"; reply: VoiceReplyItem }
  | { status: "ready"; reply: VoiceReplyItem };

/** Outcome of transactional joint read (`POST /api/reports/:id/read-with-reply`). */
export type ReportPairReadResult =
  | { ok: true; report: ReportItem; reply: VoiceReplyItem; alreadyRead: boolean }
  | {
      ok: false;
      status: 404 | 409 | 503;
      code?: "stale-report" | "stale-pair" | "hidden" | "expired" | "protected" | "not-paired";
      error: string;
    };

/**
 * How a report coordinates with voice Replies (`voice-inbox-replies` & `focused-inbox` Phase 4),
 * so this owner of `reports` never writes the Replies tables directly.
 */
export interface ReportReplyPort {
  /** The one open operator request a report posted now by this session answers, or null. */
  openRequestFor(sessionId: string): string | null;
  /** A report was bound to that request: a Reply already filed for it leaves the inbox (legacy mode). */
  reportPosted(requestId: string): void;
  /**
   * Focused Inbox Phase 4: validate an explicit, inherited, or unique-open request correlation
   * against the caller's delivered uncancelled request, native conversation, resident run, and
   * 24-hour window. Returns null without leaking other sessions when unverifiable.
   */
  resolveReportRequest(
    sessionId: string,
    options: {
      explicitRequestId?: string;
      inherited?: { requestId: string; conversationKey: string | null };
      startingEpisode?: { identity: string | null; residentRunId: string | null };
    },
  ): ResolvedReportRequest | null;
  /** Inspect a Reply row inside an active SQLite transaction for joint read validation. */
  inspectReplyForPair(requestId: string): PairReplyInspection;
  /** Guarded DB write only (inside caller's transaction): mark one Reply handled as `read`. */
  handleReplyForPairInTransaction(requestId: string, at: number): boolean;
  /** Post-commit publication after a joint read transaction commits. */
  publishReplyHandled(requestId: string, by: ReplyHandledBy): void;
}

export interface ReportManagerOptions {
  /** Told after a report commits; spoken announcements, when wired. None by default. */
  announcements?: InboxAnnouncements;
  /** Voice Replies a report replaces, when wired. None by default. */
  replies?: ReportReplyPort;
  /** The state home documents are copied under. Defaults to the daemon's. */
  stateDir?: string;
  now?: () => number;
  timers?: ReportTimers;
  /**
   * Called with each linked companion's resolved path after its containment check and before it
   * is opened. A test seam for the window a symlink swap would race; the daemon passes none.
   */
  beforeCompanionOpen?: (path: string) => Promise<void> | void;
  /** Called with the checkout root after the document was read, before companions are collected. A test seam. */
  beforeCompanionCapture?: (root: string) => Promise<void> | void;
}

export class ReportManager {
  private readonly stateDir: string;
  private readonly beforeCompanionOpen?: (path: string) => Promise<void> | void;
  private readonly beforeCompanionCapture?: (root: string) => Promise<void> | void;
  private readonly announcements: InboxAnnouncements;
  private readonly replies?: ReportReplyPort;
  private readonly now: () => number;
  private readonly timers: ReportTimers;
  private readonly stopFlags: () => void;
  private readonly stopTasks: () => void;
  /** Start a follow-up task, on the state machine reports share with voice Replies. */
  private readonly followUps: FollowUps<ReportItem>;
  private readonly stopEvents: () => void;
  /** Reports waiting for their announce stamp, by id. Bounded by posts in the last grace period. */
  private readonly watches = new Map<string, AnnounceWatch>();
  /**
   * Digest marks not written to the table yet: report id to when a closed Away window's digest
   * counted it. The digest waits in the Away watcher's memory until a dashboard claims it, so its
   * marks wait here beside it and reach the table only once it is claimed (`digestClaimed`). Every
   * report this manager reads carries them (`item`), so each window is told at once. A daemon
   * restart before the claim loses the digest and this manager, and the marks go with them: a
   * report no digest will ever show is not kept quiet as if one had.
   */
  private readonly unclaimedDigestMarks = new Map<string, number>();
  /** The publication in flight for each report, chained the same way. */
  private readonly publications = new Map<string, Promise<unknown>>();
  /** Report IDs whose follow-up is in flight, protecting them against concurrent joint reads. */
  private readonly protectedFollowUpIds = new Map<string, number>();

  constructor(private readonly registry: Registry, options: ReportManagerOptions = {}) {
    this.stateDir = options.stateDir ?? STATE_DIR;
    this.beforeCompanionOpen = options.beforeCompanionOpen;
    this.beforeCompanionCapture = options.beforeCompanionCapture;
    this.announcements = guardedInboxAnnouncements(options.announcements);
    this.replies = options.replies;
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? REAL_TIMERS;
    this.stopEvents = registry.subscribe((event) => this.observe(event));
    // Muted authors are handed to the registry before any report, so the first snapshot after a
    // restart never lists a muted author's reports.
    this.registry.setReportMutes(this.listMutes());
    // Every report still waiting to be read is handed to the registry once, so the snapshot
    // carries it from the first connect after a restart. One the daemon stopped before stamping
    // is stamped from its session's state: sessions are re-adopted after startup, so that state
    // is read when the session is first seen, or when the grace period ends. The grace period
    // keeps its original deadline, 20 seconds after the post: a restart neither extends it nor
    // restarts it.
    //
    // Only a report whose deadline passed at most one more grace period ago is recovered: that
    // is a post the restart interrupted. Anything older stays unstamped and silent - every report
    // posted before stamping existed has no stamp, and stamping a backlog of them on the first
    // start would raise one notification per report long after anyone needed it.
    for (const report of this.listToRead()) {
      this.registry.upsertReport(report);
      const deadline = report.createdAt + REPORT_ANNOUNCE_GRACE_MS;
      if (report.announcedAs === null && deadline + REPORT_ANNOUNCE_GRACE_MS >= this.now()) {
        this.watch(report.id, report.sessionId, null, Math.max(0, deadline - this.now()));
      }
    }
    // Turning voice or focused-inbox on/off refreshes waiting reports' names and verified links.
    let voiceWasOn = featureEnabled(VOICE_FLAG);
    let focusedWasOn = featureEnabled(FOCUSED_INBOX_FLAG_ID);
    this.stopFlags = onFeatureFlagsChanged(() => {
      const voiceOn = featureEnabled(VOICE_FLAG);
      const focusedOn = featureEnabled(FOCUSED_INBOX_FLAG_ID);
      if (voiceWasOn !== voiceOn) {
        this.registry.setReportMutes(this.listMutes());
      }
      if (voiceWasOn !== voiceOn || focusedWasOn !== focusedOn) {
        for (const report of this.listToRead()) {
          this.registry.upsertReport(report);
        }
      }
      voiceWasOn = voiceOn;
      focusedWasOn = focusedOn;
    });
    // A follow-up's report follows its task: cleared once the task has started, however it was
    // started, and back in to read when its launch failed with no session. Watched here, and
    // checked once now for anything that changed while the daemon was down.
    this.followUps = new FollowUps(registry, this.followUpOwner());
    this.stopTasks = this.followUps.watch();
  }

  /**
   * The `reports` table's half of the follow-up state machine (`follow-ups.ts`). A report waits
   * while unread (`read_at IS NULL`, a replaced version included), is followed up when read as
   * `follow-up`, and is cleared when read any other way.
   */
  private followUpOwner(): FollowUpOwner<ReportItem> {
    const standing = (where: FollowUpStanding) => where === "waiting" ? "read_at IS NULL"
      : where === "followed-up" ? "read_by = 'follow-up'" : "(read_at IS NOT NULL AND read_by IS NOT 'follow-up')";
    return {
      get: (id) => this.getRow(id),
      subject: (report) => ({
        followUpTaskId: report.followUpTaskId,
        standing: report.readAt === null ? "waiting" : report.readBy === "follow-up" ? "followed-up" : "cleared",
        author: report.author,
        repository: report.repository,
      }),
      target: (report) => this.replyTargetFor(report),
      request: (report, words) => ({
        repository: report.repository!,
        originalTaskId: report.taskId,
        intent: followUpIntent(report, words),
        title: followUpTitle(report),
      }),
      // The reply route's line: a replaced version would restate what the agent has since corrected.
      refuseNew: (report) => report.supersededBy !== null
        ? `This report was replaced by ${report.supersededBy}. Follow up that version instead.` : null,
      recording: (taskId, standings) => (openDb()
        .prepare(`SELECT id FROM reports WHERE follow_up_task_id = ? AND (${standings.map(standing).join(" OR ")})`)
        .all(taskId) as Array<{ id: string }>).map(({ id }) => id),
      tracked: () => (openDb()
        .prepare("SELECT DISTINCT follow_up_task_id FROM reports WHERE follow_up_task_id IS NOT NULL AND (read_at IS NULL OR read_by = 'follow-up')")
        .all() as Array<{ follow_up_task_id: string }>).map((row) => row.follow_up_task_id),
      stamp: (id, taskId) => openDb()
        .prepare("UPDATE reports SET follow_up_task_id = ? WHERE id = ? AND follow_up_task_id IS NULL")
        .run(taskId, id).changes > 0,
      markFollowedUp: (id) => { this.markRead(id, "follow-up"); },
      reopen: (id) => {
        const reopened = openDb()
          .prepare("UPDATE reports SET read_at = NULL, read_by = NULL WHERE id = ? AND read_by = 'follow-up'")
          .run(id).changes > 0;
        const report = this.getRow(id);
        if (reopened && report) this.registry.upsertReport(report);
      },
      forget: (id, taskId) => {
        const changed = openDb().prepare(
          `UPDATE reports SET follow_up_task_id = NULL,
             read_at = CASE WHEN read_by = 'follow-up' THEN NULL ELSE read_at END,
             read_by = CASE WHEN read_by = 'follow-up' THEN NULL ELSE read_by END
           WHERE id = ? AND follow_up_task_id = ?`,
        ).run(id, taskId).changes > 0;
        const report = this.getRow(id);
        if (changed && report) this.registry.upsertReport(report);
      },
      publish: (id) => {
        const settled = this.getRow(id);
        if (settled) this.registry.upsertReport(settled);
      },
      text: {
        missing: "no such report",
        alreadyCleared: "This report has already been read.",
        noRepository: "This report recorded no repository, so a follow-up task cannot be started from it.",
        alreadyStarted: "a follow-up task was already started for this report",
      },
    };
  }

  /** The state home this manager stores documents under, which the document route reads from. */
  get documentStateDir(): string {
    return this.stateDir;
  }

  stop(): void {
    this.stopFlags();
    this.stopTasks();
    this.stopEvents();
    for (const watch of this.watches.values()) this.timers.clear(watch.timer);
    this.watches.clear();
  }

  /** A stored report as every reader sees it: with its digest mark, claimed or not yet. */
  private item(row: Row): ReportItem {
    const report = fromRow(row);
    const unclaimed = this.unclaimedDigestMarks.get(report.id);
    return report.countedInDigestAt === null && unclaimed !== undefined
      ? { ...report, countedInDigestAt: unclaimed }
      : report;
  }

  private getRow(id: string): ReportItem | null {
    const row = readRow(id);
    return row ? this.item(row) : null;
  }

  /**
   * A closed window's return digest has counted these reports. Each is marked and every window is
   * told, so no window raises a notification for it afterwards, whenever and however its stamp
   * reaches that window. That includes a report stamped while you were away: a window that missed
   * the stamp's event, because its stream was down, first sees it stamped in a reconnect snapshot,
   * and the mark is what keeps that snapshot quiet. The first count's time is kept.
   *
   * Held in memory until the digest is claimed (`digestClaimed`), because the digest itself is:
   * written now, a restart before the claim would lose the digest and keep the mark, so the report
   * would be announced by neither.
   */
  countedInDigest(ids: readonly string[]): void {
    const at = this.now();
    for (const id of ids) {
      if (this.unclaimedDigestMarks.has(id)) continue;
      const before = this.getRow(id);
      if (!before || before.countedInDigestAt !== null) continue;
      this.unclaimedDigestMarks.set(id, at);
      this.registry.upsertReport({ ...before, countedInDigestAt: at });
    }
  }

  /**
   * A dashboard has claimed the digest: its marks are written to the table, with the time each was
   * counted, so they now outlive a daemon restart (a window that reloads, reconnects or outlives
   * the restart stays quiet when a stamp still pending lands). Nothing a window sees changes.
   */
  digestClaimed(): void {
    if (this.unclaimedDigestMarks.size === 0) return;
    const mark = openDb().prepare(
      "UPDATE reports SET counted_in_digest_at = ? WHERE id = ? AND counted_in_digest_at IS NULL",
    );
    for (const [id, at] of this.unclaimedDigestMarks) mark.run(at, id);
    this.unclaimedDigestMarks.clear();
  }

  /** Wait for a report's session to stop, or for the grace period to end, then stamp it. */
  private watch(id: string, sessionId: string, working: boolean | null, delayMs = REPORT_ANNOUNCE_GRACE_MS): void {
    const timer = this.timers.set(() => this.graceEnded(id), delayMs);
    this.watches.set(id, { sessionId, working, timer, deadlinePassed: false, stamping: null, failedWrites: 0 });
  }

  /**
   * A session change, read against every report still waiting for its stamp. Leaving working is
   * what "back" means, so a report is stamped `back` only once its session was seen working and
   * then not, or once the session is gone. A session never seen working (an uninstrumented one)
   * gives no such evidence, and its report is announced as still working when the grace ends.
   */
  private observe(event: ServerEvent): void {
    if (this.watches.size === 0) return;
    if (event.type === "session_remove") {
      for (const [id, watch] of this.watches) {
        if (watch.sessionId === event.id && watch.stamping === null) this.announce(id, "back");
      }
      return;
    }
    if (event.type !== "session_upsert") return;
    const working = isWorking(event.session);
    for (const [id, watch] of this.watches) {
      if (watch.sessionId !== event.session.id || watch.stamping !== null) continue;
      // Found at startup and first seen idle with an unconfirmed state (uninstrumented, or
      // re-adopted before a hook confirmed it): that says nothing about stopping, so it is the
      // same no-evidence case as a post whose session was never seen working. A session blocked
      // on you (a visible menu, an open question) has stopped whatever its hooks say, and reads
      // as back below.
      if (watch.working === null && saysNothing(event.session)) {
        if (watch.deadlinePassed) this.announce(id, "working");
        else watch.working = false;
        continue;
      }
      // Unknown (found at startup) reads the state as it is now; otherwise only a change from
      // working counts. A post that said nothing (unconfirmed idle) reads as stopped as soon
      // as the session says so: blocked on you, or a hook confirming the turn ended. First seen
      // working after the deadline already passed, it kept going through the grace period.
      if (!working && (watch.working !== false || !saysNothing(event.session))) this.announce(id, "back");
      else if (working && watch.working === null && watch.deadlinePassed) this.announce(id, "working");
      else if (working) watch.working = true;
    }
  }

  private graceEnded(id: string): void {
    const watch = this.watches.get(id);
    if (!watch) return;
    if (watch.stamping !== null) {
      this.announce(id, watch.stamping);
      return;
    }
    const session = this.registry.getSession(watch.sessionId);
    // Found at startup, and its session not re-adopted yet: absence says nothing so soon after a
    // restart. Its first sighting decides the wording, and a session still unseen one grace
    // period later is taken to be gone.
    if (!session && watch.working === null && !watch.deadlinePassed) {
      watch.deadlinePassed = true;
      watch.timer = this.timers.set(() => this.graceEnded(id), REPORT_ANNOUNCE_GRACE_MS);
      return;
    }
    const gone = !session || session.state === "exited";
    // A report found at startup is stamped from the state its session has now; one watched since
    // its post kept going through the whole grace period.
    if (gone) this.announce(id, "back");
    // An unconfirmed state is no evidence the session stopped.
    else if (watch.working === null) {
      this.announce(id, isWorking(session) || saysNothing(session) ? "working" : "back");
    }
    else this.announce(id, "working");
  }

  /**
   * Stamp how a report is announced, once, and tell every window: the stamp is what raises the
   * report's notification. A report read or replaced before its stamp is left unstamped, since
   * there is nothing left to announce.
   *
   * Called from the registry's event loop and from timers, so it never throws. A failed write (a
   * busy database) keeps the watch, with its wording decided, and writes the same stamp again
   * shortly, backing off: dropping it at once would leave the report never announced. A write
   * still failing after `REPORT_STAMP_MAX_FAILED_WRITES` attempts is given up with one last log.
   */
  private announce(id: string, as: ReportAnnouncement): void {
    const watch = this.watches.get(id);
    let changed: boolean;
    try {
      changed = openDb().prepare(
        `UPDATE reports SET announced_as = ?, announced_at = ?
         WHERE id = ? AND announced_as IS NULL AND read_at IS NULL AND superseded_by IS NULL`,
      ).run(as, this.now(), id).changes > 0;
    } catch (err) {
      if (!watch) {
        console.error(`[reports] stamping ${id} failed:`, err);
        return;
      }
      this.timers.clear(watch.timer);
      watch.failedWrites += 1;
      if (watch.failedWrites >= REPORT_STAMP_MAX_FAILED_WRITES) {
        this.watches.delete(id);
        console.error(`[reports] stamping ${id} failed ${watch.failedWrites} times; giving up, so it will not notify:`, err);
        return;
      }
      console.error(`[reports] stamping ${id} failed; trying again:`, err);
      watch.stamping = as;
      const delay = Math.min(REPORT_STAMP_RETRY_MS * 2 ** (watch.failedWrites - 1), REPORT_STAMP_RETRY_MAX_MS);
      watch.timer = this.timers.set(() => this.graceEnded(id), delay);
      return;
    }
    if (watch) this.timers.clear(watch.timer);
    this.watches.delete(id);
    if (!changed) return;
    // Stamped: a failed read now costs only this event, and a window's next snapshot carries it.
    try {
      const report = this.getRow(id);
      if (report) this.registry.upsertReport(report);
    } catch (err) {
      console.error(`[reports] reading ${id} after its stamp failed:`, err);
    }
  }

  get(id: string): ReportItem | null {
    return this.getRow(id);
  }

  /**
   * A report, and the latest report of its chain when it has been replaced, so a notification
   * raised for an earlier version can open the one that took its place. Null for an unknown id.
   */
  resolve(id: string): { report: ReportItem; latest: ReportItem | null } | null {
    const report = this.getRow(id);
    if (!report) return null;
    if (report.supersededBy === null) return { report, latest: null };
    const row = openDb()
      .prepare("SELECT * FROM reports WHERE root_id = ? AND superseded_by IS NULL ORDER BY seq DESC LIMIT 1")
      .get(report.rootId) as Row | undefined;
    return { report, latest: row ? this.item(row) : null };
  }

  /** Every report waiting to be read, oldest first. */
  listToRead(): ReportItem[] {
    return (openDb()
      .prepare("SELECT * FROM reports WHERE read_at IS NULL AND superseded_by IS NULL ORDER BY seq")
      .all() as unknown as Row[]).map((row) => this.item(row));
  }

  /** Every report a session posted, every version, read or not, oldest first. */
  listForSession(sessionId: string): ReportItem[] {
    return (openDb()
      .prepare("SELECT * FROM reports WHERE session_id = ? ORDER BY seq")
      .all(sessionId) as unknown as Row[]).map((row) => this.item(row));
  }

  /** One author's reports that are still waiting to be read, which are the ones it may replace. */
  openReportsBy(authorKey: string): ReportItem[] {
    return (openDb()
      .prepare("SELECT * FROM reports WHERE author_key = ? AND read_at IS NULL AND superseded_by IS NULL ORDER BY seq")
      .all(authorKey) as unknown as Row[]).map((row) => this.item(row));
  }

  /** Who a session is, as a report records it: a resident by its profile, anything else by itself. */
  authorFor(session: Session): ReportAuthor {
    return sessionReportAuthor(this.registry, session);
  }

  /**
   * Store a report from `session` and tell every window. Refuses a `replaces` that is not one of
   * this author's own reports still waiting to be read, naming the ones it could have meant, and a
   * document that is not an `.html` or `.md` file inside the session's checkout within the cap.
   */
  post(session: Session, input: PostReportBody): Promise<ReportItem> {
    return this.createReport(session, input, null);
  }

  /** Only the archive owner supplies a key. Retries preserve even a read or superseded report. */
  async postScout(session: Session, scout: { key: string; title: string; summary: string }): Promise<ReportItem> {
    const input = PostReportBodySchema.parse({ title: scout.title, body: scout.summary });
    return this.createReport(session, input, scout.key);
  }

  private async createReport(session: Session, input: PostReportBody, archiveKey: string | null): Promise<ReportItem> {
    const author = this.authorFor(session);
    const replaced = input.replaces ? this.replaceable(author, input.replaces) : null;
    // Capture the caller's episode before awaiting document staging so an implicit request lookup
    // after staging never binds to a later episode or replacement resident run.
    const startingEpisode = this.replies
      ? {
          identity: this.registry.operatorReplyIdentity(session.id),
          residentRunId: session.task?.id
            ? (this.registry.listResidentRuns().find((run) => run.taskId === session.task!.id)?.id ?? null)
            : null,
        }
      : undefined;
    const document = input.file ? await this.stageDocument(session, input.file) : null;
    const brief = storedBrief(input.brief);
    const now = this.now();
    // The directory a document was copied into during the transaction, if any. The copy lands
    // before the transaction commits, so a commit that then fails, or anything thrown after the
    // copy, would otherwise leave a document under an id no row will ever name.
    let storedDir: string | null = null;
    let result: { existing: ReportItem; relinked: boolean } | {
      created: ReportItem;
      superseded: ReportItem | null;
      inheritedLink?: { requestId: string; conversationKey: string | null };
    };
    try {
      result = inTransaction(() => {
        const d = openDb();
        // A competing delivery may have committed while this report was being prepared.
        // The original submission identifies the row even after reconciliation clears its link.
        if (archiveKey !== null) {
          const existing = d.prepare("SELECT * FROM reports WHERE scout_submission_key = ?").get(archiveKey) as Row | undefined;
          if (existing) {
            if (existing.published_archive_key !== null) return { existing: this.item(existing), relinked: false };
            // The archive manager verified the restored bundle before delivery.
            d.prepare("UPDATE reports SET published_archive_key = ? WHERE id = ?").run(archiveKey, existing.id);
            return { existing: this.getRow(existing.id)!, relinked: true };
          }
        }
        // Re-checked inside the transaction: a Mark read or another replacement that landed while
        // the document was being read must not leave two latest reports in one chain.
        const currentRow = replaced ? readRow(replaced.id) : undefined;
        const current = currentRow ? this.item(currentRow) : null;
        if (replaced && (!current || !reportToRead(current))) {
          throw new ReportRefusal(this.replaceRefusal(author, input.replaces!), 409);
        }
        const inheritedLink = currentRow ? verifiedLinkOf(currentRow) ?? undefined : undefined;
        const placeholder = `pending:${randomUUID()}`;
        const inserted = d.prepare(
          `INSERT INTO reports (id, session_id, task_id, repository, author_key, author_name, author_spoken_name,
             author_is_reference_name, author_resident_profile_id, title, body, url, document_name, document_kind, root_id,
             version, created_at, root_created_at, published_archive_key, scout_submission_key, brief_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          placeholder, session.id, session.task?.id ?? null, session.repoRoot ?? null, author.key, author.labels?.fallback ?? author.name,
          author.labels?.spoken ?? null, Number(author.referenceNameActive !== undefined), author.residentProfileId, input.title, input.body, input.url ?? null, document?.name ?? null,
          document?.kind ?? null, replaced?.rootId ?? placeholder, replaced ? replaced.version + 1 : 1, now,
          replaced?.rootCreatedAt ?? now, archiveKey, archiveKey, brief ? JSON.stringify(brief) : null,
        );
        const id = reportId(Number(inserted.lastInsertRowid));
        d.prepare("UPDATE reports SET id = ?, root_id = CASE WHEN root_id = ? THEN ? ELSE root_id END WHERE seq = ?")
          .run(id, placeholder, id, Number(inserted.lastInsertRowid));
        if (replaced) d.prepare("UPDATE reports SET superseded_by = ? WHERE id = ?").run(id, replaced.id);
        // Written last inside the transaction, so a failed write rolls the row back with it.
        if (document) {
          this.storeDocument(id, document);
          storedDir = reportDocumentDir(id, this.stateDir);
        }
        return {
          created: this.getRow(id)!,
          superseded: replaced ? this.getRow(replaced.id) : null,
          inheritedLink,
        };
      });
    } catch (error) {
      // The row was rolled back (`inTransaction` rolls back on a throw from the callback and on
      // a failed COMMIT alike), so the copy is now a document no row names: remove it.
      if (storedDir) rmSync(storedDir, { recursive: true, force: true });
      throw error;
    }
    if ("existing" in result) {
      if (result.relinked) this.registry.upsertReport(result.existing);
      return result.existing;
    }
    const { created, superseded, inheritedLink } = result;
    this.bindRequest(created.id, session.id, input.requestId, inheritedLink, startingEpisode);
    const published = this.getRow(created.id) ?? created;
    if (superseded) this.registry.upsertReport(superseded);
    this.registry.upsertReport(published);
    // After the commit: a new chain may be announced aloud, and a replacement refreshes a pending line.
    this.announcements.reportPosted(published);
    const live = this.registry.getSession(session.id) ?? session;
    // Posted mid-turn, so the state now is either working, no evidence, or one that says the
    // session has stopped (confirmed idle, or blocked on you), read the same way a restart reads it.
    this.watch(published.id, session.id, watchStart(live));
    return published;
  }

  /**
   * Post a notice from Mission Control itself: a report by `MISSION_CONTROL_REPORT_AUTHOR`, on a
   * reserved session id that names no session, with no task, repository or document. It lists in
   * the inbox's Reports section like any report, is read, muted and dismissed the same way, and
   * offers no reply or follow-up (`replyTarget` answers `notice`). There is no turn to wait out,
   * so it is announced at once.
   */
  postNotice(input: { title: string; body: string }): ReportItem {
    const { title, body } = PostReportBodySchema.parse(input);
    const author = MISSION_CONTROL_REPORT_AUTHOR;
    const now = this.now();
    const created = inTransaction(() => {
      const d = openDb();
      const placeholder = `pending:${randomUUID()}`;
      const inserted = d.prepare(
        `INSERT INTO reports (id, session_id, task_id, repository, author_key, author_name, author_spoken_name,
           author_is_reference_name, author_resident_profile_id, title, body, url, document_name, document_kind, root_id,
           version, created_at, root_created_at)
         VALUES (?, ?, NULL, NULL, ?, ?, NULL, 0, NULL, ?, ?, NULL, NULL, NULL, ?, 1, ?, ?)`,
      ).run(placeholder, MISSION_CONTROL_REPORT_SESSION_ID, author.key, author.name, title, body, placeholder, now, now);
      const id = reportId(Number(inserted.lastInsertRowid));
      d.prepare("UPDATE reports SET id = ?, root_id = ? WHERE seq = ?").run(id, id, Number(inserted.lastInsertRowid));
      return this.getRow(id)!;
    });
    this.registry.upsertReport(created);
    this.announcements.reportPosted(created);
    // Watched like any report, so a stamp write that fails is written again on the usual backoff
    // instead of leaving the notice silent. The reserved session id names no session, so the
    // watch is settled by this stamp, or by its retries, never by a session change.
    this.watch(created.id, MISSION_CONTROL_REPORT_SESSION_ID, null);
    this.announce(created.id, "back");
    return this.getRow(created.id) ?? created;
  }

  /**
   * Correlate a report with its originating operator request.
   *
   * Under `focused-inbox` (Phase 4), validates explicit `requestId`, replacement continuity, or a
   * unique open uncancelled request within 24h against the caller's identity/conversation/run, and
   * records verified provenance without discarding any Reply. With `focused-inbox` off, preserves
   * legacy unique-open binding and D1 substitution. Never refuses the post: the report is already stored.
   */
  private bindRequest(
    reportId: string,
    sessionId: string,
    explicitRequestId?: string,
    inherited?: { requestId: string; conversationKey: string | null },
    startingEpisode?: { identity: string | null; residentRunId: string | null },
  ): void {
    if (!this.replies) return;
    try {
      if (featureEnabled(FOCUSED_INBOX_FLAG_ID)) {
        const resolved = this.replies.resolveReportRequest(sessionId, {
          ...(explicitRequestId !== undefined ? { explicitRequestId } : {}),
          ...(inherited ? { inherited } : {}),
          ...(startingEpisode ? { startingEpisode } : {}),
        });
        if (!resolved) return;
        openDb().prepare(
          `UPDATE reports
           SET request_id = ?, request_link_source = ?, request_conversation_key = ?
           WHERE id = ? AND request_id IS NULL`,
        ).run(resolved.requestId, resolved.source, resolved.conversationKey, reportId);
        return;
      }
      if (
        startingEpisode !== undefined
        && (
          startingEpisode.identity === null
          || this.registry.operatorReplyIdentity(sessionId) !== startingEpisode.identity
        )
      ) {
        return;
      }
      const requestId = this.replies.openRequestFor(sessionId);
      if (!requestId) return;
      openDb().prepare("UPDATE reports SET request_id = ? WHERE id = ? AND request_id IS NULL").run(requestId, reportId);
      this.replies.reportPosted(requestId);
    } catch (err) {
      console.warn(`[reports] binding ${reportId} to its request failed:`, err instanceof Error ? err.message : String(err));
    }
  }

  /** The report `replaces` names, when this author may replace it. */
  private replaceable(author: ReportAuthor, id: string): ReportItem {
    const prior = this.getRow(id);
    if (!prior || prior.author.key !== author.key || !reportToRead(prior)) {
      throw new ReportRefusal(this.replaceRefusal(author, id), 409);
    }
    return prior;
  }

  /**
   * Why `replaces` was refused, with every report the agent could have meant, so a resident that
   * lost the id can retry with the right one.
   */
  private replaceRefusal(author: ReportAuthor, id: string): string {
    const open = this.openReportsBy(author.key);
    const why = `${id} is not one of your reports waiting to be read, so it cannot be replaced.`;
    if (open.length === 0) return `${why} You have none; post without replaces.`;
    const listed = open.map((report) => `${report.id} "${report.title}"`).join(", ");
    return `${why} Your reports waiting to be read: ${listed}. Pass one of those ids, or post without replaces.`;
  }

  /** Read the attached document from inside the session's checkout, under the size cap. */
  private async stageDocument(session: Session, file: string): Promise<StagedDocument> {
    const kind = reportDocumentKind(file);
    if (!kind) throw new ReportRefusal(`${file} is not an .html or .md file`, 400);
    const root = sessionWorkspaceRoot(session);
    if (!root) throw new ReportRefusal("this session has no checkout to attach a file from", 400);
    // The checkout the document is read from, fixed before the read: its real path and identity.
    // Companions are collected from this same directory, never from whatever occupies the path
    // later. Absent here, the read below refuses the post with its own message.
    const checkout = await checkoutIdentity(root);
    let target: string;
    try {
      // The Files viewer's containment check: relative, inside the checkout through symlinks,
      // and a regular file.
      target = await resolveSessionFilePath(root, file);
    } catch (error) {
      if (error instanceof SessionFileError) {
        throw new ReportRefusal(`${file}: ${error.message}`, error.status === 403 ? 403 : error.status === 404 ? 404 : 400);
      }
      throw error;
    }
    const handle = await open(target, constants.O_RDONLY);
    let bytes: Buffer;
    try {
      const read = await readFileWithinCap(handle, REPORT_LIMITS.documentBytes);
      if (read.exceeded) {
        throw new ReportRefusal(`${file} is larger than the ${REPORT_LIMITS.documentBytes / 1024 / 1024} MiB a report may attach`, 413);
      }
      bytes = Buffer.from(read.bytes);
    } finally {
      await handle.close();
    }
    if (!checkout) return { name: basename(target), kind, bytes, companions: [] };
    if (!target.startsWith(`${checkout.real}${sep}`)) throw checkoutChanged();
    return { name: basename(target), kind, bytes, companions: await this.stageCompanions(checkout, file, kind, bytes) };
  }

  /**
   * Read the files the document links to inside its own directory, so Publish as scout can
   * archive them with the page after the checkout is gone. Never refuses the report: a linked
   * file that is missing, outside the checkout, not a regular file or past the bounds is left
   * out, and the published page lists it as missing instead.
   */
  private async stageCompanions(
    checkout: CheckoutIdentity,
    file: string,
    kind: ReportDocumentKind,
    bytes: Buffer,
  ): Promise<ReportCompanion[]> {
    await this.beforeCompanionCapture?.(checkout.real);
    // Still the checkout the document was read from? A checkout that is gone has no companions.
    // One replaced at the same path (removed and recreated, or a symlink retargeted) refuses the
    // post rather than pairing this page with another checkout's files, and one that cannot be
    // examined (permissions, I/O) refuses it so its linked files are not silently left out.
    // Checked here and again for every file, at the capture boundary below: a checkout moved
    // aside and replaced at the same path mid-capture must not supply any file's bytes.
    const sameCheckout = async (): Promise<boolean> => {
      const now = await stat(checkout.real).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw checkoutUnreadable(error);
      });
      if (!now) return false;
      if (now.dev !== checkout.dev || now.ino !== checkout.ino) throw checkoutChanged();
      return true;
    };
    if (!(await sameCheckout())) return [];
    const realRoot = checkout.real;
    const directory = posix.dirname(file);
    const companions: ReportCompanion[] = [];
    const collisions = new CaseCollisionGuard();
    let total = 0;
    for (const path of linkedCompanionPaths(kind, bytes).slice(0, REPORT_LIMITS.companionLookups)) {
      if (companions.length >= REPORT_LIMITS.companionFiles) break;
      // The scout capture's containment rule: every component is checked with `lstat` and none
      // may be a symlink, and the file's identity is recorded here, before the open.
      const relative = posix.join(directory, path);
      // The containment check says only that the path was refused. A file that is absent, or
      // that the check refused for its shape (a symlink, not a regular file), is left out. One
      // that exists but cannot even be examined (permissions, I/O) refuses the post with its
      // cause, so the report can be posted again once it is readable, rather than being stored
      // without data that was there.
      const leaveOut = async (): Promise<void> => {
        await lstat(join(realRoot, ...relative.split("/"))).catch((error: NodeJS.ErrnoException) => {
          if (["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"].includes(error.code ?? "")) return null;
          throw unreadableCompanion(path, error);
        });
      };
      const resolved = await resolveCheckoutFile(realRoot, relative);
      if (!resolved.ok) {
        await leaveOut();
        continue;
      }
      await this.beforeCompanionOpen?.(resolved.path);
      // `O_NOFOLLOW` refuses a symlink swapped into the final component after that check. A
      // directory on the way swapped for a symlink is still followed by `open`, so the handle's
      // identity must be the one resolved above: a file reached through a swapped parent is a
      // different file, and is left out rather than read.
      // `O_NONBLOCK` so a named pipe swapped in after the check cannot hold the open waiting for
      // a writer; the regular-file check below rejects it.
      const handle = await open(resolved.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch((error: NodeJS.ErrnoException) => {
          // Gone, or swapped for a symlink or a socket, since the check: left out, as a missing
          // file is. Any other failure is the file being unreadable, which refuses the post.
          if (["ENOENT", "ENOTDIR", "ELOOP", "ENXIO"].includes(error.code ?? "")) return null;
          throw unreadableCompanion(path, error);
        });
      if (!handle) continue;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.dev !== resolved.dev || info.ino !== resolved.ino) continue;
        // The identity alone does not prove where the handle was reached from: a directory moved
        // out of the checkout and replaced by a symlink to its new place still holds the same
        // file. So containment is checked again now that the file is open, before any byte is
        // read. Every component must still be a real directory inside the checkout, and the path
        // must still name the file the handle holds.
        const again = await resolveCheckoutFile(realRoot, relative);
        if (!again.ok) {
          await leaveOut();
          continue;
        }
        if (again.dev !== info.dev || again.ino !== info.ino) continue;
        // The capture boundary: every check above resolved paths under the checkout's path, so
        // the directory at that path must still be the checkout the document was read from.
        if (!(await sameCheckout())) throw checkoutChanged();
        if (info.size > REPORT_LIMITS.companionBytes - total) continue;
        const read = await readFileWithinCap(handle, info.size);
        if (read.exceeded) continue;
        // Collisions are settled among files actually stored: a spelling that names nothing (or
        // nothing storable) never shuts out one that does.
        if (!collisions.admit(path)) continue;
        total += read.bytes.byteLength;
        companions.push({ path, bytes: Buffer.from(read.bytes) });
      } finally {
        await handle.close();
      }
    }
    // A checkout replaced at any point during capture refuses the post, even when the swap only
    // made the remaining files fail their own checks and nothing was read from the replacement.
    await sameCheckout();
    return companions;
  }

  /** Copy a document under its report's directory, through a rename so no half file is left. */
  private storeDocument(id: string, document: StagedDocument): void {
    const dir = reportDocumentDir(id, this.stateDir);
    mkdirSync(dir, { recursive: true });
    const temporary = join(dir, `.${document.name}.partial`);
    try {
      writeFileSync(temporary, document.bytes);
      renameSync(temporary, join(dir, document.name));
      if (document.companions.length > 0) {
        // Staged under a dot name and renamed into place whole: a reader that finds the
        // directory finds every companion in it.
        const staging = join(dir, `.${REPORT_COMPANIONS_DIR}.partial`);
        for (const companion of document.companions) {
          const path = join(staging, ...companion.path.split("/"));
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, companion.bytes);
        }
        renameSync(staging, join(dir, REPORT_COMPANIONS_DIR));
      }
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /** Record the first time the operator opened a report. Later opens change nothing. */
  markOpened(id: string): ReportItem | null {
    const changed = openDb().prepare("UPDATE reports SET opened_at = ? WHERE id = ? AND opened_at IS NULL")
      .run(this.now(), id).changes > 0;
    const report = this.getRow(id);
    if (changed && report) this.registry.upsertReport(report);
    return report;
  }

  /**
   * Guarded owner-level DB write for marking a single report read (without publishing). Preserves
   * the first `read_at` / `read_by`; when `requireCurrent` is true, also refuses a superseded row.
   */
  private markReadRowInTransaction(id: string, readBy: ReportReadBy, at: number, requireCurrent = false): boolean {
    const sql = requireCurrent
      ? "UPDATE reports SET read_at = ?, read_by = ? WHERE id = ? AND read_at IS NULL AND superseded_by IS NULL"
      : "UPDATE reports SET read_at = ?, read_by = ? WHERE id = ? AND read_at IS NULL";
    return openDb().prepare(sql).run(at, readBy, id).changes > 0;
  }

  /**
   * The one way a single report becomes read. Sets `readAt` and `readBy` once; a report already
   * read keeps the first time and the first way. `markAllRead` writes the same two columns, under
   * the same guard, for a whole batch at once.
   */
  markRead(id: string, readBy: ReportReadBy): ReportItem | null {
    const changed = this.markReadRowInTransaction(id, readBy, this.now());
    const report = this.getRow(id);
    if (changed && report) this.registry.upsertReport(report);
    return report;
  }

  /**
   * Mark legacy unread automatic worktree cleanup notices (`Worktree cleanup needs you`,
   * posted under `MISSION_CONTROL_REPORT_AUTHOR` before the live Attention Inbox card replaced
   * them) as read so operators never see duplicate notices. Preserves report history.
   */
  markLegacyWorktreeCleanupNoticesRead(): number {
    const unread = this.openReportsBy(MISSION_CONTROL_REPORT_AUTHOR.key)
      .filter((report) => report.title === LEGACY_WORKTREE_CLEANUP_NOTICE_TITLE);
    let marked = 0;
    for (const report of unread) {
      if (this.markRead(report.id, "mark-read")?.readAt !== null) marked += 1;
    }
    return marked;
  }

  /** Whether a waiting report row is currently visible in the Inbox (via the shared predicate). */
  isReportVisibleInInbox(
    report: Pick<ReportItem, "rootId" | "author" | "readAt" | "supersededBy">,
  ): boolean {
    return isSharedReportVisibleInInbox(report, readDaemonReportVisibilityContext());
  }

  /**
   * Filter waiting report rows by Inbox visibility, capturing the daemon visibility context once
   * for the entire batch rather than reloading dismissals/mutes per item.
   */
  filterVisibleInInbox<T extends Pick<ReportItem, "rootId" | "author" | "readAt" | "supersededBy">>(
    items: readonly T[],
  ): T[] {
    if (items.length === 0) return [];
    const visibility = readDaemonReportVisibilityContext();
    return items.filter((item) => isSharedReportVisibleInInbox(item, visibility));
  }

  /**
   * Transactional joint read (`POST /api/reports/:id/read-with-reply`, Focused Inbox Phase 4).
   *
   * Validates report existence, exact current version (refusing stale replacements rather than
   * retargeting), Inbox visibility of both items, verified pairing without competing visible roots,
   * bounded `pairToken`, and absence of pending follow-up/reply operations. Commits both owner-level
   * guarded writes in one `BEGIN IMMEDIATE` transaction before publishing `report_upsert` and
   * `voice_reply_remove`. Never clears one item by inference when the other was read separately.
   */
  markReadWithReply(reportId: string, input: ReportReadWithReplyRequest): ReportPairReadResult {
    if (!featureEnabled(FOCUSED_INBOX_FLAG_ID)) {
      return { ok: false, status: 404, error: "Paired report actions are not enabled." };
    }
    const replies = this.replies;
    if (!replies) {
      return { ok: false, status: 503, error: "Replies are unavailable in this build." };
    }

    const at = this.now();
    const abort: (result: ReportPairReadResult) => never = (result) => {
      throw new PairReadAbort(result);
    };

    let outcome: Extract<ReportPairReadResult, { ok: true }>;
    try {
      outcome = inTransaction(() => {
        const reportRow = readRow(reportId);
        if (!reportRow) abort({ ok: false, status: 404, error: "no such report" });
        if (reportRow.superseded_by !== null || Number(reportRow.version) !== input.reportVersion) {
          abort({
            ok: false,
            status: 409,
            code: "stale-report",
            error: "This report was updated to a newer version. Refresh and review it before marking read.",
          });
        }

        const replyInspection = replies.inspectReplyForPair(input.replyId);
        if (replyInspection.status === "missing") {
          abort({ ok: false, status: 404, error: "The linked reply is no longer in the inbox." });
        }
        if (replyInspection.status === "expired") {
          abort({ ok: false, status: 409, code: "expired", error: "The linked reply expired. Refresh and try again." });
        }
        if (replyInspection.status === "hidden") {
          abort({ ok: false, status: 409, code: "hidden", error: "The linked reply is currently hidden or muted. Refresh and try again." });
        }
        if (replyInspection.status === "protected") {
          abort({
            ok: false,
            status: 409,
            code: "protected",
            error: "The linked reply has an active reply or follow-up task and was not cleared.",
          });
        }

        const reportAlreadyRead = reportRow.read_at !== null;
        const replyAlreadyHandled = replyInspection.status === "already-handled";
        if (reportAlreadyRead && replyAlreadyHandled) {
          const report = this.item(reportRow);
          if (!reportMatchesReplyIdentity(report, replyInspection.reply)) {
            abort({ ok: false, status: 409, code: "not-paired", error: "This report and reply are not a verified pair." });
          }
          abort({ ok: true, report, reply: replyInspection.reply, alreadyRead: true });
        }
        if (reportAlreadyRead) {
          abort({
            ok: false,
            status: 409,
            code: "stale-pair",
            error: "This report was already marked read separately. Review the linked reply on its own.",
          });
        }
        if (replyAlreadyHandled) {
          abort({
            ok: false,
            status: 409,
            code: "stale-pair",
            error: "The linked reply was already handled separately. Mark this report read on its own.",
          });
        }

        if (reportRow.follow_up_task_id !== null || (this.protectedFollowUpIds.get(reportId) ?? 0) > 0) {
          abort({
            ok: false,
            status: 409,
            code: "protected",
            error: "This report has an active follow-up task and was not cleared.",
          });
        }

        const report = this.item(reportRow);
        const visibility = readDaemonReportVisibilityContext();
        if (!isSharedReportVisibleInInbox(report, visibility)) {
          abort({ ok: false, status: 409, code: "hidden", error: "This report is currently hidden or dismissed. Refresh and try again." });
        }

        const reply = replyInspection.reply;
        if (!reportMatchesReplyIdentity(report, reply)) {
          abort({ ok: false, status: 409, code: "not-paired", error: "This report and reply are not a verified pair." });
        }

        // Delegate verified candidate lookup and competing-root pairing to the shared owners.
        const visibleMatching = listVisibleVerifiedReportsForRequest(input.replyId, visibility);
        const pairProjection = projectReportReplyPairs({
          visibleReports: visibleMatching,
          visibleReplies: [reply],
        });
        if (pairProjection.pairedReplyByReportId.get(report.id)?.id !== reply.id) {
          abort({
            ok: false,
            status: 409,
            code: "stale-pair",
            error: "Another report also references this request, so the reply is shown separately. Refresh and try again.",
          });
        }

        const expectedToken = reportPairSnapshotToken(report, reply);
        if (expectedToken !== input.pairToken) {
          abort({
            ok: false,
            status: 409,
            code: "stale-pair",
            error: "Your view of this report and reply is out of date. Refresh and try again.",
          });
        }

        const reportChanged = this.markReadRowInTransaction(reportId, "mark-read", at, true);
        if (!reportChanged) {
          abort({
            ok: false,
            status: 409,
            code: "stale-report",
            error: "This report changed while marking read. Refresh and try again.",
          });
        }
        const replyChanged = replies.handleReplyForPairInTransaction(input.replyId, at);
        if (!replyChanged) {
          abort({
            ok: false,
            status: 409,
            code: "stale-pair",
            error: "The linked reply changed while marking read. Refresh and try again.",
          });
        }

        return { ok: true, report: this.getRow(reportId)!, reply, alreadyRead: false };
      });
    } catch (error) {
      if (error instanceof PairReadAbort) return error.result;
      throw error;
    }

    // Publish only after the joint transaction committed.
    this.registry.upsertReport(outcome.report);
    replies.publishReplyHandled(input.replyId, "read");
    return outcome;
  }

  /**
   * Mark all read for exactly these ids, which are the reports the Reports section listed when it
   * was pressed, as `mark-all`. A report not named stays unread, however recently it arrived.
   * Answers the reports this call took out of to read; an unknown id, or one already read, changes
   * nothing.
   *
   * One batch is one transaction, and nothing is announced until it commits: a write that fails
   * partway rolls the whole batch back, so a refused request leaves every report it named unread
   * and no window was told otherwise. Every report in a batch is read at the same moment.
   */
  markAllRead(ids: readonly string[]): ReportItem[] {
    const at = this.now();
    const clearedIds = inTransaction(() => {
      const mark = openDb().prepare(
        "UPDATE reports SET read_at = ?, read_by = 'mark-all' WHERE id = ? AND read_at IS NULL",
      );
      return [...new Set(ids)].filter((id) => mark.run(at, id).changes > 0);
    });
    const cleared: ReportItem[] = [];
    for (const id of clearedIds) {
      const report = this.getRow(id);
      if (!report) continue;
      cleared.push(report);
      this.registry.upsertReport(report);
    }
    return cleared;
  }

  /** Muted report authors, oldest mute first. */
  listMutes(): ReportMute[] {
    const voice = featureEnabled(VOICE_FLAG);
    return (openDb()
      .prepare("SELECT author_key, author_name, author_spoken_name, author_is_reference_name, muted_at FROM report_mutes ORDER BY muted_at, author_key")
      .all() as Array<{ author_key: string; author_name: string; author_spoken_name: string | null; author_is_reference_name: number; muted_at: number }>)
      .map((row) => ({
        authorKey: row.author_key,
        authorName: voice ? row.author_spoken_name ?? row.author_name : row.author_name,
        ...(voice && row.author_is_reference_name ? { isReferenceName: true as const } : {}),
        mutedAt: Number(row.muted_at),
      }));
  }

  /**
   * Mute an author's reports, from now on. Named by the name its latest report stored, so
   * Settings can list it after its session is gone. Null when no report carries that author key:
   * a mute is offered on a report card, so there is always one. Muting twice keeps the first
   * mute's time. Never touches `reports`: nothing is marked read, and posting is never refused.
   */
  mute(authorKey: string): ReportMute | null {
    const latest = openDb()
      .prepare("SELECT author_name, author_spoken_name, author_is_reference_name FROM reports WHERE author_key = ? ORDER BY seq DESC LIMIT 1")
      .get(authorKey) as { author_name: string; author_spoken_name: string | null; author_is_reference_name: number } | undefined;
    if (!latest) return null;
    openDb()
      .prepare("INSERT INTO report_mutes (author_key, author_name, author_spoken_name, author_is_reference_name, muted_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(author_key) DO NOTHING")
      .run(authorKey, latest.author_name, latest.author_spoken_name, latest.author_is_reference_name, this.now());
    const mutes = this.listMutes();
    this.registry.setReportMutes(mutes);
    return mutes.find((mute) => mute.authorKey === authorKey) ?? null;
  }

  /**
   * Unmute an author. Its reports still waiting to be read are listed and counted again, since
   * a mute never marked them read. False when the author was not muted.
   */
  unmute(authorKey: string): boolean {
    const removed = openDb().prepare("DELETE FROM report_mutes WHERE author_key = ?").run(authorKey).changes > 0;
    if (removed) this.registry.setReportMutes(this.listMutes());
    return removed;
  }

  /** Where a reply to `report` goes now: the same rule the card draws from. */
  replyTargetFor(report: ReportItem): ReplyTarget {
    return replyTarget(report, this.registry.liveSessions(), this.registry.listResidentRuns());
  }

  /**
   * Deliver the operator's reply as an ordinary operator message that names and restates the
   * report, and mark the report read once the outbox has accepted it. A busy session queues it
   * and the report is read all the same; a session that cannot take it refuses, and the report
   * stays unread.
   */
  reply(id: string, words: string, submit: SubmitOperatorTurn): { report: ReportItem; sessionId: string; pendingTurn: PendingTurn | null } {
    const report = this.getRow(id);
    if (!report) throw new ReportRefusal("no such report", 404);
    // Only a report still waiting is answered: a reply to a replaced version would restate what
    // the agent has since corrected, and one to a read report would not say how it was cleared.
    if (report.supersededBy !== null) {
      throw new ReportRefusal(`This report was replaced by ${report.supersededBy}. Reply to that version instead.`, 409);
    }
    if (report.readAt !== null) throw new ReportRefusal("This report has already been read.", 409);
    const target = this.replyTargetFor(report);
    if (target.kind !== "live") throw new ReportRefusal(replyRefusal(target, reportAuthorLabel(report.author)), 409);
    const sent = submit(target.sessionId, reportReplyText(report, words, this.now()));
    if (!sent.ok) throw new ReportRefusal(sent.error ?? "the message could not be queued", 409);
    return { report: this.markRead(id, "reply") ?? report, sessionId: target.sessionId, pendingTurn: sent.pendingTurn ?? null };
  }

  /**
   * Start a follow-up task for a report whose agent is gone: a new session in the report's
   * repository, never the old one resumed. Refused while the agent can still take a reply. Two
   * recorded steps. The task is created once and its id stored on the report with the task row;
   * then it is dispatched, and only a dispatch that succeeds marks the report read. A failed
   * dispatch leaves the report unread and naming its task, so calling again dispatches that same
   * task rather than creating a second. The rules are the shared follow-up state machine's.
   */
  async followUp(id: string, words: string, port: FollowUpTaskPort): Promise<FollowUpOutcome> {
    this.protectedFollowUpIds.set(id, (this.protectedFollowUpIds.get(id) ?? 0) + 1);
    try {
      const outcome = await this.followUps.run(id, words, port);
      return outcome.ok
        ? { ok: true, report: outcome.item, taskId: outcome.taskId }
        : { ok: false, status: outcome.status, error: outcome.error, report: outcome.item, taskId: outcome.taskId };
    } finally {
      const remaining = (this.protectedFollowUpIds.get(id) ?? 1) - 1;
      if (remaining > 0) this.protectedFollowUpIds.set(id, remaining);
      else this.protectedFollowUpIds.delete(id);
    }
  }

  /**
   * Clear `key` from every report published under it, unconditionally, and tell every window.
   * Only for a caller already inside that report's publication queue that has just found the
   * archive gone (`runPublish`); anything else uses `reconcilePublishedArchives`, which re-checks
   * inside the queue so it cannot undo a publish that landed meanwhile.
   */
  private forgetArchive(key: string): void {
    const rows = openDb().prepare("SELECT id FROM reports WHERE published_archive_key = ?").all(key) as Array<{ id: string }>;
    if (rows.length === 0) return;
    openDb().prepare("UPDATE reports SET published_archive_key = NULL WHERE published_archive_key = ?").run(key);
    for (const { id } of rows) {
      const report = this.getRow(id);
      if (report) this.registry.upsertReport(report);
    }
  }

  /**
   * Publish as scout: archive the report's stored document as a scout archive, because the
   * operator pressed the control. The page is built from the stored copy alone (`buildReportPage`),
   * never from a checkout and never from the request. Idempotent: a report already published
   * answers with its archive and publishes nothing, and two presses run one after the other.
   * Publishing never marks a report read and never records that it was opened.
   */
  publish(id: string, port: ReportPublisherPort): Promise<PublishOutcome> {
    return this.inPublicationQueue(id, () => this.runPublish(id, port));
  }

  /**
   * One report's publication work, one step at a time: a publish and a reconciliation of the same
   * report never interleave, so a reconciliation cannot clear a key a publish has just written.
   */
  private inPublicationQueue<T>(id: string, step: () => Promise<T>): Promise<T> {
    const previous = this.publications.get(id) ?? Promise.resolve(null);
    const run = previous.catch(() => null).then(step);
    this.publications.set(id, run);
    void run.finally(() => {
      if (this.publications.get(id) === run) this.publications.delete(id);
    }).catch(() => undefined);
    return run;
  }

  /**
   * Clear recorded archive keys whose archive is gone, so those cards offer Publish as scout
   * again. Resolves to the ids whose key was cleared.
   *
   * With no `keys`, every published report is checked: the daemon does this once at startup, which
   * heals a delete interrupted between removing the bundle and clearing the key. With `keys`, only reports recorded under those keys are checked: the daemon
   * passes exactly the keys an archive reconciliation pass pruned, so the work after a library
   * change follows the archives that disappeared, never the number of published reports.
   *
   * Each report is re-checked inside its publication queue, so a publish that lands meanwhile wins.
   */
  /**
   * The published reports a reconciliation checks: those recorded under `keys`, or with no keys
   * every published report, read in bounded keyset pages so startup never loads them all at once.
   */
  private *publishedReports(keys?: readonly string[]): Generator<{ id: string; archiveKey: string }> {
    if (keys) {
      yield* openDb()
        .prepare(`SELECT id, published_archive_key AS archiveKey FROM reports WHERE published_archive_key IN (${keys.map(() => "?").join(", ")})`)
        .all(...keys) as Array<{ id: string; archiveKey: string }>;
      return;
    }
    let after = 0;
    for (;;) {
      const page = openDb()
        .prepare(`SELECT seq, id, published_archive_key AS archiveKey FROM reports
          WHERE published_archive_key IS NOT NULL AND seq > ? ORDER BY seq LIMIT ?`)
        .all(after, PUBLISHED_REPORT_PAGE) as Array<{ seq: number; id: string; archiveKey: string }>;
      for (const row of page) yield { id: row.id, archiveKey: row.archiveKey };
      if (page.length < PUBLISHED_REPORT_PAGE) return;
      after = Number(page[page.length - 1]!.seq);
    }
  }

  async reconcilePublishedArchives(
    exists: (key: string) => Promise<boolean>,
    keys?: readonly string[],
  ): Promise<string[]> {
    if (keys && keys.length === 0) return [];
    const cleared: string[] = [];
    for (const { id, archiveKey } of this.publishedReports(keys)) {
      const gone = await this.inPublicationQueue(id, async () => {
        if (this.getRow(id)?.publishedArchiveKey !== archiveKey) return false;
        // A check that fails (the library unreadable right now) is not an absence: that key is
        // left alone and the next check decides.
        let present: boolean;
        try {
          present = await exists(archiveKey);
        } catch (error) {
          console.warn(`[reports] could not check archive ${archiveKey} for ${id}; its key is kept:`, error);
          return false;
        }
        if (present) return false;
        const changed = openDb()
          .prepare("UPDATE reports SET published_archive_key = NULL WHERE id = ? AND published_archive_key = ?")
          .run(id, archiveKey).changes > 0;
        const report = changed ? this.getRow(id) : null;
        if (report) this.registry.upsertReport(report);
        return changed;
      });
      if (gone) cleared.push(id);
    }
    return cleared;
  }

  private async runPublish(id: string, port: ReportPublisherPort): Promise<PublishOutcome> {
    const refuse = (status: Exclude<PublishOutcome, { ok: true }>["status"], problems: string[], report: ReportItem | null): PublishOutcome =>
      ({ ok: false, status, error: problems[0] ?? "the report could not be published", problems, report });
    const report = this.getRow(id);
    if (!report) return refuse(404, ["no such report"], null);
    if (!report.document) return refuse(409, ["This report has no attached document, so there is nothing to publish."], report);
    if (report.publishedArchiveKey) {
      let present: boolean;
      try {
        present = await port.exists(report.publishedArchiveKey);
      } catch (error) {
        // Cannot tell whether the archive is there: keep the key and say so, never republish.
        const why = error instanceof Error ? error.message : String(error);
        return refuse(500, [`could not check whether archive ${report.publishedArchiveKey} is still in the library: ${why}`], report);
      }
      if (present) {
        return { ok: true, report, archiveKey: report.publishedArchiveKey, replayed: true };
      }
      // The archive it recorded is gone (deleted from disk, or by a route this manager did not
      // hear about). The operator pressed Publish, so publish it again rather than answering
      // with a key that leads nowhere.
      this.forgetArchive(report.publishedArchiveKey);
    }
    const built = await buildReportPage(report, this.stateDir);
    if (!built.ok) return refuse(built.status, built.problems, report);
    let companions: ReportCompanion[];
    try {
      companions = await readStoredReportCompanions(report, built.page, this.stateDir);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return refuse(500, [`could not read the files stored with this report: ${why}`], report);
    }
    const published = await port.publish({
      reportId: report.id,
      reportCreatedAt: report.createdAt,
      title: report.title,
      page: built.page,
      companions,
      documentName: report.document.name,
      session: { id: report.sessionId, name: report.author.name, taskId: report.taskId },
      repositoryLabel: report.repository ? basename(report.repository) : null,
    });
    if (!published.ok) return refuse(published.status, published.problems, this.getRow(id));
    openDb().prepare("UPDATE reports SET published_archive_key = ? WHERE id = ? AND published_archive_key IS NULL")
      .run(published.key, id);
    const stamped = this.getRow(id)!;
    this.registry.upsertReport(stamped);
    return { ok: true, report: stamped, archiveKey: stamped.publishedArchiveKey ?? published.key, replayed: published.replayed };
  }
}
