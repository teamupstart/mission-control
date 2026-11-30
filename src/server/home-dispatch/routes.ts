import type { Handler, Hono, MiddlewareHandler } from "hono";
import { HEADLESS_MODE_FLAG_ID, HEADLESS_PANE_EXTRAS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { checkToken } from "../auth.ts";
import { disabledFeatureResponse, requireFeature } from "../feature-flags/index.ts";
import { answersHandler } from "./answers.ts";
import { sendHandler, transcriptHandler, transcriptStreamHandler } from "./chat.ts";
import { configHandler } from "./config.ts";
import { confirmDraftHandler, createDraftHandler, updateDraftHandler } from "./drafts.ts";
import { inboxHandler } from "./inbox.ts";
import { dispatchOptionsHandler } from "./options.ts";
import { readinessHandler } from "./readiness.ts";
import { listResidentsHandler, residentActionHandler } from "./residents.ts";
import { registerSessionHandler } from "./sessions.ts";
import type { HomeDispatchDeps } from "./stub.ts";

/**
 * The pane extras (residents, chat) answer only while their own preview flag is on, with the same
 * 404 body the flag-off `/dispatch/*` group uses but naming this flag. Wrapped around the handler,
 * not added as a second middleware, so each route stays registered once.
 */
function extras(handler: Handler): Handler {
  return async (c, next) => disabledFeatureResponse(c, HEADLESS_PANE_EXTRAS_FLAG_ID) ?? handler(c, next);
}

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
): void {
  const requireToken: MiddlewareHandler = async (c, next) => {
    if (!checkToken(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    await next();
  };
  app.use("/dispatch/*", requireLoopback, requireFeature(HEADLESS_MODE_FLAG_ID), requireToken);

  app.post("/dispatch/sessions", registerSessionHandler(deps));
  app.get("/dispatch/inbox", inboxHandler(deps));
  app.post("/dispatch/answers", answersHandler(deps));
  app.get("/dispatch/config", configHandler(deps));
  app.post("/dispatch/dispatch-options", dispatchOptionsHandler(deps));
  app.post("/dispatch/drafts", createDraftHandler(deps));
  app.post("/dispatch/drafts/:id", updateDraftHandler(deps));
  app.post("/dispatch/drafts/:id/confirm", confirmDraftHandler(deps));
  app.get("/dispatch/readiness", readinessHandler(deps));
  app.get("/dispatch/residents", extras(listResidentsHandler(deps, app)));
  app.post("/dispatch/residents/:runId/:action", extras(residentActionHandler(deps, app)));
  app.get("/dispatch/tasks/:taskId/transcript", extras(transcriptHandler(deps, app)));
  app.get("/dispatch/tasks/:taskId/transcript/stream", extras(transcriptStreamHandler(deps, app)));
  app.post("/dispatch/tasks/:taskId/send", extras(sendHandler(deps, app)));
}
