import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderSwiftInboxGrammar, swiftInboxGrammar } from "../scripts/voice-inbox-grammar.ts";
import { matchesVoiceInboxCommand } from "../src/shared/voice-inbox-command.ts";
import { inboxForConversation, listenForVoiceOpenInbox, type VoiceOpenInboxEvent } from "../src/web/lib/voice-open-inbox.ts";
import type { InboxOpen } from "../src/web/lib/inbox-split.ts";

test("Inbox matches only the whole utterance after leading hesitation or noise", () => {
  for (const text of ["inbox", "uh inbox", "Um, “INBOX!”", "hmm… uh, inbox.", "♪ inbox", "[noise] inbox", "The. Inbox."]) {
    assert.equal(matchesVoiceInboxCommand(text), true, text);
  }
  for (const text of ["Echo, check the inbox", "the inbox", "open inbox", "inbox please", "uh inbox settings", "inboxes", "inbox's", "in-box", "uh um hm inbox", "um-uh, inbox", "inbox bagel"]) {
    assert.equal(matchesVoiceInboxCommand(text), false, text);
  }
});

test("Inbox accepts stray letter noise while ordinary words and acronyms still route normally", () => {
  for (const text of ["bzz inbox", "Bzzt. Inbox.", "zzzt. Inbox.", "BZZZT inbox", "shh, Inbox!", "psst inbox", "Uh, zzzt. Inbox."]) {
    assert.equal(matchesVoiceInboxCommand(text), true, text);
  }
  for (const text of ["Open. Inbox.", "Echo, inbox", "CSS inbox", "SSH inbox", "bzz inbox please", "Echo, bzz inbox",
    "ZZZT INBOX please", "Echo, zzzt. Inbox."]) {
    assert.equal(matchesVoiceInboxCommand(text), false, text);
  }
});

test("Inbox accepts repeated-consonant noise outside the short-noise patterns", () => {
  assert.equal(matchesVoiceInboxCommand("frrr inbox"), true);
});

test("Inbox requires a token boundary between a filler and the command", () => {
  assert.equal(matchesVoiceInboxCommand("uh inbox"), true);
  for (const connector of ["-", "\u2010", "\u2011", "_", "__", "\u203f"]) {
    const token = `uh${connector}inbox`;
    assert.equal(matchesVoiceInboxCommand(token), false, token);
    assert.equal(matchesVoiceInboxCommand(token + "!"), false, token + "!");
  }
});

test("Inbox keeps apostrophe-connected words intact and accepts quoted commands", () => {
  for (const text of ["uh'inbox", "uh'inbox!", "uh’inbox", "uh’inbox!"]) {
    assert.equal(matchesVoiceInboxCommand(text), false, text);
  }
  for (const text of ["'Inbox!'", "‘Inbox!’", "uh 'Inbox!'", "uh ‘Inbox!’", "‘uh’ Inbox"]) {
    assert.equal(matchesVoiceInboxCommand(text), true, text);
  }
});

test("the native Inbox grammar is generated from the daemon matcher", () => {
  assert.equal(readFileSync(swiftInboxGrammar, "utf8"), renderSwiftInboxGrammar());
});

test("the dashboard opens its Inbox on the conversation and keeps an open Inbox selection", () => {
  const window = new EventTarget();
  const inbox: { open: InboxOpen | null; retracted: unknown } = { open: null, retracted: null };
  window.addEventListener("voice-dictation-retract", event => {
    assert.equal(inbox.open, null, "retract the preview before opening the Inbox");
    inbox.retracted = (event as CustomEvent).detail;
  });
  const stop = listenForVoiceOpenInbox(window, "mine", () => { inbox.open = inboxForConversation(inbox.open, "session"); });
  const send = (windowId: string, dictation?: VoiceOpenInboxEvent["dictation"]) => {
    window.dispatchEvent(new CustomEvent<VoiceOpenInboxEvent>("voice-open-inbox", { detail: { type: "voice_open_inbox", windowId, dictation } }));
  };
  send("other");
  assert.equal(inbox.open, null);
  const phrase = { target: "draft", capture: "speech" };
  send("mine", phrase);
  assert.deepEqual(inbox.retracted, phrase);
  assert.deepEqual(inbox.open, { focusSessionId: "session", sessionTargeted: true });
  const existing = { focusSessionId: "other-session", focusItemId: "question" };
  inbox.open = existing;
  send("mine");
  assert.equal(inbox.open, existing);
  assert.deepEqual(inboxForConversation(null, null), { focusSessionId: null });
  stop();
  inbox.open = null;
  send("mine");
  assert.equal(inbox.open, null);
});
