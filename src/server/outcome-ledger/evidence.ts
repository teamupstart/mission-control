import type { OutcomeOrigin } from "@shared/outcome-ledger.ts";
import type { Task } from "@shared/types.ts";
import { isTourDemoTask } from "../achievements/exclusions.ts";
import {
  hasHumanResolvedReview,
  loadInspectorInspection,
  primaryRepoPrForTask,
  retroFollowupForTask,
  taskWorkEpisodeForTask,
  workEpisodeRepoPrsForTask,
} from "../db.ts";
import { taskOriginOf } from "../home-dispatch/caller.ts";
import { parsePrUrl } from "../inspector/github.ts";
import type { ClassifyInput } from "./classify.ts";
import { hasSessionRetroCorrection } from "./store.ts";

/**
 * The live registry's transcript-correction flag, handed in once at daemon start
 * (`setLiveRetroCorrections`), so either writer of `done` can read it without a registry.
 * It covers a session that flipped while the flag was off; once the flag is on, every flip is
 * also written to `session_retro_corrections`.
 */
let liveRetroCorrections: ((sessionId: string) => boolean) | null = null;

/** Install the registry's read-only correction flag. Returns a function that removes it. */
export function setLiveRetroCorrections(read: (sessionId: string) => boolean): () => void {
  liveRetroCorrections = read;
  return () => {
    if (liveRetroCorrections === read) liveRetroCorrections = null;
  };
}

/** A completion's snapshot fields, beside its classification input. */
export interface CompletionEvidence {
  classify: ClassifyInput;
  sessionId: string | null;
  episodeId: string | null;
  origin: OutcomeOrigin | null;
  workPr: { url: string; mergedAt: number | null; mergeSha: string | null } | null;
}

/**
 * Gather what the ledger records about a completion, with synchronous database reads only:
 * no git, no network, so it can run inside the transaction that writes `done`.
 *
 * Corrections are the same three inputs the registry's own flag is fed from: a durable
 * `session_retro_corrections` row, the live registry flag, and a human-resolved review.
 * Findings are summed over the completing episode's pull requests, primary and secondary,
 * from the Inspector's ledger, exactly the number the dashboard offer reads.
 */
export function gatherCompletionEvidence(task: Task): CompletionEvidence {
  const binding = taskWorkEpisodeForTask(task.id);
  const sessionId = task.sessionId ?? binding?.sessionId ?? null;
  const corrections = sessionId !== null && (
    hasSessionRetroCorrection(sessionId)
    || liveRetroCorrections?.(sessionId) === true
    || hasHumanResolvedReview(sessionId)
  );

  const primary = primaryRepoPrForTask(task.id);
  const prUrls = new Set<string>();
  if (binding) {
    if (binding.prUrl) prUrls.add(binding.prUrl);
    for (const pr of workEpisodeRepoPrsForTask(task.id)) if (pr.episodeId === binding.episodeId) prUrls.add(pr.prUrl);
  } else {
    if (primary.prUrl) prUrls.add(primary.prUrl);
    for (const pr of workEpisodeRepoPrsForTask(task.id)) prUrls.add(pr.prUrl);
  }
  let resolvedFindings = 0;
  for (const url of prUrls) resolvedFindings += inspectionFor(url)?.resolvedFindings ?? 0;

  const workPr = primary.prUrl
    ? { url: primary.prUrl, mergedAt: primary.mergedAt, mergeSha: inspectionFor(primary.prUrl)?.mergeCommitSha ?? null }
    : null;
  const followup = retroFollowupForTask(task.id);

  return {
    classify: {
      kind: task.kind,
      tourDemo: isTourDemoTask(task),
      retroFollowup: followup !== null,
      corrections,
      resolvedFindings,
    },
    sessionId,
    episodeId: binding?.episodeId ?? null,
    origin: taskOriginOf(task.id).originSurface,
    workPr,
  };
}

function inspectionFor(url: string) {
  const parsed = parsePrUrl(url);
  return parsed ? loadInspectorInspection(parsed.key) : null;
}
