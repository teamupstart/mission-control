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
import { checkoutGitHubOrigin } from "../github/repository.ts";
import { isScanUnavailable, listRepos } from "../repos.ts";
import { savedCloneDirectory, validateCloneDirectory, cloneDirectorySuggestion } from "./config.ts";
import { classifyGhFailure, runGh } from "./gh.ts";
import { forgetRepoCloneViewer, getRepoCloneViewer } from "./viewer.ts";

const VIEW_TIMEOUT_MS = 20_000;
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

/**
 * The indexed checkout of `owner/name`, found by comparing origins of the indexed repositories
 * whose folder is named `name` or `<owner>-<name>` only: no pass over every repository's git config.
 */
export async function findCheckoutOnDisk(owner: string, name: string): Promise<{ path: string } | null> {
  let repos: string[];
  try {
    repos = await listRepos();
  } catch (error) {
    if (!isScanUnavailable(error)) throw error;
    return null;
  }
  const wanted = new Set([name.toLowerCase(), `${owner}-${name}`.toLowerCase()]);
  const identity = `${owner}/${name}`.toLowerCase();
  for (const repo of repos) {
    if (!wanted.has(basename(repo).toLowerCase())) continue;
    if ((await checkoutGitHubOrigin(repo)) === identity) return { path: repo };
  }
  return null;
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
  if (kind === "other") collision = "other";
  if (kind === "directory") {
    collision = (await checkoutGitHubOrigin(path)) === identity ? "same-repository" : "other";
  }
  const alternativePath = join(directory, destinationFolderName(owner, name, "owner-name"));
  const alternative = collision === "other" && path !== alternativePath && entryKind(alternativePath) === "missing"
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
      onDisk: await findCheckoutOnDisk(owner, name),
      destination: await judgeDestination(owner, name, folder.directory, input.layout ?? "name"),
    },
  };
}
