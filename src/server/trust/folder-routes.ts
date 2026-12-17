import type { Context, Hono } from "hono";
import { TRUSTED_FOLDERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { ForemanConfig } from "@shared/protocol.ts";
import type { SettingsRefreshDomain } from "@shared/session-settings-metadata.ts";
import {
  TrustedFolderAddSchema,
  TrustedFolderArrivalsSeenSchema,
  TrustedFolderRemoveSchema,
  TrustedFoldersOfferAnswerSchema,
  TrustedRepositoryAddSchema,
  TrustGrantChangesSchema,
  type TrustGrantChangesResult,
  type TrustedFolderWriteResult,
  type TrustedFoldersOfferView,
  type TrustedRepositoryWriteResult,
} from "@shared/trusted-folders.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { hasAppConfigRow, setAppConfig } from "../db.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { getForemanConfig } from "../foreman/config.ts";
import { parseBody } from "../http-body.ts";
import { trustedLoopbackJsonRequest } from "../loopback.ts";
import { cwdAllowlisted, stripTrailingSlash } from "@shared/allowlist.ts";
import { canonicalize, expandHome, repositoryIndexEnvironmentOverride } from "../repo-index-config.ts";
import { trustedFolderSeed, trustedFolderSeedHome } from "./folder-seed.ts";
import { broadAllowlistEntryRefusal, isFolderDirectory, isRepositoryDirectory } from "./folder-validation.ts";
import { arrivalState, knownRepositoryDirs, markArrivalsSeen, noteGrantKinds, setArrivalTrustSource } from "../repo-first-seen.ts";
import { isScanUnavailable, listRepos, resolveTaskRepoRoot, walkBeforeTrustChange, type WalkResult } from "../repos.ts";
import { ArrivalRecordUnavailableError, TrustChangeBlockedError, type TrustChange } from "./trust-change.ts";
import {
  changeGrants,
  displayPathFor,
  grantLists,
  listTrustedFolders,
  repositoryTrustOffer,
  trustedFolderCoverage,
  trustFolders,
  trustRepository,
  untrustFolder,
  type TrustedFolderWrite,
} from "./folders.ts";

/**
 * What a trusted-folder write runs once it has committed: the same post-save effects the
 * Foreman, GitHub Inspector and repository-index settings routes run after their own writes, and
 * the bounded invalidation that makes open windows re-read those owners at once.
 */
export interface TrustedFolderRouteDeps {
  emitSettingsConfigChanged: (domain: SettingsRefreshDomain) => void;
  foremanSaved: (before: ForemanConfig, after: ForemanConfig) => void;
  inspectorSaved: () => void;
  repoIndexSaved: () => void;
}

/**
 * `GET`, `POST` and `DELETE /api/trust/folders`, `GET` and `POST /api/trust/repositories` for
 * the Dispatch trust card, `POST /api/trust/grants` and `POST /api/trust/folders/arrivals/seen`
 * for the Trust pane, and `GET` and `POST /api/trust/folders/offer` for the Setup offer card,
 * behind the `trusted-folders` flag: 404
 * `{ error: "This feature is disabled.", feature: "trusted-folders" }` while it is off. Writes are
 * the dashboard's, like every other config write; sessions cannot reach them, and
 * `mission_settings` refuses `trust.folders`. A refusal answers 400 with its sentence, a list that
 * would pass the 500-entry cap 409. See `docs/configuration.md#trusted-folders`.
 */
export function registerTrustedFolderRoutes(app: Hono, deps: TrustedFolderRouteDeps): void {
  const gate = requireFeature(TRUSTED_FOLDERS_FLAG_ID);
  // Repository walks record an arrival only into a trusted folder, so trusting a folder later
  // never presents a repository cloned into it earlier as new (`repo-first-seen.ts`).
  setArrivalTrustSource(trustedFolderCoverage);

  app.get("/api/trust/folders", gate, async (c) => {
    const repos = await indexedRepos(c);
    if (repos instanceof Response) return repos;
    return c.json(listTrustedFolders(repos));
  });

  app.post("/api/trust/folders", gate, async (c) => {
    // A page on another site can send a simple `text/plain` POST to the loopback daemon; refuse
    // it before the body is read, as the other browser-write routes do.
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, TrustedFolderAddSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const trusted = await trustFoldersUnderCurrentTrust(c, [parsed.data.path]);
    if (trusted instanceof Response) return trusted;
    return answer(c, trusted.write, trusted.before);
  });

  // The one-time offer an upgraded install sees in Settings > Setup > Repositories: trust the
  // default indexed directories that exist - the same folders a fresh install trusts, empty ones
  // included. A fresh install trusted them silently when its database was created and recorded
  // the offer as answered then.
  app.get("/api/trust/folders/offer", gate, async (c) => {
    const offer = await currentOffer(c);
    return offer instanceof Response ? offer : c.json(offer);
  });

  // Answer the offer: trust the folders picked, each one the offer lists now, and record it as
  // answered - all in one transaction, so a refused folder changes nothing and leaves the offer
  // pending rather than trusting some folders and hiding the card. `trust: []` is Not now.
  app.post("/api/trust/folders/offer", gate, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, TrustedFoldersOfferAnswerSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    // Not now trusts nothing, so it needs no offer read - and so no repository scan: a scan that
    // cannot answer must not keep the operator from dismissing the card. Only picked folders are
    // checked against what the offer lists now.
    if (parsed.data.trust.length > 0) {
      const offer = await currentOffer(c);
      if (offer instanceof Response) return offer;
      const listed = new Set(offer.folders.map((folder) => folder.path));
      const unlisted = parsed.data.trust.find((path) => !listed.has(path));
      if (unlisted !== undefined) {
        return c.json({ error: `"${unlisted}" is not one of the folders this offer lists. Reload Setup and choose again.` }, 400);
      }
    }
    const trusted = await trustFoldersUnderCurrentTrust(c, parsed.data.trust, () => {
      setAppConfig(APP_CONFIG_ENTRIES.trustedFoldersOffer, "done");
    });
    if (trusted instanceof Response) return trusted;
    if (!trusted.write.ok) return c.json({ error: trusted.write.error }, trusted.write.status);
    committed(trusted.write, trusted.before);
    return c.json({ show: false, folders: [] } satisfies TrustedFoldersOfferView);
  });

  app.delete("/api/trust/folders", gate, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, TrustedFolderRemoveSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    // Read before writing: keeping each repository needs the list of what the folder covers, and
    // a scan that cannot answer must refuse the removal rather than drop their trust unconverted.
    // Read before the walk that marks the folder, too: a scan between that mark and the write
    // below could clear the mark, and a clone landing after it, while the folder is still
    // trusted, would then be judged untrusted. Nothing awaits between the mark and the write.
    // What that walk finds is kept as well, so a repository cloned after this read but found by
    // the walk keeps its own grant rather than losing trust with the folder.
    const read = parsed.data.keepRepositories ? await indexedRepos(c, { fresh: true }) : [];
    if (read instanceof Response) return read;
    const found: WalkResult = { repos: [], complete: false, stopped: [] };
    const refused = await walkUnderCurrentTrust(c, [{ folder: stripTrailingSlash(expandHome(parsed.data.path.trim())), adding: false }], found);
    if (refused) return refused;
    // A walk that ran in full lists what is on disk now: keep that, never a repository the earlier
    // read held but the walk searched for and no longer finds - though one below a directory the
    // walk could not search is out of sight, not gone, and keeps its grant. Otherwise keep what
    // either one found.
    const hidden = (repo: string) => found.stopped.some((dir) => repo === dir || repo.startsWith(`${dir}/`));
    const repos = !parsed.data.keepRepositories ? []
      : found.complete ? [...new Set([...found.repos, ...read.filter(hidden)])].sort()
      : [...new Set([...read, ...found.repos])].sort();
    const before = getForemanConfig();
    const write = untrustFolder(parsed.data.path, { keepRepositories: parsed.data.keepRepositories, repos });
    if (write.ok && parsed.data.keepRepositories) recordGrantKinds({ repositories: repos });
    return answer(c, write, before);
  });

  // Mark seen: the arrivals the pane showed tagged new stop being new, each one only while it is
  // still recorded at the time it was shown with. Answers the folder view, as a folder write does,
  // so the pane redraws from it. No allowlist changes.
  app.post("/api/trust/folders/arrivals/seen", gate, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, TrustedFolderArrivalsSeenSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    try {
      markArrivalsSeen(parsed.data.arrivals);
    } catch (error) {
      // Nothing was marked: the arrivals stay new, and the pane says the save failed.
      return c.json({ error: `The record of which repositories were seen could not be saved: ${error instanceof Error ? error.message : String(error)}` }, 500);
    }
    return c.json(await folderView());
  });

  // The Dispatch trust card's read: which lists already cover one repository, and the trusted
  // folder it could offer instead, validated here so the card never offers one this daemon
  // would refuse. A scan that cannot answer leaves the folder's count unknown, not the offer.
  // `fresh=1` waits for a scan that starts after the request rather than answering from the
  // cached one: the card asks that just before a folder grant, so the count it confirms
  // includes a repository cloned since the last scan. If that new scan times out or is refused,
  // it answers with an unknown count rather than the held scan's, so the card cannot confirm
  // an old count by mistake.
  app.get("/api/trust/repositories", gate, async (c) => {
    const resolved = await repositoryRoot(c, c.req.query("path") ?? "");
    if (resolved instanceof Response) return resolved;
    let repos: readonly string[] | null;
    try {
      repos = await listRepos(c.req.query("fresh") === "1" ? { rescan: true, requireNewScan: true } : {});
    } catch (error) {
      if (!isScanUnavailable(error)) throw error;
      repos = null;
    }
    return c.json(repositoryTrustOffer(resolved, repos));
  });

  // Trust one repository with the Add repositories set (Foreman, Workflows, GitHub Inspector),
  // from the Dispatch trust card. Never YOLO merges.
  app.post("/api/trust/repositories", gate, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, TrustedRepositoryAddSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const resolved = await repositoryRoot(c, parsed.data.path);
    if (resolved instanceof Response) return resolved;
    const before = getForemanConfig();
    const write = trustRepository(resolved);
    if (!write.ok) return c.json({ error: write.error }, write.status);
    recordGrantKinds({ repositories: [resolved] });
    committed(write, before);
    return c.json({ repoRoot: resolved, changed: write.changed } satisfies TrustedRepositoryWriteResult);
  });

  // Trust's repository grant writes, as additions and removals applied to the lists as the daemon
  // holds them, in one transaction - never a whole list from the page, which could drop an entry
  // another client saved since the page read it (`changeGrants`).
  app.post("/api/trust/grants", gate, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, TrustGrantChangesSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    // Only a change to a folder entry moves which folders are trusted; a repository's own entry
    // never counts as a trusted folder for arrivals (`trustedFolderCoverage`), told apart by the
    // repositories walks know, as coverage does. An entry that cannot be read just now is still the
    // folder it was trusted as, so it is walked for - an addition refused if a part searched before
    // cannot be searched, a removal marked. An addition the write refuses as too broad is never
    // walked for: it is refused for that.
    const repositories = knownRepositoryDirs(arrivalState());
    const folderChanges: TrustChange[] = parsed.data.changes.flatMap(({ add, remove }) => [
      ...add.map((entry) => ({ folder: stripTrailingSlash(entry), adding: true })),
      ...remove.map((entry) => ({ folder: stripTrailingSlash(entry), adding: false })),
    ]).filter(({ folder, adding }) => !repositories.has(folder) && !(adding && broadAllowlistEntryRefusal(folder)));
    const removals = folderChanges.filter(({ adding }) => !adding);
    if (folderChanges.length > 0) {
      const refused = await refusalBeforeTrustChange(folderChanges);
      if (refused) {
        // Any removal, a repository's own entry included: the folder subset is only for the walk.
        if (!parsed.data.changes.some(({ remove }) => remove.length > 0)) return c.json({ error: refused.message }, refused.status);
        // Revoking trust is never held up because trusting was refused: walk for the folder removals
        // alone (never refused), apply only what the request removes, and say what was not applied.
        if (removals.length > 0) await refusalBeforeTrustChange(removals);
        const before = getForemanConfig();
        const write = changeGrants(parsed.data.changes
          .map(({ grant, remove }) => ({ grant, add: [], remove }))
          .filter(({ remove }) => remove.length > 0));
        if (!write.ok) return c.json({ error: write.error }, write.status);
        committed(write, before);
        return c.json({ error: refused.partial, lists: grantLists() }, refused.status);
      }
    }
    const before = getForemanConfig();
    const write = changeGrants(parsed.data.changes);
    if (!write.ok) return c.json({ error: write.error }, write.status);
    // What each added entry is, read here where the write already reads the disk, never in a fold.
    const added = [...new Set(parsed.data.changes.flatMap(({ add }) => add.map(stripTrailingSlash)))];
    recordGrantKinds({ repositories: added.filter(isRepositoryDirectory), folders: added.filter(isFolderDirectory) });
    committed(write, before);
    return c.json({ lists: grantLists() } satisfies TrustGrantChangesResult);
  });

  /**
   * A walk under the folders trusted now, just before a write changes trust in `folders`.
   * Arrivals are classified by the trust in force when a walk finds them (`repo-first-seen.ts`),
   * so a repository cloned since the last walk must be found before the change, not after: one
   * cloned into a folder before it is trusted then joins the baseline untagged, and one cloned
   * while a folder is trusted is recorded before trust in it stops - out of the index or not
   * (`walkBeforeTrustChange`). Answers the refusal when what was found could not be recorded, and
   * null to go ahead; a walk that cannot run does not hold up the write.
   */
  async function walkUnderCurrentTrust(c: Context, changes: readonly TrustChange[], found?: WalkResult): Promise<Response | null> {
    const refused = await refusalBeforeTrustChange(changes, found);
    return refused ? c.json({ error: refused.message }, refused.status) : null;
  }

  /**
   * Trust `inputs` the way `POST /api/trust/folders` trusts one: a walk under the trust in force
   * first, so a clone that landed before the change joins the baseline untagged, then one
   * all-or-nothing write (`trustFolders`, with `alongside` inside its transaction), then the
   * record of which grants are folders. Answers the walk's refusal, or the write and the Foreman
   * config before it for `committed`. The caller answers a refused write.
   */
  async function trustFoldersUnderCurrentTrust(
    c: Context,
    inputs: readonly string[],
    alongside?: () => void,
  ): Promise<Response | { write: TrustedFolderWrite; before: ForemanConfig }> {
    const trusted = await trustFoldersAfterWalk(inputs, alongside);
    return trusted.refused ? c.json({ error: trusted.refused.message }, trusted.refused.status) : trusted;
  }

  /**
   * The offer as it stands now (`TrustedFoldersOfferView`). Hidden once answered, and without a
   * scan when no default directory qualifies; otherwise exactly the folders the fresh-install seed
   * would choose on this machine now (`trustedFolderSeed`), each with how many indexed repositories
   * it covers - none, for a folder that is still empty - and only while no folder is trusted. A
   * scan that cannot answer is 503, as the folder view's is.
   */
  async function currentOffer(c: Context): Promise<TrustedFoldersOfferView | Response> {
    const hidden: TrustedFoldersOfferView = { show: false, folders: [] };
    if (hasAppConfigRow(APP_CONFIG_ENTRIES.trustedFoldersOffer)) return hidden;
    const candidates = trustedFolderSeed({
      home: trustedFolderSeedHome(),
      environmentManaged: repositoryIndexEnvironmentOverride() !== null,
    });
    if (candidates.length === 0) return hidden;
    const repos = await indexedRepos(c);
    if (repos instanceof Response) return repos;
    if (listTrustedFolders(repos).folders.length > 0) return hidden;
    const folders = candidates
      .map((path) => ({ path, displayPath: displayPathFor(path), repoCount: repos.filter((repo) => cwdAllowlisted(repo, [path])).length }));
    return { show: true, folders };
  }

  /** The post-save effects and invalidations of a committed write. */
  function committed(write: Extract<TrustedFolderWrite, { ok: true }>, foremanBefore: ForemanConfig): void {
    commitTrustWrite(deps, write, foremanBefore);
  }

  async function answer(c: Context, write: TrustedFolderWrite, foremanBefore: ForemanConfig): Promise<Response> {
    if (!write.ok) return c.json({ error: write.error }, write.status);
    // The write is committed from here on, so nothing below may answer as if it failed.
    committed(write, foremanBefore);
    return c.json({ ...(await folderView()), indexWarning: write.indexWarning });
  }

  /**
   * The folder view after a committed write. A scan that cannot answer must not fail the write,
   * nor pass for one that found no repositories: the view is drawn without them and
   * `repositoryScanError` says they are unknown.
   */
  async function folderView(): Promise<TrustedFolderWriteResult> {
    let repos: readonly string[] = [];
    let repositoryScanError: string | null = null;
    try {
      repos = await listRepos();
    } catch (error) {
      if (!isScanUnavailable(error)) throw error;
      repositoryScanError = `workspace scan unavailable: ${error.message}`;
    }
    return { ...listTrustedFolders(repos), indexWarning: null, repositoryScanError };
  }
}

/** The post-save effects and invalidations of a committed trust write. */
function commitTrustWrite(
  deps: TrustedFolderRouteDeps,
  write: Extract<TrustedFolderWrite, { ok: true }>,
  foremanBefore: ForemanConfig,
): void {
  if (write.changed.includes("foreman")) deps.foremanSaved(foremanBefore, getForemanConfig());
  if (write.changed.includes("inspector")) deps.inspectorSaved();
  if (write.indexChanged) deps.repoIndexSaved();
  for (const grant of write.changed) deps.emitSettingsConfigChanged(grant);
  if (write.indexChanged) deps.emitSettingsConfigChanged("repoIndex");
}

/**
 * `walkBeforeTrustChange`'s refusal, with its status and partial-application wording, or null.
 * The repositories the walk found are added to `found` when one is given.
 */
async function refusalBeforeTrustChange(
  changes: readonly TrustChange[],
  found?: WalkResult,
): Promise<{ status: 409 | 503; message: string; partial: string } | null> {
  try {
    const walked = await walkBeforeTrustChange(changes);
    if (found) Object.assign(found, walked);
    return null;
  } catch (error) {
    if (error instanceof ArrivalRecordUnavailableError) return { status: 503, message: error.message, partial: error.partial };
    if (error instanceof TrustChangeBlockedError) return { status: 409, message: error.message, partial: error.partial };
    throw error;
  }
}

/** `noteGrantKinds`, logged rather than failing a grant write that has already committed. */
function recordGrantKinds(kinds: { repositories?: readonly string[]; folders?: readonly string[] }): void {
  try {
    noteGrantKinds(kinds);
  } catch (error) {
    console.warn(`[trust] could not record which grants are repositories, so a clone nested in one granted outside the index may be tagged new: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * The one sequence that trusts folders, for `POST /api/trust/folders` and for a clone that asked
 * for folder trust, so the two can never trust differently: a walk under the trust in force first
 * (a repository that landed before the change joins the baseline untagged), then one all-or-nothing
 * write (`trustFolders`, with `alongside` inside its transaction), then the record of which grants
 * are folders. Answers the walk's refusal, or the write and the Foreman config before it.
 */
async function trustFoldersAfterWalk(
  inputs: readonly string[],
  alongside?: () => void,
): Promise<
  | { refused: { status: 409 | 503; message: string }; write?: undefined; before?: undefined }
  | { refused?: undefined; write: TrustedFolderWrite; before: ForemanConfig }
> {
  const folders = inputs.map((input) => canonicalize(expandHome(input.trim())));
  if (folders.length > 0) {
    const refused = await refusalBeforeTrustChange(folders.map((folder) => ({ folder, adding: true })));
    if (refused) return { refused: { status: refused.status, message: refused.message } };
  }
  const before = getForemanConfig();
  const write = trustFolders(inputs, { alongside });
  if (write.ok && folders.length > 0) recordGrantKinds({ folders });
  return { write, before };
}

/**
 * The trust a clone asks for, written the way the trust routes write it: a repository gets the
 * Add repositories set; a folder is walked under the trust in force first, so the clone that just
 * landed joins the baseline untagged, then trusted all or nothing. Every post-save effect runs
 * (`commitTrustWrite`). The caller has already refused `folder` while the preview is off and
 * answers a refusal in its own words; the clone itself is never undone by one.
 */
export async function grantCloneTrust(
  deps: TrustedFolderRouteDeps,
  grant: { kind: "repository"; repoRoot: string } | { kind: "folder"; folder: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const before = getForemanConfig();
  if (grant.kind === "repository") {
    const write = trustRepository(grant.repoRoot);
    if (!write.ok) return { ok: false, error: write.error };
    recordGrantKinds({ repositories: [grant.repoRoot] });
    commitTrustWrite(deps, write, before);
    return { ok: true };
  }
  const trusted = await trustFoldersAfterWalk([grant.folder]);
  if (trusted.refused) return { ok: false, error: trusted.refused.message };
  if (!trusted.write.ok) return { ok: false, error: trusted.write.error };
  commitTrustWrite(deps, trusted.write, trusted.before);
  return { ok: true };
}

/**
 * The main checkout of the repository `path` belongs to, after expanding `~`: a subdirectory or a
 * linked worktree resolves to the main checkout that owns it. Otherwise the refusal: 400 for an
 * empty path, a path outside any repository, or a checkout whose main checkout cannot be proven
 * (Git metadata relocated outside `<root>/.git`);
 * 503 when git could not answer, which says nothing about the path.
 */
async function repositoryRoot(c: Context, path: string): Promise<string | Response> {
  const typed = path.trim();
  if (!typed) return c.json({ error: "Name a repository." }, 400);
  const resolved = await resolveTaskRepoRoot(expandHome(typed));
  if (resolved.ok) return resolved.repoRoot;
  return c.json({ error: resolved.error }, resolved.unanswered ? 503 : 400);
}

async function indexedRepos(c: Context, options: { fresh?: boolean } = {}): Promise<readonly string[] | Response> {
  try {
    return await listRepos(options);
  } catch (error) {
    if (!isScanUnavailable(error)) throw error;
    return c.json({ error: `workspace scan unavailable: ${error.message}` }, 503);
  }
}
