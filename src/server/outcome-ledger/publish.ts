import { OUTCOME_LEDGER_FLAG_ID } from "@shared/outcome-ledger.ts";
import {
  episodePullRequest,
  getTask,
  inTransaction,
  loadInspectorInspection,
  pullRequestKey,
  taskWorkEpisodeForTask,
  type EpisodePullRequest,
} from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { parsePrUrl } from "../inspector/github.ts";
import { unref } from "../util/timers.ts";
import { readLessonAtMerge } from "./git.ts";
import { onWorkEpisodeMerged } from "./merge-signal.ts";
import {
  LESSON_ABSENT_AT_MERGE,
  LESSON_CONTENT_CHANGED,
  LESSON_MERGE_COMMIT_UNKNOWN,
  LESSON_STILL_PRESENT,
  LESSON_TOO_LARGE_AT_MERGE,
  SETTLED_PUBLICATION_PROBLEMS,
  hasProblem,
  withProblem,
} from "./problems.ts";
import {
  noteLessonPublication,
  publishLesson,
  unpublishedLessons,
  type LessonDraft,
  type PublicationCandidate,
  type RetroReport,
} from "./store.ts";

// Publication: a `committed` lesson becomes `published` when the pull request carrying its commit
// merges, and the file is read at the merge commit. Driven by the merge tracking Mission Control
// already has: `markWorkEpisodeMerged` raises `noteWorkEpisodeMerged`, the completion that attaches
// a report queues its own lessons, and a sweep at daemon start and every ten minutes covers any
// evaluation that was lost. Every evaluation runs off the path that queued it, so neither a merge
// stamp nor a completion ever waits for git. Only while the `outcome-ledger` flag is on. See
// `docs/outcome-ledger.md#the-receipt`.

/** How often the restart-safe sweep runs. */
export const LESSON_SWEEP_INTERVAL_MS = 10 * 60_000;
/** The most lessons one sweep reads. A targeted evaluation reads every lesson it names. */
export const LESSON_SWEEP_LIMIT = 50;
/** How long after its merge a lesson waits for a readable merge commit before giving up. */
export const MERGE_COMMIT_WAIT_MS = 7 * 24 * 60 * 60_000;

// ---- the carrying pull request ----

/** What finds a lesson's carrying pull request: who reported it, from which episode, where. */
export interface CarrierRef {
  repoRoot: string;
  /** The outcome row's repository, used when the reporting task no longer exists. */
  outcomeRepoRoot: string;
  reporterTaskId: string | null;
  carrierEpisodeId: string | null;
}

/**
 * The pull request that carries a lesson's commit: the one the reporting task's work episode
 * opened in the lesson's repository. That is the binding's pull request for the task's primary
 * repository, or the `work_episode_prs` row for an attached one. For an in-session retro the
 * reporter is the task that did the work, so this is its work pull request; for a post-merge
 * follow-up it is the follow-up's own pull request. The episode is the one recorded when the
 * report was filed, or the reporter's current episode for a report that recorded none.
 */
export function carryingPullRequest(ref: CarrierRef): EpisodePullRequest | null {
  if (ref.reporterTaskId === null) return null;
  const episodeId = ref.carrierEpisodeId ?? taskWorkEpisodeForTask(ref.reporterTaskId)?.episodeId ?? null;
  if (episodeId === null) return null;
  const primaryRoot = getTask(ref.reporterTaskId)?.repoRoot ?? ref.outcomeRepoRoot;
  return episodePullRequest(ref.reporterTaskId, episodeId, ref.repoRoot === primaryRoot ? null : ref.repoRoot);
}

/** The carrying pull request's url for a report's lesson at attachment, when it exists yet. */
export function lessonPrUrlOf(report: Pick<RetroReport, "reporterTaskId">, outcomeRepoRoot: string): (lesson: LessonDraft) => string | null {
  return (lesson) => carryingPullRequest({
    repoRoot: lesson.repoRoot,
    outcomeRepoRoot,
    reporterTaskId: report.reporterTaskId,
    carrierEpisodeId: lesson.carrierEpisodeId ?? null,
  })?.prUrl ?? null;
}

// ---- evaluation ----

/** Which lessons an evaluation looks at. An empty filter is the sweep: every candidate. */
export interface PublicationFilter {
  /** Lessons carried by these pull requests (any spelling). */
  prUrls?: readonly string[];
  /** Lessons of these outcome rows: a completion that just attached a report. */
  outcomeIds?: readonly string[];
}

export interface PublicationResult {
  published: number;
  /** Lessons that stay `committed` with a problem that settles them. */
  settled: number;
  /** Lessons left for a later evaluation: no merge commit yet, or git could not answer. */
  waiting: number;
}

/**
 * Evaluate the `committed`, unpublished lessons the filter names whose carrying pull request
 * has merged: every one a targeted filter names, or for the sweep (an empty filter) at most
 * `LESSON_SWEEP_LIMIT`, rotating so that lessons left waiting go to the back. A lesson whose pull
 * request is open, or closed unmerged, is not evaluated and stays `committed`.
 *
 * - With no merge commit known yet (neither merge tracking nor the Inspector has one), the lesson
 *   waits for the sweep; a week after the merge it records `merge commit unknown` and is no longer
 *   swept. A merge commit git cannot read (missing even after a fetch, or a fetch or read that
 *   fails, which is logged) waits the same week and then settles the same way.
 * - An added or updated lesson publishes with the sha256 of its file at the merge commit, and
 *   records `content changed after approval` when that differs from the approved bytes. A file
 *   missing or oversized at the merge settles it as `committed` with the problem.
 * - A removed lesson publishes when its path is absent at the merge commit, and settles with
 *   `file still present at merge` when it is not.
 */
export async function evaluateLessonPublication(filter: PublicationFilter = {}, now = Date.now()): Promise<PublicationResult> {
  const result: PublicationResult = { published: 0, settled: 0, waiting: 0 };
  if (!featureEnabled(OUTCOME_LEDGER_FLAG_ID)) return result;
  const wantedPrs = new Set((filter.prUrls ?? []).map(pullRequestKey));
  const wantedOutcomes = new Set(filter.outcomeIds ?? []);
  const sweep = filter.prUrls === undefined && filter.outcomeIds === undefined;

  let due: Array<{ lesson: PublicationCandidate; carrier: EpisodePullRequest & { mergedAt: number } }> = [];
  for (const lesson of unpublishedLessons()) {
    if (SETTLED_PUBLICATION_PROBLEMS.some((problem) => hasProblem(lesson.receiptProblem, problem))) continue;
    const carrier = carryingPullRequest(lesson);
    if (!carrier || carrier.mergedAt === null) continue;
    if (!sweep && !wantedOutcomes.has(lesson.outcomeId) && !wantedPrs.has(pullRequestKey(carrier.prUrl))) continue;
    due.push({ lesson, carrier: { ...carrier, mergedAt: carrier.mergedAt } });
  }
  // A targeted evaluation (a merge stamp, an attachment) reads every lesson it names. The sweep
  // reads at most `LESSON_SWEEP_LIMIT`, those that waited longest ago first (a lesson never seen
  // waiting counts as waiting at 0, and ties keep oldest-first order). A lesson left waiting goes
  // to the back, so lessons that keep waiting for a week cannot hold the batch, and every merged
  // lesson is read within a few sweeps however many wait ahead of it.
  if (sweep) {
    // The sweep sees every candidate, so it also forgets lessons that are no longer waiting.
    const live = new Set(due.map(({ lesson }) => lessonKey(lesson)));
    for (const key of lastWaitedAt.keys()) if (!live.has(key)) lastWaitedAt.delete(key);
    due = due
      .map((entry, order) => ({ entry, order, waited: lastWaitedAt.get(lessonKey(entry.lesson)) ?? 0 }))
      .sort((a, b) => a.waited - b.waited || a.order - b.order)
      .slice(0, LESSON_SWEEP_LIMIT)
      .map(({ entry }) => entry);
  }

  for (const { lesson, carrier } of due) {
    let outcome: keyof PublicationResult;
    try {
      outcome = await evaluateOne(lesson, carrier, now);
    } catch (error) {
      outcome = "waiting";
      console.error("[outcome-ledger] could not evaluate the publication of", lesson.path, "in", lesson.repoRoot, error);
    }
    result[outcome] += 1;
    if (outcome === "waiting") lastWaitedAt.set(lessonKey(lesson), now);
    else lastWaitedAt.delete(lessonKey(lesson));
  }
  return result;
}

/** When each lesson last came out of an evaluation still waiting: the sweep's rotation order. */
const lastWaitedAt = new Map<string, number>();

function lessonKey(lesson: Pick<PublicationCandidate, "outcomeId" | "repoRoot" | "path">): string {
  return `${lesson.outcomeId}\0${lesson.repoRoot}\0${lesson.path}`;
}

async function evaluateOne(
  lesson: PublicationCandidate,
  carrier: EpisodePullRequest & { mergedAt: number },
  now: number,
): Promise<keyof PublicationResult> {
  const settle = (problem: string): keyof PublicationResult => {
    write(() => noteLessonPublication(lesson, { prUrl: carrier.prUrl, receiptProblem: withProblem(lesson.receiptProblem, problem), at: now }));
    return "settled";
  };
  const late = now - carrier.mergedAt >= MERGE_COMMIT_WAIT_MS;
  const mergeSha = carrier.mergeCommitSha ?? inspectorMergeSha(carrier.prUrl);
  if (mergeSha === null) return late ? settle(LESSON_MERGE_COMMIT_UNKNOWN) : "waiting";

  const read = await readLessonAtMerge(lesson.repoRoot, mergeSha, lesson.path);
  // A read git could not answer (a fetch whose outcome is unknown, a listing or read that
  // failed) is retried by later sweeps, and is logged so a lesson that never publishes leaves a
  // trace. It gets the same week as an unknown merge commit, after which an unreadable merge
  // commit settles the lesson the same way.
  if (read.kind === "error") {
    console.warn("[outcome-ledger] could not read", lesson.path, "at merge commit", mergeSha, "in", lesson.repoRoot, ":", read.error);
    return late ? settle(LESSON_MERGE_COMMIT_UNKNOWN) : "waiting";
  }
  if (read.kind === "no-commit") return late ? settle(LESSON_MERGE_COMMIT_UNKNOWN) : "waiting";

  const publish = (publishedSha256: string | null, problem: string | null): keyof PublicationResult => {
    const published = write(() => publishLesson(lesson, {
      prUrl: carrier.prUrl,
      mergeSha,
      publishedAt: carrier.mergedAt,
      publishedSha256,
      receiptProblem: withProblem(lesson.receiptProblem, problem),
      at: now,
    }));
    return published ? "published" : "waiting";
  };
  if (lesson.change === "removed") {
    return read.kind === "absent" ? publish(null, null) : settle(LESSON_STILL_PRESENT);
  }
  if (read.kind === "absent") return settle(LESSON_ABSENT_AT_MERGE);
  if (read.kind === "too-large") return settle(LESSON_TOO_LARGE_AT_MERGE);
  return publish(read.sha256, read.sha256 === lesson.contentSha256 ? null : LESSON_CONTENT_CHANGED);
}

/** One write, under its own transaction and only while the flag is still on. */
function write(apply: () => boolean): boolean {
  if (!featureEnabled(OUTCOME_LEDGER_FLAG_ID)) return false;
  return inTransaction(apply);
}

/** The Inspector's merge commit for a pull request it watched, the fallback for older rows. */
function inspectorMergeSha(prUrl: string): string | null {
  const parsed = parsePrUrl(prUrl);
  const sha = parsed ? loadInspectorInspection(parsed.key)?.mergeCommitSha ?? null : null;
  return sha && /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null;
}

// ---- the queue ----

/** What is waiting to be evaluated: a sweep, or the lessons of some pull requests and outcomes. */
const pending = { sweep: false, prUrls: new Set<string>(), outcomeIds: new Set<string>() };
let running: Promise<void> | null = null;
let scheduled = false;

/**
 * Queue an evaluation. Coalesced and serialized: one evaluation runs at a time, after the code
 * that queued it has returned, so a merge stamp or a completion transaction has committed before
 * the ledger reads what it wrote. A failure is logged; the sweep retries.
 */
export function queueLessonPublication(request: { sweep?: boolean; prUrl?: string; outcomeIds?: readonly string[] }): void {
  if (request.sweep) pending.sweep = true;
  if (request.prUrl) pending.prUrls.add(request.prUrl);
  for (const id of request.outcomeIds ?? []) pending.outcomeIds.add(id);
  schedule();
}

function schedule(): void {
  if (scheduled || running) return;
  if (!pending.sweep && pending.prUrls.size === 0 && pending.outcomeIds.size === 0) return;
  scheduled = true;
  setImmediate(() => {
    scheduled = false;
    // Targeted requests run first and in full, then the capped sweep, so a merge stamp queued
    // beside a sweep is never folded into the sweep's batch and cut off by its limit.
    const targeted: PublicationFilter | null = pending.prUrls.size > 0 || pending.outcomeIds.size > 0
      ? { prUrls: [...pending.prUrls], outcomeIds: [...pending.outcomeIds] }
      : null;
    const sweep = pending.sweep;
    pending.sweep = false;
    pending.prUrls.clear();
    pending.outcomeIds.clear();
    running = (async () => {
      if (targeted) await evaluateLessonPublication(targeted);
      if (sweep) await evaluateLessonPublication();
    })()
      .then(() => undefined, (error: unknown) => console.error("[outcome-ledger] lesson publication failed:", error))
      .finally(() => {
        running = null;
        schedule();
      });
  });
}

/** Resolves once every queued evaluation has run. For tests and shutdown. */
export async function drainLessonPublication(): Promise<void> {
  for (;;) {
    if (running) await running;
    else if (scheduled) await new Promise((resolve) => setImmediate(resolve));
    else return;
  }
}

/**
 * Start publication at daemon start: evaluate on every merge stamp, sweep now (which publishes a
 * lesson whose merge was recorded while the daemon was down), and sweep every ten minutes on an
 * unref timer. Each evaluation checks the flag itself, so turning it on needs no restart.
 * Returns a function that stops all three.
 */
export function startLessonPublication(): () => void {
  const offMerge = onWorkEpisodeMerged((prUrl) => queueLessonPublication({ prUrl }));
  queueLessonPublication({ sweep: true });
  const timer = unref(setInterval(() => queueLessonPublication({ sweep: true }), LESSON_SWEEP_INTERVAL_MS));
  return () => {
    offMerge();
    clearInterval(timer);
  };
}
