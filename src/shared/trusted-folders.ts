// Trusted folders: a folder such as ~/code trusted once, so every repository inside it, at any
// depth, is covered by the Foreman, Workflows and GitHub Inspector allowlists. The folder is one
// ordinary entry in each of those lists; the shared prefix matcher (`allowlist.ts`) already
// honours it, so nothing here changes a gate. Browser-safe: the daemon validates and writes, the
// dashboard reads the view and calls the routes. See `docs/configuration.md#trusted-folders`.
import { z } from "zod";
import { cwdAllowlisted, stripTrailingSlash } from "./allowlist.ts";
import { DEFAULT_INDEXED_DIRECTORIES } from "./repo-index.ts";

/**
 * The grants a trusted folder gives, by the allowlist each one is written to. The same set
 * **Add repositories** gives a repository (`DEFAULT_ADD_GRANTS` in `src/web/lib/trust.ts` is an
 * alias of this), so the two can never drift. Never YOLO merges: that stays a per-repository cell.
 */
export const TRUSTED_FOLDER_GRANTS = ["foreman", "workflows", "inspector"] as const;
export type TrustedFolderGrant = (typeof TRUSTED_FOLDER_GRANTS)[number];

const FolderPathSchema = z.string().trim().min(1, "Name a folder.").max(4096);

/** `POST /api/trust/folders`: the folder as typed; the daemon expands `~` and resolves it. */
export const TrustedFolderAddSchema = z.strictObject({ path: FolderPathSchema });
export type TrustedFolderAdd = z.infer<typeof TrustedFolderAddSchema>;

/**
 * `DELETE /api/trust/folders`. `path` is the stored entry (`TrustedFolderView.path`).
 * `keepRepositories` first gives every covered repository its own entry in each list the folder
 * was in, so the folder's repositories keep trust as ordinary grants.
 */
export const TrustedFolderRemoveSchema = z.strictObject({
  path: FolderPathSchema,
  keepRepositories: z.boolean().optional(),
});
export type TrustedFolderRemove = z.infer<typeof TrustedFolderRemoveSchema>;

const GrantEntrySchema = z.string().trim().min(1).max(4096);

/**
 * One change to one of the three folder-bearing allowlists: entries to add and entries to remove,
 * never a whole replacement list. The daemon applies every change in a request against the lists
 * as it holds them, in one transaction, so a change can never drop an entry another client saved
 * since this one last read the list - a folder's, say, which would revoke its grant for every
 * repository inside it.
 */
export const TrustGrantChangeSchema = z.strictObject({
  grant: z.enum(TRUSTED_FOLDER_GRANTS),
  add: z.array(GrantEntrySchema).max(500).default([]),
  remove: z.array(GrantEntrySchema).max(500).default([]),
});

/** `POST /api/trust/grants`: at most one change per list, applied together or not at all. */
export const TrustGrantChangesSchema = z.strictObject({
  changes: z.array(TrustGrantChangeSchema).min(1).max(TRUSTED_FOLDER_GRANTS.length)
    .refine((changes) => new Set(changes.map((c) => c.grant)).size === changes.length, "Name each allowlist once."),
});
export type TrustGrantChanges = z.input<typeof TrustGrantChangesSchema>;

/** What `POST /api/trust/grants` answers: each of the three lists after the write. */
export interface TrustGrantChangesResult {
  lists: Record<TrustedFolderGrant, string[]>;
}

/**
 * `POST /api/trust/repositories`: one repository to trust with the Add repositories set. The
 * daemon resolves the path to its main checkout, so a worktree or a subdirectory trusts the
 * repository that owns it.
 */
export const TrustedRepositoryAddSchema = z.strictObject({
  path: z.string().trim().min(1, "Name a repository.").max(4096),
});
export type TrustedRepositoryAdd = z.infer<typeof TrustedRepositoryAddSchema>;

/** What `POST /api/trust/repositories` answers once the write has committed. */
export interface TrustedRepositoryWriteResult {
  /** The main checkout the path resolved to, as stored. */
  repoRoot: string;
  /** The lists that gained the entry; empty when every one already covered the repository. */
  changed: TrustedFolderGrant[];
}

/**
 * The trusted folder the Dispatch trust card may offer for one repository: the deepest indexed
 * directory that covers it, already validated the way `POST /api/trust/folders` validates one,
 * so the card never offers a folder the daemon would refuse.
 */
export interface TrustedFolderOffer {
  /** The folder's resolved path, to send to `POST /api/trust/folders`. */
  path: string;
  /** `path` as the operator reads it: `~/...` under the home directory. */
  displayPath: string;
  /** Indexed repositories under the folder, or null when the repository scan could not answer. */
  repoCount: number | null;
}

/** `GET /api/trust/repositories?path=`: what the Dispatch trust card may offer for one repository. */
export interface TrustedRepositoryOffer {
  repoRoot: string;
  /** Which of the three lists already cover the repository, by any entry. */
  grants: Record<TrustedFolderGrant, boolean>;
  /** Null when no indexed directory covers it, or the one that does could not be trusted. */
  folder: TrustedFolderOffer | null;
}

/** One indexed repository a trusted folder covers. */
export interface TrustedFolderCoveredRepo {
  path: string;
  /**
   * When a repository walk first found it arriving, in epoch milliseconds (the walk's start), while
   * the operator has not marked that arrival seen. Null when it was already there the first time
   * its indexed directories were walked, or once it has been marked seen. Trust tags it **new**
   * while this is a time.
   */
  firstSeenAt: number | null;
}

/** The most arrivals one `POST /api/trust/folders/arrivals/seen` marks; Mark seen sends more in batches. */
export const TRUSTED_FOLDER_ARRIVALS_SEEN_MAX = 10_000;

/**
 * `POST /api/trust/folders/arrivals/seen`: the arrivals the pane showed tagged **new**, each with
 * the `firstSeenAt` it was drawn with. The daemon marks seen only an arrival still recorded at
 * that time, so one that has since left and arrived again stays new.
 */
export const TrustedFolderArrivalsSeenSchema = z.strictObject({
  arrivals: z.array(z.strictObject({
    // Untrimmed: matched exactly against the record, and a directory's name may end in a space.
    path: z.string().min(1).max(4096),
    firstSeenAt: z.number().int().nonnegative(),
  })).min(1).max(TRUSTED_FOLDER_ARRIVALS_SEEN_MAX),
});
export type TrustedFolderArrivalsSeen = z.infer<typeof TrustedFolderArrivalsSeenSchema>;

/** One folder entry found in the Foreman, Workflows or GitHub Inspector allowlist. */
export interface TrustedFolderView {
  /** The stored entry: the folder's resolved path when it was trusted. */
  path: string;
  /** `path` as the operator reads it: `~/...` under the home directory. */
  displayPath: string;
  /** Where `path` resolves today, or null when it no longer exists. */
  resolvedNow: string | null;
  /**
   * `path` now resolves somewhere else, so trust stays on a path the repositories no longer sit
   * under: the gates compare a repository's real path, which is beneath `resolvedNow` instead.
   */
  drift: boolean;
  /** Which of the three lists hold the entry. A folder trusted here holds all three. */
  grants: Record<TrustedFolderGrant, boolean>;
  /** An indexed directory covers the folder, so its repositories are listed. */
  indexed: boolean;
  /** Indexed repositories under the folder, at any depth, sorted. */
  coveredRepos: TrustedFolderCoveredRepo[];
  /** The entry fails the broad-entry refusal (written before it existed); offer only removal. */
  unsafe: boolean;
}

/** Who decides the indexed directories: Settings, or the launch environment (read-only). */
export type TrustedFoldersIndexOwner = "settings" | "environment";

/** `GET /api/trust/folders`. */
export interface TrustedFoldersView {
  folders: TrustedFolderView[];
  indexManagedBy: TrustedFoldersIndexOwner;
}

/**
 * What `POST` and `DELETE /api/trust/folders` answer: the view after the write. `indexWarning` is
 * kept in the shape for clients and is always null: a folder that cannot be indexed (a full index,
 * or one `MISSION_WORKSPACE_DIRS` sets without it) is refused with 409 and nothing is written.
 */
export interface TrustedFolderWriteResult extends TrustedFoldersView {
  indexWarning: string | null;
  /**
   * Null when every `coveredRepos` comes from a repository scan that answered. Otherwise the
   * write still committed, but the scan behind the view could not answer, and this says why:
   * `coveredRepos` is then empty because it is unknown, not because the folder covers nothing.
   * Re-read `GET /api/trust/folders` before acting on coverage, such as choosing whether to keep
   * each repository when removing the folder.
   */
  repositoryScanError: string | null;
}

/**
 * The most folders the Setup offer can list: one per default indexed directory
 * (`DEFAULT_INDEXED_DIRECTORIES`). Bounds what `POST /api/trust/folders/offer` accepts.
 */
export const TRUSTED_FOLDERS_OFFER_MAX = DEFAULT_INDEXED_DIRECTORIES.length;

/** One folder the Setup offer lists: a default indexed directory that exists and may be trusted. */
export interface TrustedFoldersOfferFolder {
  /** The folder's resolved path, to send back in `POST /api/trust/folders/offer`. */
  path: string;
  /** `path` as the operator reads it: `~/...` under the home directory. */
  displayPath: string;
  /** Indexed repositories inside the folder, at any depth; zero for a folder that is still empty. */
  repoCount: number;
}

/**
 * `GET /api/trust/folders/offer`: whether Settings > Setup > Repositories shows the one-time
 * Trusted folders offer an upgraded install gets, and the folders it lists. `show` is true only
 * while the offer is unanswered, no folder is trusted yet, and at least one default indexed
 * directory exists and passes the folder validation. `folders` lists every such directory - the
 * set a fresh install trusts silently - and is empty whenever `show` is false. A fresh install never shows it: its folders were trusted silently.
 */
export interface TrustedFoldersOfferView {
  show: boolean;
  folders: TrustedFoldersOfferFolder[];
}

/**
 * `POST /api/trust/folders/offer`: answer the offer. `trust` names the folders to trust, each a
 * `path` the offer lists now; an empty list is **Not now**. Either way the offer is answered and
 * not shown again, unless a folder is refused, which changes nothing and leaves it pending.
 */
export const TrustedFoldersOfferAnswerSchema = z.strictObject({
  trust: z.array(FolderPathSchema).max(TRUSTED_FOLDERS_OFFER_MAX),
});
export type TrustedFoldersOfferAnswer = z.infer<typeof TrustedFoldersOfferAnswerSchema>;

/**
 * The deepest root in `roots` that covers `repo`, by the shared matcher, or null when none
 * does. Deepest because nested indexed directories are allowed, and the folder a repository is
 * grouped under is the most specific one that holds it.
 */
export function indexedRootFor(repo: string, roots: readonly string[]): string | null {
  let best: string | null = null;
  for (const root of roots) {
    if (!cwdAllowlisted(repo, [root])) continue;
    if (best === null || stripTrailingSlash(root).length > stripTrailingSlash(best).length) best = root;
  }
  return best;
}
