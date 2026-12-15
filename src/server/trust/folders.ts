// Trusted folders: reading, adding and removing a folder entry in the Foreman, Workflows and
// GitHub Inspector allowlists. Those lists stay the only record of trust; a folder is one entry
// in each, honoured by the unchanged shared matcher. Every write here checks every list it would
// change, and the index, before changing any, and commits them in one transaction, so a refused
// or failed write never leaves a folder trusted for some subsystems and not others, or trusted
// without being indexed.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { cwdAllowlisted, stripTrailingSlash } from "@shared/allowlist.ts";
import { REPO_ALLOWLIST_MAX } from "@shared/protocol.ts";
import { MAX_INDEXED_DIRECTORIES } from "@shared/repo-index.ts";
import {
  TRUSTED_FOLDER_GRANTS,
  indexedRootFor,
  type TrustedFolderGrant,
  type TrustedFolderView,
  type TrustedFoldersView,
  type TrustedRepositoryOffer,
} from "@shared/trusted-folders.ts";
import { inTransaction } from "../db.ts";
import { getForemanConfig, setForemanConfig } from "../foreman/config.ts";
import { getInspectorConfig, setInspectorConfig } from "../inspector/config.ts";
import {
  RepoIndexConfigError,
  canonicalize,
  expandHome,
  getRepoIndexConfig,
  indexedDirectories,
  repositoryIndexEnvironmentOverride,
} from "../repo-index-config.ts";
import { setRepoIndexConfig } from "../repo-index.ts";
import { repoFirstSeen, unseenArrivalAt } from "../repo-first-seen.ts";
import { getWorkflowPolicy, patchWorkflowPolicy } from "../workflows/config.ts";
import {
  broadAllowlistEntryRefusal,
  isFolderDirectory,
  newBroadAllowlistEntryRefusal,
  validateTrustedFolder,
} from "./folder-validation.ts";

interface AllowlistStore {
  /** How a refusal names the list. */
  label: string;
  read: () => readonly string[];
  write: (list: string[]) => void;
}

/** The three lists a trusted folder is written to, by the grant each one confers. */
const STORES: Record<TrustedFolderGrant, AllowlistStore> = {
  foreman: {
    label: "Foreman",
    read: () => getForemanConfig().repoAllowlist,
    write: (repoAllowlist) => { setForemanConfig({ repoAllowlist }); },
  },
  workflows: {
    label: "Workflows",
    read: () => getWorkflowPolicy().repoAllowlist,
    write: (repoAllowlist) => { patchWorkflowPolicy({ repoAllowlist }); },
  },
  inspector: {
    label: "GitHub Inspector",
    read: () => getInspectorConfig().repoAllowlist,
    write: (repoAllowlist) => { setInspectorConfig({ repoAllowlist }); },
  },
};

/** A trusted-folder write: the grants whose list changed, or the refusal and its status. */
export type TrustedFolderWrite =
  | { ok: true; changed: TrustedFolderGrant[]; indexChanged: boolean; indexWarning: string | null }
  | { ok: false; status: 400 | 409; error: string };

const holds = (list: readonly string[], entry: string): boolean =>
  list.some((item) => stripTrailingSlash(item) === entry);

/** `~/...` for a path under the home directory, otherwise the path itself. */
export function displayPathFor(path: string): string {
  const home = canonicalize(homedir());
  if (path === home) return "~";
  return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

/**
 * Every folder entry in the three lists: an entry that names an existing directory that is not a
 * repository. `repos` is the current index list; an entry in it is a repository already, so it is
 * not probed at all. A missing entry is left to the matrix's ordinary rows: whether it was a
 * folder or a repository can no longer be told.
 *
 * Each covered repository carries `firstSeenAt` while it is an arrival the operator has not marked
 * seen (`repo-first-seen.ts`), and null otherwise: it was already there when its directories were
 * first walked, or it has been marked seen. Trust tags the ones that carry a time.
 */
export function listTrustedFolders(repos: readonly string[]): TrustedFoldersView {
  const lists = Object.fromEntries(TRUSTED_FOLDER_GRANTS.map((grant) => [grant, STORES[grant].read()])) as
    Record<TrustedFolderGrant, readonly string[]>;
  const known = new Set(repos.map(stripTrailingSlash));
  const entries = new Set(TRUSTED_FOLDER_GRANTS.flatMap((grant) => lists[grant].map(stripTrailingSlash)));
  const roots = indexedDirectories();
  const firstSeen = repoFirstSeen();
  const folders: TrustedFolderView[] = [];
  for (const path of [...entries].sort()) {
    if (known.has(path) || !isFolderDirectory(path)) continue;
    let resolvedNow: string | null;
    try { resolvedNow = realpathSync(path); } catch { resolvedNow = null; }
    folders.push({
      path,
      displayPath: displayPathFor(path),
      resolvedNow,
      drift: resolvedNow !== null && resolvedNow !== path,
      grants: Object.fromEntries(TRUSTED_FOLDER_GRANTS.map((grant) => [grant, holds(lists[grant], path)])) as
        Record<TrustedFolderGrant, boolean>,
      indexed: indexedRootFor(path, roots) !== null,
      coveredRepos: repos
        .filter((repo) => cwdAllowlisted(repo, [path]))
        .sort()
        .map((repo) => ({ path: repo, firstSeenAt: unseenArrivalAt(firstSeen, repo) })),
      unsafe: broadAllowlistEntryRefusal(path) !== null,
    });
  }
  return { folders, indexManagedBy: repositoryIndexEnvironmentOverride() ? "environment" : "settings" };
}

/** A refusal raised inside a write's transaction, so everything written before it rolls back. */
class TrustedFolderRefusal extends Error {
  constructor(readonly status: 400 | 409, message: string) {
    super(message);
  }
}

/** What a write's transaction answers: the grants whose list changed, and whether the index did. */
interface TransactionalWrite {
  changed: TrustedFolderGrant[];
  indexChanged?: boolean;
}

/**
 * Run `write` in one transaction and turn a refusal raised inside it, after it rolled back, into
 * the route's answer. Read, check and write have no await between them: the daemon is the only
 * writer, and a list refused or failing part-way rolls back the lists already written.
 */
function transactionally(write: () => TransactionalWrite): TrustedFolderWrite {
  try {
    const { changed, indexChanged = false } = inTransaction(write);
    return { ok: true, changed, indexChanged, indexWarning: null };
  } catch (error) {
    if (error instanceof TrustedFolderRefusal) return { ok: false, status: error.status, error: error.message };
    throw error;
  }
}

/**
 * Trust a folder: validate it, index it when no indexed directory covers it, and append its
 * resolved path to each of the three lists that lacks it. Idempotent. Everything is checked
 * before anything is written, and all of it commits in one transaction, so a folder is never left
 * trusted for some subsystems and not others, nor trusted without being indexed: a list that
 * would pass the 500-entry cap, a full index, an index the environment sets, or an index write
 * that fails refuses the whole write and changes nothing.
 */
export function trustFolder(input: string): TrustedFolderWrite {
  return trustFolders([input]);
}

/**
 * `trustFolder` for several folders at once, all or nothing: every folder is validated, every
 * list and the index are checked for all of them together, and everything - with `alongside`,
 * which runs last inside the same transaction - commits as one write. A refusal for any folder
 * changes nothing for any of them. The Setup offer (`POST /api/trust/folders/offer`) uses it so
 * a refused folder never leaves the others trusted with the offer still pending.
 */
export function trustFolders(inputs: readonly string[], options: { alongside?: () => void } = {}): TrustedFolderWrite {
  const paths: string[] = [];
  for (const input of inputs) {
    const valid = validateTrustedFolder(input);
    if (!valid.ok) return { ok: false, status: 400, error: valid.error };
    if (!paths.includes(valid.path)) paths.push(valid.path);
  }

  return transactionally(() => {
    const directories = getRepoIndexConfig().directories;
    const roots = indexedDirectories();
    const indexing: string[] = [];
    const lists = Object.fromEntries(TRUSTED_FOLDER_GRANTS.map((grant) => [grant, [...STORES[grant].read()]])) as
      Record<TrustedFolderGrant, string[]>;
    const changed = new Set<TrustedFolderGrant>();
    for (const path of paths) {
      const shown = displayPathFor(path);
      if (indexedRootFor(path, [...roots, ...indexing]) === null) {
        const override = repositoryIndexEnvironmentOverride();
        if (override) {
          throw new TrustedFolderRefusal(409, `"${shown}" is not in the indexed directories, which ${override.variable} sets, so it was not trusted. Add it to ${override.variable}, or trust a folder that is already indexed.`);
        }
        if (directories.length + indexing.length >= MAX_INDEXED_DIRECTORIES) {
          throw new TrustedFolderRefusal(409, `"${shown}" cannot be indexed: the repository index already holds ${MAX_INDEXED_DIRECTORIES} directories. Remove one in Settings > Setup > Repositories, then trust the folder again. Nothing was changed.`);
        }
        indexing.push(path);
      }
      for (const grant of TRUSTED_FOLDER_GRANTS) {
        if (holds(lists[grant], path)) continue;
        if (lists[grant].length + 1 > REPO_ALLOWLIST_MAX) {
          throw new TrustedFolderRefusal(409, `The ${STORES[grant].label} allowlist already holds ${REPO_ALLOWLIST_MAX} entries, so "${shown}" was not trusted anywhere. Remove an entry in Trust first.`);
        }
        lists[grant].push(path);
        changed.add(grant);
      }
    }
    const grants = TRUSTED_FOLDER_GRANTS.filter((grant) => changed.has(grant));
    for (const grant of grants) STORES[grant].write(lists[grant]);
    if (indexing.length > 0) {
      try {
        setRepoIndexConfig({ directories: [...directories, ...indexing.map((path) => ({ path: displayPathFor(path) }))] });
      } catch (error) {
        if (!(error instanceof RepoIndexConfigError)) throw error;
        const shown = indexing.map(displayPathFor).join('", "');
        throw new TrustedFolderRefusal(409, `"${shown}" cannot be indexed: ${error.message} Nothing was changed.`);
      }
    }
    options.alongside?.();
    return { changed: grants, indexChanged: indexing.length > 0 };
  });
}

/**
 * Stop trusting a folder: remove its entry from all three lists. With `keepRepositories`, every
 * covered repository in `repos` first gains its own entry in each list the folder was in, unless
 * another entry there already covers it; every list is checked against the cap before any is
 * written. Each list is replaced whole, so the cap applies to the list as it will be stored: the
 * folder entry leaves in the same write that adds the repositories. Idempotent: a folder no list holds changes nothing.
 *
 * Exactly one stored entry is removed: the path as given when any list holds it, which is what the
 * view hands back, and its resolved path only when none does, so a symlinked spelling of a trusted
 * folder still finds it. Never both: a folder that drifted onto another trusted folder must not
 * take that folder's grant with it.
 *
 * What the path holds today does not matter. A trusted folder someone has since run `git init` in
 * still grants everything beneath it, and the stored entry cannot say whether it was saved as a
 * folder or as a repository, so refusing a path that is a repository now would leave that grant
 * impossible to revoke here. Removing an entry never widens trust; the named entry leaves these
 * three lists, and Shipping (YOLO merges) is never touched.
 */
export function untrustFolder(
  input: string,
  options: { keepRepositories?: boolean; repos: readonly string[] },
): TrustedFolderWrite {
  const typed = input.trim();
  const spelled = stripTrailingSlash(expandHome(typed));

  return transactionally(() => {
    const target = TRUSTED_FOLDER_GRANTS.some((grant) => holds(STORES[grant].read(), spelled))
      ? spelled
      : stripTrailingSlash(canonicalize(spelled));
    const plan = TRUSTED_FOLDER_GRANTS.flatMap((grant) => {
      const list = STORES[grant].read();
      const entries = list.filter((item) => stripTrailingSlash(item) === target);
      if (entries.length === 0) return [];
      const kept = list.filter((item) => stripTrailingSlash(item) !== target);
      const gains = options.keepRepositories
        ? options.repos.filter((repo) => repo !== target && cwdAllowlisted(repo, entries) && !cwdAllowlisted(repo, kept))
        : [];
      return [{ grant, next: [...kept, ...gains] }];
    });
    const full = plan.find(({ next }) => next.length > REPO_ALLOWLIST_MAX);
    if (full) {
      throw new TrustedFolderRefusal(409, `Keeping each repository as its own grant would put ${full.next.length} entries in the ${STORES[full.grant].label} allowlist, which holds at most ${REPO_ALLOWLIST_MAX}. Nothing was changed.`);
    }
    for (const { grant, next } of plan) STORES[grant].write(next);
    return { changed: plan.map(({ grant }) => grant) };
  });
}

/**
 * Apply changes to the Foreman, Workflows and GitHub Inspector allowlists as additions and
 * removals against the lists as the daemon holds them now, all in one transaction. Trust's
 * repository writes use this rather than replacing each list with a copy read earlier, so a
 * change from one client can never drop an entry another client saved meanwhile - least of all a
 * trusted folder's, whose loss would revoke its grant for every repository inside it.
 *
 * Every list is checked before any is written: a new entry the broad-entry rule refuses answers
 * 400, a list that would pass the 500-entry cap 409, and either changes nothing. An entry already
 * held is not added twice; one not held is not an error to remove. Shipping is never touched.
 */
export function changeGrants(changes: readonly { grant: TrustedFolderGrant; add: readonly string[]; remove: readonly string[] }[]): TrustedFolderWrite {
  return transactionally(() => {
    const plan = changes.map(({ grant, add, remove }) => {
      const list = STORES[grant].read();
      const removing = new Set(remove.map(stripTrailingSlash));
      const kept = list.filter((item) => !removing.has(stripTrailingSlash(item)));
      const adding = add.filter((entry, i) => !holds(kept, stripTrailingSlash(entry)) && add.indexOf(entry) === i);
      return { grant, list, next: [...kept, ...adding] };
    });
    for (const { list, next } of plan) {
      const refusal = newBroadAllowlistEntryRefusal(list, next);
      if (refusal) throw new TrustedFolderRefusal(400, refusal);
    }
    const full = plan.find(({ next }) => next.length > REPO_ALLOWLIST_MAX);
    if (full) {
      throw new TrustedFolderRefusal(409, `The ${STORES[full.grant].label} allowlist would hold ${full.next.length} entries, and it holds at most ${REPO_ALLOWLIST_MAX}. Nothing was changed.`);
    }
    const changed = plan.filter(({ list, next }) => list.length !== next.length || list.some((item, i) => item !== next[i]));
    for (const { grant, next } of changed) STORES[grant].write(next);
    return { changed: changed.map(({ grant }) => grant) };
  });
}

/**
 * Whether a trusted folder covers each repository asked about, by the three allowlists as they
 * stand when this is called: an entry above the repository in any of them, never the
 * repository's own entry. Read once, for every repository one walk finds arriving
 * (`setArrivalTrustSource`).
 */
export function trustedFolderCoverage(repositories: ReadonlySet<string> = new Set()): (repo: string) => boolean {
  // Folder entries only: a repository's own entry - one of the repositories walks know - is never
  // a trusted folder, so a clone nested below a granted repository is not an arrival into one.
  // Decided from the record, never the disk: an entry that cannot be read just now keeps counting
  // as the folder it was trusted as, and a grant on a stalled mount never stalls a walk's fold.
  const entries = [...new Set(TRUSTED_FOLDER_GRANTS.flatMap((grant) => STORES[grant].read().map(stripTrailingSlash)))]
    .filter((entry) => !repositories.has(entry));
  return (repo) => {
    const own = stripTrailingSlash(repo);
    return cwdAllowlisted(own, entries.filter((entry) => entry !== own));
  };
}

/** The three folder-bearing allowlists as the daemon holds them now. */
export function grantLists(): Record<TrustedFolderGrant, string[]> {
  return Object.fromEntries(TRUSTED_FOLDER_GRANTS.map((grant) => [grant, [...STORES[grant].read()]])) as
    Record<TrustedFolderGrant, string[]>;
}

/** Which of the three lists cover `repoRoot`, by any entry: its own, or a folder above it. */
function coveringGrants(repoRoot: string): Record<TrustedFolderGrant, boolean> {
  return Object.fromEntries(
    TRUSTED_FOLDER_GRANTS.map((grant) => [grant, cwdAllowlisted(repoRoot, STORES[grant].read())]),
  ) as Record<TrustedFolderGrant, boolean>;
}

/**
 * What the Dispatch trust card may offer for one repository's main checkout: which lists already
 * cover it, and the trusted folder it could be covered by instead. The folder is the deepest
 * indexed directory over the repository (`indexedRootFor`), offered only when it passes the
 * validation `trustFolder` would apply and some list still lacks it, so the card never draws a
 * button the daemon would refuse or one that would change nothing. `repos` is the current index
 * list, or null when the scan could not answer; the count is then unknown rather than zero.
 */
export function repositoryTrustOffer(repoRoot: string, repos: readonly string[] | null): TrustedRepositoryOffer {
  const grants = coveringGrants(repoRoot);
  const root = indexedRootFor(repoRoot, indexedDirectories());
  const valid = root === null ? null : validateTrustedFolder(root);
  const folder = valid?.ok && TRUSTED_FOLDER_GRANTS.some((grant) => !holds(STORES[grant].read(), valid.path))
    ? {
        path: valid.path,
        displayPath: displayPathFor(valid.path),
        repoCount: repos === null ? null : repos.filter((repo) => cwdAllowlisted(repo, [valid.path])).length,
      }
    : null;
  return { repoRoot, grants, folder };
}

/**
 * Trust one repository with the Add repositories set: append its main checkout to each of the
 * three lists that does not already cover it. A list a trusted folder already covers it in is
 * left alone, as `autoTrustRepository` leaves one. The entry passes the broad-entry refusal every
 * allowlist writer shares, and every list that would change is checked against the 500-entry cap
 * before any is written, all in one transaction, so a refused write changes nothing. Idempotent.
 *
 * `repoRoot` must already be a main checkout (`resolveTaskRepoRoot`); this does not probe git.
 */
export function trustRepository(repoRoot: string): TrustedFolderWrite {
  const entry = stripTrailingSlash(repoRoot);
  const shown = displayPathFor(entry);
  const broad = broadAllowlistEntryRefusal(entry, shown);
  if (broad) return { ok: false, status: 400, error: broad };

  return transactionally(() => {
    const plan = TRUSTED_FOLDER_GRANTS
      .map((grant) => ({ grant, list: STORES[grant].read() }))
      .filter(({ list }) => !cwdAllowlisted(entry, list));
    const full = plan.find(({ list }) => list.length + 1 > REPO_ALLOWLIST_MAX);
    if (full) {
      throw new TrustedFolderRefusal(409, `The ${STORES[full.grant].label} allowlist already holds ${REPO_ALLOWLIST_MAX} entries, so "${shown}" was not trusted anywhere. Remove an entry in Trust first.`);
    }
    for (const { grant, list } of plan) STORES[grant].write([...list, entry]);
    return { changed: plan.map(({ grant }) => grant) };
  });
}
