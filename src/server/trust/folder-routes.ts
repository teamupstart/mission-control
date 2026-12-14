import type { Context, Hono } from "hono";
import { TRUSTED_FOLDERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { ForemanConfig } from "@shared/protocol.ts";
import type { SettingsRefreshDomain } from "@shared/session-settings-metadata.ts";
import {
  TrustedFolderAddSchema,
  TrustedFolderRemoveSchema,
  TrustedRepositoryAddSchema,
  TrustGrantChangesSchema,
  type TrustGrantChangesResult,
  type TrustedFolderWriteResult,
  type TrustedRepositoryWriteResult,
} from "@shared/trusted-folders.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { getForemanConfig } from "../foreman/config.ts";
import { parseBody } from "../http-body.ts";
import { trustedLoopbackJsonRequest } from "../loopback.ts";
import { expandHome } from "../repo-index-config.ts";
import { isScanUnavailable, listRepos, resolveTaskRepoRoot } from "../repos.ts";
import {
  changeGrants,
  grantLists,
  listTrustedFolders,
  repositoryTrustOffer,
  trustFolder,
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
 * the Dispatch trust card, and `POST /api/trust/grants` for the Trust pane, behind the
 * `trusted-folders` preview: 404
 * `{ error: "This feature is disabled.", feature: "trusted-folders" }` while it is off. Writes are
 * the dashboard's, like every other config write; sessions cannot reach them, and
 * `mission_settings` refuses `trust.folders`. A refusal answers 400 with its sentence, a list that
 * would pass the 500-entry cap 409. See `docs/configuration.md#trusted-folders-preview`.
 */
export function registerTrustedFolderRoutes(app: Hono, deps: TrustedFolderRouteDeps): void {
  const gate = requireFeature(TRUSTED_FOLDERS_FLAG_ID);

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
    const before = getForemanConfig();
    return answer(c, trustFolder(parsed.data.path), before);
  });

  app.delete("/api/trust/folders", gate, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, TrustedFolderRemoveSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    // Read before writing: keeping each repository needs the list of what the folder covers, and
    // a scan that cannot answer must refuse the removal rather than drop their trust unconverted.
    const repos = parsed.data.keepRepositories ? await indexedRepos(c, { fresh: true }) : [];
    if (repos instanceof Response) return repos;
    const before = getForemanConfig();
    return answer(c, untrustFolder(parsed.data.path, { keepRepositories: parsed.data.keepRepositories, repos }), before);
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
    const before = getForemanConfig();
    const write = changeGrants(parsed.data.changes);
    if (!write.ok) return c.json({ error: write.error }, write.status);
    committed(write, before);
    return c.json({ lists: grantLists() } satisfies TrustGrantChangesResult);
  });

  /** The post-save effects and invalidations of a committed write. */
  function committed(write: Extract<TrustedFolderWrite, { ok: true }>, foremanBefore: ForemanConfig): void {
    if (write.changed.includes("foreman")) deps.foremanSaved(foremanBefore, getForemanConfig());
    if (write.changed.includes("inspector")) deps.inspectorSaved();
    if (write.indexChanged) deps.repoIndexSaved();
    for (const grant of write.changed) deps.emitSettingsConfigChanged(grant);
    if (write.indexChanged) deps.emitSettingsConfigChanged("repoIndex");
  }

  async function answer(c: Context, write: TrustedFolderWrite, foremanBefore: ForemanConfig): Promise<Response> {
    if (!write.ok) return c.json({ error: write.error }, write.status);
    // The write is committed from here on, so nothing below may answer as if it failed.
    committed(write, foremanBefore);
    // A scan that cannot answer must not fail a committed write, nor pass for one that found no
    // repositories: the view is drawn without them and `repositoryScanError` says they are unknown.
    let repos: readonly string[] = [];
    let repositoryScanError: string | null = null;
    try {
      repos = await listRepos();
    } catch (error) {
      if (!isScanUnavailable(error)) throw error;
      repositoryScanError = `workspace scan unavailable: ${error.message}`;
    }
    return c.json({
      ...listTrustedFolders(repos),
      indexWarning: write.indexWarning,
      repositoryScanError,
    } satisfies TrustedFolderWriteResult);
  }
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
