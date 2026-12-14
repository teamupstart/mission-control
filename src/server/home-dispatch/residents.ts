import type { Handler, Hono } from "hono";
import {
  HOME_DISPATCH_RESIDENT_ACTIONS,
  HomeDispatchResidentActionRequestSchema,
  type HomeDispatchResident,
  type HomeDispatchResidents,
} from "@shared/home-dispatch.ts";
import { sessionModelLabel } from "@shared/model.ts";
import { residentNewProfileDefaults } from "@shared/residents.ts";
import type { ResidentProfileCreated, ResidentProfileDefaultsAnswer } from "@shared/home-dispatch-resident-profiles.ts";
import { CreateResidentProfileSchema } from "@shared/protocol.ts";
import { parseBody } from "../http-body.ts";
import { resolveCaller } from "./caller.ts";
import { buildInbox, visibleResidents } from "./inbox.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// Owner: P9. Residents in the pane (spec 7.24). The list is
// the residents this session can see (its repository's, and those with no repository), the same set the
// inbox shows; an action calls the residents' existing route in process, so the loop's own rules apply.

type AppHandler = (deps: HomeDispatchDeps, app: Hono) => Handler;

/** `GET /dispatch/residents?session=&repo=`. */
export const listResidentsHandler: AppHandler = (deps) => async (c) => {
  const outcome = await resolveCaller(deps, c, { sessionId: c.req.query("session"), repo: c.req.query("repo") });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  const { caller } = outcome.resolved;
  if (caller.surface === "cli") return c.json({ error: "residents are listed to a home session" }, 403);
  const visible = visibleResidents(deps, caller);
  // A resident that has a request waiting is in the inbox's `needsYou`: the same answer, never a second count.
  const inbox = buildInbox(deps, outcome.resolved);
  const needing = new Set(
    inbox.needsYou.map((id) => inbox.items.find((i) => i.taskId === id)?.resident?.runId).filter((r): r is string => Boolean(r)),
  );
  const residents: HomeDispatchResident[] = [...visible.values()].map(({ run, name, builtIn, repos, identity }) => {
    const sessionId = deps.registry.getTask(run.taskId)?.sessionId;
    const live = sessionId ? deps.registry.getSession(sessionId) : undefined;
    const model = live ? sessionModelLabel(live) : null;
    return {
      runId: run.id,
      taskId: run.taskId,
      name,
      builtIn,
      repos,
      ...identity,
      loopState: run.loopState,
      needsYou: needing.has(run.id),
      iteration: run.iteration,
      nextWakeAt: run.nextWakeAt,
      pauseReason: run.pauseReason,
      wakeReason: run.wakeReason,
      runRequestedAt: run.runRequestedAt,
      contextPercent: live?.meta?.contextPct ?? null,
      costUsd: live?.cost?.costUsd ?? null,
      ...(model ? { model } : {}),
    };
  });
  const body: HomeDispatchResidents = { residents };
  return c.json(body);
};

/** `POST /dispatch/residents/{runId}/{run-now|pause|resume}`. `restart` and `cancel-run-now` are not offered here. */
export const residentActionHandler: AppHandler = (deps, app) => async (c) => {
  const action = c.req.param("action") ?? "";
  if (!(HOME_DISPATCH_RESIDENT_ACTIONS as readonly string[]).includes(action)) {
    return c.json({ error: action + " is not offered from a session" }, 400);
  }
  const parsed = await parseBody(c, HomeDispatchResidentActionRequestSchema);
  if (!parsed.ok) return parsed.res;
  const outcome = await resolveCaller(deps, c, { sessionId: parsed.data.sessionId, cwd: parsed.data.cwd });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  const { caller } = outcome.resolved;
  if (caller.surface === "cli") return c.json({ error: "residents are controlled from a home session" }, 403);
  const runId = c.req.param("runId") ?? "";
  const seen = [...visibleResidents(deps, caller).values()].some((r) => r.run.id === runId);
  if (!seen) return c.json({ error: "no resident run this session can see" }, 403);
  const reply = await app.request("/api/residents/runs/" + encodeURIComponent(runId) + "/" + action, {
    method: "POST",
    headers: { host: c.req.header("host") ?? "127.0.0.1", "content-type": "application/json" },
    body: "{}",
  });
  const body = (await reply.json().catch(() => ({}))) as Record<string, unknown>;
  return c.json(body, reply.status as 200 | 400 | 404 | 409);
};

/**
 * `GET /dispatch/residents/profile-defaults`: what a new profile holds in each field a request
 * leaves out. `mctl resident create` reads it and keeps no copy.
 */
export const profileDefaultsHandler: AppHandler = () => async (c) => {
  const body: ResidentProfileDefaultsAnswer = { defaults: residentNewProfileDefaults() };
  return c.json(body);
};

/**
 * `POST /dispatch/residents/profiles` with `{ settings }`: the dashboard's own create, called in
 * process, so a profile made from the terminal passes the same validation (unique live name, a
 * role, a harness that can run a resident, caps in range) and takes the same defaults. A refusal
 * keeps its status and the dashboard's reason.
 */
export const createProfileHandler: AppHandler = (_deps, app) => async (c) => {
  const text = await c.req.text();
  // Read the request the way the dashboard's route does, so a refusal is words, not a schema dump.
  let raw: unknown = {};
  try {
    if (text.trim() !== "") raw = JSON.parse(text);
  } catch {
    return c.json({ error: "the request body is not valid JSON" }, 400);
  }
  const checked = CreateResidentProfileSchema.safeParse(raw);
  if (!checked.success) {
    const reasons = checked.error.issues.map((i) => (i.path.length > 0 ? i.path.join(".") + ": " : "") + i.message);
    return c.json({ error: reasons.join("; ") }, 400);
  }
  const reply = await app.request("/api/residents/profiles", {
    method: "POST",
    headers: { host: c.req.header("host") ?? "127.0.0.1", "content-type": "application/json" },
    body: text,
  });
  const body = (await reply.json().catch(() => ({}))) as Record<string, unknown>;
  if (reply.status !== 201) return c.json(body, reply.status as 400 | 409 | 503);
  const created: ResidentProfileCreated = { profile: body as unknown as ResidentProfileCreated["profile"] };
  return c.json(created, 201);
};
