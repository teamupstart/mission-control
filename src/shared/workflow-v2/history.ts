import type { WorkflowEngine } from "../workflow.ts";

/** How one engine's runs went, over the history that is still kept. */
export interface EngineHistory {
  runs: number;
  /** Runs that reached the end of their workflow. The others were stopped, or are still going. */
  finished: number;
  /** V1: the run was blocked at some point. V2: it opened a card in your inbox. */
  neededYou: number;
  /** Runs whose Pull Request step ended with a pull request. */
  pullRequests: number;
  /** The middle one of their times from the first submission to the pull request, or null for none. */
  msToPullRequest: number | null;
  /** The average over the finished runs, or null for none. */
  roundsPerRun: number | null;
  /** Judges that ran or were left out, counted once for each run they are in. */
  judges: number;
  /** Those of them that a limit, an outage or you left out at least once. A pass that was kept isn't one. */
  judgesLeftOut: number;
}

export type EngineComparison = Record<WorkflowEngine, EngineHistory>;
