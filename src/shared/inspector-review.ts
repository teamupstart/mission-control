import { z } from "zod";
import { INSPECTOR_SEVERITIES } from "./types.ts";
export { INSPECTOR_SEVERITIES } from "./types.ts";

function nullAsAbsent<S extends z.ZodType>(schema: S) {
  return z.preprocess((value) => value === null ? undefined : value, schema);
}

/** Clamp rather than reject: a verbose sentence must not discard a good review. */
const clampTo =
  (max: number) =>
  (s: string): string =>
    s.length > max ? s.slice(0, max) : s;

export const DEFAULT_LOCAL_INSPECTOR_SEVERITY = "major" as const;

export const InspectorVerdictSchema = z.object({
  summary: z.preprocess((v) => (typeof v === "string" ? clampTo(4000)(v) : v), z.string()),
  // `nullAsAbsent` because the provider schema carries this as a nullable required key:
  // "I found nothing" is a verdict the model must still be able to state, and under strict
  // Structured Outputs it states it with `null` rather than by omitting the key. Reading
  // that back as absence keeps `.default([])` - and so the `clean: true` below - intact.
  findings: nullAsAbsent(
    z
      .array(
        z.object({
          path: z.string().min(1),
          // The model is asked for the NEW-file line. Null is honest and useful ("this
          // is about the file, not a line"); a made-up number is not, so nullable rather
          // than required.
          line: z.number().int().positive().nullable().default(null),
          severity: z.enum(INSPECTOR_SEVERITIES),
          // Short, because it is half the fingerprint - a title that runs to a paragraph
          // makes the issue's identity unstable across rounds.
          title: z.preprocess(
            (v) => (typeof v === "string" ? clampTo(120)(v) : v),
            z.string().min(1),
          ),
          body: z.preprocess(
            (v) => (typeof v === "string" ? clampTo(4000)(v) : v),
            z.string().min(1),
          ),
        }),
      )
      .max(50)
      .default([]),
  ),
  /**
   * Fingerprints of previously-raised findings this push has addressed.
   *
   * Model-supplied, and the only model-supplied thing that closes a thread - which is
   * why the planner treats it as strictly narrowing: it can close a thread we own and
   * already told the model about, and it can do nothing else.
   *
   * `nullAsAbsent` keeps that narrowing fail-closed under a strict provider schema, where
   * the key is always present: `null` closes nothing, exactly as omitting it did.
   */
  resolved: nullAsAbsent(z.array(z.string()).max(50).default([])),
});
export type InspectorVerdict = z.infer<typeof InspectorVerdictSchema>;

export const LocalInspectorFindingSchema = z.object({
  fingerprint: z.string(),
  path: z.string(),
  line: z.number().int().positive().nullable(),
  severity: z.enum(INSPECTOR_SEVERITIES),
  title: z.string(),
  body: z.string(),
});

export const LocalInspectorReviewSchema = z.object({
  status: z.enum(["passed", "failed", "skipped", "blocked"]),
  publicationTree: z.string().nullable(),
  baseRef: z.string().nullable(),
  mergeBase: z.string().nullable(),
  blockingSeverity: z.enum(INSPECTOR_SEVERITIES),
  findingCount: z.number().int().nonnegative(),
});

export type LocalInspectorFinding = z.infer<typeof LocalInspectorFindingSchema>;
export type LocalInspectorReview = z.infer<typeof LocalInspectorReviewSchema>;

// Local only. No defaults, clamping or unknown keys on a coverage-bearing reply.
// The daemon binds each item id to an exact set of input ranges or child receipts.
const unitId = z.string().regex(/^[a-f0-9]{64}$/);
const evidenceId = z.string().uuid();
const explanation = z.string().trim().min(1).max(600);
export const INSPECTOR_UNIT_REPLY_BYTES = 16_000;
export const INSPECTOR_UNIT_SATURATION = 50;
export const INSPECTOR_UNIT_CONFIRMATIONS = 50;
export const InspectorUnitSchema = z.strictObject({
  version: z.literal(1),
  unitId,
  summary: explanation,
  items: z.array(z.strictObject({
    id: unitId,
    evidence: evidenceId,
    assessment: explanation,
    confirmed: z.array(unitId).max(INSPECTOR_UNIT_CONFIRMATIONS),
  })).min(1).max(16),
  interactions: z.array(z.strictObject({
    source: unitId,
    edit: z.number().int().nonnegative(),
    consumer: evidenceId,
    disposition: z.enum(["compatible", "defect", "uncertain"]),
    reason: explanation,
  })).max(INSPECTOR_UNIT_SATURATION),
  findings: z.array(z.strictObject({
    path: z.string().min(1).max(4096),
    line: z.number().int().positive().nullable(),
    severity: z.enum(INSPECTOR_SEVERITIES),
    title: z.string().trim().min(1).max(120),
    body: z.string().trim().min(1).max(4000),
  })).max(INSPECTOR_UNIT_SATURATION),
  resolved: z.array(z.strictObject({ fingerprint: z.string().min(1).max(200), evidence: evidenceId })).max(INSPECTOR_UNIT_SATURATION),
  gaps: z.array(z.strictObject({ item: unitId, missing: explanation, check: explanation })).max(16),
  saturated: z.boolean(),
}).refine(v => new TextEncoder().encode(JSON.stringify(v)).length < INSPECTOR_UNIT_REPLY_BYTES,
  "Local Inspector reply exceeded its budget");
export type InspectorUnit = z.infer<typeof InspectorUnitSchema>;

// An invalid envelope cannot supply trusted findings or evidence. Carry only
// a refusal bit across the worker boundary so a retry cannot erase them.
export function hasInspectorObligations(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  // A blank string cannot carry an issue. It still fails the unit schema and
  // can only authorize a fresh attempt, never a successful verdict.
  const empty = (field: unknown) => field == null || (typeof field === "string" && !field.trim());
  const links = row.interactions;
  // Compatible search hits are recovered independently from the audit.
  return (!empty(links) && (!Array.isArray(links) || links.some(link => link?.disposition !== "compatible"))) ||
    ["findings", "gaps", "resolved"].some(key =>
      !empty(row[key]) && (!Array.isArray(row[key]) || row[key].length > 0));
}
