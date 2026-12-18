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
import { MEMORY_DIR } from "@shared/memory.ts";
import { canMessage } from "@shared/pane.ts";
import { retroTaskSessionId } from "@shared/retro-task.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import type { TaskOutcome } from "@shared/outcome-ledger.ts";
import type { PlanDecisionAnswer, ReviewItem, Session, Task } from "@shared/types.ts";
import {
  loadRetroStartTimes,
  retroFollowupForSource,
  retroPrPostureForTask,
  taskWorkEpisodeForSession,
} from "../db.ts";
import { listTaskOutcomes, outcomeLedgerEnabled } from "../outcome-ledger/read.ts";
import { decisionFormOf, taskOwningSession } from "./approval.ts";
import { resolveCaller, type ResolvedCaller } from "./caller.ts";
import { buildInbox, repoIdentityFor, taskRepoRoots, type RepoIdentity } from "./inbox.ts";
import { RETRO_ADD_OPTION, hasMemoryReviewShape, isRetroTask } from "./retro-review.ts";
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
 * A retro typed into a worker that then sits idle with no review filed has ended without proposing
 * anything: the retro packet makes a live worker start work within seconds. Read only when the ledger
 * (which would have said so) is off or silent.
 */
export const STALL_MS = 90_000;
/** The most recent tasks `+ Any task` lists, so the answer stays small. */
export const OTHERS_MAX = 40;

const REVIEW_NOT_WAITING = new Set<ReviewItem["status"]>(["superseded", "withdrawn", "orphaned", "snoozed"]);

/** What a retro is for: the task and the worker session it is about, and when its start was recorded. */
interface Subject {
  task: Task;
  session: Session;
  startedAt: number;
}

/** Who actually runs the retro: the worker itself (typed into), or a retro task of its own. */
interface Vehicle {
  task: Task;
  session: Session | undefined;
  /** A retro task, not the worker: its review is answered against that task. */
  isTask: boolean;
}

/** The sessions a retro was started for, each with the task it is about. A retro task is never the subject. */
function subjectsOf(deps: Pick<HomeDispatchDeps, "registry">): Subject[] {
  const starts = loadRetroStartTimes();
  const out: Subject[] = [];
  for (const [sessionId, startedAt] of starts) {
    const session = deps.registry.getSession(sessionId);
    if (!session) continue;
    const task = deps.registry.listTasks()
      .filter((candidate) => candidate.sessionId === sessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (task && !isRetroTask(task)) out.push({ task, session, startedAt });
  }
  return out;
}

/**
 * The retro task started for this worker, when its retro was not typed into it: the post-merge follow-up
 * the daemon linked to the source episode, else a task filed or dispatched for the worker, found by the
 * session its intent names.
 */
function retroTaskFor(deps: Pick<HomeDispatchDeps, "registry">, subject: Subject): Task | undefined {
  const binding = taskWorkEpisodeForSession(subject.session.id);
  const relation = binding ? retroFollowupForSource(binding.taskId, binding.episodeId) : null;
  const linked = relation ? deps.registry.getTask(relation.retroTaskId) : undefined;
  if (linked) return linked;
  return deps.registry.listTasks()
    .filter((task) => retroTaskSessionId(task) === subject.session.id && task.createdAt >= subject.startedAt - 1_000)
    .sort((a, b) => b.createdAt - a.createdAt)[0];
}

function vehicleOf(deps: Pick<HomeDispatchDeps, "registry">, subject: Subject): Vehicle {
  const retroTask = retroTaskFor(deps, subject);
  if (!retroTask) return { task: subject.task, session: subject.session, isTask: false };
  return { task: retroTask, session: retroTask.sessionId ? deps.registry.getSession(retroTask.sessionId) : undefined, isTask: true };
}

/** The retro's memory reviews, oldest first: those its vehicle filed (after the start, when it is the worker itself). */
function memoryReviews(deps: Pick<HomeDispatchDeps, "registry">, vehicle: Vehicle, startedAt: number): ReviewItem[] {
  if (!vehicle.session) return [];
  return deps.registry.reviewsFor(vehicle.session.id)
    .filter((review) => hasMemoryReviewShape(review) && (vehicle.isTask || review.createdAt >= startedAt) && !REVIEW_NOT_WAITING.has(review.status))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** What one decision's answer means for its memory. Free text wins over an option, as the retro skill says. */
function decisionOf(answer: PlanDecisionAnswer | undefined): RetroMemoryDecision {
  if (!answer) return "skip";
  if ((answer.other ?? "").trim() !== "") return "rewrite";
  return answer.selected.includes(RETRO_ADD_OPTION) ? "commit" : "skip";
}

/** The ledger's settled entry for this retro: the newest of the task's rows settled after the retro started. */
function settledOutcome(taskId: string, startedAt: number): TaskOutcome | undefined {
  if (!outcomeLedgerEnabled()) return undefined;
  try {
    return listTaskOutcomes({ task: taskId, limit: 5 }).outcomes.find((row) => row.outcome !== null && (row.settledAt ?? 0) >= startedAt);
  } catch {
    // A ledger that cannot be read leaves the stage to what the review and the worker say.
    return undefined;
  }
}

const memoryFile = (id: string): string => `${MEMORY_DIR}/${id}.md`;

/** Each memory of the answered review, with what became of it; the ledger's own paths replace the guessed ones. */
function memoriesOf(review: ReviewItem | undefined, outcome: TaskOutcome | undefined): HomeDispatchRetroBandMemory[] {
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
        file: verdict === "skip" ? null : lessonPath(decision.id) ?? memoryFile(decision.id),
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
function landedOf(subject: Subject, vehicle: Vehicle, outcome: TaskOutcome | undefined): NonNullable<HomeDispatchRetroBandDone["landed"]> {
  const url = vehicle.isTask
    ? vehicle.session?.prUrl ?? vehicle.task.outcomeUrl ?? outcome?.lessons.find((lesson) => lesson.prUrl)?.prUrl ?? null
    : outcome?.workPr?.url ?? subject.session.prUrl ?? null;
  const number = url ? prNumber(url) : null;
  return {
    branch: (vehicle.isTask ? vehicle.session?.gitBranch : subject.session.gitBranch) ?? null,
    pullRequest: url && number !== null ? { number, url } : null,
    followUp: vehicle.isTask,
  };
}

/** Why nothing was written, in plain words. */
function nothingWhy(review: ReviewItem | undefined, memories: readonly HomeDispatchRetroBandMemory[], outcome: TaskOutcome | undefined): string {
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
  return (vehicle.isTask && isTerminalTask(vehicle.task.status)) || vehicle.session?.state === "exited";
}

/** Reads where one started retro stands from the signals above, newest evidence first. */
export function readRetro(deps: Pick<HomeDispatchDeps, "registry">, subject: Subject, now: number): Read {
  const vehicle = vehicleOf(deps, subject);
  const reviews = memoryReviews(deps, vehicle, subject.startedAt);
  const review = reviews.at(-1);
  const outcome = settledOutcome(subject.task.id, subject.startedAt);
  const done = (stageAt: number): Read => {
    const memories = memoriesOf(review?.status === "pending" ? undefined : review, outcome);
    const wrote = memories.some((memory) => memory.decision !== "skip");
    return {
      stage: "done",
      stageAt,
      review: null,
      done: { memories, landed: wrote ? landedOf(subject, vehicle, outcome) : null, nothing: wrote ? null : nothingWhy(review, memories, outcome) },
    };
  };

  if (outcome) return done(outcome.settledAt ?? subject.startedAt);
  if (review?.status === "pending") {
    return { stage: "review", stageAt: review.createdAt, review: answerableReview(deps, review), done: null };
  }
  if (review) {
    const resolvedAt = review.resolvedAt ?? review.createdAt;
    const writes = memoriesOf(review, undefined).some((memory) => memory.decision !== "skip");
    const working = vehicle.session?.state === "working" || now - resolvedAt < COMMIT_GRACE_MS;
    if (writes && working && !vehicleEnded(vehicle)) return { stage: "committing", stageAt: resolvedAt, review: null, done: null };
    return done(resolvedAt);
  }
  if (vehicleEnded(vehicle)) return done(vehicle.task.completedAt ?? subject.startedAt);
  if (vehicle.session?.state === "working") return { stage: "drafting", stageAt: subject.startedAt, review: null, done: null };
  if (!vehicle.isTask && now - subject.startedAt > STALL_MS) return done(subject.startedAt);
  return { stage: "started", stageAt: subject.startedAt, review: null, done: null };
}

function retroOf(subject: Subject, identity: RepoIdentity, read: Read, offer: { because: string[]; startsAs: "typed" | "session" | null } = { because: [], startsAs: null }): HomeDispatchRetroBandRetro {
  return {
    id: subject.task.id,
    title: subject.task.title,
    worker: subject.session.name,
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
function startsAs(session: Session): "typed" | "session" {
  const binding = taskWorkEpisodeForSession(session.id);
  const merged = binding ? retroPrPostureForTask(binding.taskId)?.kind === "merged" : false;
  return merged || session.state === "exited" || !canMessage(session) ? "session" : "typed";
}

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
  const started = subjectsOf(deps);
  const startedTaskIds = new Set(started.map((subject) => subject.task.id));

  const retros: HomeDispatchRetroBandRetro[] = [];
  const finished: HomeDispatchRetroBandRetro[] = [];
  for (const subject of started) {
    const read = readRetro(deps, subject, now);
    (read.stage === "done" ? finished : retros).push(retroOf(subject, identityOf(subject.task), read));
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
    if (!task || isRetroTask(task)) continue;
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
