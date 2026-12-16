import { parseGitHubRepositoryReference } from "@shared/github-repository.mjs";

/**
 * The draft input a dispatch cannot leave without, in the order the form asks for it.
 *
 * `canSubmit` refuses on this and the buttons' tooltips say it, so the reason a button gives
 * and the state it is in come from one reading and cannot disagree.
 */
export type DispatchDraftGap = "repository" | "intent";

export const DISPATCH_DRAFT_GAP_REASON: Record<DispatchDraftGap, string> = {
  repository: "Choose a repository first",
  intent: "Describe the task first",
};

export function dispatchDraftGap(draft: { repoRoot: string; intent: string }): DispatchDraftGap | null {
  if (!draft.repoRoot.trim()) return "repository";
  if (!draft.intent.trim()) return "intent";
  return null;
}

/**
 * Which note the Repo field carries under it, if any.
 *
 * - `github`: the text names a GitHub repository (`owner/name` or a GitHub URL) and is not
 *   itself an indexed checkout. Mission Control dispatches into a checkout on this machine, so
 *   the form says so before submit instead of the daemon refusing "not a git repository" after.
 *   Said even while the picker lists checkouts the text happens to match: the field still holds
 *   a GitHub name, and the note is what tells the operator to take a checkout instead.
 * - `empty`: the index answered, and it holds no repository. Never while it is still loading
 *   or could not be read: neither is an empty index.
 *
 * When both apply, the more specific `github` note is the one shown.
 */
export type DispatchRepoNote = "github" | "empty";

export function dispatchRepoNote(input: {
  value: string;
  repos: readonly string[];
  loading: boolean;
  unavailable: boolean;
}): DispatchRepoNote | null {
  const typed = input.value.trim();
  if (typed && parseGitHubRepositoryReference(typed) && !input.repos.includes(typed)) return "github";
  if (!input.loading && !input.unavailable && input.repos.length === 0) return "empty";
  return null;
}
