import { SessionListSchema, type SessionRow } from "../../shared/home-dispatch-sessions.ts";
import { ENDED_REASON } from "../../shared/session-end-actions.ts";
import type { CliIo, PickItem } from "../commands/types.ts";
import { readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { nearest } from "../present/suggest.ts";
import { relativeTime } from "../present/time.ts";

/**
 * The one way a command that acts on a single session or task finds it. The person gives a call
 * sign or session name (exact, any letter case) or a full id. A name two sessions share is
 * ambiguous: every match is listed with enough detail to tell them apart and the command exits 2.
 * With no target a terminal gets a picker of the eligible items and anything else exits 2 naming
 * the missing argument. The command supplies its own eligibility, so `complete` offers only
 * completable sessions.
 */

export const TARGET_TIMEOUT_MS = 5000;

export interface TargetRule {
  /** The command's name, for messages: `complete`. */
  command: string;
  /** The command's usage line, printed with a usage error. */
  usage: string;
  /** The argument that names the target, such as `<session>`, for the missing-target message. */
  argument: string;
  /** Whether the command may act on this row. */
  eligible: (row: SessionRow) => boolean;
  /** Why a row that matched is not eligible, in words that end the sentence "<name> ...". */
  refusal: (row: SessionRow) => string;
  /** What the picker asks. Defaults to `Choose a session`. */
  prompt?: string;
  /** What the command acts on, for messages. Defaults to `session`; a dependency is a `task`. */
  noun?: string;
  /**
   * Also resolve tasks that have no session yet (saved or waiting), and treat the several
   * sessions of one task as one target. For a command that acts on a task, not a session.
   */
  tasks?: boolean;
  /** Explain a match in settled task history if no session matches an explicit target. */
  endedTasksOnMiss?: boolean;
}

/** Exit codes the shared contract gives a target: refusal 1, usage 2, cancelled 130. */
export type Targeted =
  | { ok: true; row: SessionRow }
  | { ok: false; code: 1 | 2 | 130 };

const lower = (value: string): string => value.trim().toLowerCase();

function describe(row: SessionRow, now: number): string {
  const parts = [
    row.provider,
    row.state.replace(/_/g, " "),
    row.task ? `task ${row.task}` : null,
    row.repoName ? (row.branch ? `${row.repoName}@${row.branch}` : row.repoName) : null,
    row.lastActivityAt !== undefined ? `active ${relativeTime(row.lastActivityAt, now)}` : null,
  ];
  return parts.filter((p): p is string => p !== null).join(", ");
}

/**
 * One picker line per row. Rows that share a name carry the session's id first, whatever else
 * differs between them: a terminal cut can clip the branch or the activity that told them apart,
 * and Enter on the wrong one would act on the wrong session.
 */
export function pickItems(rows: readonly SessionRow[], now: number): PickItem[] {
  const named = new Map<string, number>();
  for (const row of rows) named.set(lower(row.name), (named.get(lower(row.name)) ?? 0) + 1);
  return rows.map((row) => {
    const detail = describe(row, now);
    const shared = (named.get(lower(row.name)) ?? 0) > 1;
    // The id leads, so a width cut that shortens a long description cannot hide it.
    return { label: row.name, detail: shared ? "id " + row.sessionId + ", " + detail : detail };
  });
}

/**
 * The rows a typed name matches: the call sign or the session name, exact in any letter case. A command
 * that acts on a task (`byTitle`) also takes the task's title, which is how a task with a call sign is still named.
 */
export function rowsNamed(rows: readonly SessionRow[], input: string, byTitle = false): SessionRow[] {
  const wanted = lower(input);
  return rows.filter((row) => [row.callSign, row.sessionName, row.name, byTitle ? row.task : undefined].some((name) => name !== undefined && lower(name) === wanted));
}

/** The rows a full id names: one session by its session id, else every session of the task with that id. */
export function rowsWithId(rows: readonly SessionRow[], input: string): SessionRow[] {
  const session = rows.filter((row) => row.sessionId === input);
  return session.length > 0 ? session : rows.filter((row) => row.taskId === input);
}

/** One row per task, for a command that acts on a task: several sessions of one task are one target. */
function onePerTask(rows: SessionRow[]): SessionRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (row.taskId === undefined) return true;
    if (seen.has(row.taskId)) return false;
    seen.add(row.taskId);
    return true;
  });
}

/** Reads the sessions the daemon holds, ended ones included so a full id of one still resolves. */
async function readRows(io: CliIo, tasks: boolean): Promise<{ ok: true; rows: SessionRow[] } | { ok: false; problem: string }> {
  const reading = await readDaemon(io, tasks ? "/dispatch/sessions?all=1&tasks=1" : "/dispatch/sessions?all=1", TARGET_TIMEOUT_MS);
  if (!reading.ok) return { ok: false, problem: reading.problem };
  const list = SessionListSchema.safeParse(reading.body);
  if (!list.success) return { ok: false, problem: UNREADABLE_ANSWER_PROBLEM };
  // A command that acts on a task can use only task-backed rows: an ad-hoc session shares no id or name with a task it could name.
  return { ok: true, rows: tasks ? list.data.sessions.filter((row) => row.taskId !== undefined) : list.data.sessions };
}

/**
 * Resolves the target of a command. It never calls an action route: it reads the session list and,
 * on a terminal with no target, asks the picker. A cancelled picker is exit 130 and nothing else.
 */
export async function resolveTarget(io: CliIo, rule: TargetRule, input: string | undefined): Promise<Targeted> {
  const interactive = io.stdinIsTty && io.stdoutIsTty === true && io.pick !== undefined;
  if (input === undefined && !interactive) {
    io.stderr(`mctl ${rule.command}: missing ${rule.argument}. Name a ${rule.noun ?? "session"} by call sign, name or id\nusage: ${rule.usage}\n`);
    return { ok: false, code: 2 };
  }
  const read = await readRows(io, rule.tasks === true);
  if (!read.ok) {
    io.stderr(`mctl ${rule.command}: ${read.problem}\n`);
    return { ok: false, code: 1 };
  }
  const now = (io.now ?? Date.now)();
  const eligible = read.rows.filter(rule.eligible);

  if (input === undefined) {
    if (eligible.length === 0) {
      io.stderr(`mctl ${rule.command}: no ${rule.noun ?? "session"} is eligible. Run \`mctl ls\` to see the sessions there are\n`);
      return { ok: false, code: 1 };
    }
    const index = await io.pick!(rule.prompt ?? "Choose a session", pickItems(eligible, now));
    if (index === null) {
      io.stderr(`mctl ${rule.command}: cancelled\n`);
      return { ok: false, code: 130 };
    }
    return { ok: true, row: eligible[index]! };
  }

  // A full id is exact: it names one session, or the sessions of one task, whatever any name says.
  const collapse = (rows: SessionRow[]): SessionRow[] => (rule.tasks === true ? onePerTask(rows) : rows);
  const byId = collapse(rowsWithId(read.rows, input));
  if (byId.length > 0) {
    // A task that has had several sessions resolves to the one the command can act on.
    const usable = byId.filter(rule.eligible);
    if (usable.length === 1) return { ok: true, row: usable[0]! };
    if (usable.length > 1) return ambiguous(io, rule, input, usable, now);
    return acceptOrRefuse(io, rule, byId[0]!);
  }

  // A name is matched against every session first, so a name two sessions share is ambiguous even
  // when only one of them could be acted on. Eligibility is checked once one session is identified.
  const named = collapse(rowsNamed(read.rows, input, rule.tasks === true));
  if (named.length === 1) return acceptOrRefuse(io, rule, named[0]!);
  if (named.length > 1) return ambiguous(io, rule, input, named, now);

  if (rule.endedTasksOnMiss) {
    const history = await readRows(io, true);
    if (!history.ok) {
      io.stderr(`mctl ${rule.command}: ${history.problem}\n`);
      return { ok: false, code: 1 };
    }
    const settled = history.rows.filter((row) => row.taskSettlement !== undefined);
    const ids = rowsWithId(settled, input);
    const matches = ids.length > 0 ? ids : rowsNamed(settled, input, true);
    const latest = matches.sort((a, b) => b.taskSettlement!.endedAt - a.taskSettlement!.endedAt)[0];
    if (latest?.taskSettlement) {
      io.stderr(`mctl ${rule.command}: ${latest.name} ${ENDED_REASON}. Its task is ${latest.taskSettlement.status}.\n`);
      return { ok: false, code: 1 };
    }
  }

  const close = nearest(input, eligible, (row) => [row.name, row.callSign ?? "", row.sessionName ?? "", rule.tasks === true ? (row.task ?? "") : ""].filter((n) => n !== ""));
  io.stderr(
    `mctl ${rule.command}: no ${rule.noun ?? "session"} is named ${input}.${close ? ` Did you mean ${close.name}?` : ""} Run \`mctl ls\` to see the sessions there are\nusage: ${rule.usage}\n`,
  );
  return { ok: false, code: 2 };
}

function ambiguous(io: CliIo, rule: TargetRule, input: string, rows: readonly SessionRow[], now: number): Targeted {
  const lines = rows.map((row) => `  ${row.name}  ${describe(row, now)}  (id ${row.sessionId})`);
  const noun = rule.noun ?? "session";
  io.stderr(`mctl ${rule.command}: ${input} names ${rows.length} ${noun}s. Give the id of the one you mean:\n${lines.join("\n")}\nusage: ${rule.usage}\n`);
  return { ok: false, code: 2 };
}

function acceptOrRefuse(io: CliIo, rule: TargetRule, row: SessionRow): Targeted {
  if (rule.eligible(row)) return { ok: true, row };
  io.stderr(`mctl ${rule.command}: ${row.name} ${rule.refusal(row)}\n`);
  return { ok: false, code: 1 };
}
