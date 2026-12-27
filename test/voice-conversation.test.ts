import assert from "node:assert/strict";
import test from "node:test";
import { mkMemberSession, mkSession, mkTaskSummary } from "./helpers/session-fixture.ts";
import { VoiceConversationCoordinator, type ConversationPorts, type PlaybackObservation } from "../src/server/voice/conversation.ts";
import { ConversationListener, conversationCommand, listenerBlock } from "../src/server/voice/conversation-listener.ts";
import { conversationBlock, conversationGuidance } from "../src/server/voice/conversation-answer.ts";
import { speakerStore } from "../src/server/voice/speakers.ts";
import type { AnnouncementJob, VoiceSpeechManager } from "../src/server/voice/speech.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import { VOICE_PREFIX_FILLERS, VOICE_PREFIX_OPENERS } from "../src/shared/voice-heard-words.ts";
import type { ResidentRunSummary } from "../src/shared/residents.ts";
import { canonicalVoiceState, voiceStateOff, type VoiceState } from "../src/shared/voice.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import { announcementKey } from "../src/shared/voice-announcements.ts";
import { VOICE_TURN_PREFIX } from "../src/shared/voice-delivery.ts";
import { VoiceUtteranceSchema } from "../src/shared/voice-routing.ts";

const name = (sessionId: string, name: string): SpokenName => ({
  key: "task:" + sessionId, name, sessionId, taskId: sessionId, role: "test", agent: "claude",
  kind: "session", colorId: null, state: "running",
});
const roster = [name("a", "Finch"), name("b", "Luna")];
const utterance = (id: string, text: string) => VoiceUtteranceSchema.parse({ id, text, backend: "sherpa-onnx", capturedAt: 20 });

function fixture(t: test.TestContext) {
  const sessions = [
    mkMemberSession({ id: "a", name: "Finch", state: "working" }),
    mkSession({ id: "b", name: "Luna", runtime: "sdk", state: "idle", task: mkTaskSummary({ id: "resident-task" }) }),
    mkSession({ id: "c", runtime: "sdk", state: "idle", task: null }),
  ];
  const runs = [{ id: "launch", taskId: "resident-task", profileId: "resident", settings: {
    identity: { voice: "pinned", name: "Luna" },
  } }] as ResidentRunSummary[];
  const events: Array<AnnouncementJob & { jobId: string | null }> = [];
  const rows: string[][] = [];
  let notify!: (event: ServerEvent) => void;
  let time = 1;
  const env = { listener: "mic", block: null as string | null, identity: "episode", operator: "Avery", stops: 0, refusePlayback: false };
  const ports: ConversationPorts = {
    registry: {
      getSession: id => sessions.find(session => session.id === id),
      getTask: id => id === "resident-task" ? { sessionId: "b" } as ReturnType<ConversationPorts["registry"]["getTask"]> : undefined,
      listResidentRuns: () => runs,
      actionablePendingReviews: () => [],
      operatorReplyIdentity: id => id + env.identity,
      subscribe(listener) { notify = listener; return () => {}; },
    },
    state: (): VoiceState => ({ ...voiceStateOff(), mode: "waiting-for-key", roster, conversation: call.projection(env.block) }),
    listener: () => env.listener, hostNowUs: () => ++time, operatorName: () => env.operator,
    unavailable: () => null, publish() {}, retract() {},
    speech: () => ({
      open: ((_purpose: string, _words: string, _card: null, job: AnnouncementJob) => {
        const opened = env.refusePlayback ? null : { id: String(events.length + 1) };
        events.push({ ...job, jobId: opened?.id ?? null });
        return opened;
      }) as VoiceSpeechManager["open"],
      stopAll() { env.stops++; },
    }),
    submit(turn, queued) {
      rows.push([turn.sessionId!, turn.utterance.text]);
      queued(turn.utterance.id);
      call.queueNotice(turn.sessionId!, turn.utterance.id, "queued", () => true);
      return "accepted";
    },
  };
  const call = new VoiceConversationCoordinator(ports);
  t.after(() => call.dispose());
  const start = (sessionId: string, generation = call.epoch) => call.change({ action: "start", generation, sessionId });
  const input = (id: string, text = "Steve, stop and resend") =>
    call.input.complete(++time, time, utterance(id, text), env.listener, call.epoch, call.current)!;
  return { call, env, events, rows, input, start, ports, remove: (id: string) => notify({ type: "session_remove", id }) };
}

test("one owner across terminal ensemble and SDK resident, no stale switch, failed switch preserves it, removal retires it", t => {
  const { call, env, start, rows, events, input, ports, remove } = fixture(t);
  const pending = call.epoch;
  call.availability(true);
  call.availability(false);
  call.availability(true);
  assert.ok(start("b", pending), "an idle start cannot survive flag removal");
  const idle = canonicalVoiceState(ports.state());
  assert.equal(start("a"), null);
  assert.notEqual(canonicalVoiceState(ports.state()), idle);
  assert.equal(events[0]?.render(), "Finch here. I’m working.");
  assert.equal(start("a"), null);
  assert.equal(events.length, 1);
  const old = call.epoch;
  const capture = input("one");
  assert.ok(start("missing"));
  assert.equal(call.epoch, old);
  assert.equal(call.accept(capture, null), true);
  assert.deepEqual(rows, [["a", "Steve, stop and resend"]]);
  assert.equal(events.at(-1)?.render(), "Your message is queued.");
  assert.match(call.guidance("a", "one")!, /Avery/);
  const midHold = input("middle");
  assert.equal(start("b"), null);
  assert.equal(events.at(-1)?.speaker, "resident:resident");
  assert.equal(events.at(-1)?.voice.id, "pinned");
  assert.equal(call.accept(midHold, null), false);
  assert.equal(call.guidance("a", "one"), null);
  assert.ok(start("a", old));
  assert.equal(events[0]?.valid(), false);
  call.final("a", "one", "aepisode", "<spoken>Late.</spoken>", null);
  assert.equal(events.length, 3);
  assert.equal(rows.length, 1);
  remove("a");
  assert.equal(call.current?.sessionId, "b");
  remove("b");
  assert.equal(call.current, null);
  assert.equal(start("c"), null, "unnamed SDK session reached by button");
  env.identity = "replacement";
  call.revalidate();
  assert.equal(call.current, null);
});

for (const [mismatch, override] of [
  ["listener", { listener: "other-mic" }],
  ["session ID", { sessionId: "b" }],
  ["work identity", { identity: "a-previous-episode" }],
] as const) {
  test(`Finch rejects a turn with the wrong ${mismatch}, stays connected and submits one fresh turn`, t => {
    const { call, start, input, rows } = fixture(t);
    assert.equal(start("a"), null);
    const target = call.current!;
    const generation = call.epoch;
    const turn = input("foreign", "Do not send this.");
    assert.equal(turn.generation, generation);
    assert.equal(turn.sessionId, "a");
    assert.equal(turn.listener, target.listener);
    assert.equal(turn.identity, target.identity);

    assert.equal(call.accept({ ...turn, ...override }, null), false);
    assert.deepEqual(rows, []);
    assert.equal(call.current, target);
    assert.equal(call.epoch, generation);

    const fresh = input("current", "Check the build.");
    assert.equal(fresh.sessionId, target.sessionId);
    assert.equal(fresh.listener, target.listener);
    assert.equal(fresh.identity, target.identity);
    assert.equal(call.accept(fresh, null), true);
    assert.deepEqual(rows, [["a", "Check the build."]]);
  });
}

test("losing Finch's voice revokes the pending reply grant and requires an explicit restart", t => {
  const { call, start, input, ports } = fixture(t);
  assert.equal(start("a"), null);
  const { voiceId, generation } = call.current!;
  assert.ok(call.accept(input("pending"), null));
  assert.ok(call.guidance("a", "pending"));

  ports.unavailable = id => id === voiceId ? "Voice unavailable" : null;
  call.revalidate();
  assert.equal(call.current, null);
  assert.notEqual(call.epoch, generation);
  assert.equal(call.guidance("a", "pending"), null);

  const idle = call.projection(null);
  ports.unavailable = () => null;
  call.revalidate();
  assert.deepEqual(call.projection(null), idle);
  assert.equal(start("a"), null);
  assert.equal(call.projection(null).target?.sessionId, "a");
  assert.equal(call.guidance("a", "pending"), null);
});

test("listener replacement, unavailable voice, source mute, flag rollback and restart require a new start", t => {
  const { call, env, start, events, ports } = fixture(t);
  assert.equal(start("a"), null);
  env.listener = "new mic";
  call.revalidate();
  assert.equal(call.current, null);
  ports.unavailable = () => "Voice unavailable";
  assert.equal(start("a"), "Voice unavailable");
  ports.unavailable = () => null;
  assert.equal(start("a"), null);
  speakerStore.setMuted("session:a", true);
  assert.equal(events.at(-1)?.valid(), false);
  call.revalidate();
  speakerStore.setMuted("session:a", false);
  assert.equal(call.current, null);
  assert.equal(start("a"), null);
  env.block = "Turn on Spoken inbox announcements.";
  call.revalidate();
  assert.equal(start("b"), env.block);
  env.block = null;
  assert.equal(call.current, null);
  const restarted = new VoiceConversationCoordinator(ports);
  assert.notEqual(restarted.epoch, call.epoch);
  assert.equal(restarted.current, null);
  restarted.dispose();
  const state = ports.state();
  assert.match(listenerBlock(state, "device", false)!, /Push-to-talk/);
  assert.match(listenerBlock({ ...state, muted: true }, "device", false)!, /Unmute/);
  assert.match(listenerBlock(state, "device", true)!, /call/);
});

test("a multiword call sign matches phonetically without reserving a shorter prefix", () => {
  const captain = [name("a", "Captain Steve"), name("b", "Captain")];
  assert.deepEqual(conversationCommand("Talk to Captain Steven.", captain), { action: "start", sessionId: "a" });
  assert.deepEqual(conversationCommand("Hmm, Captain Steven, let's talk.", captain), { action: "start", sessionId: "a" });
  const openers = [name("a", "Well Done"), name("b", "Done")];
  assert.deepEqual(conversationCommand("Um, Well Done, let's talk.", openers), { action: "start", sessionId: "a" });
  assert.equal(conversationCommand("Talk to Captain about the build.", captain), null);
});

test("Sidekick, let’s talk takes the whole utterance after leading voice fillers", () => {
  const sidekick = [name("s", "Sidekick")];
  for (const text of ["Sidekick, let’s talk", "Um, Sidekick, let's talk.", "Hmm. Sidekick lets talk!", "Um, hmm, SIDE KICK LET’S TALK?"]) {
    assert.deepEqual(conversationCommand(text, sidekick), { action: "start", sessionId: "s" }, text);
  }
  for (const text of ["Let's talk", "Tell Sidekick, let's talk", "Sidekick, let's talk about tests", "Sidekick, um, let's talk", "Unknown, let's talk"]) {
    assert.equal(conversationCommand(text, sidekick), null, text);
  }
});

test("let’s talk strips fillers before choosing between Sidekick and Hmm Sidekick, but keeps meaningful openers", () => {
  const entries = [name("a", "Hmm Sidekick"), name("b", "Sidekick"), name("c", "Um Hmm Sidekick")];
  for (const text of ["Hmm Sidekick, let’s talk", "Um Hmm Sidekick, let's talk", "Hey, hmm Sidekick lets talk"]) {
    assert.deepEqual(conversationCommand(text, entries), { action: "start", sessionId: "b" }, text);
  }
  assert.deepEqual(conversationCommand("Talk to Hmm Sidekick.", entries), { action: "start", sessionId: "a" });
  const openers = [name("a", "Well Done"), name("b", "Done")];
  assert.deepEqual(conversationCommand("Hmm Well Done, let’s talk", openers), { action: "start", sessionId: "a" });
});

test("Hmm Sidekick is an exact fallback only when the stripped name has no match on the press roster", () => {
  const listener = new ConversationListener();
  const full = name("a", "Hmm Sidekick");
  const stripped = name("b", "Sidekick");
  const text = "Hmm Sidekick, let’s talk";
  const identity = (id: string) => id;
  listener.onset("full", [full], identity);
  listener.onset("other", [name("c", "Finch")], identity);
  for (const words of ["Hmm Side", "Hmm Sidekick", "Hmm Sidekick, let’s ta", text]) {
    assert.equal(listener.commandPreview("full", words), true, words);
    assert.equal(listener.commandPreview("other", words), false, words);
  }
  const start = { action: "start", sessionId: "a" };
  assert.deepEqual(listener.command("full", text, [full], identity), start);
  assert.deepEqual(conversationCommand("Um, Hmm Sidekick, let’s talk", [full]), start);
  const rejected = { action: "start", sessionId: null };
  assert.deepEqual(listener.command("other", text, [full], identity), rejected);
  assert.deepEqual(listener.command("full", text, [full, stripped], identity), rejected);
  assert.deepEqual(conversationCommand(text, [full, stripped, name("c", "Sidekick")]), rejected);
  assert.deepEqual(conversationCommand(text, [full, { ...stripped, state: "hibernated" }]), rejected);
  assert.equal(conversationCommand("Hmm Steven, let’s talk", [name("a", "Hmm Steve")]), null);
});

test("let’s talk uses the original call sign owner and never sends a switch or failed switch as a turn", t => {
  const { call, input, rows } = fixture(t);
  const release = (id: string, text: string, entries = roster) => {
    call.input.onset(id, roster, call.identity);
    return call.accept(input(id, text), call.input.command(id, text, entries, call.identity));
  };
  assert.ok(release("start", "Talk to Finch."));
  assert.equal(release("ambiguous", "Luna, let's talk.", [...roster, name("c", "Luna")]), false);
  assert.equal(release("replacement", "Hmm, Luna, let's talk.", [name("c", "Luna")]), false);
  assert.equal(call.current?.sessionId, "a");
  assert.ok(release("switch", "Um, Luna, let’s talk."));
  assert.equal(call.current?.sessionId, "b");
  const ordinary = "Finch, let's talk about the build.";
  assert.ok(release("message", ordinary));
  assert.ok(release("end", "End conversation."));
  assert.equal(call.current, null);
  assert.deepEqual(rows, [["b", ordinary]]);
});

test("Talk to Finch, let’s talk switches to the full call sign without sending a turn", t => {
  const { call, start, input, rows } = fixture(t);
  assert.equal(start("b"), null);
  const entries = [name("a", "Talk to Finch"), name("b", "Luna")];
  const text = "Talk to Finch, let’s talk";
  call.input.onset("switch", entries, call.identity);
  const command = call.input.command("switch", text, entries, call.identity);
  assert.ok(call.accept(input("switch", text), command));
  assert.deepEqual(rows, []);
  assert.equal(call.current?.sessionId, "a");
});

test("a matching talk to target takes precedence even when ambiguous or unavailable", () => {
  const text = "Talk to Finch lets talk";
  const suffix = name("a", "Talk to Finch");
  const prefix = name("b", "Finch lets talk");
  assert.deepEqual(conversationCommand(text, [suffix, prefix]), { action: "start", sessionId: "b" });
  const rejected = { action: "start", sessionId: null };
  assert.deepEqual(conversationCommand(text, [suffix, prefix, name("c", prefix.name)]), rejected);
  assert.deepEqual(conversationCommand(text, [suffix, { ...prefix, state: "hibernated" }]), rejected);
});

test("live preview matches Finch and the intact Captain L only on the press whose roster contains each name", () => {
  const listener = new ConversationListener();
  listener.onset("first", [name("a", "Finch")], () => "before");
  listener.onset("second", [name("b", "Captain L")], () => "after");
  const partial = "Hmm, Finch, let’s t";
  assert.equal(listener.commandPreview("first", partial), true);
  assert.equal(listener.commandPreview("second", partial), false);
  for (const words of ["Cap", "Captain", "Hmm, Captain", "Captain L"]) {
    assert.equal(listener.commandPreview("first", words), false, words);
    assert.equal(listener.commandPreview("second", words), true, words);
  }
  assert.equal(listener.commandPreview("second", "Captain ordered lunch"), false);
  assert.equal(listener.command("second", "Captain, let’s talk", [name("b", "Captain L")], () => "after"), null);
  assert.equal(listener.commandPreview("first", "Finch, let’s talk about the build"), false);
});

test("partial leading fillers and openers protect the draft but require complete words on release", () => {
  const listener = new ConversationListener();
  const entries = [name("s", "Sidekick")];
  listener.onset("hold", entries, () => "episode");
  for (const word of [...VOICE_PREFIX_FILLERS, ...VOICE_PREFIX_OPENERS]) {
    for (let i = 1; i < word.length; i++) {
      const partial = word.slice(0, i);
      assert.equal(listener.commandPreview("hold", partial), true, partial);
      assert.equal(listener.commandPreview("hold", "Um, " + partial), true, partial);
    }
  }
  assert.equal(listener.commandPreview("hold", "Hurry up"), false);
  assert.equal(listener.commandPreview("hold", "Um, hurry up"), false);
  assert.equal(conversationCommand("H Sidekick, let’s talk", entries), null);
  assert.equal(listener.commandPreview("hold", "Welcome back"), false);
  assert.equal(conversationCommand("Wel Sidekick, let’s talk", entries), null);
  assert.deepEqual(conversationCommand("Well, Sidekick, let’s talk", entries), { action: "start", sessionId: "s" });
});

test("filler-only previews protect the draft until a name or ordinary dictation follows", () => {
  const listener = new ConversationListener();
  const entries = [name("s", "Sidekick")];
  listener.onset("hold", entries, () => "episode");
  for (const text of ["Um", "Um, hmm", "Um, hmm,", "Um, hmm, uh."]) {
    assert.equal(listener.commandPreview("hold", text), true, text);
    assert.equal(conversationCommand(text, entries), null, text);
  }
  assert.equal(listener.commandPreview("hold", "Um, hmm, write this down"), false);
  assert.equal(listener.commandPreview("hold", "Um, hmm, Sidekick, let’s talk"), true);
});

test("every accepted name separator keeps a Sidekick preview out of dictation before let’s talk", () => {
  const listener = new ConversationListener();
  const entries = [name("s", "Sidekick")];
  listener.onset("hold", entries, () => "episode");
  for (const separator of [" ", ",", ".", ":", ";", "!", "?"]) {
    const address = "Sidekick" + separator;
    assert.equal(listener.commandPreview("hold", address), true, address);
    assert.equal(listener.commandPreview("hold", address + " let’s t"), true, address);
    assert.deepEqual(conversationCommand(address + " let’s talk", entries), { action: "start", sessionId: "s" });
  }
});

test("every prefix of each let’s talk spelling protects the draft and only the complete phrase starts a call", () => {
  const listener = new ConversationListener();
  listener.onset("hold", roster, () => "episode");
  for (const suffix of ["let’s talk", "let's talk", "lets talk"]) {
    for (let i = 1; i <= suffix.length; i++) {
      const text = "Um, Finch, " + suffix.slice(0, i);
      assert.equal(listener.commandPreview("hold", text), true, text);
      assert.deepEqual(conversationCommand(text, roster), i === suffix.length ? { action: "start", sessionId: "a" } : null, text);
    }
  }
});

test("whole controls use the onset roster and episode, duplicate key-up and retired presses cannot reach another owner", () => {
  const listener = new ConversationListener();
  assert.ok(listener.commandPreview("preview", "Talk t"));
  assert.ok(listener.commandPreview("preview", "end conver"));
  assert.equal(conversationCommand("Please talk to Finch.", roster), null);
  assert.equal(conversationCommand("Steve, send this to Finch.", roster), null);
  assert.deepEqual(conversationCommand("Talk to Finch!", roster), { action: "start", sessionId: "a" });
  assert.deepEqual(conversationCommand("end conversation.", roster), { action: "end" });
  for (const entries of [[...roster, name("c", "Finch")], [{ ...roster[0]!, state: "hibernated" as const }]]) {
    assert.deepEqual(conversationCommand("talk to Finch", entries), { action: "start", sessionId: null });
    assert.deepEqual(conversationCommand("Finch, let's talk", entries), { action: "start", sessionId: null });
  }
  const onset = (n: number, entries = roster) => listener.onset(`onset-${n}`, entries, () => "before");
  const command = (n: number, entries = roster, identity = "after") =>
    listener.command(`onset-${n}`, "talk to Finch", entries, () => identity);
  const rejected = { action: "start", sessionId: null };
  onset(1);
  assert.deepEqual(command(1, roster, "before"), { action: "start", sessionId: "a" });
  const reassigned = [name("c", "Finch")];
  assert.deepEqual(conversationCommand("talk to Finch", reassigned), { action: "start", sessionId: "c" });
  assert.deepEqual(command(1, reassigned, "before"), rejected);
  for (const entries of [roster, reassigned]) {
    assert.deepEqual(command(1, entries), rejected);
  }
  for (let i = 2; i <= 15; i++) onset(i);
  assert.deepEqual(command(1), rejected);
  onset(16);
  assert.deepEqual(command(1, roster, "before"), { action: "start", sessionId: "a" });
  assert.deepEqual(command(1), rejected);
  onset(17);
  assert.deepEqual(command(1, roster, "before"), rejected);
  assert.deepEqual(command(1, reassigned, "before"), rejected, "an evicted onset cannot address a replacement");
  assert.deepEqual(command(1), rejected);
  for (let i = 2; i <= 17; i++) assert.deepEqual(command(i), rejected, `onset ${i}`);

  // Only a fresh hold may address Finch's new owner.
  onset(18);
  onset(18, reassigned);
  assert.deepEqual(command(18, reassigned, "before"), rejected);
  onset(19, reassigned);
  assert.deepEqual(command(19, reassigned, "before"), { action: "start", sessionId: "c" });

  listener.interrupt(101, "playing");
  const release = (id: string, press: number) => listener.complete(press, press + 3, utterance(id, "hello"), "mic", "generation", null);
  assert.equal(release("a", 101)?.interruptedJob, "playing");
  assert.equal(release("b", 101), null);
  assert.equal(release("a", 102), null);
  const fresh = release("fresh", 106);
  assert.ok(fresh);
  assert.equal(fresh.interruptedJob, undefined);
  listener.retire(110);
  assert.equal(release("other", 109), null);
  assert.equal(release("at-cutoff", 110), null);
  assert.equal(release("after-cutoff", 111)?.pressedAtUs, 111);
});

test("talk to only switches on a roster match and delivers ordinary requests intact to Finch", t => {
  const { call, start, input, events, rows } = fixture(t);
  assert.equal(start("a"), null);
  const generation = call.epoch;
  const before = events.length;
  const release = (id: string, text: string, entries = roster) => {
    call.input.onset(id, entries, call.identity);
    const command = call.input.command(id, text, entries, call.identity);
    return call.accept(input(id, text), command);
  };

  assert.equal(release("ambiguous", "Talk to Luna.", [...roster, name("c", "Luna")]), false);
  assert.deepEqual(rows, []);
  assert.deepEqual(events.slice(before).map(job => job.render()), ["I couldn’t switch. Check the call sign and speaker."]);
  assert.equal(call.current?.sessionId, "a");
  assert.equal(call.epoch, generation);

  const requests = ["Talk to the team.", "Talk to the team tomorrow.", "Talk to support."];
  for (const [index, words] of requests.entries()) assert.ok(release(`request-${index}`, words), words);
  assert.deepEqual(rows, requests.map(words => ["a", words]));
  assert.equal(call.current?.sessionId, "a");
  assert.equal(call.epoch, generation);
});

test("63 and 64 releases reject duplicate presses and utterance IDs, and release 65 evicts only the oldest pair", () => {
  function history(size: number) {
    const listener = new ConversationListener();
    const release = (press: number, id: number) =>
      listener.complete(press, press + 3, utterance(`utterance-${id}`, "hello"), "mic", "generation", null);
    for (let i = 1; i <= size; i++) assert.ok(release(i, i));
    return release;
  }

  for (const size of [63, 64]) {
    const release = history(size);
    assert.equal(release(1, size + 1), null, `oldest press at ${size}`);
    assert.equal(release(size + 1, 1), null, `oldest utterance at ${size}`);
  }

  // Each successful probe evicts another entry, so use independent histories.
  const byPress = history(65);
  const byId = history(65);
  for (let i = 2; i <= 65; i++) {
    assert.equal(byPress(i, 65 + i), null, `retained press ${i}`);
    assert.equal(byId(65 + i, i), null, `retained utterance ${i}`);
  }
  assert.equal(byPress(1, 66)?.pressedAtUs, 1);
  assert.equal(byId(66, 1)?.utterance.id, "utterance-1");
});

test("a submission exception before queueing rejects the turn and speaks only the failure cue", t => {
  const { call, start, input, events, ports, rows } = fixture(t);
  assert.equal(start("a"), null);
  const before = events.length;
  ports.submit = () => { throw new Error("Queue write failed"); };
  assert.equal(call.accept(input("refused"), null), false);
  assert.deepEqual(rows, []);
  assert.equal(call.guidance("a", "refused"), null);
  assert.deepEqual(events.slice(before).map(job => job.render()), ["I couldn’t send that message."]);
});

test("a submission exception after outbox commit preserves acceptance and the committed reply grant", t => {
  const { call, start, input, ports, rows } = fixture(t);
  assert.equal(start("a"), null);
  const release = input("committed", "Check the build.");
  ports.submit = (turn, queued) => {
    rows.push([turn.sessionId!, turn.utterance.text]);
    queued(VOICE_TURN_PREFIX + turn.utterance.id);
    throw new Error("Observer failed after commit");
  };
  assert.equal(call.accept(release, null), true);
  assert.deepEqual(rows, [["a", "Check the build."]]);
  // Focused Inbox, on by default, asks a conversation answer to say whether it covers everything.
  assert.equal(call.guidance("a", VOICE_TURN_PREFIX + release.utterance.id), conversationGuidance("Avery", { covers: true }));
  assert.equal(call.guidance("a", release.utterance.id), null);
});

test("127 and 128 outstanding turns keep every grant, and turn 129 silences only the oldest request", t => {
  const { call, start, input, events } = fixture(t);
  assert.equal(start("a"), null);
  const ids = Array.from({ length: 129 }, (_, i) => `turn-${i + 1}`);
  const eligible = () => ids.filter(id => call.guidance("a", id) !== null);
  for (const id of ids.slice(0, 127)) assert.ok(call.accept(input(id), null));
  assert.deepEqual(eligible(), ids.slice(0, 127));
  assert.ok(call.accept(input(ids[127]!), null));
  assert.deepEqual(eligible(), ids.slice(0, 128));
  assert.ok(call.accept(input(ids[128]!), null));
  assert.deepEqual(eligible(), ids.slice(1));

  const before = events.length;
  call.final("a", ids[0]!, "aepisode", "First result.\n\n<spoken>The first build passed.</spoken>", null);
  assert.equal(events.length, before);
  call.final("a", ids[1]!, "aepisode", "Second result.\n\n<spoken>The second build passed.</spoken>", null);
  assert.deepEqual(events.slice(before).map(job => job.render()), ["The second build passed."]);
});

test("the final slot consumes one verified block, one correction at most, never the written body or an interrupted line", t => {
  const { call, start, input, events, ports } = fixture(t);
  assert.equal(start("a"), null);
  const generation = call.epoch;
  const observations: PlaybackObservation[] = [];
  call.observe(event => observations.push(event));
  call.accept(input("valid"), null);
  const final = "Four suites passed.\n\n<spoken>It passed. Ready. Any questions?</spoken>";
  assert.equal(call.requestCorrection("a", "valid", final), false);
  call.final("a", "valid", "aepisode", final, null);
  const job = events.at(-1)!;
  assert.equal(job.render(), "It passed. Ready. Any questions?");
  assert.deepEqual(observations, []);
  assert.ok(job.jobId);
  const identity = { jobId: job.jobId, eventKey: announcementKey.final("session:a", "valid"), generation };
  let nowUs = 1_000_000;
  ports.hostNowUs = () => nowUs;
  job.playbackStarted?.(job.jobId);
  const started = { ...identity, outcome: "started", atUs: nowUs };
  assert.deepEqual(observations, [started]);
  nowUs += 375_000;
  job.settled?.("stopped");
  assert.deepEqual(observations, [started, { ...identity, outcome: "stopped", atUs: nowUs }]);
  call.final("a", "valid", "aepisode", final, null);
  assert.equal(events.length, 3);
  call.accept(input("missing"), null);
  assert.equal(call.requestCorrection("a", "missing", "No speech."), true);
  assert.equal(call.requestCorrection("a", "missing", "No speech."), false);
  call.final("a", "missing", "aepisode", null, null);
  call.final("a", "missing", "aepisode", final, null);
  assert.equal(events.filter(event => event.render() === "I couldn’t get a spoken answer.").length, 1);
  console.log("Fake audio sequence", events.map(job => job.render()));
});

test("a verified conversation reply files once when playback cannot open", t => {
  const { call, start, input, events, env } = fixture(t);
  assert.equal(start("a"), null);
  assert.ok(call.accept(input("unheard"), null));
  const before = events.length;
  const filing: string[] = [];
  env.refusePlayback = true;
  call.final("a", "unheard", "aepisode", "All four checks passed.\n\n<spoken>The build passed.</spoken>", {
    cue: "My reply is ready.", tail: () => null,
    wait() { filing.push("wait"); },
    file() { filing.push("file"); },
    handedOff() { assert.fail("No playback job was handed off"); },
    settled() { assert.fail("No playback job was created"); },
  });
  assert.deepEqual(events.slice(before).map(job => job.render()), ["The build passed."]);
  assert.deepEqual(filing, ["wait", "file"]);
});

test("an unanswered correction expires at 30 seconds, emits one failure cue and silences a late valid final", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { call, start, input, events } = fixture(t);
  assert.equal(start("a"), null);
  assert.ok(call.accept(input("timeout"), null));
  const before = events.length;
  assert.ok(call.requestCorrection("a", "timeout", "Missing the summary."));
  t.mock.timers.tick(29_999);
  assert.ok(call.guidance("a", "timeout"));
  assert.equal(events.length, before);
  t.mock.timers.tick(1);
  assert.equal(call.guidance("a", "timeout"), null);
  assert.deepEqual(events.slice(before).map(job => job.render()), ["I couldn’t get a spoken answer."]);
  call.final("a", "timeout", "aepisode", "<spoken>The build passed.</spoken>", null);
  t.mock.timers.tick(30_000);
  assert.equal(events.length, before + 1);
});

test("hangup cancels a pending correction and silences its deadline and late final after reconnecting to Finch", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { call, start, input, events } = fixture(t);
  assert.equal(start("a"), null);
  const generation = call.epoch;
  assert.ok(call.accept(input("old", "Check the build."), null));
  assert.ok(call.requestCorrection("a", "old", "Missing the summary."));
  t.mock.timers.tick(29_999);
  assert.ok(call.guidance("a", "old"));
  const before = events.length;
  assert.equal(call.change({ action: "end", sessionId: "a", generation }), null);
  assert.equal(call.projection(null).status, "idle");
  assert.equal(call.guidance("a", "old"), null);
  t.mock.timers.tick(1);
  assert.equal(events.length, before);

  // Reuse the same session and work episode so only the retired grant prevents playback.
  assert.equal(start("a"), null);
  const connected = call.projection(null);
  assert.equal(connected.status, "connected");
  assert.equal(connected.target?.sessionId, "a");
  assert.notEqual(connected.generation, generation);
  assert.equal(call.guidance("a", "old"), null);
  call.final("a", "old", "aepisode", "<spoken>The build passed.</spoken>", null);
  assert.deepEqual(events.slice(before).map(job => job.render()), ["Finch here. I’m working."]);
  assert.deepEqual(call.projection(null), connected);
});

test("a refused follow-up preserves the previous correction grant and deadline", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { call, start, input, events, ports } = fixture(t);
  assert.equal(start("a"), null);
  assert.ok(call.accept(input("first"), null));
  assert.ok(call.requestCorrection("a", "first", "Missing the summary."));
  t.mock.timers.tick(29_999);
  const before = events.length;
  ports.submit = () => "failed";
  assert.equal(call.accept(input("second"), null), false);
  assert.ok(call.hasGrant("a", "first"));
  assert.equal(call.hasGrant("a", "second"), false);
  t.mock.timers.tick(1);
  assert.equal(call.hasGrant("a", "first"), false);
  assert.deepEqual(events.slice(before).map(job => job.render()), [
    "I couldn’t send that message.", "I couldn’t get a spoken answer.",
  ]);
});

test("a new committed turn cancels an unanswered correction without a timeout cue and keeps its grant in the same generation", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { call, start, input, events, rows } = fixture(t);
  assert.equal(start("a"), null);
  const connected = call.projection(null);
  assert.ok(call.accept(input("first", "Check the build."), null));
  assert.ok(call.requestCorrection("a", "first", "Missing the summary."));
  t.mock.timers.tick(29_999);
  assert.ok(call.guidance("a", "first"));

  const before = events.length;
  assert.ok(call.accept(input("second", "Check the tests."), null));
  assert.deepEqual(rows, [["a", "Check the build."], ["a", "Check the tests."]]);
  assert.equal(call.guidance("a", "first"), null);
  const grant = call.guidance("a", "second");
  assert.ok(grant);

  // Cross the original deadline without a final that could settle the correction.
  t.mock.timers.tick(2);
  assert.deepEqual(events.slice(before).map(job => job.render()), ["Your message is queued."]);
  assert.equal(call.guidance("a", "first"), null);
  assert.equal(call.guidance("a", "second"), grant);
  assert.deepEqual(call.projection(null), connected);
});

test("a new turn cancels a pending correction and silences both its late final and its deadline", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { call, start, input, events } = fixture(t);
  assert.equal(start("a"), null);
  assert.ok(call.accept(input("old", "Check the build."), null));
  assert.ok(call.requestCorrection("a", "old", "Missing the summary."));
  t.mock.timers.tick(29_999);
  assert.ok(call.guidance("a", "old"));
  const before = events.length;
  assert.ok(call.accept(input("new", "Check the tests."), null));
  assert.equal(call.guidance("a", "old"), null);
  assert.ok(call.guidance("a", "new"));
  const lines = () => events.slice(before).map(job => job.render());
  call.final("a", "old", "aepisode", "<spoken>The build passed.</spoken>", null);
  assert.deepEqual(lines(), ["Your message is queued."]);
  t.mock.timers.tick(1);
  assert.deepEqual(lines(), ["Your message is queued."]);
  call.final("a", "new", "aepisode", "<spoken>The tests passed.</spoken>", null);
  assert.deepEqual(lines(), ["Your message is queued.", "The tests passed."]);
});

test("conversation summaries preserve 24 and 25 words exactly and reject 26 words", () => {
  for (const [count, checks] of [[24, "build"], [25, "automated build"], [26, "required automated build"]] as const) {
    const summary = `The build passed all ${checks} checks on the first run. You can review the complete results in the written report when you have time.`;
    assert.equal(summary.split(" ").length, count);
    assert.equal(conversationBlock("<spoken>" + summary + "</spoken>"), count <= 25 ? summary : null);
  }
});

test("spoken summaries preserve 399 and 400 characters exactly and reject 401", () => {
  // Keep all three summaries at 21 words and one sentence.
  const prefix = "Internationalization ".repeat(18);
  for (const [length, subject] of [[399, "system"], [400, "network"], [401, "security"]] as const) {
    const summary = prefix + subject + " checks passed.";
    assert.equal(summary.length, length);
    assert.equal(conversationBlock("<spoken>" + summary + "</spoken>"), length <= 400 ? summary : null);
  }
});

test("conversation summaries accept written replies of 127,999 and 128,000 characters and reject 128,001", () => {
  const summary = "The checks passed.";
  const ending = "\n\n<spoken>" + summary + "</spoken>";
  for (const [length, expected] of [[127_999, summary], [128_000, summary], [128_001, null]] as const) {
    const written = "a".repeat(length - ending.length) + ending;
    assert.equal(written.length, length);
    assert.equal(conversationBlock(written), expected, `written length ${length}`);
  }
});

test("reject malformed, fenced, quoted, nested, injected, sensitive and over-budget speech", () => {
  const block = "<spoken>Play me.</spoken>";
  for (const text of [block + "\n" + block, "> " + block, "```xml\n" + block + "\n```", "`" + block + "`",
    '"\n' + block + '\n"', "Example:\n" + block, "<tool>\n" + block + "\n</tool>", "<spoken>" + block + "</spoken>",
    "<tool>\n\n" + block + "\n\n</tool>", "~~~html\n" + block + "\n~~~",
    "<spoken>fragment", "<spoken>not complete</spoken>", "<spoken>Check example.org.</spoken>", "<spoken>Password is visible.</spoken>",
    "<spoken>One. Two. Three. Four.</spoken>", "<spoken>" + "hello ".repeat(26) + "there.</spoken>"]) {
    assert.equal(conversationBlock(text), null, text);
  }
  assert.equal(conversationBlock("Full answer with `code`.\n\n" + block), "Play me.");
  assert.doesNotMatch(conversationGuidance(""), /their name/);
});
