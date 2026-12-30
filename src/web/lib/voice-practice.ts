import { taskSpokenNameKey } from "@shared/voice-names.ts";
import type { HeardEntry } from "@shared/voice-routing.ts";
import { withWakeWord } from "@shared/voice-wake-word.ts";
import type { TourStopDetail } from "../tour/contracts.ts";
import { VOICE_PRACTICE_STEPS, type VoicePracticeStepId } from "../tour/tours/voice-practice.ts";

/**
 * Voice practice's progress and step checks, apart from the page that draws them.
 *
 * Every check reads what the daemon's router recorded in Recently heard (`HeardEntry`), plus
 * the few things only the page can see: its own message box taking a voice focus, a draft sent
 * from it, and the practice agent's written reply. Nothing here decides how speech is routed;
 * the page only reads how it was.
 */

/** Where this browser keeps the practice's progress. Per browser, by the operator's choice. */
export const VOICE_PRACTICE_PROGRESS_KEY = "mission-control.voice-practice.progress";

export interface VoicePracticeProgress {
  /** Steps the router showed done, in the order they were passed. */
  passed: VoicePracticeStepId[];
  /** Steps the operator chose to skip. */
  skipped: VoicePracticeStepId[];
  /** The last step was finished. */
  finished: boolean;
}

export const FRESH_PRACTICE_PROGRESS: VoicePracticeProgress = Object.freeze({ passed: [], skipped: [], finished: false }) as VoicePracticeProgress;

function stepIds(value: unknown): VoicePracticeStepId[] {
  if (!Array.isArray(value)) return [];
  const known = new Set<string>(VOICE_PRACTICE_STEPS);
  return [...new Set(value.filter((id): id is VoicePracticeStepId => typeof id === "string" && known.has(id)))];
}

/** The saved progress, or a fresh start when nothing readable is saved. */
export function readPracticeProgress(storage: Pick<Storage, "getItem"> | null): VoicePracticeProgress {
  try {
    const raw = storage?.getItem(VOICE_PRACTICE_PROGRESS_KEY);
    if (!raw) return FRESH_PRACTICE_PROGRESS;
    const parsed = JSON.parse(raw) as Partial<Record<keyof VoicePracticeProgress, unknown>>;
    const passed = stepIds(parsed.passed);
    const skipped = stepIds(parsed.skipped).filter(id => !passed.includes(id));
    return { passed, skipped, finished: parsed.finished === true };
  } catch {
    return FRESH_PRACTICE_PROGRESS;
  }
}

export function writePracticeProgress(storage: Pick<Storage, "setItem" | "removeItem"> | null, progress: VoicePracticeProgress): void {
  try {
    if (!progress.passed.length && !progress.skipped.length && !progress.finished) storage?.removeItem(VOICE_PRACTICE_PROGRESS_KEY);
    else storage?.setItem(VOICE_PRACTICE_PROGRESS_KEY, JSON.stringify(progress));
  } catch {
    // Storage refused: progress lasts for this visit only.
  }
}

/** The step the page shows: the first one neither passed nor skipped, or null when every one is. */
export function currentPracticeStep(progress: VoicePracticeProgress): VoicePracticeStepId | null {
  return VOICE_PRACTICE_STEPS.find(id => !progress.passed.includes(id) && !progress.skipped.includes(id)) ?? null;
}

/** Progress with `step` passed or skipped. A step already passed stays passed. */
export function settlePracticeStep(progress: VoicePracticeProgress, step: VoicePracticeStepId, how: "passed" | "skipped"): VoicePracticeProgress {
  if (progress.passed.includes(step)) return progress;
  if (how === "passed") return { ...progress, passed: [...progress.passed, step], skipped: progress.skipped.filter(id => id !== step) };
  if (progress.skipped.includes(step)) return progress;
  return { ...progress, skipped: [...progress.skipped, step] };
}

/**
 * Where Next goes from `step`, and the progress it leaves: a step left without passing is skipped,
 * so it stays unpassed until the operator comes back and does it. Null from the last step, which
 * only Finish leaves.
 */
export function practiceStepForward(progress: VoicePracticeProgress, step: VoicePracticeStepId):
  { step: VoicePracticeStepId; progress: VoicePracticeProgress } | null {
  const next = VOICE_PRACTICE_STEPS[VOICE_PRACTICE_STEPS.indexOf(step) + 1];
  return next ? { step: next, progress: settlePracticeStep(progress, step, "skipped") } : null;
}

/** Where Back goes from `step`: the step before it, or null from the first. Progress is unchanged. */
export function practiceStepBack(step: VoicePracticeStepId): VoicePracticeStepId | null {
  const at = VOICE_PRACTICE_STEPS.indexOf(step);
  return at > 0 ? VOICE_PRACTICE_STEPS[at - 1]! : null;
}

/** The names the copy's placeholders stand for in this practice run. */
export interface PracticeNames {
  /** The practice agent's call sign, usually Echo. */
  agent: string;
  /** The not-running agent's call sign, usually Nova. */
  absent: string;
  /** The Always-on separator word from Settings > Voice. */
  separator: string;
}

/** What `{hotkey}` reads while no push-to-talk key is bound. */
export const PRACTICE_NO_HOTKEY = "your push-to-talk key";

/**
 * Authored copy with `{agent}`, `{absent}` and `{separator}` filled in, and `{hotkey}` with the
 * push-to-talk key (or `PRACTICE_NO_HOTKEY` while none is bound).
 */
export function practiceCopy(text: string, names: PracticeNames, hotkey: string | null = null): string {
  return text.replace(/\{(agent|absent|separator|hotkey)\}/gu, (_, key: keyof PracticeNames | "hotkey") =>
    key === "hotkey" ? hotkey ?? PRACTICE_NO_HOTKEY : names[key]);
}

/**
 * One line of a step's list, with its placeholders filled in and `wakeWord` in front when the copy marks
 * it as needing one. Pass the word only while Always-on requires it. A line typed by hand into a message
 * box (`wake: spoken`) never takes it.
 */
export function practiceLine(line: TourStopDetail, names: PracticeNames, { hotkey = null, wakeWord, typed = false }: {
  hotkey?: string | null; wakeWord?: string; typed?: boolean;
} = {}): string {
  const needed = line.wake === "required" || (line.wake === "spoken" && !typed);
  return withWakeWord(practiceCopy(line.description, names, hotkey), needed ? wakeWord : undefined);
}

/** The listening modes a step's list may be written for (`<!-- mode: … -->` in the tour copy). */
export type PracticeListeningMode = "always-on" | "push-to-talk";
export const PRACTICE_LISTENING_MODES: readonly PracticeListeningMode[] = ["always-on", "push-to-talk"];

/** A step's list as the page shows it in `mode`: entries written for the other mode are left out. */
export function practiceLines(details: readonly TourStopDetail[] | undefined, mode: PracticeListeningMode): readonly TourStopDetail[] {
  return (details ?? []).filter((line) => line.mode === undefined || line.mode === mode);
}

/**
 * Whether the list is a Push-to-talk sequence: lines written for Push-to-talk alone, where each
 * spoken line is its own press of the key. The page numbers it and heads it with that rule.
 */
export function isPushToTalkSequence(lines: readonly TourStopDetail[]): boolean {
  return lines.some((line) => line.mode === "push-to-talk");
}

/** Heard outcomes that mean the words reached the agent, or are waiting in its outbox for it. */
const DELIVERED = new Set<HeardEntry["outcome"]>(["sent", "queued", "held"]);

/** What the page has seen since the current step opened. */
export interface PracticeObservation {
  /** When the step opened. Only what was heard at or after it counts. */
  since: number;
  /** Recently heard, newest first, as `GET /api/voice/heard` returns it. */
  heard: readonly HeardEntry[];
  agentTaskId: string;
  absentTaskId: string;
  /** When the practice box last took a voice focus, or null. */
  focusedAt: number | null;
  /** When a draft was last sent from the practice box, or null. */
  draftSentAt: number | null;
  /** The practice agent's written replies, each with the turn it answers (`practiceReplies`). */
  replies: readonly PracticeReply[];
  /**
   * When the practice agent last thanked the operator for answering its question
   * (`isPracticeAnsweredText`), or null. It is written however the answer went: by voice, with
   * or without the agent's name, or in the inbox.
   */
  answeredAt: number | null;
}

/** One written reply: when it was written, and when the user turn it answers was, or null. */
export interface PracticeReply {
  at: number;
  answering: number | null;
}

/**
 * The agent's written replies from its transcript, each tied to the user turn just before it, so
 * a late answer to an earlier turn (the focus step's draft) is not taken for the answer to this
 * step's question. `written` says which assistant records are replies the page shows.
 */
export function practiceReplies<M extends { role: "user" | "assistant"; ts: number }>(
  messages: readonly M[],
  written: (message: M) => boolean,
): PracticeReply[] {
  const replies: PracticeReply[] = [];
  let answering: number | null = null;
  for (const message of messages) {
    if (message.role === "user") answering = message.ts;
    else if (written(message)) replies.push({ at: message.ts, answering });
  }
  return replies;
}

export type PracticeCheck =
  | { passed: true }
  | {
      passed: false;
      /** The newest attempt that did not do what the step asks, to show what voice heard. */
      miss: HeardEntry | null;
      /** How many attempts this step has missed. */
      misses: number;
      /** Progress short of passing: what happened so far, and what the page is waiting for. */
      waiting: string | null;
    };

/** Steps the page passes on the operator's say-so rather than by what voice heard. */
export const CONFIRMED_PRACTICE_STEPS: readonly VoicePracticeStepId[] = ["heard", "settings"];

function since(observation: PracticeObservation): HeardEntry[] {
  return observation.heard.filter(entry => entry.time >= observation.since);
}

/** An attempt that went somewhere the step did not ask for, or nowhere at all. */
function missed(step: VoicePracticeStepId, entry: HeardEntry, agentKey: string, absentKey: string): boolean {
  if (entry.outcome === "ignored" || entry.outcome === "unsure" || entry.outcome === "failed") return true;
  // "Cancel" with nothing counting down.
  if (entry.rule === "nothing-pending") return true;
  const absentExpected = step === "resend" && entry.matchedKey === absentKey;
  if (entry.outcome === "not-running") return !absentExpected;
  if (entry.outcome === "cancelled") {
    // Cancelling is the cancel step's whole point. Anywhere else a cancelled message is a retry,
    // and a notice card (a resend with nothing to resend, an answer with no question) is a miss.
    return step !== "cancel" && entry.matchedKey !== agentKey;
  }
  return !!entry.matchedKey && entry.matchedKey !== agentKey && !absentExpected;
}

/**
 * Whether the router shows the step done, and if not, what it shows instead.
 *
 * `heard` and `settings` never pass here: the operator passes them with I found it and Finish.
 */
export function checkPracticeStep(step: VoicePracticeStepId, observation: PracticeObservation, input: "speech" | "typing" = "speech", wakeWord?: string): PracticeCheck {
  const agentKey = taskSpokenNameKey(observation.agentTaskId);
  const absentKey = taskSpokenNameKey(observation.absentTaskId);
  const entries = since(observation);
  const toAgent = (entry: HeardEntry) => entry.matchedKey === agentKey;
  const delivered = (entry: HeardEntry) => toAgent(entry) && DELIVERED.has(entry.outcome);
  const misses = entries.filter(entry => missed(step, entry, agentKey, absentKey));
  const short = (waiting: string | null): PracticeCheck => ({ passed: false, miss: misses[0] ?? null, misses: misses.length, waiting });
  switch (step) {
    case "address": {
      const sent = entries.find(entry => delivered(entry) && !entry.resendOf && entry.rule !== "voice-answer");
      if (sent) return { passed: true };
      return short(entries.some(entry => toAgent(entry) && entry.outcome === "pending") ? "The card is counting down." : null);
    }
    case "cancel": {
      const cancelled = entries.find(entry => toAgent(entry) && entry.outcome === "cancelled");
      const spoken = entries.some(entry => entry.rule === "cancel" && entry.outcome === "control");
      if (cancelled && spoken) return { passed: true };
      const verb = input === "typing" ? "type" : "say";
      if (entries.some(delivered)) return short(`That one was sent before the cancel. Try again, and ${verb} cancel while the card counts down.`);
      return short(entries.some(entry => toAgent(entry) && entry.outcome === "pending") ? `Now ${verb} cancel.` : null);
    }
    case "focus": {
      const focused = observation.focusedAt !== null && observation.focusedAt >= observation.since;
      if (focused && observation.draftSentAt !== null && observation.draftSentAt >= observation.focusedAt!) return { passed: true };
      return short(focused ? `The box has the caret. ${input === "typing" ? "Type" : wakeWord === undefined ? "Speak" : `Say “${wakeWord}” and`} a short draft, then press Enter or choose Send.` : null);
    }
    case "reply": {
      const asked = entries.find(delivered);
      // The reply must answer a turn delivered after the question was asked, not an earlier one.
      if (asked && observation.replies.some(reply => reply.answering !== null && reply.answering >= asked.time)) return { passed: true };
      return short(asked ? "Delivered. Waiting for the answer." : null);
    }
    case "resend": {
      const resent = entries.find(entry => delivered(entry) && entry.resendOf);
      if (resent) return { passed: true };
      const lost = entries.some(entry => entry.matchedKey === absentKey && entry.outcome === "not-running");
      return short(lost ? "Nobody received that. Now send it on." : null);
    }
    case "separator": {
      const parts = new Map<string, Set<string>>();
      for (const entry of entries) {
        const part = /^(.+):(\d+)$/u.exec(entry.id);
        if (!part || !delivered(entry)) continue;
        const capture = parts.get(part[1]!) ?? new Set<string>();
        capture.add(part[2]!);
        parts.set(part[1]!, capture);
      }
      if ([...parts.values()].some(capture => capture.size >= 2)) return { passed: true };
      return short(null);
    }
    case "question": {
      // The agent's own thanks is the proof: a voice answer said without a name matches no agent
      // in Recently heard, and an answer submitted in the inbox is never heard at all.
      if (observation.answeredAt !== null && observation.answeredAt >= observation.since) return { passed: true };
      if (entries.some(entry => entry.rule === "voice-answer" && DELIVERED.has(entry.outcome))) return short("Answer sent. Waiting for the agent.");
      const asked = entries.some(entry => delivered(entry) && entry.rule !== "voice-answer");
      return short(asked ? "When the question opens in the inbox, answer it with the option." : null);
    }
    case "heard":
    case "settings":
      return short(null);
  }
}

/** The number of misses after which the page offers Skip and typing. */
export const PRACTICE_MISSES_BEFORE_HELP = 3;
