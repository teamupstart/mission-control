import type { Handler } from "hono";
import {
  HomeDispatchRetroBandQuerySchema,
  RETRO_BAND_HISTORY_DEFAULT,
  type HomeDispatchRetroBand,
  type HomeDispatchRetroBandDone,
  type HomeDispatchRetroBandMemory,
  type HomeDispatchRetroBandRetro,
  type HomeDispatchRetroBandReview,
  type HomeDispatchRetroBandTask,
  type RetroBandStage,
  type RetroMemoryDecision,
} from "@shared/home-dispatch-retro-band.ts";
import { memoryTitleOf } from "@shared/decision-form-text.ts";
import { canMessage } from "@shared/pane.ts";
import { RETRO_ADD_OPTION, retroMemoryFile, retroTaskSessionId } from "@shared/retro-task.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import type { OutcomeReason, TaskOutcome } from "@shared/outcome-ledger.ts";
import type { PlanDecisionAnswer, ReviewItem, Session, Task } from "@shared/types.ts";
import {
  retroFollowupForSource,
  retroPrPostureForTask,
  taskWorkEpisodeForTask,
  taskWorkEpisodeForSession,
} from "../db.ts";
import { NO_CHANGE_SETTLEMENT, REPORT_SETTLEMENT } from "../outcome-ledger/classify.ts";
import { listTaskOutcomes, outcomeLedgerEnabled } from "../outcome-ledger/read.ts";
import { retroReportForOutcome, waitingRetroReportForReview } from "../outcome-ledger/store.ts";
import { decisionFormOf, taskOwningSession } from "./approval.ts";
import { resolveCaller, type ResolvedCaller } from "./caller.ts";
import { buildInbox, repoIdentityFor, taskRepoRoots, type RepoIdentity } from "./inbox.ts";
import { hasMemoryReviewShape, isRetroTask, loadRetroKnown, type RetroKnown } from "./retro-review.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// `GET /dispatch/retros`: what the retro band above the Claude Code prompt draws
// (`/mission-control-retros`). A pure read, behind Headless mode as every `/dispatch` route is. It
// builds nothing of its own: the offers are the inbox's `retro` block (the one offer rule), a retro's
// start is the record the retro route writes, its worker and review are the registry's, and its outcome
// is the outcome ledger's. The retro skill reports nothing extra, so every stage below is read from
// something the daemon already holds.

/**
 * A review answered a moment ago with a memory to write is still being committed, even when the worker
 * has not shown as working yet: the answer reaches it as a message, and its turn begins a little after.
 */
export const COMMIT_GRACE_MS = 15_000;
/**
 * A retro typed into a worker that then sits IDLE, with no review filed, for this long has ended without
 * proposing anything: the retro packet makes a live worker start work within seconds. The clock runs only
 * while the worker is idle (never while it waits on a permission prompt or a question) and from when it
 * went quiet, so a worker that is working or waiting on someone is never read as finished.
 */
export const STALL_MS = 90_000;

/**
 * How long a worker may sit idle after its answer, with the ledger on and nothing reported, before the retro is
 * read as ended without confirming its memories. Long enough for a commit and a push; not forever.
 */
export const COMMIT_IDLE_MS = 10 * 60_000;
/** The most recent tasks `+ Any task` lists, so the answer stays small. */
export const OTHERS_MAX = 40;

const REVIEW_NOT_WAITING = new Set<ReviewItem["status"]>(["superseded", "withdrawn", "orphaned", "snoozed"]);

/** What a retro is for: the task and the worker session it is about, and when its start was recorded. */
interface Subject {
  task: Task;
  /** The worker's id, which its row's removal does not take. */
  sessionId?: string;
  /** The worker, while its row exists. A retro task keeps its review waiting after the worker has gone. */
  session: Session | undefined;
  startedAt: number;
  /** The retro task linked to this start as it was created; null for a retro typed into the worker, and for a start from before the link. */
  retroTaskId?: string | null;
}

/** The worker's id: the one recorded, else its row's. */
const workerIdOf = (subject: Subject): string => subject.sessionId ?? subject.session?.id ?? "";

/** Who actually runs the retro: the worker itself (typed into), or a retro task of its own. */
interface Vehicle {
  task: Task;
  session: Session | undefined;
  /** A retro task, not the worker: its review is answered against that task. */
  isTask: boolean;
  /** The start names a retro task that no longer exists, so the retro cannot be running. */
  missing?: boolean;
}

/** The sessions a retro was started for, each with the task it is about. A retro task is never the subject. */
function subjectsOf(deps: Pick<HomeDispatchDeps, "registry">, known: RetroKnown): Subject[] {
  const { starts } = known;
  // The task each session was working when its retro started, found in one pass over the tasks: the newest
  // one created by then, else (the task was filed after) the newest there is.
  const owning = new Map<string, Task>();
  const newest = new Map<string, Task>();
  const newer = (held: Task | undefined, task: Task): boolean => !held || task.updatedAt > held.updatedAt;
  for (const task of deps.registry.listTasks()) {
    const start = task.sessionId ? starts.get(task.sessionId) : undefined;
    if (!task.sessionId || !start) continue;
    if (newer(newest.get(task.sessionId), task)) newest.set(task.sessionId, task);
    if ((task.dispatchedAt ?? task.createdAt) <= start.startedAt && newer(owning.get(task.sessionId), task)) owning.set(task.sessionId, task);
  }
  const out: Subject[] = [];
  for (const [sessionId, start] of starts) {
    const session = deps.registry.getSession(sessionId);
    // Removing a worker clears its task's session id, so a retro task that outlived it finds the task it was
    // about through the durable work binding.
    const bound = session ? undefined : taskWorkEpisodeForSession(sessionId)?.taskId;
    const task = owning.get(sessionId) ?? newest.get(sessionId) ?? (bound ? deps.registry.getTask(bound) : undefined);
    // A worker whose row has gone still counts when its retro task is linked: that task's review waits on the person.
    if (task && (session || start.retroTaskId) && !isRetroTask(task, known)) out.push({ task, sessionId, session, startedAt: start.startedAt, retroTaskId: start.retroTaskId });
  }
  return out;
}

/** How far before its recorded start a retro task of an older start may have been created and still be linked by its intent. */
const LEGACY_LINK_WINDOW_MS = 5 * 60_000;

/**
 * The retro task started for this worker, when its retro was not typed into it: the task the start was
 * linked to as it was created, else the post-merge follow-up the daemon linked to the source episode, else
 * (a start recorded before the link existed) a task filed or dispatched for the worker, found by the session
 * its intent names.
 */
function retroTaskFor(deps: Pick<HomeDispatchDeps, "registry">, subject: Subject): Task | undefined {
  const direct = subject.retroTaskId ? deps.registry.getTask(subject.retroTaskId) : undefined;
  if (direct) return direct;
  const binding = taskWorkEpisodeForSession(workerIdOf(subject));
  const relation = binding ? retroFollowupForSource(binding.taskId, binding.episodeId) : null;
  const linked = relation ? deps.registry.getTask(relation.retroTaskId) : undefined;
  if (linked) return linked;
  if (subject.retroTaskId) return undefined;
  return deps.registry.listTasks()
    .filter((task) => retroTaskSessionId(task) === workerIdOf(subject) && task.createdAt >= subject.startedAt - LEGACY_LINK_WINDOW_MS)
    .sort((a, b) => b.createdAt - a.createdAt)[0];
}

function vehicleOf(deps: Pick<HomeDispatchDeps, "registry">, subject: Subject): Vehicle {
  const retroTask = retroTaskFor(deps, subject);
  if (!retroTask && subject.retroTaskId) return { task: subject.task, session: undefined, isTask: true, missing: true };
  if (!retroTask) return { task: subject.task, session: subject.session, isTask: false };
  return { task: retroTask, session: retroTask.sessionId ? deps.registry.getSession(retroTask.sessionId) : undefined, isTask: true };
}

/** The retro's memory reviews, oldest first: those its vehicle filed (after the start, when it is the worker itself). */
function memoryReviews(deps: Pick<HomeDispatchDeps, "registry">, vehicle: Vehicle, startedAt: number): ReviewItem[] {
  // A retro task's session row may be gone while its review is not: the work binding still names the session.
  const sessionId = vehicle.session?.id ?? (vehicle.isTask && !vehicle.missing ? taskWorkEpisodeForTask(vehicle.task.id)?.sessionId : undefined);
  if (!sessionId) return [];
  return deps.registry.reviewsFor(sessionId)
    .filter((review) => hasMemoryReviewShape(review) && (vehicle.isTask || review.createdAt >= startedAt) && !REVIEW_NOT_WAITING.has(review.status))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** What one decision's answer means for its memory. Free text wins over an option, as the retro skill says. */
function decisionOf(answer: PlanDecisionAnswer | undefined): RetroMemoryDecision {
  if (!answer) return "skip";
  if ((answer.other ?? "").trim() !== "") return "rewrite";
  return answer.selected.includes(RETRO_ADD_OPTION) ? "commit" : "skip";
}

/** The ledger reasons a retro itself settles a row with: a retro report's results, or a follow-up that completed with no change. */
const RETRO_SETTLEMENT_REASONS: ReadonlySet<OutcomeReason> = new Set([
  ...Object.values(REPORT_SETTLEMENT).map((settlement) => settlement.reason),
  NO_CHANGE_SETTLEMENT.reason,
]);

/**
 * Whether a ledger row was settled BY this retro. A work task's own completion settles its row too (a
 * clean completion with no lesson to propose, say), and that says nothing of a retro that is still
 * drafting or waiting on its review: only a retro report or a no-change follow-up does, and a row that
 * names a different review is another retro's.
 */
function settledByRetro(row: TaskOutcome, startedAt: number, review: ReviewItem | undefined): boolean {
  if (row.outcome === null || (row.settledAt ?? 0) < startedAt) return false;
  if (!RETRO_SETTLEMENT_REASONS.has(row.reason) && !retroReportForOutcome(row.id)) return false;
  return row.reviewId === null || review === undefined || row.reviewId === review.id;
}

/**
 * The ledger's entry this retro settled. A typed retro reports against the worker's own task; a retro task
 * reports against its own row, or, as a post-merge follow-up, against its source task's row (which then
 * names the follow-up as `retroTaskId`).
 */
function settledOutcome(subject: Subject, vehicle: Vehicle, review: ReviewItem | undefined): TaskOutcome | undefined {
  if (!outcomeLedgerEnabled()) return undefined;
  const rowsOf = (taskId: string): TaskOutcome[] => {
    try {
      return listTaskOutcomes({ task: taskId, limit: 5 }).outcomes;
    } catch {
      // A ledger that cannot be read leaves the stage to what the review and the worker say.
      return [];
    }
  };
  const rows = vehicle.isTask
    ? [...rowsOf(vehicle.task.id), ...rowsOf(subject.task.id).filter((row) => row.retroTaskId === vehicle.task.id)]
    : rowsOf(subject.task.id);
  return rows.find((row) => settledByRetro(row, subject.startedAt, review));
}

/**
 * What the ledger knows of what a retro wrote: its settled row, or a report the retro filed that waits for
 * its task's completion to attach. Only the parts the band reads.
 */
interface Written {
  lessons: ReadonlyArray<{ path: string; prUrl?: string | null }>;
  workPr?: { url: string } | null;
  reason?: string;
}

/** A report this review's retro filed that no completion has attached yet: proof the memories were written. */
function waitingReport(review: ReviewItem | undefined): Written | undefined {
  if (!review) return undefined;
  try {
    const report = waitingRetroReportForReview(review.id);
    return report ? { lessons: report.lessons.map((lesson) => ({ path: lesson.path, prUrl: null })) } : undefined;
  } catch {
    return undefined;
  }
}

/** Each memory of the answered review, with what became of it; the ledger's own paths replace the guessed ones. */
function memoriesOf(review: ReviewItem | undefined, outcome: Written | undefined): HomeDispatchRetroBandMemory[] {
  const lessonPath = (id: string): string | undefined => outcome?.lessons.find((lesson) => lesson.path.endsWith(`/${id}.md`))?.path;
  if (review?.decisions && review.decisions.length > 0) {
    const dismissed = review.status === "dismissed";
    return review.decisions.map((decision) => {
      const answer = dismissed ? undefined : review.selections?.find((selection) => selection.decisionId === decision.id);
      const verdict = decisionOf(answer);
      return {
        id: decision.id,
        title: memoryTitleOf(review.body, decision),
        decision: verdict,
        file: verdict === "skip" ? null : lessonPath(decision.id) ?? retroMemoryFile(decision.id),
      };
    });
  }
  return (outcome?.lessons ?? []).map((lesson) => {
    const id = lesson.path.split("/").at(-1)?.replace(/\.md$/, "") ?? lesson.path;
    return { id, title: id, decision: "commit" as const, file: lesson.path };
  });
}

const prNumber = (url: string): number | null => {
  const match = /\/pull\/(\d+)(?:[/?#].*)?$/.exec(url);
  return match ? Number(match[1]) : null;
};

/** Where the memories landed: the work pull request's branch, or the retro task's own pull request. */
function landedOf(subject: Subject, vehicle: Vehicle, outcome: Written | undefined): NonNullable<HomeDispatchRetroBandDone["landed"]> {
  const url = vehicle.isTask
    ? vehicle.session?.prUrl ?? vehicle.task.outcomeUrl ?? outcome?.lessons.find((lesson) => lesson.prUrl)?.prUrl ?? null
    : outcome?.workPr?.url ?? subject.session?.prUrl ?? null;
  const number = url ? prNumber(url) : null;
  return {
    branch: (vehicle.isTask ? vehicle.session?.gitBranch : subject.session?.gitBranch) ?? null,
    pullRequest: url && number !== null ? { number, url } : null,
    followUp: vehicle.isTask,
  };
}

/** Why nothing was written, in plain words. */
function nothingWhy(review: ReviewItem | undefined, memories: readonly HomeDispatchRetroBandMemory[], outcome: Written | undefined): string {
  if (review?.status === "dismissed") return "you dismissed the review, so nothing was written";
  if (memories.length > 0) return "you skipped every memory, so nothing was written";
  if (outcome?.reason === "nothing-to-propose") return "the retro found nothing worth keeping";
  return "the retro ended without proposing memories";
}

interface Read {
  stage: RetroBandStage;
  stageAt: number;
  review: HomeDispatchRetroBandReview | null;
  done: HomeDispatchRetroBandDone | null;
}

/** The review as the band answers it: the task that owns its session, and the form the pane's own rules build. */
function answerableReview(deps: Pick<HomeDispatchDeps, "registry">, review: ReviewItem): HomeDispatchRetroBandReview | null {
  const owner = taskOwningSession(deps, review.sessionId, review.createdAt);
  const form = decisionFormOf(review);
  return owner && "task" in owner && !("unestablished" in owner) && form ? { taskId: owner.task.id, reviewId: review.id, form } : null;
}

/** Whether the worker or retro task has ended, so nothing more will come of the retro. */
function vehicleEnded(vehicle: Vehicle): boolean {
  return vehicle.missing === true || (vehicle.isTask && isTerminalTask(vehicle.task.status)) || vehicle.session?.state === "exited";
}

/**
 * How long a worker has been idle: from the later of the retro's start and its last activity, and only while it
 * is idle. A worker waiting on a permission prompt or a question is waiting on someone, not finished.
 */
function idleForMs(session: Session | undefined, startedAt: number, now: number): number {
  if (session?.state !== "idle") return 0;
  return Math.max(0, now - Math.max(startedAt, session.lastActivity ?? 0));
}

/** Reads where one started retro stands from the signals above, newest evidence first. */
export function readRetro(deps: Pick<HomeDispatchDeps, "registry">, subject: Subject, now: number): Read {
  const vehicle = vehicleOf(deps, subject);
  const reviews = memoryReviews(deps, vehicle, subject.startedAt);
  const review = reviews.at(-1);
  // A review still waiting on the person outranks everything the ledger says: the work task's own
  // completion settles its row long before the retro's review is answered.
  if (review?.status === "pending") {
    return { stage: "review", stageAt: review.createdAt, review: answerableReview(deps, review), done: null };
  }
  const settled = settledOutcome(subject, vehicle, review);
  const waiting = settled || !outcomeLedgerEnabled() ? undefined : waitingReport(review);
  const outcome: Written | undefined = settled ?? waiting;
  // With the ledger on, a retro that ended without settling its row never recorded its memories as written,
  // so an answered "add" is not shown as committed. With the ledger off the answers are all there is to go on.
  const confirmed = outcome !== undefined || !outcomeLedgerEnabled();
  const done = (stageAt: number): Read => {
    const memories = memoriesOf(review, outcome).map((memory) => (confirmed ? memory : { ...memory, file: null }));
    const wrote = memories.some((memory) => memory.decision !== "skip");
    if (wrote && !confirmed) {
      return { stage: "done", stageAt, review: null, done: { memories, landed: null, nothing: "the retro ended before the memories were recorded as written" } };
    }
    return {
      stage: "done",
      stageAt,
      review: null,
      done: { memories, landed: wrote ? landedOf(subject, vehicle, outcome) : null, nothing: wrote ? null : nothingWhy(review, memories, outcome) },
    };
  };

  if (settled) return done(settled.settledAt ?? subject.startedAt);
  if (review) {
    const resolvedAt = review.resolvedAt ?? review.createdAt;
    const writes = memoriesOf(review, undefined).some((memory) => memory.decision !== "skip");
    const working = vehicle.session?.state === "working" || now - resolvedAt < COMMIT_GRACE_MS;
    // With the ledger on, the retro is committing until it reports what it wrote: a report that waits for its task's
    // completion counts, and so does the retro ending.
    const unreported = outcomeLedgerEnabled() && waiting === undefined;
    // Unreported work ends with a work task that finished AFTER the answer (one that had finished before is the
    // common case of a retro typed into finished work), or after the worker has sat idle for COMMIT_IDLE_MS.
    // A worker waiting on a permission prompt or a question is waiting on someone, so it is never abandoned.
    const workEndedAfterAnswer = !vehicle.isTask && isTerminalTask(subject.task.status) && (subject.task.completedAt ?? 0) > resolvedAt;
    const waitingOnPerson = vehicle.session?.state === "awaiting_input";
    const abandoned = unreported && !waitingOnPerson && (workEndedAfterAnswer || idleForMs(vehicle.session, resolvedAt, now) > COMMIT_IDLE_MS);
    if (writes && (working || (unreported && !abandoned)) && !vehicleEnded(vehicle)) return { stage: "committing", stageAt: resolvedAt, review: null, done: null };
    return done(resolvedAt);
  }
  if (vehicleEnded(vehicle)) return done(vehicle.task.completedAt ?? subject.startedAt);
  // Filed in the backlog and not started: nothing is running yet, so there is no stage to time.
  if (vehicle.isTask && vehicle.task.status === "backlog") return { stage: "offered", stageAt: vehicle.task.createdAt, review: null, done: null };
  if (vehicle.session?.state === "working") return { stage: "drafting", stageAt: subject.startedAt, review: null, done: null };
  if (!vehicle.isTask && idleForMs(vehicle.session, subject.startedAt, now) > STALL_MS) return done(subject.startedAt);
  return { stage: "started", stageAt: subject.startedAt, review: null, done: null };
}

function retroOf(subject: Subject, identity: RepoIdentity, read: Read, offer: { because: string[]; startsAs: HomeDispatchRetroBandRetro["startsAs"] } = { because: [], startsAs: null }): HomeDispatchRetroBandRetro {
  return {
    id: subject.task.id,
    title: subject.task.title,
    worker: subject.session?.name ?? subject.task.title,
    repoRoot: identity.repoRoot,
    repoName: identity.repoName,
    inThisRepo: identity.inThisRepo,
    stage: read.stage,
    stageAt: read.stageAt,
    because: offer.because,
    startsAs: offer.startsAs,
    review: read.review,
    done: read.done,
  };
}

/**
 * What starting an offered retro will do, as `runRetro` decides it: a merged pull request moves the retro
 * into a task of its own, and a worker that cannot be typed into gets one too; any other live worker is
 * typed into.
 */
function startsAs(session: Session): "typed" | "session" | "followUp" {
  const binding = taskWorkEpisodeForSession(session.id);
  if (binding && retroPrPostureForTask(binding.taskId)?.kind === "merged") return "followUp";
  return session.state === "exited" || !canMessage(session) ? "session" : "typed";
}

/** The offer of a retro already filed in the backlog: starting it runs that task now, filing no second. */
const BACKLOG_OFFER = { because: ["its retro is filed in the backlog and has not started"], startsAs: "backlog" } as const;

const newestFirst = <T extends { inThisRepo: boolean }>(key: (item: T) => number) => (a: T, b: T): number =>
  Number(b.inThisRepo) - Number(a.inThisRepo) || key(b) - key(a);

/**
 * The band's answer for one caller: the offers (the inbox's `retro` blocks) and the retros under way,
 * the newest finished ones, and the finished tasks nobody was offered a retro for.
 */
export function buildRetroBand(
  deps: Pick<HomeDispatchDeps, "registry" | "workflows">,
  resolved: ResolvedCaller,
  history: number,
  now: number = Date.now(),
): HomeDispatchRetroBand {
  const { caller } = resolved;
  const identityOf = (task: Task) => repoIdentityFor(caller, { roots: taskRepoRoots(task) });
  const known = loadRetroKnown();
  const started = subjectsOf(deps, known);
  const startedTaskIds = new Set(started.map((subject) => subject.task.id));

  const retros: HomeDispatchRetroBandRetro[] = [];
  const finished: HomeDispatchRetroBandRetro[] = [];
  for (const subject of started) {
    const read = readRetro(deps, subject, now);
    const offer = read.stage === "offered" ? { because: [...BACKLOG_OFFER.because], startsAs: BACKLOG_OFFER.startsAs } : undefined;
    (read.stage === "done" ? finished : retros).push(retroOf(subject, identityOf(subject.task), read, offer));
  }

  const items = buildInbox(deps, resolved, now).items;
  const offered = new Set<string>();
  for (const item of items) {
    if (!item.retro || startedTaskIds.has(item.taskId)) continue;
    const task = deps.registry.getTask(item.taskId);
    const session = task?.sessionId ? deps.registry.getSession(task.sessionId) : undefined;
    if (!task || !session) continue;
    offered.add(task.id);
    retros.push(retroOf({ task, session, startedAt: now }, identityOf(task), { stage: "offered", stageAt: item.changedAt, review: null, done: null }, { because: item.retro.because, startsAs: startsAs(session) }));
  }

  const others: HomeDispatchRetroBandTask[] = [];
  for (const item of items) {
    if (item.resident || item.state === "queued" || item.state === "shelved" || item.taskId.startsWith("review:")) continue;
    if (offered.has(item.taskId) || startedTaskIds.has(item.taskId)) continue;
    const task = deps.registry.getTask(item.taskId);
    if (!task || !isTerminalTask(task.status) || isRetroTask(task, known)) continue;
    const session = task.sessionId ? deps.registry.getSession(task.sessionId) : undefined;
    others.push({
      taskId: task.id,
      title: task.title,
      worker: session?.name ?? task.title,
      repoRoot: item.repoRoot ?? null,
      repoName: item.repoName ?? null,
      inThisRepo: item.inThisRepo ?? false,
      changedAt: item.changedAt,
      unavailable: session ? null : "it has no worker session to run a retro from",
    });
  }

  return {
    retros: retros.sort(newestFirst((retro) => retro.stageAt)),
    history: finished.sort(newestFirst((retro) => retro.stageAt)).slice(0, history),
    others: others.sort(newestFirst((task) => task.changedAt)).slice(0, OTHERS_MAX),
  };
}

/** `GET /dispatch/retros?session=&repo=&history=N`. */
export const retroBandHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const query = HomeDispatchRetroBandQuerySchema.safeParse(c.req.query());
  if (!query.success) return c.json({ error: "invalid query" }, 400);
  const outcome = await resolveCaller(deps, c, { sessionId: query.data.session, repo: query.data.repo });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  return c.json(buildRetroBand(deps, outcome.resolved, query.data.history ?? RETRO_BAND_HISTORY_DEFAULT));
};
