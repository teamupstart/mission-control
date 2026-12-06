// The one writer of `achievement_pr_observations` (schema 119, see `migrate()` in `db.ts`), and
// the rules the four live craft achievements read from it.
//
// GitHub keeps no CI history the daemon could backfill from, and the Inspector keeps only its
// current state, so Green first time, Back to green, Clean bill and Not a nit are observed as they
// happen: the pull request poller reports each read of a session's pull request, and the
// Inspector each completed review round. Only pull requests created after achievements were first
// turned on count, judged by the pull request's own creation time, never by when it was first
// seen. A pull request first seen after its first push was already gone is a late sighting: its
// first observed head is the one recorded, which is why the poller's short cadence matters.

import type { DatabaseSync } from "node:sqlite";
import type { PrChecks } from "@shared/types.ts";
import { openDb, pullRequestKey } from "../db.ts";
import { inAchievementsTransaction } from "./store.ts";

export type PrFirstHeadCi = "passed" | "failed";
/** The latest checks reading before the merge: settled, or `pending` while a new head runs. */
export type PrLatestCi = PrFirstHeadCi | "pending";
export type PrInspectorFirstOutcome = "clean" | "findings" | "late";

export interface PrObservation {
  prKey: string;
  prUrl: string;
  prCreatedAt: number | null;
  firstHeadSha: string | null;
  firstHeadCi: PrFirstHeadCi | null;
  ciEverFailed: boolean;
  latestCi: PrLatestCi | null;
  inspectorFirstOutcome: PrInspectorFirstOutcome | null;
  inspectorComments: number | null;
  merged: boolean;
}

interface Row {
  pr_key: string;
  pr_url: string;
  pr_created_at: number | null;
  first_head_sha: string | null;
  first_head_ci: PrFirstHeadCi | null;
  ci_ever_failed: number;
  latest_ci: PrLatestCi | null;
  inspector_first_outcome: PrInspectorFirstOutcome | null;
  inspector_comments: number | null;
  merged: number;
}

function fromRow(row: Row): PrObservation {
  return {
    prKey: row.pr_key,
    prUrl: row.pr_url,
    prCreatedAt: row.pr_created_at,
    firstHeadSha: row.first_head_sha,
    firstHeadCi: row.first_head_ci,
    ciEverFailed: row.ci_ever_failed === 1,
    latestCi: row.latest_ci,
    inspectorFirstOutcome: row.inspector_first_outcome,
    inspectorComments: row.inspector_comments,
    merged: row.merged === 1,
  };
}

export function readPrObservation(url: string, d: DatabaseSync = openDb()): PrObservation | null {
  const row = d.prepare("SELECT * FROM achievement_pr_observations WHERE pr_key = ?").get(pullRequestKey(url)) as Row | undefined;
  return row ? fromRow(row) : null;
}

/** Created before achievements were first on: never counted, so never worth a row. */
function predatesEnable(createdAt: number | null, firstEnabledAt: number | null): boolean {
  return createdAt !== null && firstEnabledAt !== null && createdAt < firstEnabledAt;
}

function insertRow(d: DatabaseSync, url: string, now: number): void {
  d.prepare(`INSERT OR IGNORE INTO achievement_pr_observations (pr_key, pr_url, first_observed_at, updated_at)
    VALUES (?, ?, ?, ?)`).run(pullRequestKey(url), url, now, now);
}

/**
 * Record one poller read of a pull request: its creation time and first head (each once), the
 * first head's CI outcome once it settles while that head is still current, whether CI has ever
 * failed, the latest checks reading (frozen once the pull request has merged, so CI that runs
 * after the merge cannot rewrite what it merged with), and whether it merged. A read of a pull request created before `firstEnabledAt` writes
 * no new row, though it still dates a row the Inspector already made.
 */
export function observePrChecks(
  input: { url: string; createdAt: number; headSha: string; checks: PrChecks | null; merged: boolean },
  firstEnabledAt: number | null,
  now: number,
  d: DatabaseSync = openDb(),
): PrObservation | null {
  return inAchievementsTransaction(() => {
    const existing = readPrObservation(input.url, d);
    if (!existing && predatesEnable(input.createdAt, firstEnabledAt)) return null;
    if (!existing) insertRow(d, input.url, now);
    const row = existing ?? readPrObservation(input.url, d)!;
    const firstHead = row.firstHeadSha ?? input.headSha;
    const settled = input.checks === "passing" ? "passed" : input.checks === "failing" ? "failed" : null;
    const firstHeadCi = row.firstHeadCi ?? (input.headSha === firstHead ? settled : null);
    // No checks at all (`null`) says nothing new, so the last reading stands.
    const latest: PrLatestCi | null = input.checks === null ? null : settled ?? "pending";
    d.prepare(`UPDATE achievement_pr_observations SET
        pr_created_at = COALESCE(pr_created_at, ?),
        first_head_sha = COALESCE(first_head_sha, ?),
        first_head_ci = ?,
        ci_ever_failed = MAX(ci_ever_failed, ?),
        latest_ci = CASE WHEN merged = 1 THEN latest_ci ELSE COALESCE(?, latest_ci) END,
        merged = MAX(merged, ?),
        updated_at = ?
      WHERE pr_key = ?`).run(
      input.createdAt, input.headSha, firstHeadCi, input.checks === "failing" ? 1 : 0, latest, input.merged ? 1 : 0, now, row.prKey,
    );
    return readPrObservation(input.url, d);
  });
}

/** Record a merge. Only a pull request already observed has anything to update. */
export function observePrMerged(url: string, now: number, d: DatabaseSync = openDb()): PrObservation | null {
  return inAchievementsTransaction(() => {
    d.prepare("UPDATE achievement_pr_observations SET merged = 1, updated_at = ? WHERE pr_key = ? AND merged = 0")
      .run(now, pullRequestKey(url));
    return readPrObservation(url, d);
  });
}

/**
 * Record a completed Inspector review round. The first review's outcome is kept once: `clean`
 * when round 1 raised nothing, `findings` when it raised something, and `late` when the first
 * round this daemon saw was a later one. The comment count is the pull request's Inspector
 * ledger after this round, all rounds together.
 */
export function observeInspectorReview(
  input: { url: string; round: number; findings: number; ledgerComments: number },
  now: number,
  d: DatabaseSync = openDb(),
): PrObservation | null {
  return inAchievementsTransaction(() => {
    insertRow(d, input.url, now);
    const first: PrInspectorFirstOutcome = input.round > 1 ? "late" : input.findings === 0 ? "clean" : "findings";
    d.prepare(`UPDATE achievement_pr_observations SET
        inspector_first_outcome = COALESCE(inspector_first_outcome, ?),
        inspector_comments = ?,
        updated_at = ?
      WHERE pr_key = ?`).run(first, input.ledgerComments, now, pullRequestKey(input.url));
    return readPrObservation(input.url, d);
  });
}

/**
 * The craft achievements one observation earns. Nothing counts until the pull request's creation
 * time is known and falls on or after `firstEnabledAt`.
 *
 * - Green first time: CI passed on the first head seen.
 * - Back to green: CI failed at some point, recovered, and the pull request merged with it passing.
 *   A merge over red (or still-running) checks is not a recovery.
 * - Clean bill: the Inspector's first review raised nothing.
 * - Not a nit: a review completed with no Inspector comment on the pull request at all.
 */
export function prCraftUnlocks(observation: PrObservation | null, firstEnabledAt: number | null): string[] {
  if (!observation || observation.prCreatedAt === null || firstEnabledAt === null) return [];
  if (observation.prCreatedAt < firstEnabledAt) return [];
  const keys: string[] = [];
  if (observation.firstHeadCi === "passed") keys.push("green-first-time");
  if (observation.ciEverFailed && observation.merged && observation.latestCi === "passed") keys.push("back-to-green");
  if (observation.inspectorFirstOutcome === "clean") keys.push("clean-bill");
  if (observation.inspectorComments === 0) keys.push("not-a-nit");
  return keys;
}
