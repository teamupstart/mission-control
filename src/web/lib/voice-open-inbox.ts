import type { ServerEvent } from "@shared/types.ts";
import type { InboxOpen } from "./inbox-split.ts";

export type VoiceOpenInboxEvent = Extract<ServerEvent, { type: "voice_open_inbox" }>;

export function inboxForConversation(current: InboxOpen | null, sessionId: string | null): InboxOpen {
  return current ?? (sessionId ? { focusSessionId: sessionId, sessionTargeted: true } : { focusSessionId: null });
}

export function listenForVoiceOpenInbox(target: EventTarget, windowId: string, openInbox: () => void): () => void {
  const receive = (event: Event) => {
    const command = (event as CustomEvent<VoiceOpenInboxEvent>).detail;
    if (command.windowId !== windowId) return;
    if (command.dictation) target.dispatchEvent(new CustomEvent("voice-dictation-retract", { detail: command.dictation }));
    openInbox();
  };
  target.addEventListener("voice-open-inbox", receive);
  return () => target.removeEventListener("voice-open-inbox", receive);
}
