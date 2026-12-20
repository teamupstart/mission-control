import {
  REPO_SETUP_START_UNAVAILABLE_REASON,
  repoSetupReceipt,
  type RepoSetupChoice,
  type RepoSetupChoiceAnswer,
  type RepoSetupRefusal,
} from "@shared/repo-setup.ts";
import { recordRepoSetupChoice, repoSetupView, resolveRepoSetupRepoAsync, type RepoSetupRepo } from "./state.ts";
import { fileRepoSetupTask, type RepoSetupFileResult, type RepoSetupFilerDeps, type RepoSetupFilerOrigin } from "./task.ts";

/**
 * One choice, from either door (`POST /api/repos/setup` and `POST /dispatch/repo-setup`), answered
 * the same way. `later`, `never` and `reset` are recorded under the state rule, announced as
 * `repo_setup_changed` for the repository, and answer `recorded` with their own receipt. `start`
 * files the setup task (`fileRepoSetupTask`) and answers `filed`, `existing` or a refusal, each
 * with its receipt; a caller with no filer (`start` omitted) answers 503 `unavailable`.
 */
export type RepoSetupChoiceResult =
  | { status: 200; body: RepoSetupChoiceAnswer }
  | { status: 409 | 503; body: RepoSetupRefusal };

/** What `start` needs: the filer's dependencies, less the announcement, and where it came from. */
export interface RepoSetupStartContext {
  deps: Omit<RepoSetupFilerDeps, "announce">;
  origin: RepoSetupFilerOrigin;
}

export async function answerRepoSetupChoice(
  repoRoot: string,
  choice: RepoSetupChoice,
  announce: (repoRoot: string) => void,
  now?: number,
  start?: RepoSetupStartContext,
): Promise<RepoSetupChoiceResult> {
  // Resolved once for the whole choice: the record, the announcement and the view all take it.
  const repo = await resolveRepoSetupRepoAsync(repoRoot);
  const repoName = repo.name;
  if (choice === "start" && start) {
    const filed = await fileRepoSetupTask({ repo, origin: start.origin, start: true }, { ...start.deps, announce });
    return answerFiled(repo, filed, now);
  }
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
  recordRepoSetupChoice(repo, choice, now ?? Date.now());
  announce(repo.key);
  // The write takes the request's time; the view, unless the caller fixed the clock, samples it
  // after git answers, as GET does, so a quiet period that ends during the check reads as ended.
  const view = await repoSetupView(repo, now === undefined ? {} : { now });
  return { status: 200, body: { view, outcome: "recorded", receipt: repoSetupReceipt({ kind: choice, repoName }) } };
}

/** Serialize the filer's answer: `existing` and `filed` are 200, every refusal 409 or 503, each with its receipt. */
async function answerFiled(repo: RepoSetupRepo, filed: RepoSetupFileResult, now?: number): Promise<RepoSetupChoiceResult> {
  const repoName = repo.name;
  if (filed.kind === "refused") {
    const receipt = filed.refusal === "unavailable"
      ? repoSetupReceipt({ kind: "unavailable", repoName, reason: filed.error })
      : filed.refusal === "open-pr"
        ? repoSetupReceipt({ kind: "open-pr", repoName, url: filed.url ?? null })
        : repoSetupReceipt({ kind: filed.refusal, repoName });
    return { status: filed.status, body: { error: filed.error, kind: filed.refusal, ...(filed.url ? { url: filed.url } : {}), receipt } };
  }
  const task = { id: filed.task.id, title: filed.task.title };
  const receipt = filed.kind === "existing"
    ? repoSetupReceipt({ kind: "existing", repoName, task })
    : repoSetupReceipt({ kind: "filed", repoName, task, held: filed.held });
  const view = await repoSetupView(repo, now === undefined ? {} : { now });
  return { status: 200, body: { view, outcome: filed.kind, receipt, task } };
}
