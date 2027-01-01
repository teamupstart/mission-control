import type { Context, Handler } from "hono";
import { EDITABLE_INTENT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { DispatchIntentAdoptSchema, DispatchIntentStopAskingSchema, IntentEditSchema } from "@shared/protocol.ts";
import { INTENT_ADOPT_ERRORS } from "@shared/intent.ts";
import { disabledFeatureResponse } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { editIntent } from "../intent/edit.ts";
import { readSessionIntent } from "../intent/read.ts";
import { setIntentStopAsking } from "../intent/stop-asking.ts";
import { noteKeyFor } from "../registry.ts";
import { isCliRequest, resolveCaller } from "./caller.ts";
import { reach } from "./chat.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// Owner: editable intent, phase 1 (docs/plans/editable-intent, plan section 9). `mctl`'s door to
// a task's intent: `GET /dispatch/tasks/{taskId}/intent?repo=` reads it and
// `POST /dispatch/tasks/{taskId}/intent?repo=` edits or reverts it, through the same `editIntent`
// the dashboard's `PUT /api/sessions/:id/intent` calls, with actor and surface `mctl`. The `/api`
// door refuses the harness token `mctl` authenticates with, so this is its only way in. A home
// session is an agent, and is refused. Behind `editable-intent` as well as `headless-mode`.
// Phase 3 adds `POST /dispatch/tasks/{taskId}/adopt-intent`, `mctl`'s **Apply to this run**.

type Gate =
  | { ok: true; sessionId: string }
  | { ok: false; res: Response };

async function intentGate(deps: HomeDispatchDeps, c: Context): Promise<Gate> {
  const off = disabledFeatureResponse(c, EDITABLE_INTENT_FLAG_ID);
  if (off) return { ok: false, res: off };
  if (!isCliRequest(c)) return { ok: false, res: c.json({ error: "Only mctl can read or edit an intent here." }, 403) };
  const outcome = await resolveCaller(deps, c, { repo: c.req.query("repo"), cwd: c.req.query("cwd") });
  if (!outcome.ok) return { ok: false, res: c.json({ error: outcome.error }, outcome.status) };
  const gate = reach(deps, outcome.resolved, c.req.param("taskId") ?? "", false);
  if (!gate.ok) return { ok: false, res: c.json({ error: gate.error }, gate.status) };
  return { ok: true, sessionId: gate.session.id };
}

/** `GET /dispatch/tasks/{taskId}/intent`: the task's live session's intent, as the Intent tab reads it. */
export const intentReadHandler = (deps: HomeDispatchDeps): Handler => async (c) => {
  const gate = await intentGate(deps, c);
  if (!gate.ok) return gate.res;
  const read = readSessionIntent(deps.registry, gate.sessionId, deps.workflowRouter);
  return read ? c.json(read) : c.json({ error: "no goal for this session" }, 404);
};

/** `POST /dispatch/tasks/{taskId}/intent`: edit or revert, logged with actor and surface `mctl`. */
export const intentEditHandler = (deps: HomeDispatchDeps): Handler => async (c) => {
  const gate = await intentGate(deps, c);
  if (!gate.ok) return gate.res;
  const parsed = await parseBody(c, IntentEditSchema);
  if (!parsed.ok) return parsed.res;
  const result = editIntent(deps.registry, gate.sessionId, parsed.data, { actor: "mctl", surface: "mctl" });
  return result.ok
    ? c.json({ goal: result.goal, change: result.change, notice: result.notice })
    : c.json({ error: result.error, ...(result.goal ? { goal: result.goal } : {}) }, result.status);
};

/**
 * `POST /dispatch/tasks/{taskId}/intent-stop-asking`: turn the task's stop-asking grant on or off
 * (phase 2), recorded in the task's live conversation with actor and surface `mctl`.
 */
export const intentStopAskingHandler = (deps: HomeDispatchDeps): Handler => async (c) => {
  const gate = await intentGate(deps, c);
  if (!gate.ok) return gate.res;
  const parsed = await parseBody(c, DispatchIntentStopAskingSchema);
  if (!parsed.ok) return parsed.res;
  const result = setIntentStopAsking(deps.registry, c.req.param("taskId") ?? "", gate.sessionId, parsed.data.enabled,
    { actor: "mctl", surface: "mctl" });
  return result.ok
    ? c.json({ stopAsking: result.stopAsking, change: result.change })
    : c.json({ error: result.error }, result.status);
};

/**
 * `POST /dispatch/tasks/{taskId}/adopt-intent`: **Apply to this run** for every run in progress of
 * the task's conversation that is behind (phase 3), recorded with actor and surface `mctl`. Body:
 * `{ expectedObjectiveVersion }`, which must still be the conversation's intent version.
 */
export const intentAdoptHandler = (deps: HomeDispatchDeps): Handler => async (c) => {
  const gate = await intentGate(deps, c);
  if (!gate.ok) return gate.res;
  const parsed = await parseBody(c, DispatchIntentAdoptSchema);
  if (!parsed.ok) return parsed.res;
  const session = deps.registry.getSession(gate.sessionId);
  if (session && deps.workflowRouter?.ownership(noteKeyFor(session))?.engine === "v2") {
    return c.json({ error: INTENT_ADOPT_ERRORS.v2 }, 409);
  }
  if (!deps.workflows) return c.json({ error: "Workflow manager unavailable" }, 503);
  const result = deps.workflows.adoptIntentForSession(gate.sessionId, parsed.data.expectedObjectiveVersion,
    { actor: "mctl", surface: "mctl" });
  return result.ok ? c.json({ adoptions: result.adoptions }) : c.json({ error: result.error }, result.status);
};
