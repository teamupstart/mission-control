import { z } from "zod";
import { TOUR_DEMO_LABEL } from "./protocol.ts";
import type { Task } from "./types.ts";
import type { VoiceConfig } from "./voice.ts";
import { isReservedCallSign, reservedCallSignRefusal } from "./voice-practice-names.ts";
import { isVoiceInboxName, voiceInboxNameRefusal } from "./voice-inbox-command.ts";

// The practice call signs and the rule that reserves them live in `voice-practice-names.ts`, which
// imports nothing heavier than `voice-names.ts`, so the card naming in every bundle can read them.
export {
  activeReferenceName,
  isReservedCallSign,
  reservedCallSignRefusal,
  VOICE_PRACTICE_CALL_SIGNS,
  VOICE_PRACTICE_RESERVED_CALL_SIGNS,
} from "./voice-practice-names.ts";

/**
 * Voice practice: a hands-on voice tour where the operator talks to a scripted agent.
 *
 * The practice agents are real tasks with real sessions, so every voice rule the operator
 * practises is the router's own. What makes them practice agents is this module's identity:
 * the label, the fixed title, and the intent marker a practice recipe writes. The daemon reads
 * the same identity to launch the scripted player instead of a model, to keep a finished
 * practice agent off the voice roster, and to refuse a typed practice line aimed at anyone else.
 */

/** The tour id the picker, the palette and the achievements tour window use. */
export const VOICE_PRACTICE_TOUR_ID = "voice-practice" as const;

/** The two saved choices the setup card may read even with Voice switched off. */
export interface VoicePracticePreferences {
  listeningMode: VoiceConfig["listeningMode"];
  playback: boolean;
}

/** Carried beside `tour-demo` by every practice task. */
export const VOICE_PRACTICE_LABEL = "voice-practice";

/**
 * The two practice agents. `agent` answers, focuses and asks; `absent` starts, says hello and
 * stops, so the roster lists a name that is not running for the resend step.
 */
export const VOICE_PRACTICE_ROLES = ["agent", "absent"] as const;
export type VoicePracticeRole = (typeof VOICE_PRACTICE_ROLES)[number];

/** The first line of every practice intent. The scripted player reads its role from it. */
export const VOICE_PRACTICE_INTENT_PREFIX = "[Mission Control voice practice]";

export const VOICE_PRACTICE_TITLES: Readonly<Record<VoicePracticeRole, string>> = {
  agent: "Voice practice agent",
  absent: "Voice practice agent (not running)",
};

/**
 * Why a task may not be created or edited into a voice practice agent: only the practice start
 * writes that identity (`TaskManager.createVoicePracticeAgent`), so it cannot be copied to claim
 * a practice call sign.
 */
export const VOICE_PRACTICE_IDENTITY_REFUSAL =
  "Only voice practice creates its practice agents. Start Practice voice instead, or remove the voice-practice label.";

/**
 * Why `task` may not be given `callSign`, or null when it may: only a practice agent
 * (`isVoicePracticeTask`) takes a practice call sign. Its identity is trustworthy because only the
 * practice start may write it (`VOICE_PRACTICE_IDENTITY_REFUSAL`).
 */
function practiceCallSignRefusal(
  task: Pick<Task, "labels" | "title" | "intent">,
  callSign: string | null | undefined,
): string | null {
  if (!callSign || !isReservedCallSign(callSign) || isVoicePracticeTask(task)) return null;
  return reservedCallSignRefusal(callSign);
}

/** The reservation policy for task writes and the spoken roster. */
export function callSignReservationRefusal(
  task: Pick<Task, "labels" | "title" | "intent">,
  callSign: string | null | undefined,
): string | null {
  if (callSign && isVoiceInboxName(callSign)) return voiceInboxNameRefusal(callSign, "call sign");
  return practiceCallSignRefusal(task, callSign);
}

/**
 * The practice call sign an ordinary task still stores from before the names were reserved, or
 * null. Such a task keeps the stored name and keeps working, but it does not answer to it: the
 * roster leaves it out, no card or inbox row shows it, and nothing renames it until the operator
 * chooses to (Settings > Voice and the practice page say so and offer a new name).
 */
export function heldPracticeCallSign(task: Pick<Task, "labels" | "title" | "intent" | "callSign">): string | null {
  return task.callSign && practiceCallSignRefusal(task, task.callSign) ? task.callSign : null;
}

/** The call sign `task` answers to, excluding names reserved for a command or a practice agent. */
export function answeringCallSign(task: Pick<Task, "labels" | "title" | "intent" | "callSign">): string | null {
  return task.callSign && !callSignReservationRefusal(task, task.callSign) ? task.callSign : null;
}

const ROLE_LINE = /^role=(agent|absent)$/mu;

/**
 * The intent a practice recipe writes. The player reads `role=` and `name=` from the lines
 * after the marker, so it can greet the operator by the call sign the roster gave it.
 */
export function voicePracticeIntent(role: VoicePracticeRole, name: string): string {
  const body = role === "agent"
    ? "You are the voice practice agent. A scripted player answers in your place; no model runs."
    : "You are the practice agent that is not running. A scripted player says hello and stops.";
  return `${VOICE_PRACTICE_INTENT_PREFIX}\nrole=${role}\nname=${name}\n\n${body}`;
}

/** The role a prompt declares, read the way the scripted player reads its first turn. */
export function voicePracticeRoleOfIntent(intent: string): VoicePracticeRole | null {
  if (!intent.startsWith(VOICE_PRACTICE_INTENT_PREFIX)) return null;
  const role = ROLE_LINE.exec(intent)?.[1];
  return role === "agent" || role === "absent" ? role : null;
}

/**
 * Which practice agent a task is, or null when it is not one.
 *
 * All three marks must agree: the label, the fixed title for that role and the intent marker.
 * A task that only borrowed the label, or only the title, is ordinary work.
 */
export function voicePracticeRole(task: Pick<Task, "labels" | "title" | "intent">): VoicePracticeRole | null {
  if (!task.labels.includes(VOICE_PRACTICE_LABEL)) return null;
  const role = voicePracticeRoleOfIntent(task.intent);
  return role && task.title === VOICE_PRACTICE_TITLES[role] ? role : null;
}

/**
 * Whether a task is a voice practice agent Mission Control itself created: the practice identity
 * (`voicePracticeRole`) and the tour label every tour task carries.
 */
export function isVoicePracticeTask(task: Pick<Task, "labels" | "title" | "intent"> | null | undefined): boolean {
  return !!task && task.labels.includes(TOUR_DEMO_LABEL) && voicePracticeRole(task) !== null;
}

/**
 * What the practice agent writes once its question is answered, by voice or in the inbox: the
 * scripted player writes it (`answeredReply`), and the practice page reads it to pass the
 * question step, whichever way the answer went.
 */
export function practiceAnsweredText(picked: string | null): string {
  return picked ? `Thanks, you picked ${picked}.` : "Thanks, I got your answer.";
}

const PRACTICE_ANSWERED = /^Thanks, (?:you picked [\p{L}]+|I got your answer)\.$/u;

/** Whether a written reply is the practice agent's thanks for an answer (`practiceAnsweredText`). */
export function isPracticeAnsweredText(text: string): boolean {
  return PRACTICE_ANSWERED.test(text.trim());
}

/** The most a typed practice line may carry: a spoken message's length, not a document's. */
export const VOICE_PRACTICE_TYPED_MAX = 500;

/** `POST /api/voice/practice/utterance`: one line typed on the practice page instead of spoken. */
export const VoicePracticeUtteranceSchema = z.object({
  text: z.string().trim().min(1).max(VOICE_PRACTICE_TYPED_MAX),
}).strict();

/** `POST /api/tours/voice-practice/start`: the repository the practice agents open in. */
/**
 * A practice page's run: an ID the page mints for each start, so the stop it sends as it closes
 * reaches the agents that start launched even when the page never received their IDs.
 */
const VoicePracticeRunIdSchema = z.string().min(1).max(128);

export const VoicePracticeStartSchema = z.object({ repoRoot: z.string().min(1), runId: VoicePracticeRunIdSchema.optional() }).strict();

/**
 * `POST /api/tours/voice-practice/stop`: the practice agents the closing page launched, by task
 * ID, by its run, or both. With neither (an empty body), every practice agent is closed.
 */
export const VoicePracticeStopSchema = z.object({
  taskIds: z.array(z.string().min(1).max(128)).min(1).max(VOICE_PRACTICE_ROLES.length * 4).optional(),
  runId: VoicePracticeRunIdSchema.optional(),
}).strict();

/** One practice agent as the start route reports it. */
export interface VoicePracticeAgent {
  role: VoicePracticeRole;
  taskId: string;
  callSign: string;
}

/** A practice agent that `POST /api/tours/voice-practice/stop` could not close, and why. */
export interface VoicePracticeLeftover {
  taskId: string;
  callSign: string | null;
  error: string;
}
