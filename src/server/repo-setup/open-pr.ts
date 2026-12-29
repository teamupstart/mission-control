import { parseGitHubRemoteUrl } from "@shared/github-repository.mjs";
import {
  REPO_SETUP_GITHUB_ORIGIN_REASON,
  repoSetupPrListArgs,
  REPO_SETUP_PR_LIST_LIMIT,
  repoSetupCandidateUrl,
  repoSetupPrFilesCut,
  repoSetupPrSignal,
  type RepoSetupListedPr,
  type RepoSetupPrSignal,
} from "@shared/repo-setup.ts";
import type { Task } from "@shared/types.ts";
import { githubRunner } from "../github/quota.ts";
import { run, type RunResult } from "../util/exec.ts";
import { openPreviousSetupRun, resolveRepoSetupRepo, type RepoSetupRef } from "./state.ts";

/**
 * The previous-run lookup (`docs/repo-setup.md`, plan 4.3 steps 3 and 4): Mission Control's own
 * record first, then every open pull request on GitHub, matched on four signals so none is
 * relied on alone. It runs at filing and again before every launch of a setup task.
 */

export type { RepoSetupListedPr, RepoSetupPrSignal } from "@shared/repo-setup.ts";
export { repoSetupPrSignal } from "@shared/repo-setup.ts";

export type PreviousSetupRunAnswer =
  /** No previous run: the candidates it checked and origin's repository, for the first-step block. */
  | { kind: "none"; candidates: string[]; repository: string }
  /** Another setup task for the repository is open. */
  | { kind: "existing"; task: Task }
  /** A previous run's pull request is open on GitHub. */
  | { kind: "open"; url: string; signal: RepoSetupPrSignal }
  /** GitHub could not answer, the list may be cut, or there is no GitHub origin. */
  | { kind: "unknown"; reason: string };

/** How long the lookup waits for each of git and `gh` before it answers `unknown`. */
export const REPO_SETUP_LOOKUP_TIMEOUT_MS = 20_000;

export interface FindPreviousSetupRunOptions {
  /** The setup task about to launch: its own open status does not count. */
  launching?: string;
  /** Runs git and `gh`. A seam for the tests' fake `gh`; production runs the real binaries. */
  run?: (bin: string, args: string[], options: { cwd: string; timeoutMs: number }) => Promise<RunResult>;
  timeoutMs?: number;
}

/**
 * Match one listed page against the signals. A match is `open` even in a full page; a full page
 * with none is `unknown`, because the list may be cut. `listed` is how many entries GitHub
 * returned, readable or not.
 */
export function matchPreviousSetupRun(
  prs: readonly RepoSetupListedPr[],
  candidates: readonly string[],
  listed = prs.length,
): Exclude<PreviousSetupRunAnswer, { kind: "none" | "existing" }> | { kind: "none"; candidates: string[] } {
  for (const pr of prs) {
    const signal = repoSetupPrSignal(pr, candidates);
    if (signal) return { kind: "open", url: pr.url, signal };
  }
  if (listed >= REPO_SETUP_PR_LIST_LIMIT) {
    return { kind: "unknown", reason: `GitHub listed ${REPO_SETUP_PR_LIST_LIMIT} open pull requests, so an earlier agent setup pull request may be beyond the list` };
  }
  const cut = prs.find(repoSetupPrFilesCut);
  if (cut) {
    return { kind: "unknown", reason: `GitHub listed only part of the changed files of ${cut.url}, so a setup file may be among those not listed` };
  }
  return { kind: "none", candidates: [...new Set(candidates.map(repoSetupCandidateUrl))] };
}

function failure(what: string, result: RunResult): string {
  if (result.timedOut) return `${what} timed out`;
  const detail = (result.stderr || result.stdout).trim().split("\n").at(-1)?.trim();
  return detail ? `${what} failed: ${detail}` : `${what} failed`;
}

/** The checkout's `origin` as a GitHub `owner/name`, or the reason it is not known to be on GitHub. */
export async function repoSetupGitHubOrigin(
  checkout: string,
  options: Pick<FindPreviousSetupRunOptions, "run" | "timeoutMs"> = {},
): Promise<{ ok: true; repository: string } | { ok: false; reason: string }> {
  const execute = options.run ?? run;
  const result = await execute("git", ["remote", "get-url", "origin"], { cwd: checkout, timeoutMs: options.timeoutMs ?? REPO_SETUP_LOOKUP_TIMEOUT_MS });
  if (result.code !== 0 || result.outcomeUnknown) return { ok: false, reason: REPO_SETUP_GITHUB_ORIGIN_REASON };
  const identity = parseGitHubRemoteUrl(result.stdout.trim());
  return identity ? { ok: true, repository: `${identity.owner}/${identity.repo}` } : { ok: false, reason: REPO_SETUP_GITHUB_ORIGIN_REASON };
}

/**
 * Whether a previous setup run blocks a new one for this repository, in plan 4.3's order:
 *
 * 1. Mission Control's record (`openPreviousSetupRun`): an open setup task answers `existing`,
 *    and every recorded unmerged pull request URL becomes a candidate (never a refusal alone).
 * 2. With no GitHub `origin`, `unknown` with the GitHub-origin reason: v1 cannot see another
 *    machine's setup pull request, so it fails closed (D8). `gh` is never asked.
 * 3. One `gh pr list` of open pull requests, matched on a candidate URL, the marker, the setup
 *    branch prefix or a setup file. A failure, a timeout or a full page with no match is
 *    `unknown`.
 */
export async function findPreviousSetupRun(ref: RepoSetupRef, options: FindPreviousSetupRunOptions = {}): Promise<PreviousSetupRunAnswer> {
  const repo = resolveRepoSetupRepo(ref);
  const record = openPreviousSetupRun(repo, options.launching ? { launching: options.launching } : {});
  if (record.openTask) return { kind: "existing", task: record.openTask };
  const origin = await repoSetupGitHubOrigin(repo.path, options);
  if (!origin.ok) return { kind: "unknown", reason: origin.reason };
  const execute = options.run ?? githubRunner("repo-setup");
  // Origin's repository, named: gh's own base-repository choice would be a fork's parent.
  const listed = await execute("gh", repoSetupPrListArgs(origin.repository), { cwd: repo.path, timeoutMs: options.timeoutMs ?? REPO_SETUP_LOOKUP_TIMEOUT_MS });
  if (listed.code !== 0 || listed.outcomeUnknown) {
    return { kind: "unknown", reason: `GitHub could not list open pull requests (${failure("gh pr list", listed)})` };
  }
  let prs: unknown;
  try {
    prs = JSON.parse(listed.stdout);
  } catch {
    return { kind: "unknown", reason: "GitHub's list of open pull requests could not be read" };
  }
  if (!Array.isArray(prs)) return { kind: "unknown", reason: "GitHub's list of open pull requests could not be read" };
  const page = prs.filter((pr): pr is RepoSetupListedPr => typeof pr === "object" && pr !== null && typeof (pr as RepoSetupListedPr).url === "string");
  const matched = matchPreviousSetupRun(page, record.candidates, prs.length);
  const answer: PreviousSetupRunAnswer = matched.kind === "none" ? { ...matched, repository: origin.repository } : matched;
  // An entry with no URL cannot be matched or reported, so a page holding one is never read as clear.
  if (answer.kind === "none" && page.length !== prs.length) {
    return { kind: "unknown", reason: "GitHub's list of open pull requests could not be read" };
  }
  return answer;
}
