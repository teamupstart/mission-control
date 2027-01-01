import type { Task } from "@shared/types.ts";
import { checkoutGitHubRepository } from "../github/repository.ts";
import { gitHubQuota } from "../github/quota.ts";
import { parsePrUrl } from "../inspector/github.ts";
import { queryPr } from "../pr.ts";
import { checkoutsOf, type Checkout } from "./checkouts.ts";
import type { RunPullRequest } from "./store.ts";
import { branchOf, hasChanges } from "./work.ts";

// Whether each repository of a session's work has its pull request (plan section 3.8). It only
// asks GitHub whether one exists for the branch. What is in it isn't checked.

export type RepoLook = Pick<Checkout, "slot" | "name" | "root"> & { branch: string | null } & (
  | { is: "found"; pr: RunPullRequest }
  | { is: "missing" }
  /** It changed nothing, so it needs none. */
  | { is: "unchanged" }
  /** Its remote isn't on GitHub, so it can't have one. */
  | { is: "no_github" }
  /** GitHub couldn't be asked. `pausedUntil` is set while its own limit is used up. */
  | { is: "unknown"; pausedUntil: number | null }
);

export interface LookInput {
  cwd: string;
  task: Task | null;
  /** When the run started. One merged before that belongs to earlier work. */
  since: number;
  /**
   * Repositories that had something to publish when the step began, whatever they hold now. Every
   * other changed one is in the answer too, so one without GitHub is named again at the end.
   */
  slots: readonly string[];
}
export type LookForPullRequests = (input: LookInput) => Promise<RepoLook[]>;

export interface LookParts {
  query?: typeof queryPr;
  repository?: typeof checkoutGitHubRepository;
  pausedUntil?: () => number | null;
}

export function createPullRequestLook(parts: LookParts = {}): LookForPullRequests {
  const query = parts.query ?? queryPr;
  const repository = parts.repository ?? checkoutGitHubRepository;
  const pausedUntil = parts.pausedUntil ?? (() => gitHubQuota.pause(["pr", "list"])?.retryAt ?? null);

  return async ({ cwd, task, since, slots }) =>
    Promise.all((await checkoutsOf(cwd, task)).map(async (checkout): Promise<RepoLook> => {
      const { slot, name, root } = checkout;
      const branch = await branchOf(root);
      const at = { slot, name, root, branch };
      const changed = await hasChanges(checkout, task);
      if (!changed && !slots.includes(slot)) return { ...at, is: "unchanged" };
      const none: RepoLook = { ...at, is: changed ? "missing" : "unchanged" };
      // `queryPr` answers "error" for such a checkout every time, so it is never asked.
      if (!(await repository(root)).ok) return changed ? { ...at, is: "no_github" } : none;
      if (!branch) return none;
      const found = await query(root, branch);
      if (found === "error") return { ...at, is: "unknown", pausedUntil: pausedUntil() };
      const pr = Array.isArray(found) ? found[0] : found;
      if (!pr || pr.state === "closed") return none;
      // An old merged one on a branch that is used again doesn't hold this work.
      if (pr.state === "merged" && (pr.mergedAt ?? 0) < since && pr.headSha !== pr.worktreeHeadSha) return none;
      const number = pr.number ?? parsePrUrl(pr.url)?.number ?? 0;
      return { ...at, is: "found", pr: { repoSlot: slot, url: pr.url, number, state: pr.state } };
    }));
}
