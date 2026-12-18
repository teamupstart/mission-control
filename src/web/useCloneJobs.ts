import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { RepoCloneJob } from "@shared/repo-clone.ts";
import { fetchCloneJobs } from "./lib/api.ts";
import { createCloneJobsReader } from "./lib/clone-jobs-reader.ts";

/**
 * The event stream's `repo_clone_changed` counter, handed down by the provider in `App` the way
 * `FeatureFlagsContext` hands down the flags. It carries no job, only "re-read": a frame names the
 * job and nothing else, so progress never rides the stream.
 */
export const RepoCloneRevisionContext = createContext(0);

/**
 * The newest job (by start time) for `owner/name`, whatever state it is in. The reference is
 * trimmed and compared case-insensitively, as GitHub names are; null when none matches.
 */
export function newestJobFor(jobs: readonly RepoCloneJob[], reference: string): RepoCloneJob | null {
  const wanted = reference.trim().toLowerCase();
  return [...jobs]
    .sort((a, b) => b.startedAt - a.startedAt)
    .find((job) => `${job.owner}/${job.name}`.toLowerCase() === wanted) ?? null;
}

/** How far a job has got: a later state is newer, and a finished one is final. */
const STATE_RANK: Record<RepoCloneJob["state"], number> = {
  queued: 0,
  resolving: 1,
  cloning: 2,
  finishing: 3,
  done: 4,
  failed: 4,
  cancelled: 4,
  interrupted: 4,
};

/**
 * Which of two readings of the same job to show: what the jobs list last said, or what an action
 * (start, cancel, retry) answered with. The list can be stale when a refresh fails, so an
 * action's answer that is further along - cancelled, say, against a list that still says cloning -
 * is not overridden by it. Equally far along, the list wins: it carries the latest progress.
 */
export function fresherJob(listed: RepoCloneJob | null, held: RepoCloneJob | null): RepoCloneJob | null {
  if (!listed) return held;
  if (!held || held.id !== listed.id) return listed;
  return STATE_RANK[held.state] > STATE_RANK[listed.state] ? held : listed;
}

const ACTIVE: readonly RepoCloneJob["state"][] = ["queued", "resolving", "cloning", "finishing"];

/**
 * The jobs as the daemon listed them, merged with the answers actions gave since: each held answer
 * replaces its listed job when it is further along (`fresherJob`), and a held job the list does not
 * have yet - a retry's new job - leads. Active jobs first is the list's own order, kept.
 */
export function mergeHeldJobs(listed: readonly RepoCloneJob[], held: Readonly<Record<string, RepoCloneJob>>): RepoCloneJob[] {
  const ids = new Set(listed.map((job) => job.id));
  const merged = listed.map((job) => fresherJob(job, held[job.id] ?? null) ?? job);
  const extra = Object.values(held).filter((job) => !ids.has(job.id)).sort((a, b) => b.startedAt - a.startedAt);
  return [...extra, ...merged];
}

/**
 * Drop the attempts a newer one has taken over: a clone that failed, was cancelled or was
 * interrupted is put away once the same repository has a newer attempt running or finished, so
 * its Retry is not offered beside the retry already under way, and an old failure does not sit
 * beside the clone that since succeeded. A finished clone is kept.
 */
export function withoutSupersededAttempts(jobs: readonly RepoCloneJob[]): RepoCloneJob[] {
  return jobs.filter((job) => {
    if (job.state === "done" || ACTIVE.includes(job.state)) return true;
    const newest = newestJobFor(jobs, `${job.owner}/${job.name}`);
    return !(newest && newest.id !== job.id && (newest.state === "done" || ACTIVE.includes(newest.state)));
  });
}

export interface CloneJobs {
  /** Active jobs first, then the last finished ones, as the route answered. Empty until it answers. */
  jobs: readonly RepoCloneJob[];
  /** One job by id, so a card keeps following the job it started through every state. */
  byId(id: string | null): RepoCloneJob | null;
  /** The newest job for `owner/name` (case-insensitive), whatever state it is in. */
  byRepository(reference: string): RepoCloneJob | null;
  /** Read the route now, for a caller that just started or cancelled a job. */
  refresh(): void;
  /**
   * Keep what an action answered (cancel's cancelled job, a retry's new job) until a list read
   * shows the job at least as far along, then read the route. The list can be stale when a
   * refresh fails, and an action that succeeded must not look undone.
   */
  record(job: RepoCloneJob): void;
}

/**
 * Clone jobs for a surface that draws them, kept current from `repo_clone_changed`.
 *
 * The first-run card, Setup's Clones list and (in later phases) the Repo field and the GitHub
 * group all draw `CloneJobRow` from this one hook, so a job reads the same wherever it shows.
 * `enabled` is the `repository-clone` flag: with it off the route is not there and nothing is read.
 * Which answer wins, and what a failed read leaves on screen, is `createCloneJobsReader`'s.
 */
export function useCloneJobs(enabled: boolean): CloneJobs {
  const revision = useContext(RepoCloneRevisionContext);
  const [jobs, setJobs] = useState<readonly RepoCloneJob[]>([]);
  const [manual, setManual] = useState(0);
  const [held, setHeld] = useState<Readonly<Record<string, RepoCloneJob>>>({});
  const reader = useMemo(
    () => createCloneJobsReader({
      read: fetchCloneJobs,
      publish: (next) => {
        setJobs(next);
        // A held answer the list now reports at least as far along is the list's to report; one it
        // lacks, or still has behind, stays.
        setHeld((current) => {
          const listed = new Map(next.map((job) => [job.id, job] as const));
          const kept = Object.entries(current).filter(([id, job]) => {
            const seen = listed.get(id);
            return !seen || fresherJob(seen, job) !== seen;
          });
          return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
        });
      },
    }),
    [],
  );

  // One read on mount, and again whenever the stream says a job moved or a caller asks.
  useEffect(() => {
    if (enabled) void reader.request();
  }, [reader, enabled, revision, manual]);

  const refresh = useCallback(() => setManual((n) => n + 1), []);
  const record = useCallback((job: RepoCloneJob) => {
    setHeld((current) => ({ ...current, [job.id]: fresherJob(current[job.id] ?? null, job) ?? job }));
    setManual((n) => n + 1);
  }, []);
  return useMemo<CloneJobs>(() => {
    const shown = enabled ? mergeHeldJobs(jobs, held) : [];
    return {
      jobs: shown,
      byId: (id) => (id === null ? null : (shown.find((job) => job.id === id) ?? null)),
      byRepository: (reference) => newestJobFor(shown, reference),
      refresh,
      record,
    };
  }, [enabled, jobs, held, refresh, record]);
}
