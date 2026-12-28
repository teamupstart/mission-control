import { type SpokenWorkUpdate, DIRECT_ANSWER_FALLBACK, longAnswerLevel, spokenAnswerLine } from "@shared/voice-direct-answers.ts";
import type { HeldLineKind } from "@shared/voice-call-holds.ts";
import { VOICE_FLAG, type VoiceConfig } from "@shared/voice.ts";
import { ANNOUNCEMENT_FRESH_MS, announcementKey, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import type { ReplySpokenVersion } from "@shared/voice-replies.ts";
import type { Registry } from "../registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import type { ReplyFiling } from "../voice-replies.ts";
import { resolveSpeaker } from "./announcements.ts";
import type { VoiceConversationCoordinator } from "./conversation.ts";
import { extractConversationBlock } from "./conversation-answer.ts";
import { getVoiceConfig } from "./config.ts";
import { answerLengthEnabled, spokenFinalEligibility } from "./direct-answer-policy.ts";
import { DictationFreshness } from "./dictation-freshness.ts";
import { liveWorkRequest, recordWorkStart, takeWrittenAnswer, verifiedAnswerDelivery, workStartCurrent, workStartHandoffReady, type WrittenFinal, type WrittenFinalEvidence } from "./direct-answer-records.ts";
import type { AnnouncementJob } from "./speech.ts";
import { speakerStore } from "./speakers.ts";
import { voiceStateStore } from "./state.ts";

/** What the final-slot line adds: its longer budget, and for the Replies owner words after the line, held proof and its outcome. */
type FinalHooks = Pick<AnnouncementJob, "budget" | "tail" | "handedOff" | "settled" | "heldProof" | "onHeld" | "freshness">;

/** Queue one start or final line. True when the speech manager admitted it. */
function enqueue(registry: Registry, sessionId: string, requestId: string,
  row: { resident_run_id: string | null; caller_identity: string }, at: number,
  event: "start" | "final", kind: HeldLineKind, currentLine: (settings: VoiceConfig["spokenReplies"]) => string | null,
  refreshPolicy?: () => void, hooks: FinalHooks = {}): boolean {
  const speaker = resolveSpeaker(registry, speakerStore, { sessionId });
  const freshness = hooks.freshness ?? new DictationFreshness();
  const baseExpiresAt = at + ANNOUNCEMENT_FRESH_MS;
  const valid = (alreadyDelivered = false) => {
    const config = getVoiceConfig();
    return featureEnabled(VOICE_FLAG) && featureEnabled(VOICE_SPOKEN_REPLIES_FLAG)
      && config.speech.playback && currentLine(config.spokenReplies) !== null
      && (!row.resident_run_id || registry.listResidentRuns().some(run => run.id === row.resident_run_id))
      && registry.operatorReplyIdentity(sessionId) === row.caller_identity
      && (event !== "start" || workStartCurrent(requestId, alreadyDelivered))
      && freshness.isFresh(Date.now(), baseExpiresAt) && !speakerStore.muted(speaker.sourceKey)
      && voiceStateStore.speakerUnavailable(speaker.voiceId, undefined, true) === null;
  };
  refreshPolicy?.();
  if (!valid()) return false;
  return voiceStateStore.speech.open("announcement", "", null, {
    eventKey: announcementKey[event](speaker.sourceKey, requestId),
    checkHandoff: event === "start" ? () => {
      const session = registry.getSession(sessionId);
      return !!session && workStartHandoffReady(session, row.caller_identity, requestId);
    } : undefined,
    priority: event === "start" ? "background" : "interactive",
    voice: { engine: "neural", id: speaker.voiceId }, speaker: speaker.sourceKey, speakerName: speaker.name, kind,
    refreshPolicy, valid, render: () => currentLine(getVoiceConfig().spokenReplies) ?? "",
    ...hooks,
    freshness,
  }) !== null;
}

export function admitWorkStart(registry: Registry, sessionId: string, identity: string, requestId: string): boolean | "pending" {
  const call = voiceStateStore.conversation;
  const eligibility = call?.replyEligibility(sessionId, requestId);
  if (eligibility?.status === "pending") return "pending";
  if (eligibility?.status === "unconfirmed") return false;
  const session = registry.getSession(sessionId);
  const receipt = session && recordWorkStart(session, identity, requestId);
  if (receipt === "pending") return "pending";
  const cycle = session?.workCycle;
  if (receipt && receipt !== "duplicate" && cycle?.active && call?.current?.sessionId === sessionId &&
    (!receipt.conversation || (eligibility?.status === "eligible" && eligibility.generation === cycle.generation))) {
    call.work.start(cycle.generation, () => {
      if (receipt.conversation) {
        const liveGrant = call.replyEligibility(sessionId, requestId);
        if (liveGrant?.status === "pending") return "pending";
        if (liveGrant?.status !== "eligible" || liveGrant.generation !== cycle.generation) return false;
      }
      const live = registry.getSession(sessionId);
      return !!live && workStartHandoffReady(live, identity, requestId);
    });
  } else if (receipt && receipt !== "duplicate" && !receipt.conversation) enqueue(registry, sessionId, requestId, receipt, Date.now(), "start", "update",
    settings => settings.workStarted ? "I’m on it." : null);
  return !!receipt;
}

/** Shared by every authenticated harness. Only a live call can consume a milestone. */
export function admitWorkUpdate(registry: Registry, sessionId: string, identity: string, requestId: string,
  update: SpokenWorkUpdate) {
  const call = voiceStateStore.conversation;
  const target = call?.current;
  if (!call || !target || target.sessionId !== sessionId || target.identity !== identity) return false;
  const cycle = registry.getSession(sessionId)?.workCycle;
  const ready = () => {
    const eligibility = call.replyEligibility(sessionId, requestId);
    if (eligibility?.status === "pending") return "pending";
    if (eligibility?.status === "unconfirmed" || !cycle?.active) return false;
    const session = registry.getSession(sessionId);
    return call.current === target && !!session && session.workCycle?.generation === cycle.generation &&
      liveWorkRequest(session, identity, requestId, eligibility?.status === "eligible" && eligibility.generation === cycle.generation);
  };
  const result = ready();
  return result === true && cycle ? call.work.progress(cycle.generation, update, ready) : result;
}

/** How the Replies owner learns of a confirmed final. Absent, nothing is filed and lines are unchanged. */
export interface WrittenAnswerReplies {
  /**
   * `queuedLine` is the takeaway line Phase 1 kept for the request, the one the final line speaks;
   * `queuedAnswer` the longer spoken answer kept beside it (`voice-answer-length`), or null.
   */
  confirm(
    sessionId: string,
    requestId: string,
    final: WrittenFinal,
    evidence: WrittenFinalEvidence,
    queuedLine: string,
    queuedAnswer?: string | null,
    options?: { conversation?: boolean; coverageText?: string },
  ): ReplyFiling | null;
}

/**
 * Called once, after the transcript owner consumes the verified native final. `final` carries the
 * confirmed text, which only the Replies owner reads and stores; nothing here logs it.
 *
 * While `voice-inbox-replies` is on, `replies` decides whether the written reply is filed in the
 * inbox (decisions D1, D2, O1): at once when no final-slot line is admitted, or once that line's
 * outcome is known. The generic cue then says where the reply is, and a takeaway that does not
 * carry the whole reply is followed by "More is in your inbox.". With it off every line is unchanged.
 */
export function admitWrittenAnswer(registry: Registry, sessionId: string, requestId: string, evidence: WrittenFinalEvidence,
  final: WrittenFinal, replies?: WrittenAnswerReplies, conversation?: () => Pick<VoiceConversationCoordinator, "final"> | undefined): void {
  const row = verifiedAnswerDelivery(sessionId, requestId);
  const { line, spokenAnswer } = takeWrittenAnswer(requestId);
  if (!row) return;
  // A conversation grant never falls through to ordinary playback, including after restart.
  if (row.answer_policy === "conversation") {
    const call = conversation?.();
    const verified = row.staged_at !== null && Date.now() - row.staged_at < ANNOUNCEMENT_FRESH_MS &&
      evidence !== "turn-only" && evidence !== "unstaged-single-input";
    // Covers attests only the words actually offered for playback. Parse the validated <spoken>
    // transport block once for both written coverage and conversation playback.
    const parsed = verified && call ? extractConversationBlock(final.text) : null;
    const summary = parsed?.line ?? null;
    const coverageText = parsed?.strippedText ?? final.text;
    const filing = replies?.confirm(sessionId, requestId, final, evidence, summary ?? "", null, {
      conversation: true,
      coverageText,
    }) ?? null;
    if (!call) return filing?.file("not-admitted");
    return call.final(sessionId, requestId, row.caller_identity, verified ? final.text : null, filing, row.staged_at ?? undefined, summary);
  }
  const filing = replies?.confirm(sessionId, requestId, final, evidence, line, spokenAnswer) ?? null;
  let admitted = false;
  // An ordinary single-input final settles the written reply and supersedes a queued start.
  // Enabling completion after staging cannot turn that ownership check into a prose verification.
  // An unstaged request has no reply kind, so its final speaks nothing either.
  if (evidence !== "turn-only" && evidence !== "unstaged-single-input" && row.staged_at !== null && row.reply_kind) {
    const eligible = spokenFinalEligibility(row.answer_policy, row.reply_kind);
    const refreshPolicy = () => {
      // Opting out retires that category for this final, even if its sibling keeps the job queued.
      const settings = getVoiceConfig().spokenReplies;
      eligible.directAnswers &&= settings.directAnswers;
      eligible.completionAcknowledgment &&= settings.completionAcknowledgment;
    };
    // The written final starts the completion window. The answer keeps its proposal's deadline.
    // Both share one bounded active-dictation freshness tracker with VoiceSpeechManager and ReplyManager.
    const verifiedAt = Date.now();
    const answerExpiresAt = row.staged_at + ANNOUNCEMENT_FRESH_MS;
    const freshness = new DictationFreshness();
    // Spoken answer length (D9): the agent's longer spoken answer, at the level recorded at
    // delivery, checked once here. It is offered only while the preview is on and only to a
    // listener that plays parts; otherwise the brief takeaway stands in, then the generic cue.
    const level = longAnswerLevel(row.answer_level);
    const longLine = spokenAnswerLine(spokenAnswer, level);
    const longUsable = () => longLine !== null && answerLengthEnabled() && voiceStateStore.speechParts();
    // Which version the line renders now: the spoken answer, the takeaway, or the generic cue.
    let rendered: ReplySpokenVersion = "cue";
    const current = () => {
      const fresh = freshness.isFresh(Date.now(), answerExpiresAt);
      if (eligible.directAnswers && fresh) {
        if (longUsable()) {
          rendered = "spoken-answer";
          return longLine;
        }
        rendered = line === DIRECT_ANSWER_FALLBACK ? "cue" : "takeaway";
        return rendered === "cue" && filing ? filing.cue : line;
      }
      // A work final at Detailed or Extended speaks the agent's own account of what it did and
      // what is blocked, but only while Direct answers is on too: with it off the completion slot
      // names no content. The daemon adds no outcome words of its own.
      if (eligible.completionAcknowledgment && row.reply_kind === "work" && fresh && getVoiceConfig().spokenReplies.directAnswers && longUsable()) {
        rendered = "spoken-answer";
        return longLine;
      }
      rendered = "cue";
      return eligible.completionAcknowledgment ? filing?.cue ?? DIRECT_ANSWER_FALLBACK : null;
    };
    // Waiting is recorded before the line can play, so a restart mid-line files the reply. A call
    // that holds the line (open answers null) or stops it mid-play leaves it not fully spoken: it files.
    filing?.wait(freshness);
    // Held for a call, the final of a task reads as done; an answer to anything else, as a reply.
    admitted = enqueue(registry, sessionId, requestId, row, verifiedAt, "final", row.reply_kind === "work" ? "done" : "reply",
      current, refreshPolicy, {
        freshness,
        // Read with the line it renders, so only the spoken answer is held to the longer budget.
        budget: () => rendered === "spoken-answer" ? level : null,
        ...(filing && {
          tail: () => filing.tail(rendered),
          // The handoff check renders the line just before this, so `rendered` names what was said.
          handedOff: () => filing.handedOff(rendered),
          settled: outcome => filing.settled(outcome),
          heldProof: renderedLine => filing.heldProof?.(rendered, renderedLine) ?? null,
          onHeld: (heldLineId, hasProof) => filing.held?.(heldLineId, hasProof),
        }),
      });
  }
  // Not queued (not eligible, playback off, speaker muted, a call, a missing voice, a stale line) or
  // refused at admission: nothing will be heard, so the reply files now.
  if (!admitted) filing?.file(evidence === "unstaged-single-input" ? "unstaged" : "not-admitted");
  // Withdrawing the active start promotes the next job immediately. Queue the interactive final first.
  if (row.work_started_at !== null) {
    const speaker = resolveSpeaker(registry, speakerStore, { sessionId });
    voiceStateStore.speech.withdrawUnplayed(announcementKey.start(speaker.sourceKey, requestId));
  }
}
