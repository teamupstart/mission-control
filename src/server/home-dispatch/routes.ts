import type { Hono, MiddlewareHandler } from "hono";
import { HEADLESS_MODE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { checkToken } from "../auth.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { catalogHandler } from "./catalog.ts";
import { answersHandler } from "./answers.ts";
import { sendHandler, transcriptHandler, transcriptStreamHandler } from "./chat.ts";
import { configHandler } from "./config.ts";
import { confirmDraftHandler, createDraftHandler, updateDraftHandler } from "./drafts.ts";
import { workflowFixHandler } from "./fixes.ts";
import { inboxHandler } from "./inbox.ts";
import { openAckStatusHandler } from "./open-acks.ts";
import { openTargetsHandler } from "./open-targets.ts";
import { intentAdoptHandler, intentEditHandler, intentReadHandler, intentStopAskingHandler } from "./intent.ts";
import { launcherChoicesHandler, launcherReposHandler, launcherTrustHandler } from "./launcher-facts.ts";
import { launchContextHandler, taskLaunchContextHandler, workerLaunchContextHandler } from "./launch-context.ts";
import { dispatchOptionsHandler } from "./options.ts";
import { readinessHandler } from "./readiness.ts";
import { createProfileHandler, launchProfileHandler, listResidentsHandler, profileDefaultsHandler, residentActionHandler, rosterHandler } from "./residents.ts";
import { retroHandler } from "./retro.ts";
import { endHandler, endPlanHandler } from "./session-end.ts";
import { sessionListHandler, sessionStreamHandler } from "./session-list.ts";
import { runHandler, runStatusHandler, type RunSeams } from "./run.ts";
import { runTaskHandler } from "./run-task.ts";
import { runWatchHandler } from "./run-watch.ts";
import { repoSetupChoiceHandler, repoSetupPendingHandler } from "./repo-setup.ts";
import { registerSessionHandler } from "./sessions.ts";
import { retroBandHandler } from "./retro-band.ts";
import { workflowBandDetailHandler, workflowBandRunsHandler } from "./workflow-band.ts";
import type { HomeDispatchDeps } from "./stub.ts";

/**
 * Every `/dispatch/*` route (spec 2.3). This file only delegates: each route's behavior is a
 * handler in the module its owning phase fills, so no later phase edits it.
 *
 * While the headless-mode flag is off the group answers 404
 * `{ error: "This feature is disabled.", feature: "headless-mode" }`, read for each request so
 * a flag change takes effect without a restart. While on, a route is 501 until its owner lands.
 * Like `/hooks`, the group needs the `x-harness-token` header, and like `/api` a loopback Host.
 */
export function registerHomeDispatchRoutes(
  app: Hono,
  deps: HomeDispatchDeps,
  requireLoopback: MiddlewareHandler,
  /** The dashboard's own dispatch checks and task filing, which `mctl run` goes through. */
  run: RunSeams,
): void {
  const requireToken: MiddlewareHandler = async (c, next) => {
    if (!checkToken(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    await next();
  };
  app.use("/dispatch/*", requireLoopback, requireFeature(HEADLESS_MODE_FLAG_ID), requireToken);

  app.post("/dispatch/sessions", registerSessionHandler(deps));
  app.get("/dispatch/sessions", sessionListHandler(deps));
  app.get("/dispatch/sessions/stream", sessionStreamHandler(deps));
  app.post("/dispatch/run", runHandler(deps, run));
  app.post("/dispatch/run-task", runTaskHandler(deps, run));
  app.get("/dispatch/runs/:taskId", runStatusHandler(deps));
  app.get("/dispatch/runs/:taskId/events", runWatchHandler(deps));
  app.get("/dispatch/sessions/:id/end-plan", endPlanHandler(deps, app));
  app.post("/dispatch/sessions/:id/end", endHandler(deps, app));
  app.get("/dispatch/catalog/:name", catalogHandler(deps));
  app.get("/dispatch/open-targets", openTargetsHandler(deps));
  app.get("/dispatch/open-acks/:nonce", openAckStatusHandler(deps));
  app.get("/dispatch/inbox", inboxHandler(deps));
  app.post("/dispatch/answers", answersHandler(deps));
  app.post("/dispatch/workflow-fixes", workflowFixHandler(deps, app));
  app.get("/dispatch/workflow-runs", workflowBandRunsHandler(deps));
  app.get("/dispatch/workflow-runs/:id", workflowBandDetailHandler(deps));
  app.get("/dispatch/retros", retroBandHandler(deps));
  app.get("/dispatch/config", configHandler(deps));
  app.post("/dispatch/dispatch-options", dispatchOptionsHandler(deps));
  app.post("/dispatch/launcher/repos", launcherReposHandler(deps));
  app.post("/dispatch/launcher/choices", launcherChoicesHandler(deps));
  app.post("/dispatch/launcher/trust", launcherTrustHandler(deps));
  app.post("/dispatch/drafts", createDraftHandler(deps));
  app.post("/dispatch/drafts/:id", updateDraftHandler(deps));
  app.post("/dispatch/drafts/:id/confirm", confirmDraftHandler(deps));
  app.get("/dispatch/readiness", readinessHandler(deps));
  app.get("/dispatch/residents", listResidentsHandler(deps, app));
  app.get("/dispatch/residents/profile-defaults", profileDefaultsHandler(deps, app));
  app.get("/dispatch/residents/profiles", rosterHandler(deps, app));
  app.post("/dispatch/residents/profiles", createProfileHandler(deps, app));
  app.post("/dispatch/residents/profiles/:id/launch", launchProfileHandler(deps, app));
  app.post("/dispatch/residents/:runId/:action", residentActionHandler(deps, app));
  app.get("/dispatch/tasks/:taskId/transcript", transcriptHandler(deps, app));
  app.get("/dispatch/tasks/:taskId/transcript/stream", transcriptStreamHandler(deps, app));
  app.get("/dispatch/tasks/:taskId/launch-context", launchContextHandler(deps, app));
  app.get("/dispatch/launch-context", taskLaunchContextHandler(deps, app));
  app.get("/dispatch/workers/:workerSessionId/launch-context", workerLaunchContextHandler(deps, app));
  app.post("/dispatch/tasks/:taskId/send", sendHandler(deps, app));
  app.post("/dispatch/tasks/:taskId/retro", retroHandler(deps, app));
  app.get("/dispatch/tasks/:taskId/intent", intentReadHandler(deps));
  app.post("/dispatch/tasks/:taskId/intent", intentEditHandler(deps));
  app.post("/dispatch/tasks/:taskId/intent-stop-asking", intentStopAskingHandler(deps));
  app.post("/dispatch/tasks/:taskId/adopt-intent", intentAdoptHandler(deps));
  app.post("/dispatch/repo-setup", repoSetupChoiceHandler(deps));
  app.post("/dispatch/repo-setup/pending", repoSetupPendingHandler(deps));
}
