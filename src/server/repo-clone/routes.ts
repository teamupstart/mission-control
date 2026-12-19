// The clone routes, all behind the `repository-clone` preview flag (404 while it is off):
//
//   GET  /api/repos/clone/config         the clone folder and the suggestion
//   PUT  /api/repos/clone/config         save the folder (operator only)
//   POST /api/repos/clone/resolve        what `gh` says about owner/name, and where it would land
//   POST /api/repos/clone                start a clone, or join the running one
//   GET  /api/repos/clones               active jobs, then the last finished ones
//   POST /api/repos/clones/:id/cancel    stop a job and remove what it wrote
//   GET  /api/github/repositories        the picker's GitHub group (github-list.ts)
//
// The caller rule (D7 and DP1): a request `sessionControlCallerRefusal` marks as an agent or a
// CLI - it carries the harness token, a scout credential or the agent actor header - may resolve,
// list, cancel and start a clone with `trust: "none"` only, and may not save the folder. That is a
// header convention against Mission Control's own agent and CLI clients, not a credential: any
// local process can omit the headers, until the security task gives the operator a credential
// agents do not hold. Every write also carries the same JSON and loopback-origin check as the
// trust routes, so a page on another site cannot reach it.
import type { Context, Hono } from "hono";
import {
  RepoCloneConfigPutSchema,
  RepoCloneRequestIdSchema,
  type RepoCloneRequestCancelled,
  RepoCloneResolveSchema,
  RepoCloneStartSchema,
  type RepoCloneError,
  type RepoCloneStarted,
  type RepoClonesView,
} from "@shared/repo-clone.ts";
import { parseGitHubRepositoryReference } from "@shared/github-repository.mjs";
import { REPOSITORY_CLONE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled, requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { loopbackOriginOnly, trustedLoopbackJsonRequest } from "../loopback.ts";
import { sessionControlCallerRefusal } from "../session-control.ts";
import { cloneConfigView, cloneDirectorySuggestion, saveCloneDirectory, savedCloneDirectory, validateCloneDirectory } from "./config.ts";
import { registerGitHubRepositoriesRoute } from "./github-list.ts";
import { RepoCloneJobs, type RepoCloneJobDeps } from "./jobs.ts";
import { chooseCloneDirectory, resolveRepoClone, statusForRepoCloneError } from "./resolve.ts";

export type RepoCloneRouteDeps = RepoCloneJobDeps;

const NOT_OPERATOR_TRUST = "Only the operator can grant trust while cloning.";
const NOT_OPERATOR_FOLDER = "Only the operator can change the clone folder.";

/** `forbidden` (another origin), `agent` (a Mission Control agent or CLI client), or `operator`. */
function caller(c: Context): "forbidden" | "agent" | "operator" {
  const refusal = sessionControlCallerRefusal(c);
  if (refusal === null) return "operator";
  return refusal === "forbidden" ? "forbidden" : "agent";
}

const fail = (c: Context, status: 400 | 403 | 404 | 409 | 502 | 503, error: RepoCloneError | string) =>
  c.json({ error: typeof error === "string" ? error : error.message, ...(typeof error === "string" ? {} : { code: error.code, ...(error.authorizeUrl ? { authorizeUrl: error.authorizeUrl } : {}) }) }, status);

/** The suggestion's path when it passes the folder rules a clone would apply, else null. */
function validatedSuggestion(suggestion: { path: string }): string | null {
  const valid = validateCloneDirectory(suggestion.path);
  return valid.ok ? valid.path : null;
}

/**
 * Register the six routes (and the picker's GitHub list) and return the job store, which the daemon also sweeps at start.
 * The store lives as long as the app: jobs are in memory by design.
 */
export function registerRepoCloneRoutes(app: Hono, deps: RepoCloneRouteDeps): RepoCloneJobs {
  const gate = requireFeature(REPOSITORY_CLONE_FLAG_ID);
  const jobs = new RepoCloneJobs(deps);

  // A restart mid-clone leaves a hidden `.<name>.mission-clone-<id>` folder in the clone folder.
  // Remove them now, off the registration path, whether or not the preview is on. The sweep covers
  // the saved folder, the suggestion while the preview is on (DP1 leaves the setting unsaved for
  // agent and CLI clones, which land there), and every folder the journal says a clone was running
  // in, wherever a caller chose to clone.
  queueMicrotask(async () => {
    try {
      const folders: string[] = [];
      const saved = savedCloneDirectory();
      if (saved) folders.push(saved);
      if (featureEnabled(REPOSITORY_CLONE_FLAG_ID)) {
        const suggested = validatedSuggestion(await cloneDirectorySuggestion());
        if (suggested) folders.push(suggested);
      }
      jobs.recover(folders);
    } catch (error) {
      console.warn(`[repo-clone] startup sweep skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  app.get("/api/repos/clone/config", gate, async (c) => c.json(await cloneConfigView()));

  app.put("/api/repos/clone/config", gate, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const who = caller(c);
    if (who === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (who === "agent") return fail(c, 403, NOT_OPERATOR_FOLDER);
    const parsed = await parseBody(c, RepoCloneConfigPutSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const valid = validateCloneDirectory(parsed.data.directory);
    if (!valid.ok) return fail(c, 400, { code: valid.code, message: valid.error });
    saveCloneDirectory(valid.path);
    return c.json(await cloneConfigView());
  });

  app.post("/api/repos/clone/resolve", gate, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    if (caller(c) === "forbidden") return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, RepoCloneResolveSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const resolved = await resolveRepoClone(parsed.data);
    return resolved.ok ? c.json(resolved.resolution) : fail(c, resolved.status, resolved.error);
  });

  app.post("/api/repos/clone", gate, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const who = caller(c);
    if (who === "forbidden") return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, RepoCloneStartSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const { repository, directory: requested, layout, trust, requestId } = parsed.data;
    // Before anything else: an agent or a CLI never grants trust, whatever else the request says.
    if (who === "agent" && trust !== "none") return fail(c, 403, NOT_OPERATOR_TRUST);

    // A retry of a start the daemon still holds the job for is answered with that job, before the folder is chosen or
    // judged again: the folder may have stopped passing the rules since, and the retry asks for nothing new.
    const retained = requestId ? jobs.retainedJob(requestId) : null;
    if (retained) return c.json({ job: retained, joined: true } satisfies RepoCloneStarted, 200);

    const reference = parseGitHubRepositoryReference(repository);
    if (!reference) {
      return fail(c, 400, {
        code: "unparseable",
        message: "That is not a github.com repository. Use owner/name or paste a https://github.com/owner/name address.",
      });
    }
    const folder = await chooseCloneDirectory(requested);
    if (!folder.ok) return fail(c, statusForRepoCloneError(folder.error), folder.error);

    const started = jobs.start({ owner: reference.owner, name: reference.name, directory: folder.directory, layout, trust, ...(requestId ? { requestId } : {}) });
    if (!started.ok) return fail(c, started.status, started.error);
    // The operator confirming the suggestion is how the folder gets saved (D3). Only after the
    // request was accepted, so a refused start never saves a folder the operator did not get to use.
    if (who === "operator" && folder.confirmsSuggestion && savedCloneDirectory() === null) {
      saveCloneDirectory(folder.directory);
    }
    return c.json({ job: started.job, joined: started.joined } satisfies RepoCloneStarted, started.joined ? 200 : 202);
  });

  // Cancel by the id the client sent with its start: the job that request made, or, when there is none yet,
  // a note that refuses the start if it arrives. How a client that never got the start answer cancels exactly its own clone.
  app.post("/api/repos/clone/requests/:requestId/cancel", gate, async (c) => {
    if (!loopbackOriginOnly(c)) return c.json({ error: "forbidden" }, 403);
    if (caller(c) === "forbidden") return c.json({ error: "forbidden" }, 403);
    const id = RepoCloneRequestIdSchema.safeParse(c.req.param("requestId"));
    if (!id.success) return c.json({ error: id.error.issues[0]?.message ?? "That is not a request id." }, 400);
    return c.json((await jobs.cancelByRequest(id.data)) satisfies RepoCloneRequestCancelled);
  });

  app.get("/api/repos/clones", gate, (c) => c.json({ jobs: jobs.list() } satisfies RepoClonesView));

  app.post("/api/repos/clones/:id/cancel", gate, async (c) => {
    if (!loopbackOriginOnly(c)) return c.json({ error: "forbidden" }, 403);
    if (caller(c) === "forbidden") return c.json({ error: "forbidden" }, 403);
    const result = await jobs.cancel(c.req.param("id"));
    if (!result.found) return c.json({ error: "No clone with that id." }, 404);
    return c.json({ job: result.job, cancelled: result.cancelled });
  });

  // The picker's GitHub group reads the same viewer and the same on-disk comparison.
  registerGitHubRepositoriesRoute(app);

  return jobs;
}
