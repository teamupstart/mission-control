import { INBOX_DIRECT_ANSWERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { plainPluginText } from "@shared/plugin-api/v1/manifest.ts";
import {
  PLUGIN_OPERATIONS, type PluginAnswerPart, type PluginOperationInput, type PluginOperationName, type PluginOperationResult,
} from "@shared/plugin-api/v1/operations.ts";
import { restoreRequestInputText } from "@shared/request-input.ts";
import { isOutstandingReview } from "@shared/async-input.ts";
import type { PlanDecision, PlanDecisionAnswer, ReviewItem } from "@shared/types.ts";
import { pluginIssueRequest } from "@shared/ui-plugins.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { withAnswerText } from "../review-answer-text.ts";
import type { PluginOutcome } from "./activity.ts";

/**
 * Each change a plugin can make, as the request the dashboard's own button sends. A refusal is the
 * handler's, word for word. Only an answer is checked here first, because its handler trusts the
 * dashboard's form to have asked every part of the question.
 */

/** What an operation reads, and how it reaches a handler. */
export interface PluginOperationContext {
  /** The plugin's id for this change. Handlers that take one of their own get the same. */
  requestId: string;
  review(id: string): ReviewItem | undefined;
  /** The names shown in Recent activity. Null when there is nothing with that id. */
  names: {
    session(id: string): string | null;
    task(id: string): string | null;
    resident(id: string): string | null;
    run(id: string): string | null;
  };
  send(method: "POST" | "PUT", path: string, body: unknown): Promise<Response>;
}

/** An answer that does not fit its question. */
class Misfit extends Error {}
export const QUESTION_SETTLED = "This question has already been answered.";

type Body = Record<string, unknown>;
interface Row<Name extends PluginOperationName> {
  request(input: PluginOperationInput<Name>, context: PluginOperationContext): Promise<Response>;
  /** What it is done to, as Recent activity names it. */
  target(input: PluginOperationInput<Name>, context: PluginOperationContext): string | null;
  result(body: Body, input: PluginOperationInput<Name>): PluginOperationResult<Name>;
}

/**
 * An id as one part of a handler's address. `.` and `..` need no encoding and would step to another
 * handler when the request is made, so they are refused. Nothing in Mission Control has such an id.
 */
function segment(id: string): string {
  if (id === "." || id === "..") throw new Misfit("Nothing in Mission Control has this id.");
  return encodeURIComponent(id);
}
const session = (id: string, action: string): string => `/api/sessions/${segment(id)}/${action}`;
const task = (id: string, action: string): string => `/api/tasks/${segment(id)}/${action}`;
const done = () => ({});
const sessionName = ({ sessionId }: { sessionId: string }, { names }: PluginOperationContext) => names.session(sessionId);
const taskName = ({ taskId }: { taskId: string }, { names }: PluginOperationContext) => names.task(taskId);
const question = ({ questionId }: { questionId: string }, { review }: PluginOperationContext) => {
  const asked = review(questionId);
  return asked ? asked.question ?? asked.title : null;
};
const sameTask = (_body: Body, { taskId }: { taskId: string }) => ({ taskId });

/** One answer for every part, in the form the dashboard's own sends. */
function selections(decisions: readonly PlanDecision[], parts: readonly PluginAnswerPart[]): PlanDecisionAnswer[] {
  const given = new Map(parts.map((part) => [part.id, part]));
  if (given.size !== parts.length || parts.some((part) => !decisions.some((decision) => decision.id === part.id))) {
    throw new Misfit("This answer names a part the question does not have.");
  }
  return decisions.map((decision) => {
    const { choices = [], other = "" } = given.get(decision.id) ?? {};
    const words = other.trim();
    if (choices.length === 0 && !words) throw new Misfit(`Answer every part of the question: ${decision.question}`);
    if (choices.some((choice) => !decision.options.some((option) => option.id === choice))) {
      throw new Misfit(`This answer names a choice the question does not have: ${decision.question}`);
    }
    if (!decision.multiSelect && new Set(choices).size > 1) throw new Misfit(`Only one choice can be picked: ${decision.question}`);
    if (words && !decision.allowOther) throw new Misfit(`This question takes only its own choices: ${decision.question}`);
    return { decisionId: decision.id, selected: [...new Set(choices)], other: words || null };
  });
}

function resolution(input: PluginOperationInput<"answer-question">, review: ReviewItem | undefined): Body {
  // Nothing with that id. Its handler says so.
  if (!review) return { action: "answer" };
  const approval = review.kind === "plan" || review.kind === "diff";
  if (approval !== "approved" in input) {
    throw new Misfit(approval ? "Answer this question with approved: true or false." : "This question is not an approval. Answer its parts, or send text.");
  }
  if ("approved" in input) return { action: input.approved ? "approve" : "reject", response: input.text ?? null };
  const decisions = restoreRequestInputText(review.kind, review.decisions ?? null, featureEnabled(INBOX_DIRECT_ANSWERS_FLAG_ID)) ?? [];
  if ("text" in input) {
    if (decisions.length > 0) throw new Misfit("Answer this question's parts.");
    return { action: "answer", response: input.text };
  }
  if (decisions.length === 0) throw new Misfit("This question has no parts. Answer it with text.");
  return withAnswerText(review, { action: "answer", response: null, selections: selections(decisions, input.parts) });
}
/** Said before the answer is checked against its question. The handler asks again as it stores it. */
async function resolve({ send, review }: PluginOperationContext, id: string, body: (review: ReviewItem | undefined) => Body): Promise<Response> {
  const asked = review(id);
  if (asked && !isOutstandingReview(asked)) return Response.json({ error: QUESTION_SETTLED }, { status: 409 });
  return send("POST", `/api/reviews/${segment(id)}/resolve`, { ...body(asked), by: "human" });
}

const OPERATIONS: { [Name in PluginOperationName]: Row<Name> } = {
  "send-message": {
    request: ({ sessionId, text }, { send }) => send("POST", session(sessionId, "send"), { text, submit: true }),
    target: sessionName, result: done,
  },
  "interrupt-session": { request: ({ sessionId }, { send }) => send("POST", session(sessionId, "interrupt"), {}), target: sessionName, result: done },
  "stop-session": { request: ({ sessionId }, { send }) => send("POST", session(sessionId, "kill"), {}), target: sessionName, result: done },
  "rename-session": {
    request: ({ sessionId, name }, { send }) => send("POST", session(sessionId, "rename"), { name }),
    target: sessionName, result: done,
  },
  "create-task": {
    request: ({ project, instructions, title, labels, agent, start }, { send }) =>
      send("POST", "/api/tasks", { repoRoot: project, intent: instructions, title, labels, agent, backlog: start !== true }),
    target: ({ title, instructions }) => title ?? instructions.trim().split("\n", 1)[0]!,
    result: ({ id }) => ({ taskId: String(id) }),
  },
  "edit-task": {
    request: ({ taskId, instructions, title, labels }, { send }) => send("POST", task(taskId, "update"), { intent: instructions, title, labels }),
    target: taskName, result: sameTask,
  },
  "start-task": { request: ({ taskId }, { send }) => send("POST", task(taskId, "dispatch"), {}), target: taskName, result: sameTask },
  "reorder-task": {
    request: (input, { send }) => send("POST", task(input.taskId, "reorder"),
      "to" in input ? { position: input.to }
      : "before" in input ? { position: "before", anchorTaskId: input.before }
      : { position: "after", anchorTaskId: input.after }),
    target: taskName, result: done,
  },
  "answer-question": {
    request: (input, context) => resolve(context, input.questionId, (review) => resolution(input, review)),
    target: question, result: done,
  },
  "dismiss-question": { request: ({ questionId }, context) => resolve(context, questionId, () => ({ action: "dismiss" })), target: question, result: done },

  // The request id is the one the click was armed for, so a handler spends that click and no other.
  "set-session-control": {
    request: ({ sessionId, enabled }, { send, requestId }) => send("PUT", session(sessionId, "session-control"), { enabled, requestId }),
    target: sessionName, result: done,
  },
  "set-session-settings": {
    request: ({ enabled }, { send, requestId }) => send("PUT", "/api/session-settings-access", { enabled, requestId }),
    target: () => null, result: done,
  },
  "launch-resident": {
    request: ({ resident, project, instructions }, { send, requestId }) =>
      send("POST", `/api/residents/profiles/${segment(resident)}/launch`, {
        repoRoot: project ?? null, instructions, requestId, answerWhen: "accepted",
      }),
    target: ({ resident }, { names }) => names.resident(resident), result: done,
  },
  "record-decision": {
    request: ({ runId, decision }, { send, requestId }) =>
      send("POST", `/api/workflow-runs/${segment(runId)}/record-decision`, { requestId, decision }),
    target: ({ runId }, { names }) => names.run(runId), result: done,
  },
  "report-issue": {
    // The dashboard's Report button makes the same two calls: one spends the click, one publishes.
    request: async (input, { send, requestId }) => {
      const issue = pluginIssueRequest(input, requestId);
      const confirmed = await send("POST", "/api/product-issues/confirm", issue);
      if (!confirmed.ok) return confirmed;
      const { token } = await confirmed.json() as { token: string };
      return send("POST", "/api/product-issues", { ...issue, confirmationToken: token });
    },
    target: ({ title }) => title, result: ({ issueUrl }) => ({ url: String(issueUrl) }),
  },
};

const words = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const refusal = (status: number, body: Body): PluginOutcome => ({
  // A handler that refuses with a 200 still refused.
  status: status < 400 ? 409 : status,
  reply: {
    ok: false,
    code: status === 504 || body.outcomeUnknown === true ? "unknown" : "refused",
    error: words(body.error) ?? words(body.message) ?? "Mission Control refused this.",
  },
});

/** What Recent activity calls the thing a change is done to. */
export function operationTarget<Name extends PluginOperationName>(name: Name, input: PluginOperationInput<Name>, context: PluginOperationContext): string | null {
  const target = OPERATIONS[name].target(input, context);
  return target === null ? null : plainPluginText(target, 120) || null;
}

/** Make one change whose input has been checked. */
export async function runOperation<Name extends PluginOperationName>(
  name: Name, input: PluginOperationInput<Name>, context: PluginOperationContext,
): Promise<PluginOutcome> {
  let response: Response;
  try {
    response = await OPERATIONS[name].request(input, context);
  } catch (error) {
    if (error instanceof Misfit) return { status: 400, reply: { ok: false, code: "input", error: error.message } };
    throw error;
  }
  const body = await response.json().catch(() => ({})) as Body;
  // A handler that refuses says why, with whatever status. One without words threw, perhaps half way.
  if (response.status >= 500 && !words(body.error) && !words(body.message)) throw new Error(`its handler failed with HTTP ${response.status}`);
  if (!response.ok || body.ok === false || body.state === "failed") return refusal(response.status, body);
  return { status: 200, reply: { ok: true, result: PLUGIN_OPERATIONS[name].result.parse(OPERATIONS[name].result(body, input)) } };
}
