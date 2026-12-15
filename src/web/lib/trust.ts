// The Trust matrix's row vocabulary, as pure functions the panel and its tests share.
//
// Trust is a VIEW over four existing `repoAllowlist`s (Foreman sends live, Workflows act,
// Inspector posts reviews, YOLO merges) plus the panel's staged list (`UiConfig.trustStaged`,
// the home for a repo in the matrix that holds no grant: one added while none of its default
// grants could be written, or one an older build added ungranted). Turning those five lists
// into one sorted table of repos, and spotting the dangerous combinations, is arithmetic -
// no React, no fetch - so it lives here where a render test can drive it without stubbing anything.

import { cwdAllowlisted, stripTrailingSlash } from "@shared/allowlist.ts";
import { RESOLVE_REPO_NOT_A_REPOSITORY } from "@shared/protocol.ts";
import {
  TRUSTED_FOLDER_ARRIVALS_SEEN_MAX,
  TRUSTED_FOLDER_GRANTS,
  indexedRootFor,
  type TrustedFolderGrant,
  type TrustedFolderView,
} from "@shared/trusted-folders.ts";

/**
 * The four allowlists a row is read from, by the grant each one confers.
 *
 * A named object rather than positional arguments because every member has the same type:
 * five bare `string[]`s in a row is a call site where transposing two of them type-checks
 * and silently attributes one subsystem's grants to another. `grantPatch` already took its
 * lists this way; `trustRows` now matches it.
 */
export interface TrustLists {
  foreman: readonly string[];
  /** Workflows' single allowlist. See `TrustRow.workflows` for what it actually permits. */
  workflows: readonly string[];
  inspector: readonly string[];
  shipping: readonly string[];
  staged: readonly string[];
}

/** One matrix row: a repo and which of the four grants it currently holds. */
export interface TrustRow {
  repo: string;
  /** In Foreman's allowlist: Foreman may answer prompts here without asking. */
  foreman: boolean;
  /**
   * In Workflows' allowlist. ONE cell, TWO capabilities, because it is one stored list:
   * `WorkflowConfig.repoAllowlist` gates Live repair delivery (typed into this repo's live
   * sessions) and Check-node command execution (branch-authored code, run with the daemon's
   * filesystem authority). Each still needs its own switch on the Workflows panel -
   * `liveEnabled` and `checksEnabled` - so this cell is necessary for both and sufficient
   * for neither. Splitting it into two columns would need two stored lists first; two
   * columns over one list would flip together and lie about being separate grants.
   */
  workflows: boolean;
  /** In the Inspector's allowlist: it may post review comments on this repo's PRs. */
  inspector: boolean;
  /** In Shipping's allowlist: clean, soaked PRs here may merge themselves. */
  merge: boolean;
}

/**
 * The sorted union of every repo any of the five lists names, each with its four grants.
 *
 * Staged repos are folded in exactly like allowlist repos, which is what makes an
 * ungranted row survive a reload; a staged repo that has since gained a grant appears once
 * (the union de-duplicates by path) with that grant, and its staged membership is
 * irrelevant to the row - the allowlists win. Sorted by path so the table has a stable
 * order no matter which list a repo entered through.
 */
export function trustRows(lists: TrustLists): TrustRow[] {
  const repos = new Set<string>([
    ...lists.foreman,
    ...lists.workflows,
    ...lists.inspector,
    ...lists.shipping,
    ...lists.staged,
  ]);
  return [...repos].sort().map((repo) => ({
    repo,
    foreman: lists.foreman.includes(repo),
    workflows: lists.workflows.includes(repo),
    inspector: lists.inspector.includes(repo),
    merge: lists.shipping.includes(repo),
  }));
}

/**
 * What a YOLO merge in a repository relies on, for the merge column's explanation.
 *
 * The same rule `mergeVerdict` applies: a Live GitHub Inspector review of the exact push, or,
 * while Local review is on, a passed Local Inspector review whose content and base match it.
 * Local review reads as off while its preview flag is off, so the second clause appears only
 * where the daemon would accept it.
 */
export function mergeGrantTitle(localReview: boolean): string {
  const base = "Clean, soaked PRs in this repo merge themselves to the base branch";
  return localReview
    ? `${base}, on a Live GitHub Inspector review of the exact push or a passed Local Inspector `
      + "review of its exact content and base. Either way GitHub Inspector must be Live here."
    : `${base}, on a Live GitHub Inspector review of the exact push.`;
}

/**
 * The rows where the merge-without-review blind spot is live: YOLO would merge here, but
 * the Inspector may not review here, so nothing will ever qualify and nothing merges.
 *
 * Only meaningful while YOLO is armed - a merge grant with YOLO off is inert, so warning
 * about it would train the operator to ignore the amber. This is the same fact the
 * Shipping panel's `untrustedByInspector` computes and the daemon's `inspectorPosture`
 * gates on, projected onto the matrix's rows.
 */
export function mergeBlindSpots(rows: readonly TrustRow[], yoloArmed: boolean): TrustRow[] {
  if (!yoloArmed) return [];
  return rows.filter((r) => r.merge && !r.inspector);
}

/**
 * The rows where a workflow Check node may execute branch-authored code right now.
 *
 * Not a contradiction like `mergeBlindSpots` - nothing here is trapped, and the grant does
 * exactly what it says. It is flagged because it is the strongest thing any cell in this
 * matrix permits and the *least* legible from the cell itself: the Workflows column reads
 * as one grant, its heavier half is armed by a switch on another page, and the confirm
 * dialog that spelled out "this is not a sandbox" was agreed to once and is never shown
 * again. Trust is where an operator comes months later to ask what is still on, so the
 * answer has to be visible without going and reading `checksEnabled`.
 *
 * Armed-only, on `mergeBlindSpots`' rule: a workflow grant with checks off cannot run a
 * command, and flagging inert grants is what teaches an operator to stop reading amber.
 */
export function checkExecutionGrants(
  rows: readonly TrustRow[],
  checksArmed: boolean,
): TrustRow[] {
  if (!checksArmed) return [];
  return rows.filter((r) => r.workflows);
}

/**
 * Whether check execution is armed, and whether we can currently see that it is.
 *
 * TWO booleans because `null` config has two readings and only one of them is "off".
 * `useWorkflowSettings` deliberately replaces its config with `null` on any failed poll -
 * "a failed read is unknown, and unknown REPLACES the last good reading" - which is right
 * for a switch (never draw a stale posture as the daemon's current answer) and wrong for a
 * safety claim read straight through `?? false`: one missed poll, five seconds after the
 * daemon goes quiet, and the warning that branch-authored code may run retires itself.
 * Nothing about an unreachable daemon disarms the switch it is storing.
 *
 * So a remembered arming SURVIVES the gap and is marked unconfirmed, and the surfaces say
 * which they are looking at. `remembered` defaults to false, so a page that has never seen
 * a config claims nothing - absence of evidence is not evidence of arming either.
 */
export interface ChecksArmedReading {
  /** Branch-authored code may run somewhere: the newest reading that landed said so. */
  armed: boolean;
  /** That reading came from a config we can see now, not one we are remembering. */
  confirmed: boolean;
}

export function checksArmedReading(
  config: { checksEnabled: boolean; repoAllowlist: readonly string[] } | null,
  remembered: boolean,
): ChecksArmedReading {
  if (!config) return { armed: remembered, confirmed: false };
  return {
    // Both halves, because arming needs the switch AND somewhere to run: checks on with an
    // empty grant can execute nothing, and flagging it would be the inert-grant amber this
    // module refuses everywhere else.
    armed: config.checksEnabled && config.repoAllowlist.length > 0,
    confirmed: true,
  };
}

/**
 * Repos worth offering in the add picker: known repos, minus the ones already in the
 * matrix. Moved here from `ForemanSettingsPanel` when the three panels stopped editing
 * repo lists - the Trust add row is its one remaining consumer.
 */
export function candidateRepos(
  repos: readonly string[],
  present: readonly string[],
  folders: readonly TrustedFolderView[] = [],
): string[] {
  // A repository trusted folders give every default grant already holds what an add would
  // write, so it is not one to add: it is listed in its group as "trusted by folder" instead.
  // One a folder grants only some of them stays pickable, so the missing grants can be added.
  return repos.filter((r) => !present.includes(r) && fullyCoveredBy(r, folders) === null);
}

/** Which matrix column a cell belongs to, keyed by the grant it toggles. */
export type GrantColumn = "foreman" | "workflows" | "inspector" | "merge";

// ---- trusted folders (`trusted-folders` preview) ----------------------------------------
//
// A trusted folder is one entry in the Foreman, Workflows and GitHub Inspector allowlists, and
// the shared prefix matcher already lets it cover every repository beneath it. The matrix must
// therefore stop drawing that entry as a repository, and must draw a covered repository's cell
// as granted even though the repository's own path is in no list. These helpers do that
// arithmetic, from the daemon's `TrustedFolderView`s, by the same matcher the gates use.

/** The trusted folder a repository is drawn under: the deepest one covering it, or null. */
export function coverage(repo: string, folders: readonly TrustedFolderView[]): TrustedFolderView | null {
  const root = indexedRootFor(repo, folders.map((f) => f.path));
  return root === null ? null : folders.find((f) => f.path === root) ?? null;
}

/** Which of a folder's grants reach `repo`: from ANY folder that covers it, as the gates see it. */
function folderGrantsFor(repo: string, folders: readonly TrustedFolderView[]): Record<TrustedFolderGrant, boolean> {
  const covering = folders.filter((f) => cwdAllowlisted(repo, [f.path]));
  return Object.fromEntries(
    TRUSTED_FOLDER_GRANTS.map((grant) => [grant, covering.some((f) => f.grants[grant])]),
  ) as Record<TrustedFolderGrant, boolean>;
}

/**
 * The trusted folder `path` sits under (`coverage`) when the folders covering it together give
 * it EVERY grant a folder gives, or null. A folder entry can hold fewer than three (one stored
 * before the folder routes, in one list only), and a repository it alone covers still lacks the
 * rest, so it is not "trusted by folder" in the sense that matters to adding it.
 */
export function fullyCoveredBy(path: string, folders: readonly TrustedFolderView[]): TrustedFolderView | null {
  const grants = folderGrantsFor(path, folders);
  return TRUSTED_FOLDER_GRANTS.every((g) => grants[g]) ? coverage(path, folders) : null;
}

/**
 * Where one cell's grant comes from. `own`: the repository's own entry in that list, which a
 * click revokes. `folder`: only a trusted folder grants it, so the cell is not a toggle. `off`:
 * nothing grants it.
 */
export type CellSource = "own" | "folder" | "off";

/**
 * A matrix row once trusted folders are taken into account. The four booleans it inherits are
 * the EFFECTIVE grants, own entry or folder, which is what `mergeBlindSpots` and
 * `checkExecutionGrants` must read: YOLO on a repository whose folder grants GitHub Inspector is
 * not a blind spot. `source` says which cells the repository holds itself.
 */
export interface TrustMatrixRow extends TrustRow {
  source: Record<GrantColumn, CellSource>;
  /** The trusted folder this row is nested under (`coverage`), or null for a top-level row. */
  folder: string | null;
  /**
   * A repository a trusted folder covers whose arrival is not yet marked seen: the folder view
   * gives it a `coveredRepos[].firstSeenAt` (`arrivalTimes`). Trust tags it **new**.
   */
  isNew: boolean;
}

/** One trusted folder's row in the matrix, with the repositories nested under it. */
export interface TrustFolderRow {
  folder: TrustedFolderView;
  rows: TrustMatrixRow[];
}

/** The matrix: trusted folders first, each with its nested rows, then the top-level rows. */
export interface TrustMatrix {
  folders: TrustFolderRow[];
  rows: TrustMatrixRow[];
}

/**
 * Lay the matrix out over the four lists and the trusted folders.
 *
 * A folder entry is dropped from the repository rows: it is drawn as its folder row instead.
 * Every repository a folder covers, from the folder's indexed `coveredRepos` and from the
 * repositories with grants of their own, is nested under the deepest folder covering it, with
 * each cell marked `own`, `folder` or `off`. Everything else is a top-level row, exactly as
 * `trustRows` draws it, so with no trusted folders the matrix is today's.
 *
 * A nested row is `isNew` when its repository is an arrival not yet marked seen: only those carry
 * a `firstSeenAt`, so with nothing recorded no row is new.
 */
export function trustMatrix(lists: TrustLists, folders: readonly TrustedFolderView[]): TrustMatrix {
  const folderEntries = new Set(folders.map((f) => stripTrailingSlash(f.path)));
  const own = trustRows(lists).filter((r) => !folderEntries.has(stripTrailingSlash(r.repo)));
  // With trusted folders, keyed without a trailing slash: an own entry stored as `/code/api/`,
  // one stored as `/code/api` in another list, and the indexed `/code/api` are one repository,
  // one row, holding every grant any spelling holds. The row keeps the first own spelling; writes
  // that revoke it match by this same key (`sameRepoPath`), so no spelling is left behind. With no
  // trusted folder the rows are `trustRows`' exactly, one per stored spelling, as before.
  const keyOf = folders.length > 0 ? stripTrailingSlash : (path: string): string => path;
  const ownByRepo = new Map<string, TrustRow>();
  for (const row of own) {
    const key = keyOf(row.repo);
    const held = ownByRepo.get(key);
    ownByRepo.set(key, held
      ? {
        repo: held.repo,
        foreman: held.foreman || row.foreman,
        workflows: held.workflows || row.workflows,
        inspector: held.inspector || row.inspector,
        merge: held.merge || row.merge,
      }
      : row);
  }

  const firstSeen = arrivalTimes(folders);

  const toRow = (key: string): TrustMatrixRow => {
    const held = ownByRepo.get(key) ?? { repo: key, foreman: false, workflows: false, inspector: false, merge: false };
    const repo = held.repo;
    const byFolder = folderGrantsFor(repo, folders);
    const sourceOf = (col: GrantColumn): CellSource =>
      held[col] ? "own" : col !== "merge" && byFolder[col] ? "folder" : "off";
    const source: Record<GrantColumn, CellSource> = {
      foreman: sourceOf("foreman"),
      workflows: sourceOf("workflows"),
      inspector: sourceOf("inspector"),
      merge: sourceOf("merge"),
    };
    const folder = coverage(repo, folders)?.path ?? null;
    return {
      repo,
      foreman: source.foreman !== "off",
      workflows: source.workflows !== "off",
      inspector: source.inspector !== "off",
      merge: source.merge !== "off",
      source,
      folder,
      isNew: folder !== null && firstSeen.has(stripTrailingSlash(repo)),
    };
  };

  const repos = new Set<string>([
    ...own.map((r) => keyOf(r.repo)),
    ...folders.flatMap((f) => f.coveredRepos.map((c) => keyOf(c.path))),
  ]);
  const all = [...repos].filter((r) => !folderEntries.has(stripTrailingSlash(r))).sort().map(toRow);
  return {
    folders: [...folders]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((folder) => ({ folder, rows: all.filter((r) => r.folder === folder.path) })),
    rows: all.filter((r) => r.folder === null),
  };
}

/**
 * The rows the matrix filter keeps: each kept folder's nested rows, whether the folder is open or
 * collapsed, then the kept top-level rows. What Mark seen acknowledges and the chips count, so an
 * arrival the filter hides is never marked seen unshown.
 */
export function visibleMatrixRows(
  folders: readonly { nested: readonly TrustMatrixRow[] }[],
  rows: readonly TrustMatrixRow[],
): TrustMatrixRow[] {
  return [...folders.flatMap((f) => f.nested), ...rows];
}

/**
 * When each arrival the folder view carries was first found, by repository path without a
 * trailing slash: only arrivals not yet marked seen carry a time. Nested folders list the same
 * repository with the same time, so each appears once.
 */
export function arrivalTimes(folders: readonly TrustedFolderView[]): Map<string, number> {
  const times = new Map<string, number>();
  for (const f of folders) {
    for (const c of f.coveredRepos) {
      if (c.firstSeenAt !== null) times.set(stripTrailingSlash(c.path), c.firstSeenAt);
    }
  }
  return times;
}

/**
 * What **Mark seen** sends for `rows` (`visibleMatrixRows`): every one tagged new, each with the
 * `firstSeenAt` the folder view drew it with. Exactly the arrivals the matrix shows, under every
 * folder, so every tag the chips count clears, and an arrival not among them - hidden by the
 * filter, out of the index right now, or found after this view was read - stays new until it is
 * shown and marked seen itself.
 */
export function shownArrivals(
  rows: readonly TrustMatrixRow[],
  folders: readonly TrustedFolderView[],
): { path: string; firstSeenAt: number }[] {
  const times = arrivalTimes(folders);
  return rows.flatMap((row) => {
    // The record is keyed by the scanner's spelling, never a stored grant's trailing slash: send
    // the key the time was found under, or the daemon would match nothing and the tag would stay.
    const path = stripTrailingSlash(row.repo);
    const firstSeenAt = row.isNew ? times.get(path) : undefined;
    return firstSeenAt === undefined ? [] : [{ path, firstSeenAt }];
  });
}

/**
 * `shownArrivals` split into the batches one `POST /api/trust/folders/arrivals/seen` accepts
 * (`TRUSTED_FOLDER_ARRIVALS_SEEN_MAX`), in order, so a pane showing more than that still marks
 * every one of them seen.
 */
export function arrivalBatches<T>(arrivals: readonly T[], size = TRUSTED_FOLDER_ARRIVALS_SEEN_MAX): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < arrivals.length; i += size) batches.push(arrivals.slice(i, i + size));
  return batches;
}

/**
 * Mark seen's requests: each batch of `arrivals` (`arrivalBatches`) sent in order, one after the
 * other, by `send`. The first refusal stops it, so no later batch is sent and every arrival not
 * yet marked stays tagged; its sentence is the answer.
 */
export async function markArrivalsSeenInBatches<T>(
  arrivals: readonly T[],
  send: (batch: T[]) => Promise<{ ok: true } | { ok: false; error: string }>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  for (const batch of arrivalBatches(arrivals)) {
    const result = await send(batch);
    if (!result.ok) return { ok: false, error: result.error };
  }
  return { ok: true };
}

/** Whether two stored paths name one repository: equal but for a trailing slash. */
export function sameRepoPath(a: string, b: string): boolean {
  return stripTrailingSlash(a) === stripTrailingSlash(b);
}

/** Every repository row in the matrix, nested or not. */
export function allMatrixRows(matrix: TrustMatrix): TrustMatrixRow[] {
  return [...matrix.folders.flatMap((f) => f.rows), ...matrix.rows];
}

/** The trusted folders whose Workflows grant arms check execution, for the ‡ note. */
export function folderCheckExecutionGrants(
  folders: readonly TrustFolderRow[],
  checksArmed: boolean,
): TrustedFolderView[] {
  if (!checksArmed) return [];
  return folders.filter((f) => f.folder.grants.workflows).map((f) => f.folder);
}

/** What stopping trust in a folder does to one repository that loses some grants but not all. */
export interface PartialRevoke {
  repo: string;
  /** The folder grants it loses; it keeps the rest, from its own entries or another folder. */
  grants: TrustedFolderGrant[];
}

/**
 * What stopping trust in `folder` does to EVERY repository it covers, wherever the matrix nests
 * it: one under a deeper trusted folder is affected too when that folder grants less. Each one
 * either loses all trust, loses some grants and keeps others (its own entries, YOLO merges
 * included, or another folder's), or loses nothing because its own entries or other folders
 * already give it every grant this folder gave.
 */
export function folderRevokeImpact(
  folder: TrustedFolderView,
  rows: readonly TrustMatrixRow[],
  folders: readonly TrustedFolderView[],
): { lose: string[]; partial: PartialRevoke[]; keep: string[] } {
  const others = folders.filter((f) => f.path !== folder.path);
  const impact = { lose: [] as string[], partial: [] as PartialRevoke[], keep: [] as string[] };
  for (const row of [...rows].sort((a, b) => a.repo.localeCompare(b.repo))) {
    if (!cwdAllowlisted(row.repo, [folder.path])) continue;
    const byOthers = folderGrantsFor(row.repo, others);
    const after = (col: GrantColumn): boolean =>
      row.source[col] === "own" || (col !== "merge" && byOthers[col]);
    const lost = TRUSTED_FOLDER_GRANTS.filter((g) => row[g] && !after(g));
    if (lost.length === 0) impact.keep.push(row.repo);
    else if ((["foreman", "workflows", "inspector", "merge"] as const).some(after)) impact.partial.push({ repo: row.repo, grants: lost });
    else impact.lose.push(row.repo);
  }
  return impact;
}

/**
 * Run writes one at a time, in the order they were asked for, so their answers arrive in the
 * order the daemon committed them. Trust adopts each `POST /api/trust/grants` answer as the lists
 * it draws; two quick clicks sent at once could otherwise answer out of order and leave the older
 * lists on screen. A write that fails does not stop the ones queued behind it.
 */
export function createWriteQueue(): <T>(write: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(write: () => Promise<T>): Promise<T> => {
    const run = tail.then(write);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** One indexed directory, as far as grouping needs it (`IndexedDirectoryView`). */
export interface IndexedRoot {
  /** The directory as configured, which the group header prints. */
  path: string;
  /** Its resolved path, which repositories are compared against. */
  resolved: string;
}

/** One indexed directory's group in **Add repositories**. */
export interface AddGroup {
  root: IndexedRoot;
  /** The trusted folder entry that IS this directory, whatever grants it holds, or null. */
  folder: TrustedFolderView | null;
  /**
   * Whether the switch reads on: trusted folders give this directory, and so every repository
   * in it, all three grants. A directory whose own entry holds only some of them reads off, and
   * switching it on completes the entry.
   */
  on: boolean;
  /**
   * A trusted folder above this directory that completes its grants when its own entry does
   * not, so switching this group off would not stop trust. The switch is held on, or null.
   */
  coveredBy: TrustedFolderView | null;
  /** Repositories in this directory that can still be picked. */
  candidates: string[];
  /** Repositories in this directory a trusted folder already covers. */
  covered: string[];
  /**
   * Repositories in this directory that are neither: they hold a row in the matrix already, with
   * grants of their own, under a folder that covers them only partly or none. Listed so the group
   * still says what is in the directory; their missing grants are cells on their row.
   */
  inMatrix: string[];
}

/**
 * Group the add pane's repositories under the indexed directory holding each (the deepest, as
 * `indexedRootFor` picks), with the trusted folder state each group's switch shows. A candidate
 * outside every indexed directory is `ungrouped`, and keeps today's flat list.
 */
export function addGroups(
  repos: readonly string[],
  roots: readonly IndexedRoot[],
  candidates: readonly string[],
  folders: readonly TrustedFolderView[],
): { groups: AddGroup[]; ungrouped: string[] } {
  const groups = new Map<string, AddGroup>();
  for (const root of [...roots].sort((a, b) => a.resolved.localeCompare(b.resolved))) {
    const key = stripTrailingSlash(root.resolved);
    if (groups.has(key)) continue;
    const folder = folders.find((f) => stripTrailingSlash(f.path) === key) ?? null;
    const on = fullyCoveredBy(key, folders) !== null;
    const selfFull = folder !== null && TRUSTED_FOLDER_GRANTS.every((g) => folder.grants[g]);
    const coveredBy = on && !selfFull ? coverage(key, folders.filter((f) => f !== folder)) : null;
    groups.set(key, { root, folder, on, coveredBy, candidates: [], covered: [], inMatrix: [] });
  }
  const pickable = new Set(candidates);
  const ungrouped: string[] = [];
  for (const repo of repos) {
    const root = indexedRootFor(repo, [...groups.keys()]);
    const group = root === null ? null : groups.get(root)!;
    if (fullyCoveredBy(repo, folders) !== null) group?.covered.push(repo);
    else if (pickable.has(repo)) (group ? group.candidates : ungrouped).push(repo);
    else group?.inMatrix.push(repo);
  }
  return { groups: [...groups.values()], ungrouped };
}

/**
 * The grants a repository receives the moment it is added to Trust.
 *
 * Everything except YOLO merges. Foreman, Workflows and the Inspector each act on a repo's
 * sessions or its pull requests, and an operator adding a checkout to Trust is asking for
 * exactly that; a merge is the one grant that lands code on the base branch without a person
 * in the loop, so it stays a deliberate cell click. Every default is still one click to
 * revoke, and the cells say which way each one stands.
 *
 * An alias of the trusted-folder grant set, so adding a repository and trusting a folder can
 * never grant different things.
 */
export const DEFAULT_ADD_GRANTS = TRUSTED_FOLDER_GRANTS satisfies readonly GrantColumn[];

/** One default-granted column's owning allowlist after an add: the full new list. */
export type AddPatch = Record<(typeof DEFAULT_ADD_GRANTS)[number], string[]>;

/**
 * The writes one batch add produces: each default-granted allowlist with every new repo
 * appended once, in the order given. Full lists rather than deltas, because every config
 * route takes the whole list, and a repo the list already names is not appended twice.
 */
export function addRepositoriesPatch(repos: readonly string[], lists: TrustLists): AddPatch {
  const extend = (current: readonly string[]): string[] => [
    ...current,
    ...repos.filter((r, i) => !current.includes(r) && repos.indexOf(r) === i),
  ];
  return {
    foreman: extend(lists.foreman),
    workflows: extend(lists.workflows),
    inspector: extend(lists.inspector),
  };
}

/**
 * What `/api/repos/resolve` said about one requested path, reduced to what an add needs.
 * `path` is the canonical form of what was asked about, re-rooted onto the repository: it
 * equals `repoRoot` for a work tree's top level (a linked worktree's included) or a bare
 * repository, and differs only for a subdirectory inside a work tree.
 */
export type ResolvedRepo =
  | { ok: true; repoRoot: string; path?: string }
  /** `reason` is the resolver's stable code for "no repository holds this path". */
  | { ok: false; error: string; reason?: typeof RESOLVE_REPO_NOT_A_REPOSITORY };

/**
 * Whether a typed path names a FOLDER to trust rather than a repository to add, while the
 * trusted-folders preview is on. A repository root is a repository. Anything else is a folder:
 * a directory no repository holds (`/api/repos/resolve` refuses it with the `not-a-repository` reason),
 * and a directory inside another repository's work tree, such as `~/code` under a dotfiles
 * repository at home, which the daemon trusts as a folder. Any other refusal (a check that did
 * not finish, a dropped connection) is reported as the repository error it is.
 */
export function typedPathIsFolder(res: ResolvedRepo): boolean {
  if (!res.ok) return res.reason === RESOLVE_REPO_NOT_A_REPOSITORY;
  return res.path !== undefined && stripTrailingSlash(res.path) !== stripTrailingSlash(res.repoRoot);
}

/** How one batch add sorts its requests before anything is written. */
export interface BatchAddPlan {
  /** The canonical roots to grant, de-duplicated, in request order. */
  roots: string[];
  /** Indexes into the request list that were refused, so they stay in the form to fix. */
  refused: number[];
  /** One sentence per refusal, in request order. */
  errors: string[];
}

/**
 * Sort a batch's resolved requests into what will be written and what was refused.
 *
 * A request is refused when it did not resolve, or when its canonical root is already in the
 * matrix (`present`). Two requests that resolve to the same root are one repository: the
 * second adds nothing and is not an error, since it names a repo that is being added.
 *
 * A root trusted folders give every default grant is refused too: it already holds them, and
 * its YOLO merges cell is one click on its nested row. One a folder grants only partly is added,
 * which gives it the grants it lacks.
 */
export function planBatchAdd(
  asked: readonly string[],
  resolved: readonly ResolvedRepo[],
  present: ReadonlySet<string>,
  folders: readonly TrustedFolderView[] = [],
): BatchAddPlan {
  const plan: BatchAddPlan = { roots: [], refused: [], errors: [] };
  resolved.forEach((res, i) => {
    const folder = res.ok ? fullyCoveredBy(res.repoRoot, folders) : null;
    if (!res.ok) {
      plan.errors.push(`${asked[i]}: ${res.error}`);
      plan.refused.push(i);
    } else if (present.has(res.repoRoot)) {
      plan.errors.push(`${res.repoRoot} is already in the matrix.`);
      plan.refused.push(i);
    } else if (folder) {
      plan.errors.push(`${res.repoRoot} is already trusted by ${folder.displayPath}.`);
      plan.refused.push(i);
    } else if (!plan.roots.includes(res.repoRoot)) {
      plan.roots.push(res.repoRoot);
    }
  });
  return plan;
}

/**
 * The sentence an add reports about its grant writes, or null when every one landed.
 *
 * `failed` names the subsystems whose write did not land. Some failing leaves the new rows
 * in the matrix through the grants that did land, so the fix is a cell click. All failing
 * leaves them in no allowlist, so they survive only if staging them worked - and when that
 * failed too, no row exists and the only honest instruction is to add them again.
 */
export function grantFailureMessage(
  failed: readonly string[],
  added: number,
  stagingFailed: boolean,
): string | null {
  const noun = added === 1 ? "repository" : "repositories";
  if (stagingFailed) {
    return `Couldn't add the new ${noun}: the ${failed.join(", ")} grants and the fallback `
      + "row could not be saved. Add again once the daemon answers.";
  }
  if (failed.length === 0) return null;
  return `Couldn't grant ${failed.join(", ")} for the new ${noun} - click a cell to try again.`;
}

/**
 * The write one cell click produces. Kept as data - which subsystem's config route the
 * FULL new list is written to, plus whether the staged list changed - so the component is
 * a thin dispatcher over it and the routing ("exactly the owning subsystem") is a pure
 * function a test can drive without a DOM. This repo renders with `renderToStaticMarkup`
 * and has no jsdom, so a cell click is unassertable any other way.
 */
export interface GrantPatch {
  /** The config route the new list is PUT to. `merge` is Shipping's grant, hence the map. */
  subsystem: "foreman" | "workflows" | "inspector" | "shipping";
  /** The owning allowlist after the toggle - the full new list, never a delta. */
  repoAllowlist: string[];
  /**
   * The staged list after the toggle, or null when it is unchanged. A FIRST grant retires
   * the staged entry (the repo now lives in a real allowlist); a revoke, or a grant on a
   * repo that was never staged, leaves it be.
   */
  trustStaged: string[] | null;
}

/**
 * Which subsystem's allowlist each column IS. A table rather than a ternary chain because
 * only one entry is a rename (`merge` is Shipping's list) and a chain buries that one fact
 * among three identities; this way the exception is a line you can point at.
 */
const COLUMN_OWNER = {
  foreman: "foreman",
  workflows: "workflows",
  inspector: "inspector",
  merge: "shipping",
} as const satisfies Record<GrantColumn, GrantPatch["subsystem"]>;

export function grantPatch(
  column: GrantColumn,
  repo: string,
  currentlyOn: boolean,
  lists: TrustLists,
): GrantPatch {
  const subsystem = COLUMN_OWNER[column];
  const current = lists[subsystem];
  const repoAllowlist = currentlyOn ? current.filter((p) => p !== repo) : [...current, repo];
  const trustStaged =
    !currentlyOn && lists.staged.includes(repo) ? lists.staged.filter((p) => p !== repo) : null;
  return { subsystem, repoAllowlist, trustStaged };
}
