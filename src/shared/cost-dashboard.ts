import { z } from "zod";
import { DEFAULT_PR_PATH_RULES, DEFAULT_PR_SIZE_LIMITS } from "./cost-parts.ts";

// The cost dashboard's own settings. They are not in the `cost` entry, because saving that one
// can edit `~/.claude/settings.json`.

const MAX_LINES = 1_000_000;
/** Enough for any real pattern, and few enough that matching a long path stays fast. */
const MAX_WILDCARDS = 4;

const SizeBandsSchema = z.object({
  /** The most counted lines a low pull request has. */
  low: z.number().int().min(1).max(MAX_LINES),
  /** The most a medium one has. Anything above is high. */
  medium: z.number().int().min(2).max(MAX_LINES),
}).strict().refine(({ low, medium }) => low < medium, "The low limit must be below the medium limit.");

const IgnoredPathSchema = z.string().trim().min(1).max(200)
  .refine((pattern) => (pattern.match(/\*+/g) ?? []).length <= MAX_WILDCARDS, `Use at most ${MAX_WILDCARDS} wildcards in a pattern.`);

export const CostDashboardConfigSchema = z.object({
  sizeBands: SizeBandsSchema.default(() => ({ ...DEFAULT_PR_SIZE_LIMITS })),
  /** Files whose lines do not count. See `DEFAULT_PR_PATH_RULES` for how a pattern is written. */
  ignoredPaths: z.array(IgnoredPathSchema).max(200).default(() => [...DEFAULT_PR_PATH_RULES.ignored]),
});
export type CostDashboardConfig = z.output<typeof CostDashboardConfigSchema>;

export const CostDashboardConfigPatchSchema = z.object({
  sizeBands: SizeBandsSchema.optional(),
  ignoredPaths: z.array(IgnoredPathSchema).max(200).optional(),
}).strict().refine((patch) => Object.keys(patch).length > 0, "empty config update");
export type CostDashboardConfigPatch = z.output<typeof CostDashboardConfigPatchSchema>;
