import { z } from "zod";
import { OUTCOME_LEDGER_FLAG_ID } from "./feature-flag-registry.ts";
import { TASK_KINDS } from "./types.ts";

/**
 * Wire contract for the FR-06 outcome ledger: one row per task completion, and one lesson row
 * per memory file a retro changed. `GET /api/outcomes`, `GET /api/outcomes/:id`, `GET /api/lessons`
 * and the in-process read module (`src/server/outcome-ledger/read.ts`) answer these shapes, and
 * FR-05 headless mode wraps the read module in its own `/dispatch/` routes.
 * See `docs/outcome-ledger.md` for the behavior and the full contract.
 *
 * FROZEN SHAPES. After the phase that introduced this file merged, a change here is additive
 * only: a new optional field or a new schema, in its own `contract:` commit (FR-05 rule 8.1.3).
 * Enum values are fixed: they are also CHECK constraints in `src/server/db.ts` and stored on
 * operators' machines. Browser safe: no `node:` imports.
 */

/** The preview flag that gates every write and read of the ledger; `feature-flag-registry.ts` owns its id. */
export { OUTCOME_LEDGER_FLAG_ID };

/** What a completion taught. Null on a row while its retro is pending. */
export const TASK_OUTCOMES = ["lesson", "no-lesson", "dismissed"] as const;
export type TaskOutcomeValue = (typeof TASK_OUTCOMES)[number];

/** Why a row reads the way it does. `retro-pending` exactly when `outcome` is null. */
export const OUTCOME_REASONS = [
  "clean",
  "retro-pending",
  "nothing-to-propose",
  "none-approved",
  "dismissed",
  "committed",
  "no-change",
] as const;
export type OutcomeReason = (typeof OUTCOME_REASONS)[number];

/** Why a run was worth a retro, in `retroSummary()`'s fixed order. Empty for a clean run. */
export const RETRO_REASONS = ["corrections", "findings"] as const;
export type RetroReason = (typeof RETRO_REASONS)[number];

/** How a retro's commit changed one memory file. */
export const LESSON_CHANGES = ["added", "updated", "removed"] as const;
export type LessonChange = (typeof LESSON_CHANGES)[number];

/** A lesson's receipt states. Cumulative and forward-only; `published` only from `committed`. */
export const LESSON_STATES = ["approved", "committed", "published"] as const;
export type LessonState = (typeof LESSON_STATES)[number];

/** Where a task was started. Null for a dashboard task; the `origin` filter spells that `dashboard`. */
export const OUTCOME_ORIGINS = ["home-session", "mctl"] as const;
export type OutcomeOrigin = (typeof OUTCOME_ORIGINS)[number];
export const OUTCOME_ORIGIN_FILTERS = [...OUTCOME_ORIGINS, "dashboard"] as const;

/** Default and largest page size for both list routes. */
export const OUTCOME_LEDGER_PAGE_DEFAULT = 50;
export const OUTCOME_LEDGER_PAGE_MAX = 200;

const epochMs = z.number().int().nonnegative();

export const LessonRecordSchema = z.object({
  outcomeId: z.string(),
  taskId: z.string(),
  repoRoot: z.string(),
  /** Repository-relative, under `.agents/memory/`. `MEMORY.md` itself is never a lesson. */
  path: z.string(),
  change: z.enum(LESSON_CHANGES),
  /** sha256 of the file's bytes at `commit`, computed by the daemon. Null for `removed`. */
  contentSha256: z.string().nullable(),
  commit: z.string(),
  reviewId: z.string(),
  state: z.enum(LESSON_STATES),
  /** The front matter `approval:` value read at `commit`. */
  approval: z.string().nullable(),
  /** The pull request that carried the commit, once known. */
  prUrl: z.string().nullable(),
  mergeSha: z.string().nullable(),
  publishedAt: epochMs.nullable(),
  publishedSha256: z.string().nullable(),
  receiptProblem: z.string().nullable(),
  approvedAt: epochMs.nullable(),
  committedAt: epochMs.nullable(),
  updatedAt: epochMs,
});
export type LessonRecord = z.infer<typeof LessonRecordSchema>;

export const TaskOutcomeWorkPrSchema = z.object({
  url: z.string(),
  mergedAt: epochMs.nullable(),
  mergeSha: z.string().nullable(),
});
export type TaskOutcomeWorkPr = z.infer<typeof TaskOutcomeWorkPrSchema>;

export const TaskOutcomeSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  taskTitle: z.string(),
  taskKind: z.enum(TASK_KINDS),
  origin: z.enum(OUTCOME_ORIGINS).nullable(),
  repoRoot: z.string(),
  sessionId: z.string().nullable(),
  episodeId: z.string().nullable(),
  completedAt: epochMs,
  /** Null while the retro is pending. */
  outcome: z.enum(TASK_OUTCOMES).nullable(),
  reason: z.enum(OUTCOME_REASONS),
  retroReasons: z.array(z.enum(RETRO_REASONS)),
  reviewId: z.string().nullable(),
  retroTaskId: z.string().nullable(),
  workPr: TaskOutcomeWorkPrSchema.nullable(),
  /** Non-empty only when `outcome` is `lesson`. */
  lessons: z.array(LessonRecordSchema),
  recordedAt: epochMs,
  settledAt: epochMs.nullable(),
  updatedAt: epochMs,
});
export type TaskOutcome = z.infer<typeof TaskOutcomeSchema>;

// Query values arrive as strings on `/api` and as typed values from an in-process caller, so
// each accepts both and yields the typed value.
const queryInt = z
  .union([z.number(), z.string().regex(/^\d+$/, "must be a non-negative integer").transform(Number)])
  .pipe(z.number().int().nonnegative());
const queryBool = z.union([z.boolean(), z.enum(["true", "false"]).transform((value) => value === "true")]);
const queryLimit = queryInt.pipe(z.number().int().min(1).max(OUTCOME_LEDGER_PAGE_MAX)).default(OUTCOME_LEDGER_PAGE_DEFAULT);
const queryCursor = z.string().min(1).max(1024);

export const TaskOutcomeQuerySchema = z
  .object({
    /** A repository root; matches `repoRoot` exactly. */
    repo: z.string().min(1).optional(),
    task: z.string().min(1).optional(),
    outcome: z.enum(TASK_OUTCOMES).optional(),
    /** `true`: only rows whose outcome is null. `false`: only settled rows. */
    pending: queryBool.optional(),
    origin: z.enum(OUTCOME_ORIGIN_FILTERS).optional(),
    /** Epoch ms; compares `updatedAt` strictly. */
    updatedAfter: queryInt.optional(),
    /** Opaque, from `nextCursor`; valid only with the same filters. */
    cursor: queryCursor.optional(),
    limit: queryLimit,
  })
  .strict();
export type TaskOutcomeQueryInput = z.input<typeof TaskOutcomeQuerySchema>;
export type TaskOutcomeQuery = z.output<typeof TaskOutcomeQuerySchema>;

export const LessonQuerySchema = z
  .object({
    repo: z.string().min(1).optional(),
    task: z.string().min(1).optional(),
    state: z.enum(LESSON_STATES).optional(),
    updatedAfter: queryInt.optional(),
    cursor: queryCursor.optional(),
    limit: queryLimit,
  })
  .strict();
export type LessonQueryInput = z.input<typeof LessonQuerySchema>;
export type LessonQuery = z.output<typeof LessonQuerySchema>;

export const TaskOutcomePageSchema = z.object({
  outcomes: z.array(TaskOutcomeSchema),
  nextCursor: z.string().nullable(),
});
export type TaskOutcomePage = z.infer<typeof TaskOutcomePageSchema>;

export const TaskOutcomeResponseSchema = z.object({ outcome: TaskOutcomeSchema });
export type TaskOutcomeResponse = z.infer<typeof TaskOutcomeResponseSchema>;

export const LessonPageSchema = z.object({
  lessons: z.array(LessonRecordSchema),
  nextCursor: z.string().nullable(),
});
export type LessonPage = z.infer<typeof LessonPageSchema>;
