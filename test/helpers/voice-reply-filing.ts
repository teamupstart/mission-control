import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { claimNextPendingTurn, createPendingTurn, openDb, retireDeliveredPendingTurnKey } from "../../src/server/db.ts";
import { bindWrittenReply, stageWrittenReply } from "../../src/server/voice/direct-answer-records.ts";
import { toMessage } from "../../src/server/harness/claude/transcript.ts";
import type { AnnouncementJob, AnnouncementOutcome } from "../../src/server/voice/speech.ts";
import type { ServerEvent } from "../../src/shared/types.ts";
import type { VoiceConfig } from "../../src/shared/voice.ts";

// The Replies filing harness (`voice-inbox-replies`): a registry with one Claude session, a
// `ReplyManager` on a test clock and timers, and the speech manager's admission captured, so a
// test delivers, stages and confirms requests through the real confirmation point
// (`admitWrittenAnswer`) and plays each final line's outcome itself.

const { applyFeatureFlagIntent } = await import("../../src/server/feature-flags/index.ts");
const { setVoiceConfig } = await import("../../src/server/voice/config.ts");
const { voiceStateStore } = await import("../../src/server/voice/state.ts");
const { admitWrittenAnswer } = await import("../../src/server/voice/direct-answer-playback.ts");
const { ReplyManager } = await import("../../src/server/voice-replies.ts");
const { Registry } = await import("../../src/server/registry.ts");

export const FLAGS = ["voice", "voice-spoken-replies", "voice-inbox-replies"] as const;
export const DEFAULT_REPLIES: Partial<VoiceConfig["spokenReplies"]> = {
  directAnswers: true, completionAcknowledgment: true, scope: "addressed", intent: "questions",
  replyFiling: "unspoken", replyScope: "voice-and-cued", replyRetentionDays: 7,
};

export function setFlags(enabled: boolean) {
  for (const id of FLAGS) applyFeatureFlagIntent({ kind: "flag", id, enabled });
}

export interface Fixture {
  registry: InstanceType<typeof Registry>;
  replies: InstanceType<typeof ReplyManager>;
  sessionId: string;
  identity: string;
  jobs: AnnouncementJob[];
  events: ServerEvent[];
  /** Whether the speech manager admits the next final line. */
  admit: { value: boolean };
  clock: { now: number };
  timers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
}

let sequence = 0;
export async function fixture(t: TestContext, replies: Partial<VoiceConfig["spokenReplies"]> = {}): Promise<Fixture> {
  setFlags(true);
  t.after(() => setFlags(false));
  setVoiceConfig({ muted: false, speech: { playback: true }, spokenReplies: { ...DEFAULT_REPLIES, ...replies } });
  openDb().exec("DELETE FROM voice_replies; DELETE FROM reply_mutes; DELETE FROM voice_announcements");
  const registry = new Registry();
  const sessionId = `sdk:replies-${++sequence}`;
  registry.registerSdkSession({ id: sessionId, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: `replies-${sequence}` });
  const identity = registry.operatorReplyIdentity(sessionId)!;
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  const jobs: AnnouncementJob[] = [];
  const admit = { value: true };
  t.mock.method(voiceStateStore.speech, "open", (_purpose: string, _text: string, _card: null, job: AnnouncementJob) => {
    if (!admit.value) return null;
    jobs.push(job);
    return { id: `job-${jobs.length}` };
  });
  const events: ServerEvent[] = [];
  t.after(registry.subscribe(event => events.push(event)));
  const clock = { now: Date.now() };
  const timers: Fixture["timers"] = [];
  const manager = new ReplyManager(registry, {
    now: () => clock.now,
    timers: { set: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
      clear: timer => { (timer as Fixture["timers"][number]).cleared = true; } },
    speech: () => ({ open: (...args: Parameters<typeof voiceStateStore.speech.open>) => voiceStateStore.speech.open(...(args as [never, never, never, never])) }),
    speakerUnavailable: () => null,
  });
  t.after(() => manager.stop());
  return { registry, replies: manager, sessionId, identity, jobs, events, admit, clock, timers };
}

export interface Request {
  kind?: "information" | "work";
  channel?: "voice" | "typed";
  takeaway?: string;
  covers?: boolean;
  /** The written final. */
  written?: string;
  /** Leave the request staged and unconfirmed. */
  confirm?: boolean;
}

/** Deliver, stage and confirm one operator request, as the outbox, `spoken_reply` and the scan do. */
export function request(f: Fixture, id: string, options: Request = {}): () => void {
  const { kind = "information", channel = "voice", takeaway, covers, written = "CI passed on the branch.", confirm = true } = options;
  createPendingTurn({ noteKey: f.sessionId, id, text: "Did CI pass?", now: Date.now(),
    operatorTarget: { sessionId: f.sessionId, answerPolicy: kind === "information" ? "questions" : null } });
  const turn = claimNextPendingTurn(f.sessionId, Date.now())!;
  retireDeliveredPendingTurnKey(id, turn.revision, Date.now(), null, f.sessionId, f.identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = ? WHERE request_id = ?").run(channel, id);
  const reply = { requestId: id, kind, final: true, ...(takeaway && { takeaway }), ...(covers && { covers }) } as const;
  const receipt = stageWrittenReply(f.sessionId, f.identity, reply)?.receipt;
  f.replies.stage(f.sessionId, id, { takeaway, covers });
  const settle = () => {
    const native = toMessage({ type: "assistant", uuid: id + "-final", message: { role: "assistant",
      content: written + (receipt ? "\n\n[mission-control:final receipt=" + receipt + "]" : ""), stop_reason: "end_turn" } })!;
    assert.equal(bindWrittenReply(f.identity, native), id);
    admitWrittenAnswer(f.registry, f.sessionId, id, "receipt", { recordId: id + "-final", text: written }, f.replies);
  };
  if (confirm) settle();
  return settle;
}

/** Play the captured final line: render it as the manager would, hand it off, then end it. */
export function play(job: AnnouncementJob, outcome: AnnouncementOutcome, handedOff = true): string {
  const line = job.render();
  const tail = job.tail?.();
  if (handedOff) job.handedOff?.();
  job.settled?.(outcome);
  return tail ? line + " " + tail : line;
}

export function state(id: string): string | undefined {
  return (openDb().prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(id) as { state: string } | undefined)?.state;
}

export const listed = (f: Fixture) => f.replies.list().map(reply => reply.id);
