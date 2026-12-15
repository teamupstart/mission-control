import type { Context, Handler, Hono } from "hono";
import type { HomeDispatchLaunchContext, HomeDispatchLaunchContextSection } from "@shared/home-dispatch.ts";
import { HomeDispatchTranscriptQuerySchema } from "@shared/home-dispatch.ts";
import { announcedSkills, currentShaping, shapingCountsLabel, shapingDegradedReason, splitShapedTurn, withCurrentShaping, type TaskShaping } from "@shared/shaping.ts";
import type { RepoTaskSkillRecord, RepoTaskSkillSkipped, StandingInstructionsDelivery } from "@shared/standing-instructions.ts";
import type { Session, Task, TaskKind, TranscriptMessage } from "@shared/types.ts";
import { parseRequestLine } from "@shared/voice-direct-answers.ts";
import { getTaskShapingText } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { repoTaskSkillHeading, repoTaskSkillLead, repoTaskSkillPath } from "../instructions/repo-task-skill.ts";
import { launchPresentationFor, resolveLaunchMarker } from "../launch-presentation.ts";
import { taskHasRepository } from "@shared/task.ts";
import { utf8Bytes } from "../util/utf8.ts";
import { resolveCaller } from "./caller.ts";
import { reach } from "./chat.ts";
import { repoNameOf } from "./inbox.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// "Added by Mission Control" (headless mode): what a dispatched task was given at launch, for the
// home session's followed conversation. Four channels, read back from where each one is kept:
//
// - standing instructions from the session's immutable launch snapshot, because on most harnesses
//   they ride the system prompt and are in no transcript at all;
// - the repository task skill, the task context and Mission Control's own contract cut out of the
//   native launch turn, which is the only place their delivered bytes exist.
//
// Nothing here is stored. The composed prompt lives in the agent's transcript and nowhere else (see
// `LaunchTurnMarker`), so the card is derived from it at read time. Every cut is exact; a cut that
// does not match leaves that text where it was, so it is shown under "Mission Control" and the
// section says why. Text is never guessed at or dropped.

/** Where the operator's request sat in turn one, in the contract's text. It is drawn above the card. */
export const REQUEST_PLACEHOLDER = "[your request, shown above]";

/** What the anatomy needs, every part already read. Pure input, so a test builds it by hand. */
export interface LaunchContextInput {
  sessionId: string;
  kind: TaskKind;
  hasRepository: boolean;
  /** The native launch turn as the transcript holds it, or null when it could not be read. */
  turn: string | null;
  /** The operator's request as captured at dispatch (the launch marker's `displayText`). */
  request: string | null;
  standing: StandingInstructionsDelivery | null;
  skills: RepoTaskSkillRecord | null;
  shaping: { enabled: boolean; summary: TaskShaping | null; delivered: string | null };
}

/** Turn one taken apart: the parts found by exact match, and what is left, which is Mission Control's. */
interface TurnParts {
  skill: string | null;
  context: string | null;
  rest: string;
}

/**
 * `text` with `part` cut out at its last occurrence, in the forms the harness parsers store it:
 * exact, trimmed, then with runs of three or more newlines cut to two (Claude's parser does that to
 * every user turn). Null when no form occurs.
 */
function cutLast(text: string, part: string, replacement = ""): string | null {
  const forms = new Set([part, part.trim(), part.replace(/\n{3,}/g, "\n\n").trim()]);
  for (const form of forms) {
    if (!form) continue;
    const at = text.lastIndexOf(form);
    if (at !== -1) return text.slice(0, at) + replacement + text.slice(at + form.length);
  }
  return null;
}

/**
 * `text` with the operator's request replaced, found by where the composer puts it: as its own
 * block, starting a line and ending one, not as words inside a heading. Dispatch composes the
 * request between the repository manifest and the kind's contract, so a request such as "Fix a
 * bug" also occurs inside "## Task kind contract: Fix a bug", and the last occurrence of the
 * bytes is the contract's. Only when no occurrence stands as a block does it fall back to the
 * first one: the request comes before the contract and the skill, so a later occurrence (a request
 * of "the work" inside "report that the work is complete") belongs to Mission Control's text.
 */
function cutRequest(text: string, request: string, replacement: string): string | null {
  const forms = new Set([request, request.trim(), request.replace(/\n{3,}/g, "\n\n").trim()]);
  for (const form of forms) {
    if (!form) continue;
    for (let at = text.lastIndexOf(form); at !== -1; at = at === 0 ? -1 : text.lastIndexOf(form, at - 1)) {
      const end = at + form.length;
      const startsLine = at === 0 || text[at - 1] === "\n";
      const endsLine = end === text.length || text[end] === "\n";
      if (startsLine && endsLine) return text.slice(0, at) + replacement + text.slice(end);
    }
  }
  for (const form of forms) {
    const at = form ? text.indexOf(form) : -1;
    if (at !== -1) return text.slice(0, at) + replacement + text.slice(at + form.length);
  }
  return null;
}

function cutTurn(input: LaunchContextInput, turn: string): TurnParts {
  // A spoken request's line is the very last thing in the turn: it is neither a skill nor a contract.
  let rest = parseRequestLine(turn)?.words ?? turn;
  let skill: string | null = null;
  if ((input.skills?.included.length ?? 0) > 0) {
    // The skill section is appended last, after a fixed lead line (`appendRepoTaskSkills`).
    const lead = `\n\n${repoTaskSkillLead(input.kind)}`;
    const at = rest.lastIndexOf(lead);
    if (at !== -1) {
      const body = rest.slice(at + lead.length).trim();
      // One repository's heading names the file, which the row already shows; several stay headed.
      const heading = repoTaskSkillHeading(input.kind);
      skill = body.startsWith(heading) ? body.slice(heading.length).trim() : body;
      rest = rest.slice(0, at);
    }
  }
  let context: string | null = null;
  const delivered = input.shaping.delivered;
  if (delivered) {
    const split = splitShapedTurn(rest, delivered);
    if (split) {
      context = split.section;
      rest = split.before + split.after;
    }
  }
  // A harness without an out-of-band channel carries the standing block in turn one; it has its
  // own section, so it is not repeated under Mission Control.
  if (input.standing?.mechanism === "prompt-prefix" && input.standing.text) rest = cutLast(rest, input.standing.text) ?? rest;
  if (input.request) rest = cutRequest(rest, input.request, REQUEST_PLACEHOLDER) ?? rest;
  return { skill, context, rest: rest.trim() };
}

/** Where a standing block went, in the words of the dashboard's chip. */
function standingChannel(mechanism: StandingInstructionsDelivery["mechanism"]): string {
  switch (mechanism) {
    case "prompt-prefix":
      return "turn one";
    case "codex-developer-instructions":
      return "developer instructions";
    case "none":
      return "nothing";
    default:
      return "system prompt";
  }
}

function standingSection(input: LaunchContextInput): HomeDispatchLaunchContextSection {
  const base = { id: "standing", label: "Standing instructions", token: "standing instructions", format: "text" as const };
  const standing = input.standing;
  if (!standing?.text) return { ...base, state: "absent", detail: "none · no rule applies to this task", bytes: null, text: null, note: null };
  const channel = standingChannel(standing.mechanism);
  const origins = [...new Set(standing.sources.map((source) => (source.matchedKey === null ? "machine-wide default" : `rule for ${repoNameOf(source.repoPath) ?? source.repoPath}`)))];
  return {
    ...base,
    state: "sent",
    detail: [channel, ...origins].join(" · "),
    bytes: utf8Bytes(standing.text),
    text: standing.text,
    note: standing.mechanism === "prompt-prefix" ? null : `Carried as the ${channel}, so it never appears in the conversation.`,
  };
}

/** Why a task skill file was skipped, as a person would say it. A newer reason is shown as written. */
function skipWords(skipped: RepoTaskSkillSkipped): string {
  switch (skipped.reason) {
    case "outside-worktree":
      return "the file resolves outside the worktree";
    case "not-a-regular-file":
      return "not a regular file";
    case "too-large":
      return "the file is too large";
    case "unreadable":
      return "the file could not be read";
    case "empty":
      return "the file is empty";
    default:
      return skipped.reason;
  }
}

function skillSection(input: LaunchContextInput, cut: string | null, turnRead: boolean): HomeDispatchLaunchContextSection {
  const base = { id: "skill", label: "Task skill", token: `${input.kind} skill`, format: "markdown" as const };
  const path = repoTaskSkillPath(input.kind);
  const included = input.skills?.included ?? [];
  const skipped = input.skills?.skipped ?? [];
  if (included.length > 0) {
    const where = included.length === 1 ? included[0]!.path : `${included.length} repositories`;
    const truncated = included.some((entry) => entry.truncated);
    return {
      ...base,
      state: "sent",
      detail: truncated ? `${where} · truncated` : where,
      bytes: included.reduce((sum, entry) => sum + entry.bytes, 0),
      text: cut,
      note: cut !== null
        ? "Appended to turn one, after a line saying it cannot relax the text above."
        : turnRead ? "Could not be separated from turn one; it is under Mission Control." : "Turn one could not be read.",
    };
  }
  if (skipped.length > 0) {
    const more = skipped.length > 1 ? ` (+${skipped.length - 1} more)` : "";
    return { ...base, token: "skill skipped", state: "skipped", detail: `skipped · ${skipWords(skipped[0]!)}${more}`, bytes: null, text: null, note: skipped[0]!.path };
  }
  const detail = input.hasRepository ? `none · add ${path}` : "none · the task has no repository";
  return { ...base, state: "absent", detail, bytes: null, text: null, note: null };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function contextSection(input: LaunchContextInput, cut: string | null): HomeDispatchLaunchContextSection {
  const base = { id: "context", label: "Task context", format: "markdown" as const };
  const { enabled, summary, delivered } = input.shaping;
  if (!enabled) return { ...base, token: "task context", state: "absent", detail: "none · task shaping is off", bytes: null, text: null, note: null };
  if (!summary) return { ...base, token: "task context", state: "absent", detail: "none · no shaper applied", bytes: null, text: null, note: null };
  const skills = announcedSkills(summary).map((skill) => skill.name);
  const token = summary.entries > 0 ? plural(summary.entries, "context entry", "context entries") : plural(skills.length, "routed skill", "routed skills");
  // The card shows the section as it was stored, as the dashboard's card does; the cut only says it was found.
  const text = delivered ?? cut;
  const note = text === null ? "The delivered text could not be loaded." : summary.truncated ? "Cut to fit the shaping budget." : null;
  if (summary.state === "degraded") {
    return { ...base, token: "context degraded", state: "degraded", detail: `degraded · ${shapingDegradedReason(summary)}`, bytes: summary.bytes, text, note };
  }
  const named = skills.length > 0 ? ` (${skills.join(", ")})` : "";
  return { ...base, token, state: "sent", detail: `${shapingCountsLabel(summary)}${named}`, bytes: summary.bytes, text, note };
}

function contractSection(input: LaunchContextInput, rest: string | null): HomeDispatchLaunchContextSection {
  const detail = input.hasRepository ? `manifest · ${input.kind} contract` : `${input.kind} contract`;
  const base = { id: "contract", label: "Mission Control", token: "contract", state: "sent" as const, detail, format: "text" as const };
  if (rest === null) return { ...base, bytes: null, text: null, note: "Turn one could not be read." };
  return { ...base, bytes: utf8Bytes(rest), text: rest, note: null };
}

/**
 * The card's sections, in its order: standing instructions first, because they reach the worker
 * first (most harnesses carry them in the system prompt), then turn one's parts as it was composed.
 */
export function composeLaunchContext(input: LaunchContextInput): HomeDispatchLaunchContext {
  const parts = input.turn === null ? null : cutTurn(input, input.turn);
  const sections = [
    standingSection(input),
    skillSection(input, parts?.skill ?? null, parts !== null),
    contextSection(input, parts?.context ?? null),
    contractSection(input, parts?.rest ?? null),
  ];
  const bytes = sections.reduce((sum, section) => sum + (section.bytes ?? 0), 0);
  return { sessionId: input.sessionId, bytes, sections };
}

/** The native launch turn among `messages`, by the same marker the transcript projection uses. */
function launchTurnText(deps: HomeDispatchDeps, sessionId: string, messages: readonly TranscriptMessage[]): { turn: string | null; request: string | null } {
  const marker = resolveLaunchMarker(deps.registry, sessionId);
  if (!marker) return { turn: null, request: null };
  const turn = messages.find((message) => launchPresentationFor(message, marker) !== null);
  return { turn: turn?.text ?? null, request: marker.displayText };
}

/** Calls an existing `/api/*` route in process, as `chat.ts` does. */
async function inProcess(app: Hono, c: Context, path: string): Promise<Response> {
  return app.request(path, { method: "GET", headers: { host: c.req.header("host") ?? "127.0.0.1" } });
}

export function shapingOf(task: Task): LaunchContextInput["shaping"] {
  // The record of what this launch delivered, whatever the flag says now: turning Task shaping off
  // hides the record from ordinary reads, but the text is still in turn one and still was sent.
  const summary = currentShaping(withCurrentShaping(task));
  if (!summary) return { enabled: featureEnabled("task-shaping"), summary: null, delivered: null };
  return { enabled: true, summary, delivered: getTaskShapingText(task.id)?.text ?? null };
}

/** The sections for one reached task and its live session: shared by the task-id route and the worker-id route. */
async function launchContextFor(app: Hono, c: Context, deps: HomeDispatchDeps, task: Task, session: Session): Promise<HomeDispatchLaunchContext> {
  // The head of the conversation holds the launch turn; one tail turn keeps the read small.
  const reply = await inProcess(app, c, `/api/sessions/${encodeURIComponent(session.id)}/transcript?turns=1`);
  const messages = reply.ok ? (((await reply.json()) as { messages?: TranscriptMessage[] }).messages ?? []) : [];
  const { turn, request } = launchTurnText(deps, session.id, messages);
  const snapshot = deps.registry.standingInstructionsFor(session.id);
  return composeLaunchContext({
    sessionId: session.id,
    kind: task.kind,
    hasRepository: taskHasRepository(task),
    turn,
    request,
    standing: snapshot ? { text: snapshot.text, mechanism: snapshot.mechanism, sources: snapshot.sources } : null,
    skills: snapshot?.repoTaskSkills ?? null,
    shaping: shapingOf(task),
  });
}

/**
 * `GET /dispatch/tasks/{taskId}/launch-context?session=` (headless mode): the card under a followed
 * task's first turn. Read once per follow, not on the chat poll: everything in it is fixed at launch.
 * Reached under the same read rule as the transcript.
 */
export const launchContextHandler = (deps: HomeDispatchDeps, app: Hono): Handler => async (c) => {
  const query = HomeDispatchTranscriptQuerySchema.safeParse(c.req.query());
  if (!query.success) return c.json({ error: "invalid query" }, 400);
  const outcome = await resolveCaller(deps, c, { sessionId: query.data.session, repo: query.data.repo });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  const taskId = c.req.param("taskId") ?? "";
  const gate = reach(deps, outcome.resolved, taskId, false);
  if (!gate.ok) return c.json({ error: gate.error }, gate.status);
  return c.json(await launchContextFor(app, c, deps, gate.task, gate.session));
};

/** Why `GET /dispatch/workers/{id}/launch-context` refused. Every refusal below is emitted from this table. */
export const WORKER_LAUNCH_CONTEXT_CODES = {
  /** The caller is not a registered home session (unregistered, a worker, or another repository). */
  callerRefused: "caller_refused",
  unknownSession: "unknown_session",
  notDispatchedByCaller: "not_dispatched_by_caller",
  sessionNotLive: "session_not_live",
} as const;
type WorkerLaunchContextCode = (typeof WORKER_LAUNCH_CONTEXT_CODES)[keyof typeof WORKER_LAUNCH_CONTEXT_CODES];

const refuse = (c: Context, status: 400 | 403 | 404 | 409, error: string, code: WorkerLaunchContextCode) => c.json({ error, code }, status);

/**
 * `GET /dispatch/workers/{workerSessionId}/launch-context?session=` (headless mode): the same
 * sections for a worker named by its session id, which is what a dispatcher holds (a task id is
 * only its dispatch receipt). The id is resolved to the task bound to it, then reached under the
 * ordinary read rule, so a home session reads the workers it dispatched or that its repository
 * owns, and nothing else. The caller is always a registered home session: `session` is required
 * and the command line's `repo`-scoped access is not offered here. Every refusal after the query
 * parses carries a stable `code` beside its `error` words.
 */
export const workerLaunchContextHandler = (deps: HomeDispatchDeps, app: Hono): Handler => async (c) => {
  const query = HomeDispatchTranscriptQuerySchema.safeParse(c.req.query());
  if (!query.success || !query.data.session) return c.json({ error: "invalid query: session is required" }, 400);
  const outcome = await resolveCaller(deps, c, { sessionId: query.data.session, repo: query.data.repo });
  if (!outcome.ok) return refuse(c, outcome.status, outcome.error, WORKER_LAUNCH_CONTEXT_CODES.callerRefused);
  const workerId = c.req.param("workerSessionId") ?? "";
  // A task keeps its session id after the session ends, so a finished worker is still found.
  const task = deps.registry.listTasks().find((t) => t.sessionId === workerId);
  if (!task) return refuse(c, 404, `no worker session ${workerId}`, WORKER_LAUNCH_CONTEXT_CODES.unknownSession);
  const gate = reach(deps, outcome.resolved, task.id, false, { narrow: true });
  if (!gate.ok) {
    const code = gate.status === 403 ? WORKER_LAUNCH_CONTEXT_CODES.notDispatchedByCaller : WORKER_LAUNCH_CONTEXT_CODES.sessionNotLive;
    return refuse(c, gate.status, gate.error, code);
  }
  return c.json(await launchContextFor(app, c, deps, gate.task, gate.session));
};
