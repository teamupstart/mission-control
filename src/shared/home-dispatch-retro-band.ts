import { z } from "zod";

import { HomeDispatchDecisionFormSchema } from "./home-dispatch.ts";

/**
 * The retro band's wire contract. `GET /dispatch/retros?history=N` lists what the band above the Claude
 * Code prompt gives a tab: the retros worth running (offered), the retros under way with the stage each
 * has reached, the newest finished ones, and the finished tasks nobody was offered a retro for. It sits
 * behind Headless mode and answers the caller `resolveCaller` accepts. Browser-safe: the daemon and the
 * Claude Code mod both import it. A later change only adds optional fields.
 *
 * Every stage is read from what the daemon already knows (`src/server/home-dispatch/retro-band.ts`): the
 * start the retro route recorded, the worker's own state, the memory review the retro filed and how it
 * was answered, and the outcome ledger's entry. The retro skill is not asked to report anything more.
 */

const Text = z.string().min(1);

/** How many finished retros the band lists after the others, unless `/mission-control-retros history N` says otherwise. */
export const RETRO_BAND_HISTORY_DEFAULT = 3;
/** The most finished retros `history N` may ask for, so the poll and the tab strip stay small. */
export const RETRO_BAND_HISTORY_MAX = 20;

/** Where a retro is in its loop. `offered` has not started; `done` sits under history. */
export const RETRO_BAND_STAGES = ["offered", "started", "drafting", "review", "committing", "done"] as const;
export type RetroBandStage = (typeof RETRO_BAND_STAGES)[number];

/** What was decided about one memory: written as proposed, not written, or written with the person's own words. */
export const RETRO_MEMORY_DECISIONS = ["commit", "skip", "rewrite"] as const;
export type RetroMemoryDecision = (typeof RETRO_MEMORY_DECISIONS)[number];

export const HomeDispatchRetroBandQuerySchema = z.object({
  session: z.string().optional(),
  repo: z.string().optional(),
  /** How many finished retros to list; absent lists `RETRO_BAND_HISTORY_DEFAULT`. */
  history: z.coerce.number().int().min(0).max(RETRO_BAND_HISTORY_MAX).optional(),
});

/** The memory review a retro waits on, with what an answer must name. */
const HomeDispatchRetroBandReviewSchema = z.object({
  /** The task the review is answered against (`POST /dispatch/answers`): the retro task, or the worker's own. */
  taskId: Text,
  reviewId: Text,
  /** The review's whole body and its decisions, one per memory, as the pane's form carries them. */
  form: HomeDispatchDecisionFormSchema,
});
export type HomeDispatchRetroBandReview = z.infer<typeof HomeDispatchRetroBandReviewSchema>;

/** One memory of a finished retro: what became of it, and the file it wrote. */
const HomeDispatchRetroBandMemorySchema = z.object({
  id: Text,
  title: z.string(),
  decision: z.enum(RETRO_MEMORY_DECISIONS),
  /** Repository-relative; null for a memory that wrote nothing. */
  file: z.string().nullable(),
});
export type HomeDispatchRetroBandMemory = z.infer<typeof HomeDispatchRetroBandMemorySchema>;

/** How a finished retro ended. */
const HomeDispatchRetroBandDoneSchema = z.object({
  memories: z.array(HomeDispatchRetroBandMemorySchema),
  /** Where the memories landed; null when nothing was written. */
  landed: z.object({
    /** The branch of the work pull request, or of the follow-up task's own. */
    branch: z.string().nullable(),
    pullRequest: z.object({ number: z.number().int().nonnegative(), url: z.string() }).nullable(),
    /** True when the memories went in a pull request of their own (a retro task), not onto the work's. */
    followUp: z.boolean(),
  }).nullable(),
  /** Why nothing was written, in plain words; null when something was. */
  nothing: z.string().nullable(),
});
export type HomeDispatchRetroBandDone = z.infer<typeof HomeDispatchRetroBandDoneSchema>;

/**
 * What starting a retro will do, so the offer can say it before it is pressed: typed into the live
 * worker; a new retro session, because the worker cannot be typed into; a follow-up task of its own,
 * because its pull request merged; or the retro task already filed in the backlog, started now.
 */
export const RETRO_BAND_STARTS_AS = ["typed", "session", "followUp", "backlog"] as const;

/** One retro with a tab, keyed by the task it is about. */
export const HomeDispatchRetroBandRetroSchema = z.object({
  /** The task the retro is about. It stays the id from the offer to the finish. */
  id: Text,
  title: z.string(),
  /** The worker's name. */
  worker: z.string(),
  repoRoot: z.string().nullable(),
  repoName: z.string().nullable(),
  inThisRepo: z.boolean(),
  stage: z.enum(RETRO_BAND_STAGES),
  /** When the stage began, epoch ms, for the time spent in it and for the order of history. */
  stageAt: z.number(),
  /** `offered` only: why the retro is worth running, in plain words. */
  because: z.array(z.string()),
  /** `offered` only: what Start does. */
  startsAs: z.enum(RETRO_BAND_STARTS_AS).nullable(),
  /** `review` only: the memory review to answer. */
  review: HomeDispatchRetroBandReviewSchema.nullable(),
  /** `done` only. */
  done: HomeDispatchRetroBandDoneSchema.nullable(),
});
export type HomeDispatchRetroBandRetro = z.infer<typeof HomeDispatchRetroBandRetroSchema>;

/** A finished task nobody was offered a retro for, which `+ Any task` can start one for. */
export const HomeDispatchRetroBandTaskSchema = z.object({
  taskId: Text,
  title: z.string(),
  worker: z.string(),
  repoRoot: z.string().nullable(),
  repoName: z.string().nullable(),
  inThisRepo: z.boolean(),
  changedAt: z.number(),
  /** Why a retro cannot be started for it; null when one can. */
  unavailable: z.string().nullable(),
});
export type HomeDispatchRetroBandTask = z.infer<typeof HomeDispatchRetroBandTaskSchema>;

export const HomeDispatchRetroBandSchema = z.object({
  /** Offered and under way, the caller's repository first, each group newest first. */
  retros: z.array(HomeDispatchRetroBandRetroSchema),
  /** The newest finished retros, as many as `history` asked for, ordered as `retros` is. */
  history: z.array(HomeDispatchRetroBandRetroSchema),
  /** Recent finished tasks without a retro tab, the caller's repository first. */
  others: z.array(HomeDispatchRetroBandTaskSchema),
});
export type HomeDispatchRetroBand = z.infer<typeof HomeDispatchRetroBandSchema>;
