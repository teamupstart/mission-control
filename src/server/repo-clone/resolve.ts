// Resolve a repository reference before anything is cloned (guard rails G1 and G2): parse it to
// `owner/name` on github.com, ask `gh repo view` whether the signed-in account can read it, and
// say where it would land and what is already there. Nothing here writes.
import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { parseGitHubRepositoryReference } from "@shared/github-repository.mjs";
import type {
  RepoCloneDestination,
  RepoCloneError,
  RepoCloneLayout,
  RepoCloneResolution,
} from "@shared/repo-clone.ts";
import { readCheckoutGitHubOrigin } from "../github/repository.ts";
import { isScanUnavailable, listRepos } from "../repos.ts";
import { savedCloneDirectory, validateCloneDirectory, cloneDirectorySuggestion } from "./config.ts";
import { classifyGhFailure, runGh } from "./gh.ts";
import { forgetRepoCloneViewer, getRepoCloneViewer } from "./viewer.ts";

const VIEW_TIMEOUT_MS = 20_000;

/**
 * How long reading a checkout's `origin` may take. Not `checkoutGitHubOrigin`'s default 400 ms,
 * which is the PR publication hook's decision deadline: here a read that runs out is taken as "not
 * this repository", which would offer a second clone of a checkout already on disk, or call a
 * folder that holds the repository something else. A cold `git` on a busy machine can take most
 * of 400 ms on its own, so this waits for an answer.
 */
const ORIGIN_READ_TIMEOUT_MS = 5_000;
const VIEW_FIELDS = "nameWithOwner,visibility,isFork,parent,isArchived,diskUsage,defaultBranchRef,viewerPermission,owner";

export type ResolveOutcome =
  | { ok: true; resolution: RepoCloneResolution }
  | { ok: false; status: 400 | 404 | 409 | 502 | 503; error: RepoCloneError };

const ViewSchema = z.object({
  nameWithOwner: z.string(),
  visibility: z.string().optional(),
  isFork: z.boolean().optional(),
  parent: z.object({ name: z.string(), owner: z.object({ login: z.string() }).partial() }).partial().nullable().optional(),
  isArchived: z.boolean().optional(),
  diskUsage: z.number().optional(),
  defaultBranchRef: z.object({ name: z.string() }).partial().nullable().optional(),
  viewerPermission: z.string().nullable().optional(),
  owner: z.object({ login: z.string() }).partial().optional(),
});

/** The HTTP status a refusal maps to. */
export function statusForRepoCloneError(error: RepoCloneError): 400 | 404 | 409 | 502 | 503 {
  switch (error.code) {
    case "unparseable":
    case "directory":
      return 400;
    case "not-found":
      return 404;
    case "index-managed":
    case "index-full":
    case "collision":
    case "trust-folders-off":
    case "cancelled":
      return 409;
    case "gh-missing":
    case "gh-outdated":
    case "gh-auth":
    case "sso":
    case "origin-unread":
      return 503;
    default:
      return 502;
  }
}

/** The folder name a destination uses: `<name>`, or `<owner>-<name>` when asked or taken. */
export function destinationFolderName(owner: string, name: string, layout: RepoCloneLayout): string {
  return layout === "owner-name" ? `${owner}-${name}` : name;
}

/** What is at `path`, without following a link. */
export function entryKind(path: string): "missing" | "directory" | "other" {
  try {
    return lstatSync(path).isDirectory() ? "directory" : "other";
  } catch {
    return "missing";
  }
}

/** How many indexed checkouts have their origin read at once, so a large index is not one long queue. */
const ORIGIN_READ_CONCURRENCY = 8;

/** A checkout whose origin git would not tell: it may or may not be the repository asked about. */
const UNREAD = Symbol("unread origin");

/**
 * `owner/name` (lower-cased) of the GitHub repository a checkout's `origin` names, as git answers
 * it now. Never cached: git's answer depends on more than the checkout's own `.git/config` (an
 * `include` of another file, a global `url.insteadOf` rewrite), so a remembered answer could go
 * stale without any sign and hide a checkout that is this repository. A read git did not answer
 * (a timeout, a failure) is tried once more, and if it still has no answer it is `UNREAD`, which a
 * lookup reports rather than taking for "not this repository".
 */
async function indexedOrigin(checkout: string): Promise<string | null | typeof UNREAD> {
  let read = await readCheckoutGitHubOrigin(checkout, ORIGIN_READ_TIMEOUT_MS);
  if (!read.answered) read = await readCheckoutGitHubOrigin(checkout, ORIGIN_READ_TIMEOUT_MS);
  return read.answered ? read.identity : UNREAD;
}

/**
 * What the index says about `owner/name`: the checkout that already is it, or `unread` when none
 * of the checkouts read is it but a folder named for it could not be read, so it may be that one.
 */
export type CheckoutOnDisk = { path: string } | { unread: string[] } | null;

/**
 * The indexed checkout of `owner/name`, found by comparing the GitHub origin of indexed checkouts.
 * Folders named `<name>` or `<owner>-<name>` are read first, the usual layout and the cheap answer.
 * When none of them is the repository, every other indexed checkout is read too, a few at a time,
 * because a checkout kept under a name of its own (`~/work/my-project`) is still this repository,
 * and missing it would clone a duplicate.
 *
 * A folder named for the repository whose origin git would not tell, even on a second try, is not
 * a "no": it is very likely this repository, so with no match elsewhere the answer is `unread`,
 * never null, and the clone is refused until git answers there. An unreadable checkout under any
 * other name is skipped instead: it is no more likely to be this repository than any other, and
 * one broken checkout (a volume git refuses for dubious ownership, say) must not refuse every clone.
 */
export async function findCheckoutOnDisk(owner: string, name: string): Promise<CheckoutOnDisk> {
  let repos: string[];
  try {
    repos = await listRepos();
  } catch (error) {
    if (!isScanUnavailable(error)) throw error;
    return null;
  }
  const named = await findNamedCheckout(repos, owner, name);
  if (named && "path" in named) return named;
  const unread = named?.unread ?? [];
  const wanted = namedFolders(owner, name);
  const identity = `${owner}/${name}`.toLowerCase();
  const others = repos.filter((repo) => !wanted.has(basename(repo).toLowerCase()));
  for (let start = 0; start < others.length; start += ORIGIN_READ_CONCURRENCY) {
    const batch = others.slice(start, start + ORIGIN_READ_CONCURRENCY);
    const origins = await Promise.all(batch.map((repo) => indexedOrigin(repo)));
    const found = batch.find((_, index) => origins[index] === identity);
    if (found) return { path: found };
  }
  return unread.length > 0 ? { unread } : null;
}

/** The folder names (lower-cased) a checkout of `owner/name` usually has: `<name>` and `<owner>-<name>`. */
function namedFolders(owner: string, name: string): Set<string> {
  return new Set([name.toLowerCase(), `${owner}-${name}`.toLowerCase()]);
}

/**
 * The folder-name pass alone: the checkout among `repos` named `<name>` or `<owner>-<name>` whose
 * git origin is `owner/name`, or the named folders git would not read. No other checkout is
 * opened, so it costs one read per folder that carries the repository's name - which is what lets
 * the GitHub group in the picker mark many rows "already on disk" without a pass over the index
 * for each. `findCheckoutOnDisk` runs it first and widens to the rest of the index only when this
 * finds nothing.
 */
export async function findNamedCheckout(
  repos: readonly string[],
  owner: string,
  name: string,
): Promise<CheckoutOnDisk> {
  const wanted = namedFolders(owner, name);
  const identity = `${owner}/${name}`.toLowerCase();
  const unread: string[] = [];
  for (const repo of repos.filter((candidate) => wanted.has(basename(candidate).toLowerCase()))) {
    const origin = await indexedOrigin(repo);
    if (origin === identity) return { path: repo };
    if (origin === UNREAD) unread.push(repo);
  }
  return unread.length > 0 ? { unread } : null;
}

/** Where `owner/name` would land under `directory`, and what already holds that place. */
export async function judgeDestination(
  owner: string,
  name: string,
  directory: string,
  layout: RepoCloneLayout,
): Promise<RepoCloneDestination> {
  const path = join(directory, destinationFolderName(owner, name, layout));
  const identity = `${owner}/${name}`.toLowerCase();
  const kind = entryKind(path);
  let collision: RepoCloneDestination["collision"] = null;
  // Whether git gave no answer about what the folder holds, even on a second try.
  let unread = false;
  if (kind === "other") collision = "other";
  if (kind === "directory") {
    let read = await readCheckoutGitHubOrigin(path, ORIGIN_READ_TIMEOUT_MS);
    if (!read.answered) read = await readCheckoutGitHubOrigin(path, ORIGIN_READ_TIMEOUT_MS);
    unread = !read.answered;
    collision = read.answered && read.identity === identity ? "same-repository" : "other";
  }
  // A folder whose origin could not be read is never overwritten, and no `<owner>-<name>` folder is
  // offered beside it either: it may already be this repository, and that offer would clone it twice.
  const alternativePath = join(directory, destinationFolderName(owner, name, "owner-name"));
  const alternative = collision === "other" && !unread && path !== alternativePath && entryKind(alternativePath) === "missing"
    ? alternativePath
    : null;
  return { directory, path, collision, alternative };
}

/**
 * The folder a request lands in: the one it names (validated), else the saved folder, else the
 * suggestion. `confirmsSuggestion` is true when no folder is saved yet and the request names
 * exactly the suggestion, which an operator's start saves (D3's first confirmation).
 */
export async function chooseCloneDirectory(
  requested: string | undefined,
): Promise<{ ok: true; directory: string; confirmsSuggestion: boolean } | { ok: false; error: RepoCloneError }> {
  const saved = savedCloneDirectory();
  const suggestion = saved === null ? (await cloneDirectorySuggestion()).path : null;
  const wanted = requested ?? saved ?? suggestion!;
  const valid = validateCloneDirectory(wanted);
  if (!valid.ok) return { ok: false, error: { code: valid.code, message: valid.error } };
  const suggestedPath = suggestion === null ? null : validateCloneDirectory(suggestion);
  return {
    ok: true,
    directory: valid.path,
    // Only a folder the request names confirms the suggestion; leaving it out uses the suggestion
    // for this clone and saves nothing (D3: the first confirmation is a required selection).
    confirmsSuggestion: requested !== undefined && suggestedPath?.ok === true && suggestedPath.path === valid.path,
  };
}

/** Parse, ask GitHub, and judge the destination. */
export async function resolveRepoClone(input: {
  repository: string;
  directory?: string;
  layout?: RepoCloneLayout;
  /** Stops waiting on GitHub: the `gh` call is ended and the answer is a refusal nobody reads. */
  signal?: AbortSignal;
}): Promise<ResolveOutcome> {
  const reference = parseGitHubRepositoryReference(input.repository);
  if (!reference) {
    return {
      ok: false,
      status: 400,
      error: {
        code: "unparseable",
        message: "That is not a github.com repository. Use owner/name or paste a https://github.com/owner/name address.",
      },
    };
  }
  const target = `${reference.owner}/${reference.name}`;

  const viewer = await getRepoCloneViewer({ signal: input.signal });
  if (!viewer.ok) return { ok: false, status: statusForRepoCloneError(viewer.error), error: viewer.error };

  const view = await runGh(["repo", "view", target, "--json", VIEW_FIELDS], { timeoutMs: VIEW_TIMEOUT_MS, signal: input.signal });
  if (view.code !== 0) {
    const error = classifyGhFailure(view, target);
    // The remedies for these name another account (`gh auth switch`), so the next try must read who
    // is signed in then, not who was signed in up to ten minutes ago.
    if (error.code === "not-found" || error.code === "gh-auth" || error.code === "sso") forgetRepoCloneViewer();
    if (error.code === "not-found") {
      error.message = `${target} was not found, or ${viewer.viewer.login} cannot read it. Switch account with \`gh auth switch\`.`;
    }
    return { ok: false, status: statusForRepoCloneError(error), error };
  }
  let parsed: z.infer<typeof ViewSchema>;
  try {
    parsed = ViewSchema.parse(JSON.parse(view.stdout));
  } catch {
    return {
      ok: false,
      status: 502,
      error: { code: "unknown", message: `gh answered for ${target} in a form Mission Control could not read.` },
    };
  }

  const [owner = reference.owner, name = reference.name] = parsed.nameWithOwner.split("/");
  const parentOwner = parsed.parent?.owner?.login;
  const folder = await chooseCloneDirectory(input.directory);
  if (!folder.ok) return { ok: false, status: 400, error: folder.error };

  const onDisk = await findCheckoutOnDisk(owner, name);
  if (onDisk && "unread" in onDisk) {
    const [first, ...rest] = onDisk.unread;
    const others = rest.length === 0 ? "" : ` and ${rest.length} other checkout${rest.length === 1 ? "" : "s"}`;
    return {
      ok: false,
      status: 503,
      error: {
        code: "origin-unread",
        message: `git did not say which repository ${first}${others} on this machine is, so Mission Control cannot tell whether ${owner}/${name} is already here.`,
      },
    };
  }

  const login = viewer.viewer.login.toLowerCase();
  const ownedByViewer = [login, ...viewer.viewer.organizations.map((org) => org.toLowerCase())].includes(owner.toLowerCase());
  const visibility = parsed.visibility?.toLowerCase();
  return {
    ok: true,
    resolution: {
      owner,
      name,
      visibility: visibility === "private" || visibility === "internal" ? visibility : "public",
      isFork: parsed.isFork ?? false,
      parent: parentOwner && parsed.parent?.name ? `${parentOwner}/${parsed.parent.name}` : null,
      archived: parsed.isArchived ?? false,
      diskUsageKb: parsed.diskUsage ?? 0,
      defaultBranch: parsed.defaultBranchRef?.name ?? null,
      viewerPermission: parsed.viewerPermission ?? null,
      ownedByViewer,
      onDisk,
      destination: await judgeDestination(owner, name, folder.directory, input.layout ?? "name"),
    },
  };
}
