import type { Context, Handler, Hono } from "hono";
import {
  HomeDispatchTaskLaunchContextQuerySchema,
  LAUNCH_CONTEXT_PARTS,
  parseLaunchContextParts,
  HomeDispatchTranscriptQuerySchema,
  TASK_LAUNCH_CONTEXT_CODES,
  type HomeDispatchLaunchContext,
  type HomeDispatchLaunchContextSection,
  type HomeDispatchLaunchContextCandidates,
  type HomeDispatchLaunchContextTask,
  type HomeDispatchTaskLaunchContext,
  type TaskLaunchContextCode,
} from "@shared/home-dispatch.ts";
import { announcedSkills, currentShaping, shapingCountsLabel, shapingDegradedReason, splitShapedTurn, withCurrentShaping, type TaskShaping } from "@shared/shaping.ts";
import type { RepoTaskSkillRecord, RepoTaskSkillSkipped, StandingInstructionsDelivery } from "@shared/standing-instructions.ts";
import type { Session, Task, TaskKind, TranscriptMessage } from "@shared/types.ts";
import { parseRequestLine } from "@shared/voice-direct-answers.ts";
import { getSessionLaunchTurn, getStandingInstructions, getTaskShapingText, historicalTaskWorkEpisodeBindingsForTask, lastAgentBinding, taskWorkEpisodeForTask } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { repoTaskSkillHeading, repoTaskSkillLead, repoTaskSkillPath } from "../instructions/repo-task-skill.ts";
import { launchPresentationFor, resolveLaunchMarker } from "../launch-presentation.ts";
import { taskHasRepository } from "@shared/task.ts";
import { utf8Bytes } from "../util/utf8.ts";
import { missionMcpCredential } from "../copilot/caller.ts";
import { verifyScoutSubmissionCredential } from "../scouts/submission-auth.ts";
import { taskAfterWorkForReads } from "../shaping/reads.ts";
import { resolveCaller } from "./caller.ts";
import { composeParts, launchCandidates } from "./launch-context-parts.ts";
import { reach } from "./chat.ts";
import { repoNameOf } from "./inbox.ts";
import { workerRefusal } from "./sessions.ts";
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
 * The same sections for a task whose worker session the registry no longer holds (it ended, or its
 * card was removed). Read from the records the daemon keeps by the session's id: the launch
 * snapshot and launch marker (database) and the task's shaping record. Turn one lives only in the
 * agent's transcript, which is read through a live session, so what is cut from it is not kept
 * here. `kept` is false for a snapshot that is gone, so a section never says "none" for a record
 * that cannot be read.
 */
function launchContextWithoutSession(task: Task, ids: LaunchRecordIds): { launch: HomeDispatchLaunchContext; snapshotKept: boolean } {
  // The snapshot and marker are keyed by the conversation key (`agentSessionId ?? session id`), so
  // the first key that holds one is the one the launch used.
  const snapshotKey = ids.noteKeys.find((key) => getStandingInstructions(key) !== undefined);
  const snapshot = snapshotKey === undefined ? undefined : getStandingInstructions(snapshotKey);
  const markerKey = ids.noteKeys.find((key) => getSessionLaunchTurn(key) !== undefined);
  const marker = markerKey === undefined ? undefined : getSessionLaunchTurn(markerKey);
  const launch = composeLaunchContext({
    sessionId: ids.sessionId,
    kind: task.kind,
    hasRepository: taskHasRepository(task),
    turn: null,
    request: marker?.displayText ?? null,
    standing: snapshot ? { text: snapshot.text, mechanism: snapshot.mechanism, sources: snapshot.sources } : null,
    skills: snapshot?.repoTaskSkills ?? null,
    shaping: shapingOf(task),
  });
  return { launch, snapshotKept: snapshot !== undefined };
}

/**
 * Every id a task's launch record may be kept under. `tasks.session_id` moves to the next task a
 * session takes (`upsertTask` clears it), so the work-episode bindings, current and historical, are
 * read too; each names the Mission session id and the agent session id the snapshot is keyed by.
 * Empty when nothing shows the task ever launched.
 */
interface LaunchRecordIds {
  /** The Mission session id the answer names, preferring the task's own pointer. */
  sessionId: string;
  /** Mission session ids to look for a live session under. */
  sessionIds: string[];
  /** Keys to look for the stored snapshot and launch marker under, most likely first. */
  noteKeys: string[];
  /**
   * The agent conversations the task's work-episode bindings name. Empty when the task has no
   * binding, in which case its session pointer is the only record of which conversation it was.
   */
  agentSessionIds: string[];
}

export function launchRecordIds(task: Task): LaunchRecordIds | null {
  const sessionIds: string[] = [];
  const noteKeys: string[] = [];
  const agentSessionIds: string[] = [];
  const add = (list: string[], id: string | null | undefined) => {
    if (id && !list.includes(id)) list.push(id);
  };
  // The conversations the task itself recorded come first and alone: a Mission session id outlives
  // a `/clear`, so its latest binding and its own id may key a newer conversation's records.
  const bindings = [taskWorkEpisodeForTask(task.id), ...historicalTaskWorkEpisodeBindingsForTask(task.id)].filter((b) => b !== null);
  add(sessionIds, task.sessionId);
  for (const binding of bindings) {
    add(sessionIds, binding.sessionId);
    add(agentSessionIds, binding.agentSessionId);
    add(noteKeys, binding.agentSessionId);
  }
  // Only a task with no recorded conversation falls back to what its session pointer can tell.
  if (agentSessionIds.length === 0 && task.sessionId) {
    add(noteKeys, lastAgentBinding(task.sessionId));
    add(noteKeys, task.sessionId);
  }
  const sessionId = sessionIds[0];
  return sessionId === undefined ? null : { sessionId, sessionIds, noteKeys, agentSessionIds };
}

/**
 * Whether the live session is still working this task. A session that moved on to another task
 * would otherwise show that task's launch under this one's name; a session the registry binds to
 * no task falls back to this task's own pointer.
 */
export function liveSessionIsOnTask(deps: Pick<HomeDispatchDeps, "registry">, task: Task, live: Session): boolean {
  const current = deps.registry.taskForSession(live.id, live.cwd);
  return current ? current.id === task.id : live.id === task.sessionId;
}

/**
 * Whether a live session is the conversation this task launched in. A Mission session id outlives
 * a `/clear` or a new agent conversation, so the id alone can name a later conversation's launch
 * under an earlier task. With work-episode bindings the live conversation must be one of theirs;
 * without any, the task's own session pointer is all there is.
 */
export function liveSessionIsLaunch(task: Task, ids: LaunchRecordIds, live: Pick<Session, "id" | "agentSessionId">): boolean {
  if (ids.agentSessionIds.length > 0) return ids.agentSessionIds.includes(live.agentSessionId ?? live.id);
  return live.id === task.sessionId;
}

/** A section whose record is not kept, in the daemon's words. `degraded` is the existing state for "could not be read". */
function notKept(section: HomeDispatchLaunchContextSection, why: string): HomeDispatchLaunchContextSection {
  return { ...section, token: "not kept", state: "degraded", detail: `not kept · ${why}`, text: null, note: null };
}

const DELIVERED_GONE = "the task's delivered shaping text could not be loaded";
const TURN_ONE_GONE = "it lives only in the worker's transcript, and the worker's session is no longer live";
const SNAPSHOT_GONE = "the session's launch snapshot is no longer stored";

/** Marks the sections a session-less read could not fill. Exported for the test. */
export function markNotKept(launch: HomeDispatchLaunchContext, snapshotKept: boolean): HomeDispatchLaunchContext {
  const sections = launch.sections.map((section) => {
    if (section.id === "standing" && !snapshotKept) return notKept(section, SNAPSHOT_GONE);
    if (section.id === "skill" && !snapshotKept) return notKept(section, SNAPSHOT_GONE);
    if ((section.id === "skill" || section.id === "contract") && section.state === "sent" && section.text === null) return notKept(section, TURN_ONE_GONE);
    if (section.id === "context" && section.state === "sent" && section.text === null) return notKept(section, DELIVERED_GONE);
    return section;
  });
  return { ...launch, sections };
}

/** The tasks a name may mean, as the read lists them. */
function taskSummary(task: Task): HomeDispatchLaunchContextTask {
  return { id: task.id, title: task.title, callSign: task.callSign ?? null, kind: task.kind, status: task.status, repoName: repoNameOf(task.repoRoot ?? null) };
}

export type LaunchTaskMatch =
  | { ok: true; task: Task }
  | { ok: false; reason: "none" }
  | { ok: false; reason: "ambiguous"; candidates: Task[] };

/**
 * The task a typed name means. A full id wins outright; then a call sign, then a title, each
 * exact in any letter case; only when neither names one does a title containing the words
 * count. The first step that finds any task decides: one task answers, several are ambiguous.
 */
export function resolveLaunchTask(tasks: readonly Task[], input: string): LaunchTaskMatch {
  const name = input.trim().toLowerCase();
  if (!name) return { ok: false, reason: "none" };
  const steps: ((task: Task) => boolean)[] = [
    (t) => t.id.toLowerCase() === name,
    (t) => (t.callSign ?? "").trim().toLowerCase() === name,
    (t) => t.title.trim().toLowerCase() === name,
    (t) => t.title.toLowerCase().includes(name),
  ];
  for (const matches of steps) {
    const found = tasks.filter(matches);
    if (found.length === 1) return { ok: true, task: found[0]! };
    if (found.length > 1) return { ok: false, reason: "ambiguous", candidates: found };
  }
  return { ok: false, reason: "none" };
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

const refuseTask = (c: Context, status: 400 | 403 | 404 | 409, error: string, code: TaskLaunchContextCode | "invalid_query", extra: object = {}) =>
  c.json({ error, code, ...extra }, status);

/**
 * `GET /dispatch/launch-context?task=&part=&shaper=&session=&cwd=` (headless mode): what Mission
 * Control injected into any task at launch, for the operator's own session and `mctl describe`. The
 * task is named by call sign, title or id and may be in any repository and of any origin; the home
 * session registration, the pane's listing and a live worker are not required. A Mission Control
 * worker is refused by the rule that refuses it registering (`workerRefusal`), from the `session`
 * and `cwd` the caller sends, so a hand-started session needs no registry entry. The card's sections
 * are those `composeLaunchContext` stored and are never rewritten here, except that a record that is
 * gone is marked "not kept". `part` picks which parts come back (none: all); the shaping parts are
 * read from the task's stored shaping record, as the dashboard's card reads it.
 *
 * A missing name, or one that fits several tasks, is not an error: the answer is the candidates
 * (`composeCandidates`), so the caller can ask which. A name that fits none is a 404.
 */
export const taskLaunchContextHandler = (deps: HomeDispatchDeps, app: Hono): Handler => async (c) => {
  const query = HomeDispatchTaskLaunchContextQuerySchema.safeParse(c.req.query());
  if (!query.success) return refuseTask(c, 400, "invalid query", "invalid_query");
  const { task: name, session, cwd, shaper } = query.data;
  // Repeated `part=` parameters are the same as one comma-separated value.
  const parts = parseLaunchContextParts(c.req.queries("part")?.join(","));
  if (!parts.ok) return refuseTask(c, 400, `invalid query: unknown part ${parts.unknown.join(", ")}; the parts are ${LAUNCH_CONTEXT_PARTS.join(", ")}`, "invalid_query");
  // Fail closed: with neither, the caller cannot be shown not to be a worker.
  if (!session && !cwd) return refuseTask(c, 400, "invalid query: send session or cwd so the daemon can tell a worker from an operator", "invalid_query");
  // A managed MCP caller carries a signed credential. One that is present but does not verify is
  // refused, never read as "no credential"; one that verifies and names a task is a worker; one
  // that names only a session is that session, checked as any other. Only a request with no
  // credential at all (a hand-started session, `mctl`) is judged by the `session` and `cwd` it claims.
  const credential = missionMcpCredential(c);
  let worker: ReturnType<typeof workerRefusal> = null;
  if (credential) {
    const authority = verifyScoutSubmissionCredential(credential);
    if (!authority) return refuseTask(c, 403, "the caller's session credential did not verify", TASK_LAUNCH_CONTEXT_CODES.workerRefused);
    if (authority.taskId) return refuseTask(c, 403, "not available inside a Mission Control worker: this session's credential is bound to a Mission Control task", TASK_LAUNCH_CONTEXT_CODES.workerRefused);
    if (authority.sessionId) worker = workerRefusal(deps, authority.sessionId, authority.cwd);
  }
  worker = worker ?? workerRefusal(deps, session ?? "", cwd);
  if (worker) return refuseTask(c, worker.status as 403, worker.reason, TASK_LAUNCH_CONTEXT_CODES.workerRefused);
  const tasks = deps.registry.listTasks();
  if (name === undefined || name.trim() === "") return c.json(composeCandidates(tasks, "missing", "No task was named. Ask which one, then call again with its call sign or id."));
  const match = resolveLaunchTask(tasks, name);
  if (!match.ok) {
    if (match.reason === "none") return refuseTask(c, 404, `no task named ${name}`, TASK_LAUNCH_CONTEXT_CODES.noSuchTask);
    return c.json(composeCandidates(match.candidates, "ambiguous", `${match.candidates.length} tasks fit "${name}". Ask which one, then call again with its id.`));
  }
  const { task } = match;
  const ids = launchRecordIds(task);
  if (!ids) return refuseTask(c, 409, `${task.title} has not launched, so nothing was injected yet`, TASK_LAUNCH_CONTEXT_CODES.notLaunched);
  // An exited session lingers in the registry but its transcript is no longer read: it takes the stored path.
  const live = ids.sessionIds
    .map((id) => deps.registry.getSession(id))
    .find((s) => s !== undefined && s.state !== "exited" && liveSessionIsLaunch(task, ids, s) && liveSessionIsOnTask(deps, task, s));
  let launch: HomeDispatchLaunchContext;
  let notice: string | null = null;
  if (live) {
    launch = await launchContextFor(app, c, deps, task, live);
  } else {
    const kept = launchContextWithoutSession(task, ids);
    notice = "The worker's session is not live, so turn one cannot be read. Sections marked not kept are not stored anywhere else.";
    launch = markNotKept(kept.launch, kept.snapshotKept);
  }
  const body: HomeDispatchTaskLaunchContext = {
    task: taskSummary(task),
    liveSession: live !== undefined,
    notice,
    ...composeParts({ launch, shaping: { ...shapingOf(task), afterWork: taskAfterWorkForReads(task) }, parts: parts.parts, shaper }),
  };
  return c.json(body);
};

/** The candidates answer: running tasks, newest launch first, or the latest finished ones when none runs. */
function composeCandidates(pool: readonly Task[], reason: "missing" | "ambiguous", notice: string): HomeDispatchLaunchContextCandidates {
  const { candidates, finished } = launchCandidates(pool, { withFinished: reason === "ambiguous", uncapped: reason === "ambiguous" });
  const tail = finished && candidates.length > 0 ? " No task is running, so these are the most recently finished." : candidates.length === 0 ? " No task has launched." : "";
  return { reason, finished, notice: notice + tail, candidates };
}
