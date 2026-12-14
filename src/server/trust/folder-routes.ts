import type { Context, Hono } from "hono";
import { TRUSTED_FOLDERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { ForemanConfig } from "@shared/protocol.ts";
import type { SettingsRefreshDomain } from "@shared/session-settings-metadata.ts";
import {
  TrustGrantChangesSchema,
  TrustedFolderAddSchema,
  TrustedFolderRemoveSchema,
  type TrustGrantChangesResult,
  type TrustedFolderWriteResult,
} from "@shared/trusted-folders.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { getForemanConfig } from "../foreman/config.ts";
import { parseBody } from "../http-body.ts";
import { trustedLoopbackJsonRequest } from "../loopback.ts";
import { isScanUnavailable, listRepos } from "../repos.ts";
import { changeGrants, grantLists, listTrustedFolders, trustFolder, untrustFolder, type TrustedFolderWrite } from "./folders.ts";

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
 * `GET`, `POST` and `DELETE /api/trust/folders`, and `POST /api/trust/grants`, behind the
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
    if (write.changed.includes("foreman")) deps.foremanSaved(before, getForemanConfig());
    if (write.changed.includes("inspector")) deps.inspectorSaved();
    for (const grant of write.changed) deps.emitSettingsConfigChanged(grant);
    return c.json({ lists: grantLists() } satisfies TrustGrantChangesResult);
  });

  async function answer(c: Context, write: TrustedFolderWrite, foremanBefore: ForemanConfig): Promise<Response> {
    if (!write.ok) return c.json({ error: write.error }, write.status);
    // The write is committed from here on, so nothing below may answer as if it failed.
    if (write.changed.includes("foreman")) deps.foremanSaved(foremanBefore, getForemanConfig());
    if (write.changed.includes("inspector")) deps.inspectorSaved();
    if (write.indexChanged) deps.repoIndexSaved();
    for (const grant of write.changed) deps.emitSettingsConfigChanged(grant);
    if (write.indexChanged) deps.emitSettingsConfigChanged("repoIndex");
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

async function indexedRepos(c: Context, options: { fresh?: boolean } = {}): Promise<readonly string[] | Response> {
  try {
    return await listRepos(options);
  } catch (error) {
    if (!isScanUnavailable(error)) throw error;
    return c.json({ error: `workspace scan unavailable: ${error.message}` }, 503);
  }
}
