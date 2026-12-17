import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { VoiceConversationCoordinator, type ConversationPorts } from "../../src/server/voice/conversation.ts";
import { voiceStateOff, type VoiceState } from "../../src/shared/voice.ts";
import { VoiceUtteranceSchema } from "../../src/shared/voice-routing.ts";

/** Exercise real request registration and retirement without a desktop listener. */
export function conversationRequest(t: TestContext, registry: ConversationPorts["registry"],
  sessionId: string, id: string, text: string, submit: ConversationPorts["submit"],
  speech: ConversationPorts["speech"] = () => ({ open: () => null, stopAll() {} })) {
  const call = new VoiceConversationCoordinator({
    registry, submit,
    state: (): VoiceState => ({ ...voiceStateOff(), mode: "waiting-for-key", conversation: call.projection(null) }),
    listener: () => "fixture", hostNowUs: () => 1, unavailable: () => null, operatorName: () => "",
    speech, publish() {}, retract() {},
  });
  t.after(() => call.dispose());
  assert.equal(call.change({ action: "start", generation: call.epoch, sessionId }), null);
  const utterance = VoiceUtteranceSchema.parse({ id, text, capturedAt: Date.now(), backend: "fluidaudio" });
  const turn = call.input.complete(2, 3, utterance, "fixture", call.epoch, call.current);
  assert.ok(turn);
  assert.ok(call.accept(turn, null));
  return call;
}
