// How the clone service runs `gh`: always github.com, never a prompt, never a repository
// selector inherited from the daemon's environment, and every failure read into one of the
// error codes a client can act on (`RepoCloneError`).
import { classifyGitHubSsoRefusal, ssoRefusalMessage } from "@shared/github-sso.mjs";
import type { RepoCloneError } from "@shared/repo-clone.ts";
import { gitHubQuota, type GitHubTransient } from "../github/quota.ts";
import { ghBin } from "../config.ts";
import { spawnStreaming, type StreamingSpawnOptions, type StreamingSpawnResult } from "../util/exec.ts";

/**
 * The environment every clone-service `gh` call adds to the executable locator's. `GH_HOST` is
 * pinned so a machine-level Enterprise host cannot retarget `owner/name`; prompts are off because
 * the daemon has no terminal to answer them; and git's repository selectors are removed so a
 * stray `GIT_DIR` cannot redirect the clone.
 */
const GH_ENVIRONMENT: Record<string, string | undefined> = {
  GH_HOST: "github.com",
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_DEBUG: "",
  GIT_TERMINAL_PROMPT: "0",
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_INDEX_FILE: undefined,
};

export type GhRun = StreamingSpawnResult & { transient?: GitHubTransient };

export function cloneGraphqlPause(): number | null {
  return gitHubQuota.pause(["api", "graphql"], { ...process.env, ...GH_ENVIRONMENT })?.retryAt ?? null;
}

/** Run `gh` with the clone service's environment. Resolves with the result; never rejects. */
export function runGh(
  args: string[],
  options: Omit<StreamingSpawnOptions, "env"> & { env?: Record<string, string | undefined> },
): Promise<GhRun> {
  const env = { ...GH_ENVIRONMENT, ...options.env };
  return gitHubQuota.execute("repo-clone", args, { ...process.env, ...env },
    argv => spawnStreaming(ghBin(), argv, { ...options, env }),
    stderr => ({ stdout: "", stderr, code: 1, timedOut: false, notStarted: true, aborted: false, signal: null }));
}

const AUTH_PATTERN =
  /gh auth login|not logged in|authentication required|requires authentication|HTTP 401|Bad credentials|no oauth token/i;
// GitHub's own phrases only. A bare "not found" also reads "executable file `git` not found in
// $PATH", which is a missing tool and not an unreadable repository.
const NOT_FOUND_PATTERN = /Could not resolve to a Repository|HTTP 404|repository not found/i;
const DISK_PATTERN = /No space left on device|ENOSPC|disk quota/i;
const NETWORK_PATTERN =
  /Could not resolve host|Failed to connect|Connection (?:reset|refused|timed out)|network is unreachable|early EOF|RPC failed|unable to access|TLS|SSL|dial tcp|i\/o timeout|HTTP 5\d\d|remote end hung up|the remote end hung up|unexpected disconnect/i;

function firstLine(text: string): string {
  return text.split(/[\r\n]/).map((line) => line.trim()).find(Boolean) ?? "";
}

/**
 * Read a failed `gh` run into a refusal. `not-found` carries only a default message: the caller
 * knows which account is signed in and words it ("not found, or <login> cannot read it").
 */
export function classifyGhFailure(run: GhRun, target: string): RepoCloneError {
  if (run.notStarted) {
    // Only a confirmed absence is "not installed": a gh that is there but cannot start (permissions,
    // a bad interpreter) needs fixing, not installing, and its own reason is what says which.
    if (/was not found in the executable environment|ENOENT/.test(run.stderr)) {
      return { code: "gh-missing", message: "The GitHub CLI (gh) is not installed. Install it in Setup, then try again." };
    }
    const reason = firstLine(run.stderr);
    return { code: "unknown", message: `The GitHub CLI (gh) could not be started${reason ? `: ${reason}` : "."}` };
  }
  if (run.timedOut) {
    return { code: "timeout", message: `GitHub did not answer for ${target} in time. Check the connection and retry.` };
  }
  const sso = classifyGitHubSsoRefusal(run.stderr);
  if (sso) {
    return {
      code: "sso",
      message: ssoRefusalMessage({ target, refusal: sso, remedy: "Authorize it, then retry." }),
      ...(sso.authorizeUrl ? { authorizeUrl: sso.authorizeUrl } : {}),
    };
  }
  if (DISK_PATTERN.test(run.stderr)) {
    return { code: "disk-full", message: "The disk is full, so the clone could not be written. Free some space and retry." };
  }
  if (AUTH_PATTERN.test(run.stderr)) {
    return { code: "gh-auth", message: "Not signed in to github.com. Run `gh auth login --web` and try again." };
  }
  if (NOT_FOUND_PATTERN.test(run.stderr)) {
    return { code: "not-found", message: `${target} was not found, or the signed-in account cannot read it.` };
  }
  if (NETWORK_PATTERN.test(run.stderr)) {
    return { code: "network", message: `Could not reach GitHub for ${target}. Check the connection and retry.` };
  }
  const detail = firstLine(run.stderr);
  return { code: "unknown", message: detail ? `gh failed for ${target}: ${detail}` : `gh failed for ${target} (exit ${run.code ?? run.signal ?? "unknown"}).` };
}
