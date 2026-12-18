import { noteAchievementActivity } from "../achievements/activity.ts";
import { getInspectorPr, updateInspectorPr } from "../db.ts";
import { mergePr } from "../inspector/github.ts";
import { mergeVerdict } from "@shared/shipping.ts";
import type { MergeInput, WorkflowGateStanding } from "@shared/shipping.ts";
import { inspectorPosture } from "@shared/inspector.ts";
import type { PrSnapshot } from "../inspector/github.ts";
import type { InspectorComment, InspectorPr } from "@shared/types.ts";
import type { InspectorConfig } from "@shared/protocol.ts";
import { getShippingConfig } from "./config.ts";
import { getInspectorConfig } from "../inspector/config.ts";

// YOLO mode's one action: land a pull request that the Inspector reviewed clean, CI
// passed, and nobody objected to inside the soak window.
//
// It rides the INSPECTOR'S tick rather than owning a poller, and that is a design
// decision worth defending where someone might undo it. The set of PRs it may act on is
// exactly the set the Inspector adopted - the ones we can prove Mission Control opened -
// and the evidence it weighs (findings, reviewed head) is the Inspector's own ledger. A
// second poller would need the same adoption rule, the same `gh` snapshot and the same
// ledger read, and the first time the two drifted the answer would be a merge.
//
// The consequence, stated plainly because it is load-bearing: with the Inspector switched
// off nothing is reviewed, so nothing is ever `reviewedSha === headSha`, so nothing
// merges. YOLO mode is not a way to merge unreviewed pull requests.
//
// That sentence used to lean entirely on the tick never running, which was true of the
// Inspector being OFF and false of the two softer ways it declines to act. In `dry-run`,
// or in a repo missing from the INSPECTOR's allowlist (a separate list from the one
// below), the tick runs and the review runs - it just posts nothing - and it advances the
// reviewed head all the same. So a clean review nobody ever saw used to satisfy every
// gate and land on the default branch. Both the current `inspectorPosture` and the posture
// persisted with that reviewed head now have to be live; changing the setting later
// cannot promote an unpublished review.
//
// The one other posture a merge may rest on is `local`: a head whose tree and base a passed
// Local Inspector review read. The worker records it only under a live Inspector, and this
// passes the manager's match for the observed head so the predicate can refuse a record the
// match no longer backs. The current posture must still be live, so Dry run stays dry.

/** Findings the Inspector is currently carrying, by the same rule the panel counts them. */
function openFindings(rows: Map<string, InspectorComment>): number {
  let n = 0;
  for (const c of rows.values()) if (c.status !== "resolved") n += 1;
  return n;
}

/**
 * Record why this PR is not merging, when that answer has CHANGED.
 *
 * The comparison is the point: this runs for every open PR on every sweep, and an
 * unconditional write would be a row rewrite per PR per 90 seconds forever on the one
 * synchronous handle that also serves hook ingest and SSE. The panel wants the current
 * answer, not a log of every time it was re-derived.
 */
function recordBlock(pr: InspectorPr, block: string | null, now: number): void {
  const current = getInspectorPr(pr.key);
  if (!current || current.mergeBlock === block) return;
  updateInspectorPr(pr.key, { mergeBlock: block }, now);
}

export type WorkflowGateReader = (prKey: string) => WorkflowGateStanding | Promise<WorkflowGateStanding>;

/**
 * Merge this pull request if every gate says so. Returns true when it merged.
 *
 * Failures do NOT go through `noteFailure`: the Inspector's backoff exists to stop paying
 * for repeated model runs, and a refused merge costs one `gh api` call. Backing the PR
 * off for it would suspend the reviewing too - so a branch-protection rule this feature
 * cannot satisfy would silently stop the review the operator did ask for. The refusal is
 * recorded where it belongs instead, as this PR's merge block, and the next sweep tries
 * again; the situation it describes (protection satisfied, a required review given) is
 * one that changes without anything on our side changing.
 */
export async function maybeMerge(
  inspector: InspectorConfig,
  pr: InspectorPr,
  dir: string,
  s: PrSnapshot,
  rows: Map<string, InspectorComment>,
  now: number,
  workflowGate: WorkflowGateReader = () => "none",
  /**
   * The workflow manager's answer, asked this sweep, to "does this head match a passed local
   * review". Read only for a head recorded with the `local` posture; null is no match.
   */
  localMatch: { headSha: string } | null = null,
  /**
   * Asks the workflow manager the same question again, for the observed head. Used right before
   * the merge request when the merge rests on a `local` record, because the sweep has awaited
   * GitHub since `localMatch` was read and an owning run may have decided meanwhile. Absent, or
   * failing, is no match.
   */
  rematchLocal: () => Promise<{ headSha: string } | null> = async () => null,
): Promise<boolean> {
  let standing: WorkflowGateStanding;
  try {
    standing = await workflowGate(pr.key);
  } catch (error) {
    // An unavailable veto cannot authorize a merge or abort the remaining
    // PRs in this Inspector sweep. The next sweep asks again.
    console.error("[shipping] workflow gate read failed:", pr.key, error);
    standing = "pending";
  }
  const cfg = getShippingConfig();
  const input: MergeInput = {
    cfg,
    // Current consent is a separate veto from the posture stored with the reviewed SHA.
    // Both must be live: changing a setting now cannot rewrite how an earlier review ran.
    inspector: inspectorPosture(inspector, pr.cwd, pr.repoRoot),
    cwd: pr.cwd,
    repoRoot: pr.repoRoot,
    pr: {
      state: s.state,
      isDraft: s.isDraft,
      headSha: s.headSha,
      createdAt: s.createdAt,
      mergeable: s.mergeable,
      reviewDecision: s.reviewDecision,
      checks: s.checks,
      unresolvedThreads: s.threads.filter((t) => !t.isResolved).length,
      baseRefName: s.baseRefName || null,
      defaultBranch: s.defaultBranch || null,
    },
    // Lineage is a fact of the ROW, written at adoption, so it holds whatever the Shipping
    // setting says now: switching stacking off never releases an already-stacked pull request.
    stack: {
      lineage: Boolean(pr.stack?.parentPrUrl),
      releasedForHead: Boolean(s.headSha) && pr.stack?.releasedHeadSha === s.headSha,
    },
    reviewedBase: pr.reviewedBaseRef ?? null,
    reviewedSha: pr.headSha,
    reviewPosture: pr.reviewPosture,
    localReview: { enabled: inspector.localReview, matchedHeadSha: localMatch?.headSha ?? null },
    rounds: pr.round,
    openFindings: openFindings(rows),
    workflowGate: standing,
    now,
  };
  const verdict = mergeVerdict(input);

  if (!verdict.merge) {
    recordBlock(pr, verdict.block, now);
    return false;
  }

  // A merge resting on a local record asks the manager again: an owning run cancelled, failed or
  // sent to repair GitHub findings since `localMatch` was read takes the match back. Its rules are
  // the manager's own (`localReviewMatch`), so nothing here re-derives them.
  let matchedHeadSha = input.localReview.matchedHeadSha;
  if (pr.reviewPosture === "local") {
    matchedHeadSha = (await rematchLocal().catch((error: unknown) => {
      console.error("[shipping] local review recheck failed:", pr.key, error);
      return null;
    }))?.headSha ?? null;
  }

  // `inspector` is the config this sweep started with, and the sweep has awaited GitHub and the
  // workflow manager since. Consent switched off, to Dry run, or Local review off in that time
  // must stop this merge, so the same gate is asked again with the setting as it is right now -
  // last, after every await, so nothing changes between this read and the merge request.
  const current = getInspectorConfig();
  const consent = mergeVerdict({
    ...input,
    inspector: inspectorPosture(current, pr.cwd, pr.repoRoot),
    localReview: { enabled: current.localReview, matchedHeadSha },
  });
  if (!consent.merge) {
    recordBlock(pr, consent.block, now);
    return false;
  }

  const res = await mergePr(dir, pr.owner, pr.repo, pr.number, s.headSha, cfg.method);
  if (!res.ok) {
    // The message rather than a code, because the interesting refusals are the ones this
    // process cannot see coming - a branch protection rule, a required check we are not
    // told about - and a code would flatten every one of them into "it didn't work".
    recordBlock(pr, (res.error ?? "the merge was refused").slice(0, 300), now);
    return false;
  }

  // Merged. The row retires here rather than waiting for the next sweep to notice the
  // state flip, so nothing re-evaluates a PR that no longer exists to merge. `mergedAt`
  // is what distinguishes this from the same row closed because a HUMAN merged it - the
  // one fact the ledger could not otherwise recover.
  updateInspectorPr(
    pr.key,
    { state: "closed", observedState: "MERGED", observedAt: now, mergedAt: now, mergeBlock: null, lastError: null, nextAttemptAt: null },
    now,
  );
  // The stamp raises no registry event, and a YOLO merge is what Trusted hands counts.
  noteAchievementActivity();
  return true;
}
