import { createHash } from "node:crypto";
import {
  LessonQuerySchema,
  OUTCOME_LEDGER_FLAG_ID,
  TaskOutcomeQuerySchema,
  type LessonQueryInput,
  type LessonRecord,
  type TaskOutcome,
  type TaskOutcomeQueryInput,
} from "@shared/outcome-ledger.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { getTaskOutcomeRow, listLessonRows, listTaskOutcomeRows } from "./store.ts";

// The ledger's in-process read module: the contract FR-05 headless mode wraps in its own
// `/dispatch/` routes (they never call `/api`, which the mod may not). `GET /api/outcomes` and
// `GET /api/lessons` are thin wrappers over these same functions, so both surfaces answer
// identically. Read-only. See `docs/outcome-ledger.md#contract-for-fr-05`.

/** A query the shared schema refused, or a cursor that does not belong to these filters. */
export class OutcomeLedgerQueryError extends Error {
  override name = "OutcomeLedgerQueryError";
}

/** Whether the ledger is on. FR-05's wrappers answer 404 while this is false. */
export function outcomeLedgerEnabled(): boolean {
  return featureEnabled(OUTCOME_LEDGER_FLAG_ID);
}

/**
 * One page of outcomes, newest `completedAt` first, ties broken by id.
 * Throws `OutcomeLedgerQueryError` for an invalid query or a cursor from other filters.
 */
export function listTaskOutcomes(query: TaskOutcomeQueryInput | Record<string, string> = {}): { outcomes: TaskOutcome[]; nextCursor: string | null } {
  const parsed = TaskOutcomeQuerySchema.safeParse(query);
  if (!parsed.success) throw new OutcomeLedgerQueryError(parsed.error.message);
  const { cursor, limit, ...filters } = parsed.data;
  const scope = fingerprint("outcomes", filters);
  const before = cursor === undefined ? undefined : decodeCursor(cursor, scope, isOutcomeKey);
  const rows = listTaskOutcomeRows({ ...filters, before: before && { completedAt: before[0], id: before[1] }, limit: limit + 1 });
  const outcomes = rows.slice(0, limit);
  const last = outcomes.at(-1);
  return {
    outcomes,
    nextCursor: rows.length > limit && last ? encodeCursor(scope, [last.completedAt, last.id]) : null,
  };
}

export function getTaskOutcome(id: string): TaskOutcome | null {
  return getTaskOutcomeRow(id);
}

/**
 * One page of lessons, newest `updatedAt` first, ties broken by `(outcomeId, repoRoot, path)`.
 * Throws `OutcomeLedgerQueryError` for an invalid query or a cursor from other filters.
 */
export function listLessons(query: LessonQueryInput | Record<string, string> = {}): { lessons: LessonRecord[]; nextCursor: string | null } {
  const parsed = LessonQuerySchema.safeParse(query);
  if (!parsed.success) throw new OutcomeLedgerQueryError(parsed.error.message);
  const { cursor, limit, ...filters } = parsed.data;
  const scope = fingerprint("lessons", filters);
  const before = cursor === undefined ? undefined : decodeCursor(cursor, scope, isLessonKey);
  const rows = listLessonRows({
    ...filters,
    before: before && { updatedAt: before[0], outcomeId: before[1], repoRoot: before[2], path: before[3] },
    limit: limit + 1,
  });
  const lessons = rows.slice(0, limit);
  const last = lessons.at(-1);
  return {
    lessons,
    nextCursor: rows.length > limit && last
      ? encodeCursor(scope, [last.updatedAt, last.outcomeId, last.repoRoot, last.path])
      : null,
  };
}

type OutcomeKey = [number, string];
type LessonKey = [number, string, string, string];

const isOutcomeKey = (key: unknown): key is OutcomeKey =>
  Array.isArray(key) && key.length === 2 && Number.isSafeInteger(key[0]) && typeof key[1] === "string";
const isLessonKey = (key: unknown): key is LessonKey =>
  Array.isArray(key) && key.length === 4 && Number.isSafeInteger(key[0]) && key.slice(1).every((part) => typeof part === "string");

/**
 * Which list and which filters a cursor was minted for. Keys are sorted so the same filters in
 * any order agree; the page size is not a filter, so a reader may change it between pages.
 */
function fingerprint(list: "outcomes" | "lessons", filters: Record<string, unknown>): string {
  const entries = Object.entries(filters).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify([list, entries])).digest("base64url").slice(0, 16);
}

function encodeCursor(scope: string, key: OutcomeKey | LessonKey): string {
  return Buffer.from(JSON.stringify({ s: scope, k: key })).toString("base64url");
}

function decodeCursor<K>(cursor: string, scope: string, isKey: (key: unknown) => key is K): K {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new OutcomeLedgerQueryError("cursor is not valid");
  }
  if (typeof decoded !== "object" || decoded === null) throw new OutcomeLedgerQueryError("cursor is not valid");
  const { s, k } = decoded as { s?: unknown; k?: unknown };
  if (!isKey(k)) throw new OutcomeLedgerQueryError("cursor is not valid");
  if (s !== scope) throw new OutcomeLedgerQueryError("cursor was issued for different filters");
  return k;
}
