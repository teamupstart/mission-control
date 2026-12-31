import { VOICE_RESEND_INSTRUCTION, voiceResendInstruction } from "../src/shared/voice.ts";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { VoiceRouter, type VoiceDeliverer } from "../src/server/voice/router.ts";
import { routeUtterance, VoiceUtteranceSchema, type HeardEntry, type VoiceCard, type VoiceRouteDecision } from "../src/shared/voice-routing.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import {
  recognizeResend, resendProvenance, resendRefusalText, resendSource, voiceClockTime, VOICE_RESEND_MAX_AGE_MS,
  type HeardMessage, type ResendRefusal, type VoiceHistoryStart,
} from "../src/shared/voice-resend.ts";
import {
  RESEND_DEV_CASES, RESEND_HOLDOUT_CASES, RESEND_ROSTER, scoreResend, type ResendCase, type ResendOutcome,
} from "./fixtures/voice-resend-corpus.ts";

before(() => { ensureNativeStateLockAddon(); });

const agent = (name: string, state: SpokenName["state"] = "running"): SpokenName => ({ name, key: "task:" + name, kind: "session", taskId: name,
  sessionId: state === "running" ? "s:" + name : null, role: "Builds", colorId: null, agent: "claude", state });

// ---- the grammar, on the corpus ----

function outcomeOf(decision: VoiceRouteDecision): ResendOutcome {
  if (decision.kind === "resend") {
    const { recipient } = decision;
    return recipient.kind === "one" ? `resend:${recipient.target.name}` : recipient.kind === "ask" ? "ask" : "resend-none";
  }
  if (decision.kind === "addressed") return `message:${decision.target.name}`;
  if (decision.kind === "needs-model" && decision.reason === "second-name") return `message:${decision.target.name}`;
  return "other";
}

const VARIANTS = [false, true].flatMap(prefixRecovery => [false, true].map(localHold => ({ prefixRecovery, localHold })));

function scored(cases: readonly ResendCase[]) {
  return cases.flatMap(item => VARIANTS.map(variant => {
    const roster = (item.roster ?? RESEND_ROSTER).map(name => agent(name));
    const decision = routeUtterance(VoiceUtteranceSchema.parse({ id: item.id, capturedAt: 1, text: item.text, backend: "fluidaudio" }), { roster, ...variant });
    const outcome = outcomeOf(decision);
    return { id: item.id, variant, outcome, score: scoreResend(item.gold, outcome) };
  }));
}

test("on the development set every case reaches its label, with prefix recovery off and on, in Always-on and push-to-talk", () => {
  const wrong = scored(RESEND_DEV_CASES).filter(row => row.score !== "hit");
  assert.deepEqual(wrong, []);
});

test("on the holdout nothing is resent that was not meant or to the wrong agent, and the misses are exactly the phrasings outside the grammar", () => {
  const rows = scored(RESEND_HOLDOUT_CASES);
  assert.deepEqual(rows.filter(row => row.score === "unsafe"), []);
  const misses = [...new Set(rows.filter(row => row.score === "miss").map(row => row.id))];
  // "Please send that", "transfer that", "send that message again to": a later grammar may take them from real data.
  assert.deepEqual(misses, ["h15", "h16", "h17"]);
  const resends = RESEND_HOLDOUT_CASES.filter(item => item.gold.startsWith("resend:"));
  const hits = resends.filter(item => rows.every(row => row.id !== item.id || row.score === "hit"));
  assert.equal(`${hits.length} of ${resends.length}`, "8 of 11");
});

test("the grammar keeps no word silently and yields to an exact first-word name", () => {
  const roster = ["Luna", "Steve", "Release Captain"].map(name => agent(name));
  assert.equal(recognizeResend("send that to Luna and tell her to hurry", roster), null);
  assert.equal(recognizeResend("send that to Luna please now thanks", roster)?.recipient.kind, "one");
  // Four tail words is one too many: "as well" counts two.
  assert.equal(recognizeResend("send that to Luna please now as well", roster), null);
  assert.equal(recognizeResend("Release Captain, send that to Luna", roster), null);
  assert.equal(recognizeResend("send that to", roster), null);
  assert.equal(recognizeResend("send (that) to Luna", roster), null);
  // A third opener is not a command: "okay so well send" reads as speech.
  assert.equal(recognizeResend("Okay so well send that to Luna", roster), null);
  assert.deepEqual(recognizeResend("send it to me", roster), { recipient: { kind: "none", heard: "me" } });
  assert.deepEqual(recognizeResend("send it to Orion.", roster), { recipient: { kind: "none", heard: "Orion" } });
  // A known name followed by a word outside the tail is not a command, so it routes as it would without the grammar.
  assert.equal(recognizeResend("send that to Luna tomorrow", roster), null);
  assert.deepEqual(recognizeResend("send that to Orion Belt", roster), { recipient: { kind: "none", heard: "Orion Belt" } });
  // A decomposed accent reads as its composed spelling.
  const jose = recognizeResend("send that to Jose\u0301", [agent("José")]);
  assert.ok(jose?.recipient.kind === "one" && jose.recipient.target.name === "José");
  assert.ok(recognizeResend("send that to José", [agent("José")])?.recipient.kind === "one");
  const release = recognizeResend("Resend my last message to Release Captain", roster);
  assert.ok(release?.recipient.kind === "one" && release.recipient.target.name === "Release Captain");
});

// ---- the source picker ----

const START: VoiceHistoryStart = { at: Date.UTC(2026, 11, 7, 14, 3), reason: "daemon-start", messageSeen: false };
const NOW = 10_000_000;

function heard(id: string, ageMs: number, message?: HeardMessage, extra: Partial<HeardEntry> = {}): HeardEntry {
  return { id, time: NOW - ageMs, text: "heard " + id, outcome: "ignored", rule: "no-name", matchedName: null, pauseMs: null, detail: "",
    ...(message && { message }), ...extra };
}
const part = (words: string, outcome: HeardMessage["parts"][number]["outcome"], recipient: string | null = null) => ({ words, recipient, outcome });
const command = heard("command", 0, undefined, { rule: "resend" });
const pick = (...entries: HeardEntry[]) => resendSource([command, ...entries], command, START);
const refused = (...entries: HeardEntry[]) => {
  const result = pick(...entries);
  assert.ok(!result.ok);
  return result.refusal;
};

test("the evaluation order stops at the first rule that applies, with age last", () => {
  const old = 3 * 60_000;
  assert.equal(refused().rule, "resend-nothing");
  // An entry without `message` is passed over whatever its rule: commands, picks, notices, resends.
  for (const rule of ["cancel", "pick", "resend", "resend-duplicate", "unaddressed-hold", "inbox-action", "voice-answer"]) {
    assert.equal(refused(heard("x", 1000, undefined, { rule })).rule, "resend-nothing", rule);
  }
  assert.deepEqual(refused(heard("stop", old, { parts: [part("stop", "sent", "Luna")], stop: true })),
    { rule: "resend-stop", source: heard("stop", old, { parts: [part("stop", "sent", "Luna")], stop: true }), recipient: "Luna" });
  for (const outcome of ["pending", "resolving", "queued", "held"] as const) {
    const refusal = refused(heard("moving", old, { parts: [part("check the build", outcome, "Steve")] }));
    assert.ok(refusal.rule === "resend-in-flight" && refusal.state === outcome, outcome);
  }
  const split = refused(heard("split", old, { parts: [part("check the build", "unsure", "Steve")], choosing: "split" }));
  assert.ok(split.rule === "resend-in-flight" && split.state === "choosing");
  // One part sent and one on its way is still on its way.
  assert.equal(refused(heard("half", old, { parts: [part("a", "sent", "Steve"), part("b", "queued", "Luna")] })).rule, "resend-in-flight");
  const marked = heard("marked", old, { parts: [part("check the build", "not-running", "Steve")] },
    { resentBy: { id: "earlier", recipient: "Luna", state: "delivered", at: NOW - old + 1000 } });
  assert.equal(refused(marked).rule, "resend-duplicate");
  // Sent three minutes ago is delivered, never too old.
  const delivered = refused(heard("sent", old, { parts: [part("check the build", "sent", "Steve")] }));
  assert.ok(delivered.rule === "resend-delivered");
  assert.deepEqual(delivered.recipients, ["Steve"]);
  assert.equal(refused(heard("two", 1000, { parts: [part("a", "cancelled", "Steve"), part("b", "failed", "Luna")] })).rule, "resend-two-parts");
  const expired = refused(heard("old", VOICE_RESEND_MAX_AGE_MS + 1000, { parts: [part("check the build", "ignored")] }));
  assert.ok(expired.rule === "resend-expired" && expired.words === "check the build" && expired.ageMs === 121_000);
});

test("the two-minute limit, the undelivered part of a split, and the ordering by capture time", () => {
  const at = (ageMs: number) => pick(heard("m", ageMs, { parts: [part("check the build", "ignored")] }));
  assert.equal(at(119_000).ok, true);
  assert.equal(at(120_000).ok, true);
  assert.equal(at(121_000).ok, false);
  const split = pick(heard("split", 5000, { parts: [part("check the build", "sent", "Steve"), part("run the tests", "not-running", "Luna")] }));
  assert.ok(split.ok && split.part.words === "run the tests" && split.part.recipient === "Luna");
  // "Who is this for?" holds words nobody received yet: they can be resent.
  const asking = pick(heard("asking", 5000, { parts: [part("check the build", "unsure")], choosing: "recipient" }));
  assert.ok(asking.ok && asking.part.words === "check the build");
  // The latest message entry captured at or before the command, not the latest recorded.
  const later = heard("later", -5000, { parts: [part("captured after the command", "ignored")] });
  const earlier = heard("earlier", 5000, { parts: [part("captured before", "ignored")] });
  const ordered = resendSource([later, command, earlier], command, START);
  assert.ok(ordered.ok && ordered.source.id === "earlier");
  // The newest message entry decides: an older undelivered one behind a delivered one is never reached.
  const behind = pick(heard("sent", 1000, { parts: [part("a", "sent", "Steve")] }), heard("lost", 2000, { parts: [part("b", "ignored")] }));
  assert.ok(!behind.ok && behind.refusal.rule === "resend-delivered");
});

test("a part counting down to a recipient who cannot receive it is not in flight: it is resent as not running", () => {
  const counting = heard("counting", 2000, { parts: [part("check the build", "pending", "Nova")] });
  const refusal = refused(counting);
  assert.ok(refusal.rule === "resend-in-flight" && refusal.state === "pending");
  const lost = resendSource([command, counting], command, START, new Set(["counting"]));
  assert.ok(lost.ok && lost.source.id === "counting");
  assert.deepEqual(lost.part, { words: "check the build", recipient: "Nova", outcome: "not-running" });
  // Only the named entry's countdown is judged lost, and the stored message is not changed.
  assert.equal(counting.message!.parts[0]!.outcome, "pending");
  assert.equal(resendSource([command, counting], command, START, new Set(["other"])).ok, false);
  // The usual rules still apply after it: a lost countdown older than two minutes is too old.
  const old = heard("old", VOICE_RESEND_MAX_AGE_MS + 1000, { parts: [part("check the build", "pending", "Nova")] });
  const expired = resendSource([command, old], command, START, new Set(["old"]));
  assert.ok(!expired.ok && expired.refusal.rule === "resend-expired");
});

test("every refusal says why, and the provenance line says what became of the words first", () => {
  const source = heard("s", 1000);
  const text = (refusal: ResendRefusal, recipient: string | null = "Luna") => resendRefusalText(refusal, recipient, NOW);
  assert.equal(text({ rule: "resend-nothing", start: START }), "Nothing to resend. No unsent voice message since Mission Control started.");
  assert.equal(text({ rule: "resend-nothing", start: { ...START, reason: "voice-off" } }), "Nothing to resend. No unsent voice message since Voice was turned on.");
  assert.equal(text({ rule: "resend-nothing", start: { ...START, reason: "cleared" } }),
    `Nothing to resend. No unsent voice message since Recently heard was cleared at ${voiceClockTime(START.at)}.`);
  assert.match(voiceClockTime(START.at), /^\d\d:\d\d$/u);
  assert.equal(text({ rule: "resend-nothing", start: { ...START, reason: "cleared", messageSeen: true } }),
    "Nothing to resend. No unsent voice message in Recently heard.");
  assert.equal(text({ rule: "resend-expired", source, ageMs: 3 * 60_000 + 5000, words: "x" }),
    "Nothing to resend. Your last unsent message is from 3 minutes ago. Say it again.");
  assert.equal(text({ rule: "resend-delivered", source, recipients: ["Steve"] }), "Already delivered. Your last message went to Steve. Nothing was sent to Luna.");
  assert.equal(text({ rule: "resend-delivered", source, recipients: ["Steve", "Will"] }, null), "Already delivered. Your last message went to Steve and Will. Nothing was resent.");
  assert.equal(text({ rule: "resend-in-flight", source, state: "pending", recipient: "Steve" }),
    "Still on its way. Your last message is counting down to Steve. Say “cancel” first, then send it again.");
  assert.equal(text({ rule: "resend-in-flight", source, state: "held", recipient: "Steve" }),
    "Still on its way. Your last message is held for Steve behind a question. Cancel it on its card first.");
  assert.equal(text({ rule: "resend-in-flight", source, state: "choosing", recipient: "Steve" }),
    "Still on its way. Your last message is waiting for you to choose on its card.");
  const mark = { id: "r", recipient: "Luna", at: NOW - 20_000 };
  assert.equal(text({ rule: "resend-duplicate", source, mark: { ...mark, state: "delivered" } }), "Already resent. That message was resent to Luna 20 seconds ago.");
  assert.equal(text({ rule: "resend-duplicate", source, mark: { ...mark, state: "pending" } }), "Already resent. That message is being sent to Luna.");
  assert.equal(text({ rule: "resend-duplicate", source, mark: { ...mark, recipient: null, state: "choosing" } }),
    "Already resent. Your resend is waiting for you to choose its recipient on its card.");
  assert.equal(text({ rule: "resend-stop", source, recipient: "Luna" }), "Not resent. Your last message was a stop. Say “Luna, stop” to stop Luna.");
  assert.equal(resendRefusalText({ rule: "resend-stop", source, recipient: "Luna" }, "Luna", NOW, phrase => "Houston, " + phrase),
    "Not resent. Your last message was a stop. Say “Houston, Luna, stop” to stop Luna.");
  assert.equal(voiceResendInstruction(), VOICE_RESEND_INSTRUCTION);
  assert.equal(voiceResendInstruction("Houston"), "Say “Houston, send that to” and a name to resend it.");
  assert.equal(text({ rule: "resend-two-parts", source }), "Not resent. Your last message had two unsent parts. Say each again.");
  assert.equal(resendProvenance({ sourceId: "s", heardAt: NOW - 40_000, firstRecipient: "Steve", firstOutcome: "not-running" }, NOW),
    "Heard 40 s ago · first for Steve, who isn't running");
  assert.equal(resendProvenance({ sourceId: "s", heardAt: NOW - 25_000, firstOutcome: "ignored" }, NOW), "Heard 25 s ago · not routed");
});

// ---- the router: which words, which card, and the source's mark ----

type Result = Awaited<ReturnType<VoiceDeliverer["deliver"]>>;

function routerWith(options: { roster?: SpokenName[]; prefixRecovery?: boolean; window?: { enabled: boolean; seconds: number };
  results?: Record<string, Result>; throwsAfterQueue?: boolean } = {}) {
  const roster = options.roster ?? ["Steve", "Luna", "Stevie"].map(name => agent(name));
  const cards: VoiceCard[] = [];
  const delivered: [string, string, string][] = [];
  let turn = 0;
  const router = new VoiceRouter(() => ({ backend: "fluidaudio", mode: "listening", roster, prefixRecovery: options.prefixRecovery ?? false }),
    () => options.window ?? { enabled: true, seconds: 30 }, { deliver: async (target, text, id, _command, _active, onQueued) => {
      delivered.push([target.name, text, id]);
      const result = options.results?.[target.name] ?? { outcome: "queued" as const, turnId: "voice:" + id + ":" + ++turn };
      if (typeof result !== "string" && "turnId" in result) onQueued?.(result.turnId);
      // The row committed, then a later step of the handoff threw.
      if (options.throwsAfterQueue) throw new Error("session refresh failed");
      return result;
    } }, card => cards.push(card));
  let id = 0;
  const accept = (text: string, options: { localHold?: boolean; ageMs?: number; id?: string } = {}) => {
    const key = options.id ?? "u" + ++id;
    return { key, accepted: router.accept({ id: key, text, capturedAt: Date.now() - (options.ageMs ?? 0), backend: "fluidaudio", words: [] },
      { localHold: options.localHold, heldBeforeRelease: options.localHold }) };
  };
  const say = async (text: string, options: { localHold?: boolean; ageMs?: number; id?: string } = {}) => {
    const key = options.id ?? "u" + ++id;
    await router.accept({ id: key, text, capturedAt: Date.now() - (options.ageMs ?? 0), backend: "fluidaudio", words: [] },
      { localHold: options.localHold, heldBeforeRelease: options.localHold });
    return key;
  };
  const entry = (key: string) => router.heard.list().find(heard => heard.id === key)!;
  const card = (key: string) => cards.findLast(card => card.id === key)!;
  return { router, roster, cards, delivered, say, accept, entry, card };
}

test("each kind of undelivered message resends exactly its words, with the address left out", async t => {
  const cases: [string, (env: ReturnType<typeof routerWith>) => Promise<unknown>, string][] = [
    ["not routed, no name", env => env.say("check the build"), "check the build"],
    ["not routed, a near miss on the first word", env => env.say("Stev, check the build"), "check the build"],
    ["cancelled", async env => { const id = await env.say("Steve, check the build"); env.router.cancel(id); }, "check the build"],
    ["failed", async env => { const id = await env.say("Steve, check the build"); await env.router.sendNow(id); }, "check the build"],
    ["not running", async env => { const id = await env.say("Rex, check the build"); await env.router.sendNow(id); }, "check the build"],
  ];
  for (const [name, setup, words] of cases) {
    const env = routerWith({ roster: [agent("Steve"), agent("Luna"), agent("Rex", "not-running")],
      results: { Steve: { outcome: "failed", detail: "The interrupt was refused." } } });
    t.after(() => env.router.reset());
    await setup(env);
    const command = await env.say("send that to Luna");
    const card = env.card(command);
    assert.deepEqual([card.state, card.reason, card.parts[0]?.target?.name, card.parts[0]?.text], ["pending", "resend", "Luna", words], name);
    assert.equal(env.entry(command).resendOf?.words, words, name);
  }
});

test("a push-to-talk hold nobody could be offered is resent whole, and its bare-name and ambiguous-pick notices are passed over", async t => {
  const env = routerWith({ prefixRecovery: true, roster: [agent("Steve", "not-running"), agent("Luna", "not-running")] });
  t.after(() => env.router.reset());
  const hold = await env.say("check the build and the tests", { localHold: true });
  assert.equal(env.card(hold).detail, "Not sent. No recipients are running.");
  const bare = await env.say("Steve", { localHold: true });
  assert.equal(env.card(bare).detail, "Not sent. Say a message after the name.");
  assert.equal(env.entry(bare).message, undefined);
  const command = await env.say("send that to Luna", { localHold: true });
  assert.equal(env.card(command).parts[0]?.text, "check the build and the tests");
  assert.equal(env.entry(command).resendOf?.id, hold);
});

test("a capture of only one or two fillers carries no message, so a resend passes over it to the words before it", async t => {
  for (const localHold of [false, true]) {
    const env = routerWith({ prefixRecovery: true });
    t.after(() => env.router.reset());
    const source = await env.say("check the build");
    for (const text of ["Um.", "Hmm, uh", "Okay."]) {
      const filler = await env.say(text, { localHold });
      assert.deepEqual([env.entry(filler).rule, env.entry(filler).outcome, env.entry(filler).message], ["no-name", "ignored", undefined], text);
    }
    const command = await env.say("send that to Luna", { localHold });
    assert.deepEqual([env.card(command).parts[0]?.text, env.entry(command).resendOf?.id], ["check the build", source]);
  }
});

test("an open Who is this for? card is resent with the message it holds, and closes saying where its words went", async t => {
  const env = routerWith({ prefixRecovery: true });
  t.after(() => env.router.reset());
  const hold = await env.say("Um, check the build", { localHold: true });
  assert.equal(env.card(hold).state, "unsure");
  const command = await env.say("send that to Luna");
  assert.equal(env.card(command).parts[0]?.text, "Um, check the build");
  assert.deepEqual([env.card(hold).state, env.card(hold).detail, env.entry(hold).detail], ["cancelled", "Resent to Luna", "Resent to Luna"]);
  // Its words stay eligible: the mark, not the closed card, refuses a second command.
  const again = await env.say("send that to Luna");
  assert.equal(env.entry(again).rule, "resend-duplicate");
});

test("a split with one part sent resends the other part, and a stop is never resent", async t => {
  const env = routerWith({ roster: ["Steve", "Luna", "Will"].map(name => agent(name)),
    results: { Steve: "sent", Will: { outcome: "failed", detail: "Refused." } } });
  t.after(() => env.router.reset());
  const id = await env.say("Steve, check the build, and Will, run the tests");
  await env.router.resolution(id);
  const split = env.cards.findLast(card => card.id === id && card.state === "unsure")!;
  const option = split.candidates.find(candidate => candidate.detail.includes("Split here"))!;
  assert.ok(await env.router.pick(id, option.id));
  await env.router.sendNow(id);
  assert.deepEqual(env.entry(id).message?.parts.map(part => [part.words, part.outcome]), [["check the build", "sent"], ["run the tests", "failed"]]);
  const command = await env.say("send that to Luna");
  assert.equal(env.card(command).parts[0]?.text, "run the tests");
  assert.equal(env.card(command).resend?.firstRecipient, "Will");
  const stop = await env.say("Luna, stop");
  assert.equal(env.entry(stop).message?.stop, true);
  const resendStop = await env.say("send that to Steve");
  assert.equal(env.card(resendStop).detail, "Not resent. Your last message was a stop. Say “Luna, stop” to stop Luna.");
});

test("the resend card always counts down, cancel stops it, and every cancel or failure frees the source", async t => {
  const env = routerWith({ window: { enabled: false, seconds: 1 }, results: { Luna: "not-running" } });
  t.after(() => env.router.reset());
  const source = await env.say("check the build");
  const command = await env.say("send that to Luna");
  const card = env.card(command);
  assert.deepEqual([card.state, card.windowMs], ["pending", 4000]);
  assert.ok(card.deadline! > Date.now());
  assert.deepEqual(env.delivered, []);
  assert.deepEqual(env.entry(source).resentBy, { id: command, recipient: "Luna", state: "pending", at: env.entry(command).time });
  const duplicate = await env.say("send that to Steve");
  assert.equal(env.card(duplicate).detail, "Already resent. That message is being sent to Luna.");
  const cancel = await env.say("cancel");
  assert.equal(env.entry(cancel).detail, command);
  assert.equal(env.card(command).state, "cancelled");
  assert.equal(env.entry(source).resentBy, undefined);
  // Luna isn't running: the not-running card frees the source too, so a resend after a relaunch can follow.
  const retry = await env.say("send that to Luna");
  await env.router.sendNow(retry);
  assert.equal(env.card(retry).state, "not-running");
  assert.equal(env.entry(source).resentBy, undefined);
  assert.equal(env.card(await env.say("send that to Luna")).state, "pending");
});

test("a resend said while a message to a stopped agent still counts down sends its words, and that card ends as not running", async t => {
  for (const localHold of [false, true]) {
    const env = routerWith({ prefixRecovery: true, roster: [agent("Steve"), agent("Luna"), agent("Nova", "not-running")] });
    t.after(() => env.router.reset());
    const source = await env.say("Nova, check the build", { localHold });
    assert.equal(env.card(source).state, "pending", "the 30-second window is still counting down");
    const command = await env.say("send that to Luna", { localHold });
    const card = env.card(command);
    assert.deepEqual([card.state, card.reason, card.parts[0]?.target?.name, card.parts[0]?.text], ["pending", "resend", "Luna", "check the build"]);
    assert.deepEqual(card.resend && { ...card.resend, heardAt: 0 }, { sourceId: source, heardAt: 0, firstRecipient: "Nova", firstOutcome: "not-running" });
    await new Promise<void>(resolve => setImmediate(resolve));
    // Nova's card does not wait out its window: it ends now, as delivery would have ended it.
    assert.deepEqual([env.card(source).state, env.card(source).detail], ["not-running", "Nova isn't running. Nothing was sent. Start a follow-up task."]);
    assert.deepEqual([env.entry(source).outcome, env.entry(source).message?.parts[0]?.outcome], ["not-running", "not-running"]);
    assert.deepEqual(env.entry(source).resentBy && { ...env.entry(source).resentBy!, at: 0 }, { id: command, recipient: "Luna", state: "pending", at: 0 });
    assert.equal(env.delivered.length, 0, "nothing goes out before the resend card’s own countdown");
    await env.router.sendNow(command);
    assert.deepEqual(env.delivered.map(([name, text]) => [name, text]), [["Luna", "check the build"]]);
    assert.equal(env.card(command).state, "queued");
  }
});

test("a resend still waits for a countdown that can deliver: to a running agent, or to a hibernated task that wakes for it", async t => {
  const env = routerWith({ roster: [agent("Steve"), agent("Luna"), agent("Ada", "hibernated")] });
  t.after(() => env.router.reset());
  for (const name of ["Steve", "Ada"]) {
    const source = await env.say(name + ", check the build");
    const command = await env.say("send that to Luna");
    assert.equal(env.card(command).detail, `Still on its way. Your last message is counting down to ${name}. Say “cancel” first, then send it again.`, name);
    assert.equal(env.card(source).state, "pending", name);
    env.router.cancel(source);
  }
  assert.deepEqual(env.delivered, []);
});

test("a delivered resend is marked, a later recall frees it, and a recipient card cancelled or replaced without a pick frees it", async t => {
  const env = routerWith();
  t.after(() => env.router.reset());
  const source = await env.say("check the build");
  const command = await env.say("send that to Luna");
  await env.router.sendNow(command);
  const queued = env.card(command);
  assert.deepEqual([queued.state, queued.resend?.sourceId, env.entry(source).resentBy?.state], ["queued", source, "delivered"]);
  assert.deepEqual(env.delivered.at(-1)?.slice(0, 2), ["Luna", "check the build"]);
  assert.match(env.card(await env.say("send that to Luna")).detail!, /^Already resent\. That message was resent to Luna \d+ seconds? ago\.$/u);
  env.router.settleSpoken(queued.parts[0]!.turnId!, "cancelled");
  assert.equal(env.entry(source).resentBy, undefined);
  // Steve and Stevie both answer to "Steven": the operator picks, and the source is marked choosing meanwhile.
  const ask = await env.say("send that to Steven");
  assert.deepEqual([env.card(ask).state, env.card(ask).reason, env.card(ask).parts[0]?.text], ["unsure", "resend-recipient", "check the build"]);
  assert.deepEqual(env.entry(source).resentBy, { id: ask, recipient: null, state: "choosing", at: env.entry(ask).time });
  assert.equal(env.card(await env.say("send that to Luna")).detail, "Already resent. Your resend is waiting for you to choose its recipient on its card.");
  env.router.cancel(ask);
  assert.equal(env.entry(source).resentBy, undefined);
  const replaced = await env.say("send that to Steven");
  // Five newer unsure cards: "Steven" sounds like both, and with no model step each one asks.
  for (let i = 0; i < 5; i++) await env.router.resolution(await env.say(`Steven, check item ${i}`));
  assert.equal(env.card(replaced).state, "cancelled");
  assert.equal(env.entry(source).resentBy, undefined);
});

test("picking the recipient keeps the resend card's reason and provenance and marks the source pending", async t => {
  const env = routerWith();
  t.after(() => env.router.reset());
  const source = await env.say("check the build");
  const ask = await env.say("send that to Steven");
  const stevie = env.card(ask).candidates.find(candidate => candidate.title === "Stevie")!;
  assert.ok(await env.router.pick(ask, stevie.id));
  const card = env.card(ask);
  assert.deepEqual([card.state, card.reason, card.parts[0]?.target?.name, card.parts[0]?.text, card.resend?.sourceId],
    ["pending", "resend", "Stevie", "check the build", source]);
  assert.deepEqual(env.entry(source).resentBy, { id: ask, recipient: "Stevie", state: "pending", at: env.entry(ask).time });
});

test("an evicted source still delivers its words, and the next command reads that the list let its messages go", async t => {
  const env = routerWith();
  t.after(() => env.router.reset());
  await env.say("check the build");
  const command = await env.say("send that to Luna");
  // Fifty later commands, none a message, push the source out of the 50-entry list.
  for (let i = 0; i < 50; i++) await env.say("send that to Luna");
  assert.equal(env.router.heard.list().some(heard => heard.message), false);
  await env.router.sendNow(command);
  assert.deepEqual(env.delivered.at(-1)?.slice(0, 2), ["Luna", "check the build"]);
  assert.equal(env.card(await env.say("send that to Luna")).detail, "Nothing to resend. No unsent voice message in Recently heard.");
});

test("Clear leaves a pending resend to deliver, Voice off drops it, and each start says what the list began with", async t => {
  const env = routerWith();
  t.after(() => env.router.reset());
  const nothing = async () => env.card(await env.say("send that to Luna")).detail;
  assert.equal(await nothing(), "Nothing to resend. No unsent voice message since Mission Control started.");
  await env.say("check the build");
  const pending = await env.say("send that to Luna");
  env.router.clearHistory();
  const cleared = env.router.heard.historyStart;
  assert.equal(cleared.reason, "cleared");
  assert.equal(await nothing(), `Nothing to resend. No unsent voice message since Recently heard was cleared at ${voiceClockTime(cleared.at)}.`);
  await env.router.sendNow(pending);
  assert.equal(env.card(pending).state, "queued");
  await env.say("check the tests");
  const dropped = await env.say("send that to Luna");
  env.router.clearActionsAndHistory();
  assert.equal(await env.router.sendNow(dropped), false);
  assert.deepEqual(env.delivered.map(([, words]) => words), ["check the build"]);
  assert.equal(await nothing(), "Nothing to resend. No unsent voice message since Voice was turned on.");
  env.router.reset();
  assert.equal(await nothing(), "Nothing to resend. No unsent voice message since Mission Control started.");
});

test("a command naming nobody opens no card in Always-on and a notice in a push-to-talk hold, and an old message is too old", async t => {
  const env = routerWith();
  t.after(() => env.router.reset());
  await env.say("check the build");
  const ambient = await env.say("send it to me");
  assert.deepEqual([env.entry(ambient).rule, env.entry(ambient).outcome], ["resend-no-recipient", "ignored"]);
  assert.equal(env.cards.some(card => card.id === ambient), false);
  const held = await env.say("send it to Orion", { localHold: true });
  assert.deepEqual([env.card(held).state, env.card(held).reason, env.card(held).detail], ["cancelled", "resend-no-recipient", "Not sent. No agent answers to “Orion”."]);
  // An unsent message from three minutes ago keeps its words on the notice.
  const old = routerWith();
  t.after(() => old.router.reset());
  await old.say("check the build", { ageMs: 3 * 60_000 });
  const expired = old.card(await old.say("send that to Luna"));
  assert.deepEqual([expired.reason, expired.detail, expired.parts[0]?.text],
    ["resend-expired", "Nothing to resend. Your last unsent message is from 3 minutes ago. Say it again.", "check the build"]);
});

test("a delivered message is refused naming where it went", async t => {
  const env = routerWith({ results: { Steve: "sent" } });
  t.after(() => env.router.reset());
  const id = await env.say("Steve, check the build");
  await env.router.sendNow(id);
  const command = await env.say("send that to Luna");
  assert.equal(env.card(command).detail, "Already delivered. Your last message went to Steve. Nothing was sent to Luna.");
  assert.deepEqual([env.entry(command).rule, env.entry(command).outcome, env.entry(command).matchedName], ["resend-delivered", "cancelled", "Luna"]);
});

test("a row that committed before the handoff threw reports queued, so its words are on their way and not resendable", async t => {
  const env = routerWith({ throwsAfterQueue: true });
  t.after(() => env.router.reset());
  const id = await env.say("Steve, check the build");
  await env.router.sendNow(id);
  assert.equal(env.card(id).state, "queued");
  assert.ok(env.card(id).parts[0]?.turnId);
  assert.deepEqual(env.entry(id).message?.parts.map(part => part.outcome), ["queued"]);
  const command = await env.say("send that to Luna");
  assert.equal(env.entry(command).rule, "resend-in-flight");
  // The receipt still follows the row: its later delivery settles the card.
  env.router.settleSpoken(env.card(id).parts[0]!.turnId!, "sent");
  assert.equal(env.card(id).state, "sent");
});

test("at the card limit a refusal still gives its notice, and a resend that replaces its source's card is accepted", async t => {
  const env = routerWith({ prefixRecovery: true });
  t.after(() => env.router.reset());
  for (let i = 0; i < 49; i++) await env.say(`Steve, check item ${i}`);
  const hold = await env.say("Um, check the build", { localHold: true });
  assert.equal(env.card(hold).state, "unsure");
  assert.equal(env.router.activeCards().length, 50);
  // Its source's "Who is this for?" card closes as the resend card opens: no slot is added.
  const replace = env.accept("send that to Luna");
  assert.equal(await replace.accepted, true);
  assert.deepEqual([env.card(replace.key).state, env.card(replace.key).parts[0]?.text, env.card(hold).state], ["pending", "Um, check the build", "cancelled"]);
  // A refusal takes no slot: the duplicate notice is shown.
  const refused = env.accept("send that to Luna");
  assert.equal(await refused.accepted, true);
  assert.equal(env.entry(refused.key).rule, "resend-duplicate");
  // A resend that would add a card is refused for retry, as any capture is at the limit.
  await env.say("check the tests");
  const full = env.accept("send that to Steve");
  assert.equal(await full.accepted, false);
  assert.equal(env.router.heard.list().some(heard => heard.id === full.key), false);
});

test("a source that recording the command pushes out of Recently heard is still the source the command resends", async t => {
  const env = routerWith({ prefixRecovery: true });
  t.after(() => env.router.reset());
  for (let i = 0; i < 49; i++) await env.say(`Steve, check item ${i}`);
  const hold = await env.say("Um, check the build", { localHold: true });
  assert.equal(env.router.activeCards().length, 50);
  // Commands naming nobody add history without cards, until the hold is the oldest of the 50 entries.
  for (let i = 0; i < 49; i++) await env.say("send it to me");
  assert.equal(env.router.heard.list().at(-1)?.id, hold);
  // Recording this command evicts the hold; the source chosen before recording is the one resent.
  const command = env.accept("send that to Luna");
  assert.equal(await command.accepted, true);
  assert.deepEqual([env.card(command.key).state, env.card(command.key).reason, env.card(command.key).parts[0]?.text],
    ["pending", "resend", "Um, check the build"]);
  assert.deepEqual([env.card(hold).state, env.card(hold).detail], ["cancelled", "Resent to Luna"]);
  assert.equal(env.router.heard.list().some(heard => heard.id === hold), false);
});
