import type { Handler, Hono } from "hono";
import {
  SESSION_END_ACTIONS,
  SessionEndRequestSchema,
  type SessionEndAction,
  type SessionEndPlan,
  type SessionEndResult,
} from "@shared/home-dispatch-end.ts";
import { sessionCallSign } from "@shared/display-name.ts";
import { muxHandle } from "@shared/pane.ts";
import {
  episodeDeliveryLabel,
  isResidentSession,
  retroBackstopReasons,
  sessionEndActions,
  sessionEndEligibility,
} from "@shared/session-end-actions.ts";
import { retroOutcome } from "@shared/session-end-copy.ts";
import { taskHasWorktrees } from "@shared/task-repos.ts";
import { managedEndDisposition, type Session, type Task } from "@shared/types.ts";
import { callApi, errorOf, scoutRefusal } from "../complete-and-close.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// `GET /dispatch/sessions/:id/end-plan` and `POST /dispatch/sessions/:id/end`: what `mctl kill`
// and `mctl complete` read and do. The plan gathers the facts the Kill and Complete dialogs state,
// with the dashboard's own eligibility rule. The action calls the routes the dialogs call, in
// process, in the order the dialogs call them, so the daemon keeps every rule and default.

type AppHandler = (deps: HomeDispatchDeps, app: Hono) => Handler;

/** The tasks a declared dependency holds behind `taskId` that no merge has closed, as the dialog counts them. */
function dependentsOf(tasks: readonly Task[], taskId: string | undefined): Array<{ id: string; title: string }> {
  if (!taskId) return [];
  return tasks
    .filter((t) => t.dependencies.some((d) => d.type === "task" && d.taskId === taskId && d.satisfiedAt === null))
    .map((t) => ({ id: t.id, title: t.title }));
}

function actionOf(raw: string | undefined): SessionEndAction | null {
  return (SESSION_END_ACTIONS as readonly string[]).includes(raw ?? "") ? (raw as SessionEndAction) : null;
}

/** The facts for one session and action, read from the daemon's state. */
export function buildEndPlan(
  deps: Pick<HomeDispatchDeps, "registry">,
  session: Session,
  action: SessionEndAction,
  preview: boolean = featureEnabled("managed-session-completion"),
): SessionEndPlan {
  const { registry } = deps;
  const eligibility = sessionEndEligibility(session, preview);
  const { task } = sessionEndActions(session, preview);
  const episode = session.managedEpisode && !session.managedEpisode.refusal ? session.managedEpisode : null;
  const tasks = registry.listTasks();
  const confirmedTaskId = episode?.taskId ?? task?.id ?? undefined;
  const detail = tasks.find((t) => t.id === (task?.id ?? episode?.taskId));
  const run = task ? registry.listResidentRuns().find((r) => r.taskId === task.id) : undefined;
  const builtin = run ? registry.getResidentProfile(run.profileId)?.builtin === true : false;
  const refusal = action === "kill" ? eligibility.killRefusal : eligibility.completeRefusal;
  return {
    action,
    sessionId: session.id,
    name: sessionCallSign({ task: session.task ?? null }) ?? session.name ?? session.id,
    eligible: action === "kill" ? eligibility.canKill : eligibility.canComplete,
    ...(refusal ? { refusal } : {}),
    ...(task ? { task: { id: task.id, title: task.title } } : {}),
    resident: isResidentSession(session),
    managedEpisode: episode !== null,
    dependents: dependentsOf(tasks, confirmedTaskId),
    killsTerminalHome: muxHandle(session) !== null,
    hasWorktrees: detail ? taskHasWorktrees(detail) : false,
    prState: session.prState ?? null,
    ...(episode
      ? { delivery: episodeDeliveryLabel(episode), disposition: managedEndDisposition(episode), checkouts: episode.checkouts }
      : {}),
    retroOffered: retroBackstopReasons(session, { builtin }) !== null,
    completeOffered: eligibility.canComplete,
    scout: task?.kind === "scout",
  };
}

/** `GET /dispatch/sessions/:id/end-plan?action=kill|complete`. */
export const endPlanHandler: AppHandler = (deps) => async (c) => {
  const action = actionOf(c.req.query("action"));
  if (!action) return c.json({ error: "action must be one of " + SESSION_END_ACTIONS.join(", ") }, 400);
  const session = deps.registry.getSession(c.req.param("id") ?? "");
  if (!session) return c.json({ error: "no such session" }, 404);
  return c.json(buildEndPlan(deps, session, action));
};

/** `POST /dispatch/sessions/:id/end`. The body carries the Complete dialog's choices; each defaults as the dialog does. */
export const endHandler: AppHandler = (deps, app) => async (c) => {
  const parsed = await parseBody(c, SessionEndRequestSchema);
  if (!parsed.ok) return parsed.res;
  const request = parsed.data;
  const session = deps.registry.getSession(c.req.param("id") ?? "");
  if (!session) return c.json({ error: "no such session" }, 404);
  const plan = buildEndPlan(deps, session, request.action);
  const base = { action: request.action, sessionId: session.id, name: plan.name } as const;
  const refuse = (status: 404 | 409 | 500, error: string, extra: Partial<SessionEndResult> = {}) =>
    c.json({ ok: false, ...base, error, ...extra } satisfies SessionEndResult, status);
  if (!plan.eligible) return refuse(409, plan.name + " " + (plan.refusal ?? "cannot be ended"));
  const id = encodeURIComponent(session.id);
  const taskField = plan.task ? { task: plan.task } : {};

  if (request.action === "kill") {
    const reply = await callApi(c, app, "/api/sessions/" + id + "/kill", {});
    if (reply.status !== 200) return refuse(500, errorOf(reply, "kill failed"));
    const message = plan.task
      ? "Killed " + plan.name + ". " + plan.task.title + " will settle as failed."
      : "Killed " + plan.name + ".";
    return c.json({ ok: true, ...base, outcome: "killed", ...taskField, message } satisfies SessionEndResult);
  }

  if (request.retro) {
    if (!plan.retroOffered) return refuse(409, plan.name + " is not offered a retro");
    const reply = await callApi(c, app, "/api/sessions/" + id + "/retro", undefined);
    if (reply.status !== 200) return refuse(reply.status === 404 ? 404 : 409, errorOf(reply, "could not start a retro for this session"));
    const message = retroOutcome(reply.body as unknown as Parameters<typeof retroOutcome>[0]);
    return c.json({ ok: true, ...base, outcome: "retro", ...taskField, message } satisfies SessionEndResult);
  }

  const episode = session.managedEpisode && !session.managedEpisode.refusal ? session.managedEpisode : null;
  if (episode) {
    // A managed session ends through its episode, which records no outcome and releases no
    // dependents. Refuse a choice it cannot honor rather than end the session without it.
    const unsupported = [
      ...(request.outcome !== undefined ? ["--outcome"] : []),
      ...(request.satisfyDependents ? ["--unblock-dependents"] : []),
      ...(request.confirmIncompleteScout ? ["--close-without-report"] : []),
    ];
    if (unsupported.length > 0) {
      return refuse(409, plan.name + " is a managed session, which ends through its episode and takes none of " + unsupported.join(", ") + ". Run it without them");
    }
    const disposition = managedEndDisposition(episode);
    // The person confirmed a particular end. If delivery has moved since, they have not seen this one.
    if (request.expectedDisposition !== undefined && request.expectedDisposition !== disposition) {
      return refuse(409, plan.name + " would now end as " + disposition + ", not " + request.expectedDisposition, { code: "disposition-changed", disposition });
    }
    const reply = await callApi(c, app, "/api/managed-episodes/" + encodeURIComponent(episode.id) + "/end", {
      expectedSessionId: episode.sessionId,
      expectedTaskId: episode.taskId,
      expectedDisposition: disposition,
    });
    if (reply.status !== 200) return refuse(reply.status === 404 ? 404 : 409, errorOf(reply, "Could not end this episode"));
    const message = "Ended managed session " + plan.name + " (" + disposition + ").";
    return c.json({ ok: true, ...base, outcome: "ended", ...taskField, message } satisfies SessionEndResult);
  }

  if (!plan.task) return refuse(409, plan.name + " " + (plan.refusal ?? "has no task to complete"));
  // One daemon operation owns the sequence, the outcome default and the second-stop rule; the
  // dashboard's Complete dialog calls it too.
  const completed = await callApi(c, app, "/api/sessions/" + id + "/complete-and-close", {
    ...(request.outcome !== undefined ? { outcome: request.outcome } : {}),
    ...(request.satisfyDependents ? { satisfyDependents: true } : {}),
    ...(request.confirmIncompleteScout ? { confirmIncompleteScout: true } : {}),
  });
  if (completed.status !== 200) {
    return refuse(completed.status === 404 ? 404 : completed.status === 500 ? 500 : 409, errorOf(completed, "could not complete the task"), scoutRefusal(completed));
  }
  const n = plan.dependents.length;
  const unblocked = request.satisfyDependents && n > 0 ? " " + n + " dependent " + (n === 1 ? "task" : "tasks") + " unblocked." : "";
  const message = "Completed " + plan.task.title + " and closed " + plan.name + "." + unblocked;
  return c.json({ ok: true, ...base, outcome: "completed", task: plan.task, message } satisfies SessionEndResult);
};
