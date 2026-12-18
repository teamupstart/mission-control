import {
  REPO_SETUP_START_UNAVAILABLE_REASON,
  repoSetupReceipt,
  type RepoSetupChoice,
  type RepoSetupChoiceAnswer,
  type RepoSetupRefusal,
} from "@shared/repo-setup.ts";
import { recordRepoSetupChoice, repoSetupView, resolveRepoSetupRepo } from "./state.ts";

/**
 * One choice, from either door (`POST /api/repos/setup` and `POST /dispatch/repo-setup`), answered
 * the same way. `later`, `never` and `reset` are recorded under the state rule, announced as
 * `repo_setup_changed` for the repository, and answer `recorded` with their own receipt. `start`
 * answers 503 `unavailable` until the setup task ships.
 */
export type RepoSetupChoiceResult =
  | { status: 200; body: RepoSetupChoiceAnswer }
  | { status: 409 | 503; body: RepoSetupRefusal };

export async function answerRepoSetupChoice(
  repoRoot: string,
  choice: RepoSetupChoice,
  announce: (repoRoot: string) => void,
  now = Date.now(),
): Promise<RepoSetupChoiceResult> {
  // Resolved once for the whole choice: the record, the announcement and the view all take it.
  const repo = resolveRepoSetupRepo(repoRoot);
  const repoName = repo.name;
  if (choice === "start") {
    return {
      status: 503,
      body: {
        error: REPO_SETUP_START_UNAVAILABLE_REASON,
        kind: "unavailable",
        receipt: repoSetupReceipt({ kind: "unavailable", repoName, reason: REPO_SETUP_START_UNAVAILABLE_REASON }),
      },
    };
  }
  recordRepoSetupChoice(repo, choice, now);
  announce(repo.key);
  const view = await repoSetupView(repo, { now });
  return { status: 200, body: { view, outcome: "recorded", receipt: repoSetupReceipt({ kind: choice, repoName }) } };
}
