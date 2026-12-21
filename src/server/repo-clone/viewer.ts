// Who the signed-in `gh` account is, and which organizations it belongs to: the identity behind
// "owned by you" (the trust box's default) and "not found, or <login> cannot read it". Cached for
// ten minutes per daemon; a failure is never cached, so Retry asks again. The GitHub group in the
// picker (a later phase) reads the same answer.
import { GH_MINIMUM_VERSION, ghVersionAtLeast } from "@shared/gh-version.ts";
import type { RepoCloneError } from "@shared/repo-clone.ts";
import { classifyGhFailure, runGh } from "./gh.ts";

export interface RepoCloneViewer {
  login: string;
  organizations: string[];
}

export type ViewerResult = { ok: true; viewer: RepoCloneViewer } | { ok: false; error: RepoCloneError };

const VIEWER_TTL_MS = 10 * 60 * 1000;
const VERSION_TIMEOUT_MS = 8000;
const API_TIMEOUT_MS = 20_000;

let cached: { viewer: RepoCloneViewer; at: number } | null = null;
let inFlight: Promise<ViewerResult> | null = null;
/** Advances on every forget, so a read that started before one never stores what it learned. */
let generation = 0;

/**
 * Forget the cached identity, e.g. after the operator signs in as someone else. A read already in
 * flight is detached too: it still answers its own callers, but it does not fill the cache, and no
 * caller from now on joins it.
 */
export function forgetRepoCloneViewer(): void {
  cached = null;
  inFlight = null;
  generation += 1;
}

function logins(stdout: string): string[] {
  return stdout.split(/\s+/).map((line) => line.trim()).filter(Boolean);
}

async function readViewer(): Promise<ViewerResult> {
  const version = await runGh(["--version"], { timeoutMs: VERSION_TIMEOUT_MS });
  if (version.notStarted) return { ok: false, error: classifyGhFailure(version, "github.com") };
  const atLeast = version.code === 0 ? ghVersionAtLeast(version.stdout, GH_MINIMUM_VERSION) : null;
  if (atLeast === false) {
    return {
      ok: false,
      error: {
        code: "gh-outdated",
        message: `The installed GitHub CLI is older than the required ${GH_MINIMUM_VERSION}. Upgrade it, then try again.`,
      },
    };
  }

  const user = await runGh(["api", "user", "--jq", ".login"], { timeoutMs: API_TIMEOUT_MS });
  const login = user.stdout.trim();
  if (user.code !== 0 || !login) return { ok: false, error: classifyGhFailure(user, "your GitHub account") };

  // Organizations are best-effort: an organization that enforces SAML SSO for an unauthorized
  // token answers an error here, which must not stop a clone of the viewer's own repositories.
  // One request for the first hundred organizations, never a walk through every page (Jordan accepted
  // this limit for every consumer of the identity). An organization beyond the first hundred is absent
  // from this identity: the picker cannot narrow a search to it with `owner/name`, and the clone
  // resolve and the trust-box default do not count it as owned by the account. The picker's search
  // strings cover about ninety owners at most; `owner/name` narrows to an owner only when it is in this list.
  const orgs = await runGh(["api", "user/orgs?per_page=100", "--jq", ".[].login"], { timeoutMs: API_TIMEOUT_MS });
  return { ok: true, viewer: { login, organizations: orgs.code === 0 ? logins(orgs.stdout) : [] } };
}

/** The signed-in account, from cache when it is under ten minutes old, else from `gh`. */
export async function getRepoCloneViewer(options: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<ViewerResult> {
  if (!options.fresh && cached && Date.now() - cached.at < VIEWER_TTL_MS) return { ok: true, viewer: cached.viewer };
  // Callers share one in-flight read, bounded by gh's own timeouts. A caller's signal only stops
  // that caller waiting for it: the read goes on for the others and fills the cache.
  if (!inFlight) {
    const mine = generation;
    const pending: Promise<ViewerResult> = readViewer().then((result) => {
      if (result.ok && generation === mine) cached = { viewer: result.viewer, at: Date.now() };
      return result;
    }).finally(() => { if (inFlight === pending) inFlight = null; });
    inFlight = pending;
  }
  const read = inFlight;
  const { signal } = options;
  if (!signal) return read;
  const cancelled: ViewerResult = { ok: false, error: { code: "unknown", message: "Cancelled while asking GitHub." } };
  if (signal.aborted) return cancelled;
  return Promise.race([
    read,
    new Promise<ViewerResult>((resolve) => signal.addEventListener("abort", () => resolve(cancelled), { once: true })),
  ]);
}
