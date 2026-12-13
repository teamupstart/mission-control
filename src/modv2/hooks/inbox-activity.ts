import type { HomeDispatchResident, HomeDispatchSubagentLine, HomeDispatchTranscript } from "@shared/home-dispatch.ts";
import { TASK_STATUSES, type TaskStatus } from "@shared/types.ts";
import { STATE_GLYPH, span, spansText, type PaneRole, type PaneSpan } from "../../mod/pane/roles.ts";
import { plain } from "../../mod/pane/text.ts";
import { RESIDENT_GLYPH, WORKING_GLYPH } from "./inbox-card.ts";
import { durationLabel } from "./inbox-model.ts";
import { toolName, toolTarget } from "./inbox-transcript.ts";

/**
 * What a followed agent is doing right now, as one line at the live edge of its conversation, under
 * the latest turn and above the composer, like a typing indicator:
 *
 *   ✻ Working · Bash npm test · 12m · 2 subagents (Explore, Plan)
 *
 * Pure: the state comes from the transcript read the pane already polls (`HomeDispatchTranscript`),
 * the followed resident's row when there is one, and whether the task waits on the person.
 */

/** The transcript read's live fields, as the last chat poll answered them. Cost is never shown. */
export type ChatLive = Pick<HomeDispatchTranscript, "state" | "elapsedMs" | "subagents">;

/**
 * What the agent is doing, in the pane's words:
 *
 * - `working`: a turn is under way. Its tool, when the latest turn ends in a tool call.
 * - `idle`: the turn finished; it waits for a message.
 * - `between-runs`: a resident that finished its turn and waits for its next run.
 * - `waiting`: it waits on the person (a question, a plan, a review).
 * - the rest name the task's or the resident's own state.
 * - `other`: a task status this build has not met, said plainly.
 */
export type ActivityKind =
  | "working"
  | "idle"
  | "between-runs"
  | "waiting"
  | "starting"
  | "compacting"
  | "paused"
  | "hibernated"
  | "done"
  | "failed"
  | "cancelled"
  | "ended"
  | "other";

export interface Activity {
  kind: ActivityKind;
  /** The word for `other`: the daemon's status, made safe to draw. */
  status?: string;
  tool: { name: string; target: string | null } | null;
  elapsedMs: number;
  /** The running subagents' names, oldest first. */
  subagents: string[];
}

/**
 * Each kind as a glyph and a word. The glyph carries the meaning on a monochrome terminal; the role
 * only adds colour. Glyphs are the pane's own: the inbox states' (`STATE_GLYPH`), the residents'
 * (`RESIDENT_GLYPH`), and the working glyph, which turns where the surface can run a module.
 */
export const ACTIVITY_LOOK: Readonly<Record<ActivityKind, { glyph: string; role: PaneRole; word: string }>> = {
  working: { glyph: WORKING_GLYPH, role: "running", word: "Working" },
  idle: { glyph: "◌", role: "meta", word: "Idle, waiting for a message" },
  "between-runs": { glyph: RESIDENT_GLYPH.waiting.glyph, role: "meta", word: "Waiting for its next run" },
  waiting: { glyph: STATE_GLYPH.waiting.glyph, role: "waiting", word: "Waiting on you" },
  starting: { glyph: "◌", role: "running", word: "Starting" },
  compacting: { glyph: RESIDENT_GLYPH.compacting.glyph, role: "running", word: "Compacting" },
  paused: { glyph: RESIDENT_GLYPH.paused.glyph, role: "waiting", word: "Paused" },
  hibernated: { glyph: "‖", role: "meta", word: "Hibernated" },
  done: { glyph: STATE_GLYPH.ready.glyph, role: "ready", word: "Done" },
  failed: { glyph: STATE_GLYPH.failed.glyph, role: "blocked", word: "Failed" },
  cancelled: { glyph: "○", role: "meta", word: "Cancelled" },
  ended: { glyph: RESIDENT_GLYPH.ended.glyph, role: "meta", word: "Ended" },
  other: { glyph: "◌", role: "meta", word: "" },
};

/**
 * The task statuses (`TASK_STATUSES`, the transcript read's `state`) as what the line says. `running`
 * is decided by the turn itself (`runningKind`); `backlog` has no session, so no line.
 */
const STATUS_KIND: Readonly<Record<TaskStatus, ActivityKind | "turn" | null>> = {
  backlog: null,
  dispatching: "starting",
  running: "turn",
  done: "done",
  cancelled: "cancelled",
  failed: "failed",
  hibernated: "hibernated",
};

/** A resident's loop state, which the daemon reads from the session itself, as what the line says. */
const LOOP_KIND: Readonly<Record<HomeDispatchResident["loopState"], ActivityKind>> = {
  working: "working",
  waiting: "between-runs",
  compacting: "compacting",
  paused: "paused",
  ended: "ended",
};

const isTaskStatus = (state: string): state is TaskStatus => (TASK_STATUSES as readonly string[]).includes(state);

type Message = HomeDispatchTranscript["messages"][number];

/**
 * Whether a running session's turn is under way, from what the transcript shows: the latest turn is
 * the person's (the agent has not answered yet), or ends in a tool call (whose result is not a turn
 * of its own, so a later turn means it finished), or a subagent still runs. Anything else is idle.
 */
function runningKind(last: Message | undefined, subagents: readonly string[]): ActivityKind {
  if (subagents.length > 0) return "working";
  if (!last) return "idle";
  if (last.role === "user") return "working";
  return last.tools.length > 0 ? "working" : "idle";
}

/** The tool the latest turn ends in, when that turn is the agent's: the call still running. */
function runningTool(last: Message | undefined): Activity["tool"] {
  const tool = last?.role === "assistant" ? last.tools.at(-1) : undefined;
  return tool ? { name: toolName(tool), target: toolTarget(tool) } : null;
}

const subagentName = (line: HomeDispatchSubagentLine): string => plain(line.type);

/**
 * What the followed agent is doing, or null when there is nothing live to say: the first read has
 * not answered, or the session has ended (the composer says so), or the task has no session yet.
 */
export function followedActivity(input: {
  live: ChatLive | null;
  ended: boolean;
  messages: readonly Message[];
  resident: HomeDispatchResident | null;
  needsYou: boolean;
}): Activity | null {
  const { live, resident } = input;
  if (!live || input.ended) return null;
  const subagents = live.subagents.filter((line) => line.state === "running").map(subagentName);
  const last = input.messages.at(-1);
  const status = isTaskStatus(live.state) ? STATUS_KIND[live.state] : "other";
  if (status === null) return null;

  let kind: ActivityKind;
  if (input.needsYou) kind = "waiting";
  else if (status !== "turn") kind = status;
  // A resident's loop state is the daemon's own reading of its session, so it decides, and the line
  // agrees with the status line on its card.
  else if (resident) kind = LOOP_KIND[resident.loopState];
  else kind = runningKind(last, subagents);

  return {
    kind,
    ...(kind === "other" ? { status: plain(live.state) } : {}),
    tool: kind === "working" ? runningTool(last) : null,
    elapsedMs: live.elapsedMs,
    subagents: kind === "working" ? subagents : [],
  };
}

/** `spans` cut to `columns` or fewer, the last span kept ending in `…` when cut. */
function fitSpans(spans: readonly PaneSpan[], columns: number): PaneSpan[] {
  const out: PaneSpan[] = [];
  let left = Math.max(1, columns);
  for (const part of spans) {
    if (part.text.length <= left) {
      out.push(part);
      left -= part.text.length;
      continue;
    }
    if (left > 1) out.push(span(`${part.text.slice(0, left - 1)}…`, part.role));
    break;
  }
  return out;
}

function subagentSpans(names: readonly string[], withNames: boolean): PaneSpan[] {
  if (names.length === 0) return [];
  const count = `${names.length} subagent${names.length === 1 ? "" : "s"}`;
  return [span(" · ", "meta"), span(withNames ? `${count} (${names.join(", ")})` : count, "meta")];
}

/**
 * The activity as one line of spans, cut to `columns`. The first span is always the glyph, so the
 * drawing can turn it while the agent works. When the line is too long, the subagents' names go
 * first, then the tool's target is cut to the room left, and only then is the line itself cut.
 *
 *   ✻ Working · Bash npm test · 12m · 2 subagents (Explore, Plan)
 *   ◌ Idle, waiting for a message · 12m
 *   ▲ Waiting on you · 12m
 */
export function activityLine(activity: Activity, columns: number): PaneSpan[] {
  const look = ACTIVITY_LOOK[activity.kind];
  const word = activity.kind === "other" ? (activity.status ?? "") : look.word;
  const head = [span(look.glyph, look.role), span(" "), span(word, look.role === "meta" ? "plain" : look.role)];
  const tool = activity.tool ? [span(" · ", "meta"), span(activity.tool.name, "workflow")] : [];
  const elapsed = [span(" · ", "meta"), span(durationLabel(activity.elapsedMs), "meta")];
  const target = activity.tool?.target ?? null;
  const line = (subagents: PaneSpan[], targetText: string | null): PaneSpan[] => [
    ...head,
    ...tool,
    ...(targetText ? [span(` ${targetText}`, "meta")] : []),
    ...elapsed,
    ...subagents,
  ];

  const named = line(subagentSpans(activity.subagents, true), target);
  if (spansText(named).length <= columns) return named;
  const counted = subagentSpans(activity.subagents, false);
  const bare = line(counted, null);
  // The target takes what is left after a space; two columns at least, or it is left out.
  const room = columns - spansText(bare).length - 1;
  const cut = target && room >= 2 ? (target.length <= room ? target : `${target.slice(0, room - 1)}…`) : null;
  return fitSpans(line(counted, cut), columns);
}

/** Whether the line's glyph turns: only while a turn is under way. */
export const activityTurns = (activity: Activity): boolean => activity.kind === "working";
