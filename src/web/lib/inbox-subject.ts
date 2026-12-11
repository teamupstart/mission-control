import { createContext, useContext } from "react";
import {
  AGENT_NAME_FALLBACK,
  agentNameColor,
  agentNamePair,
  sessionDisplayNameInput,
  type ResidentNameSource,
} from "@shared/display-name.ts";
import type { ReportAuthor } from "@shared/reports.ts";
import { residentMarkerColor } from "@shared/residents.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { ResidentNamesContext, type AgentNameView, type NamedSession } from "./agent-names.ts";

/**
 * Who an inbox row or pane header is about, as the inbox's one naming layout draws it: the
 * session name in the title slot and the call sign beside it (`agentNamePair`).
 *
 * `name` is the session name by the one naming rule without its spoken ranks: a resident's profile
 * name, else the task title, else the session's own name. `callSign` is the call sign or reference
 * name, set only while voice is on. A row that is not about a session (a pipeline halt, an
 * ensemble decision, a launch that did not start) carries `glyph` and no call sign, and `name` is
 * what the row is about.
 */
export interface InboxSubject extends AgentNameView {
  /**
   * Nothing names the session. With a call sign, the call sign alone names it; without one,
   * `name` is the naming rule's last rank ("a session").
   */
  untitled?: true;
  /** The kind's glyph, for a row that is not about a session. */
  glyph?: string;
}

/** A resident run as the naming context carries it, with its profile when the caller kept it. */
type ResidentRun = ResidentNameSource & { profileId?: string };

/**
 * The live sessions the inbox names Replies and Reports from, provided by App around the inbox,
 * so a renamed task or session shows its current name while the session is known.
 */
export const LiveSessionsContext = createContext<readonly NamedLiveSession[]>([]);

/** A live session as naming reads it: its id, its name, and its task. */
export type NamedLiveSession = NamedSession & { id: string };

/** The subject of a row about a live session. */
export function sessionSubject(session: NamedSession, runs: readonly ResidentNameSource[], spokenNames: boolean): InboxSubject {
  const input = sessionDisplayNameInput(session, runs, spokenNames);
  const { display, spoken } = agentNamePair(input);
  return {
    name: display.name,
    colorId: agentNameColor(input, display),
    ...(spoken && { callSign: spoken }),
    ...(display.source === "fallback" && { untitled: true as const }),
  };
}

/**
 * The subject of a Reply or a Report: its session's current names while that session (or, for a
 * resident, the resident's current run) is live, otherwise the names the item stored when it was
 * filed. A stored call sign counts only while voice is on, as a live one does.
 */
export function authorSubject(
  item: { sessionId: string; author: ReportAuthor },
  sessions: readonly NamedLiveSession[],
  runs: readonly ResidentRun[],
  spokenNames: boolean,
): InboxSubject {
  const live = liveSession(item, sessions, runs);
  if (live) return sessionSubject(live, runs, spokenNames);
  const { author } = item;
  const name = author.labels?.fallback ?? author.name;
  const callSign = spokenNames ? author.labels?.spoken ?? null : null;
  const run = author.residentProfileId === null ? undefined : runs.find((candidate) => candidate.profileId === author.residentProfileId);
  return {
    name,
    colorId: run ? residentMarkerColor(run.settings.board.colorId) : null,
    ...(callSign && callSign !== name && { callSign }),
    // "Agent" is what a Reply filed before its author was copied stores in place of a name.
    ...((name === AGENT_NAME_FALLBACK || name === "Agent") && { untitled: true as const }),
  };
}

/** The session an item names now: its own, or the run of its resident that is up now. */
function liveSession(
  item: { sessionId: string; author: ReportAuthor },
  sessions: readonly NamedLiveSession[],
  runs: readonly ResidentRun[],
): NamedLiveSession | undefined {
  const own = sessions.find((session) => session.id === item.sessionId);
  if (own) return own;
  const profileId = item.author.residentProfileId;
  if (profileId === null) return undefined;
  const taskIds = new Set(runs.filter((run) => run.profileId === profileId).map((run) => run.taskId));
  return sessions.find((session) => session.task && taskIds.has(session.task.id));
}

/** `authorSubject` for a component, from the voice flag and the provided sessions and runs. */
export function useAuthorSubject(item: { sessionId: string; author: ReportAuthor }): InboxSubject {
  const spokenNames = useFeatureFlag(VOICE_FLAG);
  const runs = useContext(ResidentNamesContext);
  const sessions = useContext(LiveSessionsContext);
  return authorSubject(item, sessions, runs, spokenNames);
}

/** `sessionSubject` for a component. */
export function useSessionSubject(session: NamedSession): InboxSubject {
  const spokenNames = useFeatureFlag(VOICE_FLAG);
  const runs = useContext(ResidentNamesContext);
  return sessionSubject(session, runs, spokenNames);
}

/**
 * The words the subject is read as: the session name and the call sign, or the call sign alone
 * for an untitled session that has one. For an accessible name or a tooltip.
 */
export function inboxSubjectText(subject: InboxSubject): string {
  if (subject.untitled && subject.callSign) return `call sign ${subject.callSign}`;
  return subject.callSign ? `${subject.name}, call sign ${subject.callSign}` : subject.name;
}
