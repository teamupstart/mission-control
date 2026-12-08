import assert from "node:assert/strict";
import { before, test } from "node:test";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import type { VoiceDecider } from "../src/server/voice/decide.ts";
import { VoiceRouter } from "../src/server/voice/router.ts";
import type { VoiceQuestions } from "../src/server/voice/questions.ts";
import { applyVoiceConfigPatch, VOICE_CONFIG_DEFAULTS, VoiceConfigPatchSchema, VoiceConfigSchema, type VoiceMode } from "../src/shared/voice.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import { VoiceUtteranceSchema, type VoiceCard, type VoiceUtterance } from "../src/shared/voice-routing.ts";
import { separatorWordProblem, splitAtSeparator, VOICE_SEPARATOR_DEFAULT, VOICE_SEPARATOR_RESERVED } from "../src/shared/voice-separator.ts";
import { VOICE_RESEND_VERBS } from "../src/shared/voice-resend.ts";

before(() => { ensureNativeStateLockAddon(); });

const timed = (text: string) => text.split(/\s+/u).map((word, i) => ({ text: word, startMs: 100 * i, endMs: 100 * i + 90 }));
const texts = (parts: ReturnType<typeof splitAtSeparator>) => parts?.map(part => part.text) ?? null;
const EXAMPLE = "Steve, check the build, bagel, Carol, give me a report on the status of some project";

test("the default separator is bagel and the example splits into two messages without the word", () => {
  assert.equal(VOICE_CONFIG_DEFAULTS.separatorWord, VOICE_SEPARATOR_DEFAULT);
  assert.equal(VOICE_SEPARATOR_DEFAULT, "bagel");
  const parts = splitAtSeparator(EXAMPLE, timed(EXAMPLE), "bagel");
  assert.deepEqual(texts(parts), ["Steve, check the build", "Carol, give me a report on the status of some project"]);
  // Timings follow the same cut, and the second message is dated from its first word.
  assert.deepEqual(parts?.[0]?.words.map(word => word.text), ["Steve,", "check", "the", "build,"]);
  assert.deepEqual(parts?.[1]?.words.map(word => word.text).slice(0, 2), ["Carol,", "give"]);
  assert.equal(parts?.[1]?.offsetMs, 500);
});

test("a custom word separates and the default then stays ordinary text", () => {
  const spoken = "Steve check the build pineapple Carol report status";
  assert.deepEqual(texts(splitAtSeparator(spoken, [], "Pineapple")), ["Steve check the build", "Carol report status"]);
  assert.equal(splitAtSeparator(EXAMPLE, [], "pineapple"), null);
});

test("the separator matches only a standalone word, in any case, with sentence marks", () => {
  for (const spoken of ["Steve, order bagels", "Steve, the bagel's warm", "Steve, visit bagelry", "Steve, bagel-shop", "Steve, say \"bagel\""]) {
    assert.equal(splitAtSeparator(spoken, timed(spoken), "bagel"), null, spoken);
  }
  assert.deepEqual(texts(splitAtSeparator("Steve, check the build. Bagel. Carol, report.", [], "bagel")),
    ["Steve, check the build.", "Carol, report."]);
  assert.deepEqual(texts(splitAtSeparator("Steve check the build BAGEL! Carol report", [], "bagel")),
    ["Steve check the build", "Carol report"]);
});

test("separators at the ends or side by side leave no empty message", () => {
  assert.deepEqual(splitAtSeparator("Bagel.", timed("Bagel."), "bagel"), []);
  assert.deepEqual(splitAtSeparator("bagel, bagel", [], "bagel"), []);
  assert.deepEqual(texts(splitAtSeparator("bagel Steve, check the build bagel", [], "bagel")), ["Steve, check the build"]);
  assert.deepEqual(texts(splitAtSeparator("Steve, check the build, bagel, bagel, Carol, report", [], "bagel")),
    ["Steve, check the build", "Carol, report"]);
  assert.deepEqual(texts(splitAtSeparator("Steve, check the build, bagel, ... Carol, report", [], "bagel")),
    ["Steve, check the build", "Carol, report"]);
});

test("a leading call sign spelled like the separator is kept for addressing", () => {
  assert.equal(splitAtSeparator("Bagel, check the build", timed("Bagel, check the build"), "bagel", { leadingAddress: true }), null);
  const parts = splitAtSeparator("Bagel, go, bagel, Carol, stay", timed("Bagel, go, bagel, Carol, stay"), "bagel", { leadingAddress: true });
  assert.deepEqual(texts(parts), ["Bagel, go", "Carol, stay"]);
  assert.deepEqual(parts?.map(part => part.words.map(word => word.text)), [["Bagel,", "go,"], ["Carol,", "stay"]]);
});

test("a timing group that does not spell its part's words leaves only that part unmeasured", () => {
  // The decoder timed "bagel" but dropped the call sign after it.
  const words = timed("Steve, go, bagel, give me a report");
  const spoken = "Steve, go, bagel, Carol, give me a report";
  const parts = splitAtSeparator(spoken, words, "bagel");
  assert.deepEqual(texts(parts), ["Steve, go", "Carol, give me a report"]);
  assert.deepEqual(parts?.map(part => [part.words.map(word => word.text), part.offsetMs]), [[["Steve,", "go,"], 0], [[], null]]);
});

test("a part is dated from its first spoken word, not a punctuation-only timing before it", () => {
  const words = [["Steve", 0], ["go", 100], ["bagel", 200], [",", 300], ["Carol", 500], ["report", 700]]
    .map(([text, startMs]) => ({ text: text as string, startMs: startMs as number, endMs: (startMs as number) + 90 }));
  const parts = splitAtSeparator("Steve go bagel, Carol report", words, "bagel");
  assert.deepEqual(texts(parts), ["Steve go", "Carol report"]);
  assert.deepEqual(parts?.map(part => part.offsetMs), [0, 500]);
  // An ordinary word-first group keeps its first timing.
  assert.deepEqual(splitAtSeparator(EXAMPLE, timed(EXAMPLE), "bagel")?.map(part => part.offsetMs), [0, 500]);
});

test("timings that disagree with the text leave the parts unmeasured", () => {
  const parts = splitAtSeparator("Steve, go, bagel, Carol, stay", timed("Steve go Carol stay"), "bagel");
  assert.deepEqual(texts(parts), ["Steve, go", "Carol, stay"]);
  assert.deepEqual(parts?.map(part => [part.words.length, part.offsetMs]), [[0, null], [0, null]]);
});

test("the setting accepts one word and refuses phrases, punctuation and voice commands", () => {
  assert.equal(separatorWordProblem("pineapple"), null);
  assert.equal(separatorWordProblem("o'clock"), null);
  assert.equal(separatorWordProblem("next-one"), null);
  assert.match(separatorWordProblem("two words") ?? "", /one word/);
  assert.match(separatorWordProblem("bagel!") ?? "", /one word/);
  assert.match(separatorWordProblem("") ?? "", /one word/);
  assert.equal(separatorWordProblem("x".repeat(32)), null);
  assert.equal(VoiceConfigPatchSchema.safeParse({ separatorWord: "x".repeat(32) }).success, true);
  assert.match(separatorWordProblem("x".repeat(33)) ?? "", /32 characters/);
  assert.equal(VoiceConfigPatchSchema.safeParse({ separatorWord: "x".repeat(33) }).success, false);
  for (const command of ["cancel", "Stop", "reply", "submit"]) assert.match(separatorWordProblem(command) ?? "", /already a voice command/);
  assert.equal(VoiceConfigPatchSchema.safeParse({ separatorWord: " pineapple " }).data?.separatorWord, "pineapple");
  assert.equal(VoiceConfigPatchSchema.safeParse({ separatorWord: "cancel" }).success, false);
  assert.equal(applyVoiceConfigPatch(VOICE_CONFIG_DEFAULTS, { separatorWord: "pineapple" }).separatorWord, "pineapple");
  // A stored value an older or newer build cannot use reads as the default instead of failing the config.
  assert.equal(VoiceConfigSchema.parse({ separatorWord: "cancel" }).separatorWord, "bagel");
  assert.equal(VoiceConfigSchema.parse({}).separatorWord, "bagel");
});

test("every one-word resend verb is reserved, and a config saved with one before the upgrade reads as bagel", () => {
  // Derived from the grammar: a verb added to VOICE_RESEND_VERBS is reserved without a second list to keep in step.
  const verbs = VOICE_RESEND_VERBS.filter(verb => !verb.includes(" "));
  assert.deepEqual(verbs, ["send", "resend", "re-send", "forward", "pass"]);
  for (const verb of verbs) assert.ok(VOICE_SEPARATOR_RESERVED.includes(verb), verb);
  for (const command of ["send", "Resend", "RESEND", "re-send", "Forward", "pass"]) {
    assert.equal(separatorWordProblem(command), `“${command}” is already a voice command. Choose another word.`);
  }
  for (const word of verbs) {
    assert.equal(VoiceConfigPatchSchema.safeParse({ separatorWord: word }).success, false);
    assert.equal(VoiceConfigSchema.parse({ separatorWord: word }).separatorWord, "bagel");
  }
  // Only the exact words: a separator that merely contains one is still a word of its own.
  assert.equal(separatorWordProblem("sender"), null);
});

// ---- the router ----

const agent = (name: string): SpokenName => ({ key: `task:${name.toLowerCase()}`, name, kind: "session", sessionId: name.toLowerCase(),
  taskId: name.toLowerCase(), role: "", colorId: null, agent: "codex", state: "running" });

function harness(t: { after(fn: () => void): void }, options: { mode?: VoiceMode; separatorWord?: string | null; roster?: SpokenName[]; questions?: VoiceQuestions; cancelWindow?: boolean;
  /** Delays one delivery until the returned promise settles, to observe what waits behind it. */
  holdDelivery?: (text: string, command?: string) => Promise<void> | undefined;
  /** Runs inside a delivery, before it settles. */
  onDeliver?: (name: string, text: string) => void;
  decider?: VoiceDecider } = {}) {
  const cards = new Map<string, VoiceCard>();
  const delivered: { name: string; text: string; command?: string }[] = [];
  let hostNow = 1_000_000;
  const state = { mode: options.mode ?? "listening", separatorWord: options.separatorWord === undefined ? "bagel" : options.separatorWord,
    roster: options.roster ?? [agent("Steve"), agent("Carol")] };
  const router = new VoiceRouter(() => ({ backend: "fluidaudio", mode: state.mode, roster: state.roster, separatorWord: state.separatorWord }),
    () => ({ enabled: options.cancelWindow ?? true, seconds: 30 }), {
      deliver: async (target, text, _id, command) => {
        delivered.push({ name: target.name, text, ...(command && { command }) });
        options.onDeliver?.(target.name, text);
        await options.holdDelivery?.(text, command);
        return "queued";
      },
    }, card => cards.set(card.id, card), options.decider, () => hostNow, options.questions);
  t.after(() => router.reset());
  let sequence = 0;
  const say = (text: string, extra: Partial<VoiceUtterance> = {}, timing: Parameters<VoiceRouter["accept"]>[1] = { startHostUs: hostNow, speechStartHostUs: hostNow }) => {
    hostNow += 10_000;
    return router.accept({ id: `capture-${++sequence}`, text, capturedAt: Date.now(), backend: "fluidaudio", words: timed(text), ...extra }, timing);
  };
  /** Move the host clock, which a listener's capture timing and the retry records follow. */
  const advanceHost = (ms: number) => { hostNow += ms * 1000; return hostNow; };
  return { router, cards, delivered, say, state, advanceHost, hostNow: () => hostNow,
    pending: () => [...cards.values()].filter(card => card.state === "pending") };
}

test("Always-on: one capture with the separator opens two addressed cards, each with its own Cancel", async t => {
  const { router, cards, delivered, say, pending } = harness(t);
  assert.equal(await say(EXAMPLE), true);
  const open = pending();
  assert.deepEqual(open.map(card => [card.parts[0]?.target?.name, card.parts[0]?.text]), [
    ["Steve", "check the build"],
    ["Carol", "give me a report on the status of some project"],
  ]);
  assert.deepEqual(router.heard.list().map(entry => [entry.text, entry.matchedName, entry.outcome]).reverse(), [
    ["Steve, check the build", "Steve", "pending"],
    ["Carol, give me a report on the status of some project", "Carol", "pending"],
  ]);
  // Cancel either message alone. The other still delivers.
  assert.equal(router.cancel(open[0]!.id), true);
  assert.equal(await router.sendNow(open[1]!.id), true);
  assert.deepEqual(delivered.map(({ name, text }) => [name, text]), [["Carol", "give me a report on the status of some project"]]);
  assert.equal(cards.get(open[0]!.id)?.state, "cancelled");
});

test("a spoken Cancel after the separator cancels the message just opened", async t => {
  const { say, pending, cards } = harness(t);
  await say("Steve, check the build, bagel, cancel");
  assert.equal(pending().length, 0);
  assert.deepEqual([...cards.values()].map(card => [card.parts[0]?.target?.name, card.state]), [["Steve", "cancelled"]]);
});

test("with the Cancel window Off, a Cancel after the separator stops the message before it is sent", async t => {
  const { say, cards, delivered } = harness(t, { cancelWindow: false });
  assert.equal(await say("Steve, run the tests, bagel, cancel"), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered, [], "nothing reaches Steve: both parts were transcribed before anything was sent");
  assert.deepEqual([...cards.values()].map(card => [card.parts[0]?.target?.name, card.state]), [["Steve", "cancelled"]]);
  // Without a Cancel every part is still sent at once, in spoken order.
  assert.equal(await say(EXAMPLE), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered.map(({ name, text }) => [name, text]), [
    ["Steve", "check the build"],
    ["Carol", "give me a report on the status of some project"],
  ]);
});

test("with the Cancel window Off, a separated Stop is sent only after the message spoken before it", async t => {
  let release!: () => void;
  const testsDelivered = new Promise<void>(resolve => { release = resolve; });
  const { say, delivered } = harness(t, { cancelWindow: false,
    holdDelivery: text => text === "run the tests" ? testsDelivered : undefined });
  assert.equal(await say("Steve, run the tests, bagel, Steve, stop"), true);
  await new Promise(resolve => setImmediate(resolve));
  // The test request is being delivered; Stop waits behind it instead of overtaking it.
  assert.deepEqual(delivered.map(({ text, command }) => command ?? text), ["run the tests"]);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered.map(({ text, command }) => command ?? text), ["run the tests", "stop"]);
});

test("with the Cancel window Off, a separated Stop waits for an earlier part still with the decision model", async t => {
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  const { say, delivered } = harness(t, { cancelWindow: false, decider: { ask: async () => {
    await answered;
    return { rung: "job", answers: [{ choice: "split", confidence: 1 }], detail: "test" };
  } } });
  assert.equal(await say("Steve, check the tests, Carol, check the build, bagel, Steve, stop"), true);
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered, [], "the Stop keeps its place behind the part the model is still deciding");
  answer();
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered.map(({ name, text, command }) => [name, command ?? text]), [
    ["Steve", "check the tests"], ["Carol", "check the build"], ["Steve", "stop"],
  ]);
});

test("with the Cancel window on, a separated Stop waits until the message before it is sent or cancelled", async t => {
  const { router, say, delivered, pending } = harness(t);
  const settle = () => new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(await say("Steve, run the tests, bagel, Steve, stop"), true);
  await settle();
  assert.deepEqual(delivered, [], "Stop does not overtake a message still on its countdown");
  // The countdown ends (Send now does the same): the message goes first, then Stop.
  const message = pending().find(card => card.parts[0]?.text === "run the tests")!;
  assert.equal(await router.sendNow(message.id), true);
  await settle();
  assert.deepEqual(delivered.map(({ text, command }) => command ?? text), ["run the tests", "stop"]);

  // Cancelling the message instead releases the Stop on its own.
  assert.equal(await say("Steve, run the build, bagel, Steve, stop"), true);
  await settle();
  const build = pending().find(card => card.parts[0]?.text === "run the build")!;
  assert.equal(router.cancel(build.id), true);
  await settle();
  assert.deepEqual(delivered.map(({ text, command }) => command ?? text), ["run the tests", "stop", "stop"]);
});

test("with the Cancel window on, a message after a held Stop cannot overtake it and stays cancellable", async t => {
  const { router, say, delivered, pending } = harness(t);
  const settle = () => new Promise(resolve => setTimeout(resolve, 200));
  const card = (text: string) => pending().find(c => c.parts[0]?.text === text);
  assert.equal(await say("Steve, run the tests, bagel, Steve, stop, bagel, Steve, start the build"), true);
  await settle();
  // The build waits behind the held Stop, with no countdown of its own yet.
  assert.equal(card("start the build")?.deadline, null);
  assert.notEqual(card("run the tests")?.deadline, null);
  assert.deepEqual(delivered, []);
  assert.equal(await router.sendNow(card("run the tests")!.id), true);
  await settle();
  // Stop goes right after the message before it; only then does the build start its countdown.
  assert.deepEqual(delivered.map(({ text, command }) => command ?? text), ["run the tests", "stop"]);
  assert.notEqual(card("start the build")?.deadline, null);
  assert.equal(router.cancel(card("start the build")!.id), true);

  // A held later message can be cancelled while it waits, and is then never sent.
  assert.equal(await say("Steve, run the checks, bagel, Steve, stop, bagel, Steve, deploy"), true);
  await settle();
  assert.equal(router.cancel(card("deploy")!.id), true);
  assert.equal(await router.sendNow(card("run the checks")!.id), true);
  await settle();
  assert.deepEqual(delivered.map(({ text, command }) => command ?? text), ["run the tests", "stop", "run the checks", "stop"]);
  assert.equal(pending().length, 0);
});

test("with the Cancel window on, a separated Stop followed by Cancel never interrupts the agent", async t => {
  const { say, cards, delivered, pending } = harness(t);
  assert.equal(await say("Steve, stop, bagel, cancel"), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered, [], "the capture already held the Cancel when the Stop was routed");
  assert.deepEqual([...cards.values()].map(card => [card.parts[0]?.target?.name, card.state]), [["Steve", "cancelled"]]);
  // Without a Cancel, Stop still acts as soon as the capture has routed, and a message after it
  // keeps its own countdown.
  assert.equal(await say("Steve, stop, bagel, Carol, run the tests"), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered.map(({ name, text, command }) => [name, command ?? text]), [["Steve", "stop"]]);
  assert.deepEqual(pending().map(card => [card.parts[0]?.target?.name, card.parts[0]?.text, card.deadline !== null]),
    [["Carol", "run the tests", true]]);
});

test("a Cancel after a part that opened no message cancels nothing and leaves earlier messages pending", async t => {
  const { router, say, pending } = harness(t);
  await say("Steve, check the build, bagel, then report status, bagel, cancel");
  assert.deepEqual(pending().map(card => [card.parts[0]?.target?.name, card.parts[0]?.text]), [["Steve", "check the build"]]);
  const cancel = router.heard.list().find(entry => entry.text === "cancel");
  assert.deepEqual([cancel?.outcome, cancel?.rule], ["control", "nothing-pending"]);
  // A second Cancel right after a Cancel has no message of its own to cancel either.
  await say("Carol, run the tests, bagel, cancel, bagel, cancel");
  assert.deepEqual(pending().map(card => card.parts[0]?.target?.name), ["Steve"]);
  const rules = new Map(router.heard.list().filter(entry => entry.text === "cancel").map(entry => [entry.id, entry.rule]));
  assert.deepEqual(Object.fromEntries(rules), { "capture-1:3": "nothing-pending", "capture-2:2": "cancel", "capture-2:3": "nothing-pending" });
});

test("a capture of only the separator opens nothing and says why in Recently heard", async t => {
  const { router, say, cards } = harness(t);
  assert.equal(await say("Bagel."), true);
  assert.equal(cards.size, 0);
  assert.deepEqual(router.heard.list().map(entry => [entry.text, entry.rule, entry.outcome]), [["Bagel.", "separator-only", "ignored"]]);
});

test("a retried capture does not open its messages twice", async t => {
  const { router, pending } = harness(t);
  const utterance: VoiceUtterance = { id: "retry", text: EXAMPLE, capturedAt: Date.now(), backend: "fluidaudio", words: timed(EXAMPLE) };
  assert.equal(await router.accept(utterance), true);
  assert.equal(await router.accept(utterance), true);
  assert.equal(pending().length, 2);
});

test("a capture whose second message is refused routes only that message on retry", async t => {
  const { router, pending, cards } = harness(t);
  // Fill the router to one slot below capacity, so only the first separated message fits.
  for (let i = 0; i < 49; i++) {
    assert.equal(await router.accept({ id: `filler-${i}`, text: `Steve, task ${i}`, capturedAt: Date.now(), backend: "fluidaudio", words: [] }), true);
  }
  const utterance: VoiceUtterance = { id: "split", text: EXAMPLE, capturedAt: Date.now(), backend: "fluidaudio", words: timed(EXAMPLE) };
  const routed = () => pending().filter(card => card.id.startsWith("split:")).map(card => [card.id, card.parts[0]?.target?.name, card.parts[0]?.text]);
  assert.equal(await router.accept(utterance), false);
  assert.deepEqual(routed(), [["split:1", "Steve", "check the build"]]);
  assert.deepEqual(router.heard.list().filter(entry => entry.id.startsWith("split")).map(entry => entry.id), ["split:1"]);
  // Still full: the retry is refused again and the first message is not opened twice.
  assert.equal(await router.accept(utterance), false);
  assert.deepEqual(routed(), [["split:1", "Steve", "check the build"]]);
  // A slot opens. The retry routes only the refused message.
  assert.equal(router.cancel("filler-0"), true);
  assert.equal(await router.accept(utterance), true);
  assert.deepEqual(routed(), [
    ["split:1", "Steve", "check the build"],
    ["split:2", "Carol", "give me a report on the status of some project"],
  ]);
  // Once every part is routed the capture is settled, and a further retry changes nothing.
  const published = cards.size;
  assert.equal(await router.accept(utterance), true);
  assert.equal(cards.size, published);
  assert.deepEqual(router.heard.list().filter(entry => entry.id.startsWith("split")).map(entry => entry.id).toSorted(), ["split:1", "split:2"]);
});

test("a refused capture's retry cache keeps only unrouted speech, and clearing history releases it", async t => {
  const { router, pending } = harness(t);
  await fill(router, 49);
  const utterance: VoiceUtterance = { id: "split", text: EXAMPLE, capturedAt: Date.now(), backend: "fluidaudio", words: timed(EXAMPLE) };
  assert.equal(await router.accept(utterance), false);
  const cache = (router as unknown as { separatedCaptures: Map<string, { routed: number; retired: boolean; roster: unknown[];
    parts: { text: string; words: unknown[]; offsetMs: number | null }[] }> }).separatedCaptures;
  const speechless = (id: string) => [cache.get(id)?.retired, cache.get(id)?.parts.length, cache.get(id)?.roster.length];
  const kept = cache.get("split");
  assert.equal(kept?.routed, 1);
  // The routed part is in Recently heard; the cache keeps only where it started.
  assert.deepEqual(kept?.parts[0], { text: "", words: [], offsetMs: 0 });
  assert.equal(kept?.parts[1]?.text, "Carol, give me a report on the status of some project");
  // A retry after a slot opens still resumes from the refused part, from the trimmed cache.
  assert.equal(router.cancel("filler-0"), true);
  assert.equal(await router.accept(utterance), true);
  assert.deepEqual(pending().filter(card => card.id.startsWith("split:")).map(card => [card.id, card.parts[0]?.text]), [
    ["split:1", "check the build"], ["split:2", "give me a report on the status of some project"],
  ]);
  // The finished capture keeps a retired record for later retries, holding no speech.
  assert.deepEqual(speechless("split"), [true, 0, 0]);

  // Clearing Recently heard also drops a capture still waiting to retry.
  const second: VoiceUtterance = { id: "split-2", text: EXAMPLE, capturedAt: Date.now(), backend: "fluidaudio", words: timed(EXAMPLE) };
  // Full again; one free slot lets the first message in and refuses the second.
  assert.equal(router.cancel("filler-1"), true);
  assert.equal(await router.accept(second), false);
  assert.equal(cache.has("split-2"), true);
  router.clearHistory();
  assert.deepEqual(router.heard.list(), []);
  assert.deepEqual(speechless("split-2"), [true, 0, 0], "no cached speech outlives a cleared history");
  // The cleared capture's waiting message is gone: a retry routes nothing.
  assert.equal(router.cancel("filler-2"), true);
  assert.equal(await router.accept(second), true);
  assert.equal(pending().some(card => card.id === "split-2:2"), false);
});

test("turning Voice off between parts stops a separated capture and keeps none of its speech", async t => {
  const { router, cards, say } = harness(t);
  // End the lifetime the way switching Voice off does, after the first part has routed.
  const internals = router as unknown as { route: (...args: unknown[]) => Promise<boolean>;
    separatedCaptures: Map<string, { retired: boolean; parts: unknown[]; roster: unknown[] }> };
  const route = internals.route.bind(router);
  let routed = 0;
  internals.route = async (...args) => {
    const result = await route(...args);
    if (++routed === 1) router.clearActionsAndHistory();
    return result;
  };
  // The capture is finished as far as a retry is concerned: it ended with the lifetime.
  assert.equal(await say(EXAMPLE), true);
  assert.equal(routed, 1, "the second part is never routed on the new lifetime");
  assert.equal([...cards.values()].some(card => card.parts[0]?.target?.name === "Carol"), false);
  assert.equal([...internals.separatedCaptures.values()].every(record => record.retired && !record.parts.length && !record.roster.length), true);
  assert.deepEqual(router.heard.list(), []);
});

test("clearing actions and history when Voice turns off releases a refused capture's cached speech", async t => {
  const { router } = harness(t);
  await fill(router, 49);
  const cache = (router as unknown as { separatedCaptures: Map<string, { retired: boolean; parts: unknown[]; roster: unknown[] }> }).separatedCaptures;
  assert.equal(await router.accept({ id: "split", text: EXAMPLE, capturedAt: Date.now(), backend: "fluidaudio", words: timed(EXAMPLE) }), false);
  assert.equal(cache.get("split")?.retired, false);
  router.clearActionsAndHistory();
  assert.deepEqual([cache.get("split")?.retired, cache.get("split")?.parts.length, cache.get("split")?.roster.length], [true, 0, 0]);
});

async function fill(router: VoiceRouter, count: number) {
  for (let i = 0; i < count; i++) {
    assert.equal(await router.accept({ id: `filler-${i}`, text: `Steve, task ${i}`, capturedAt: Date.now(), backend: "fluidaudio", words: [] }), true);
  }
}

test("part IDs cannot collide with a listener capture ID", async t => {
  // A listener may name a capture "clip~1"; the parts of capture "clip" are "clip:1" and "clip:2".
  assert.equal(VoiceUtteranceSchema.safeParse({ id: "clip:1", text: "x", capturedAt: 1, backend: "fluidaudio" }).success, false);
  const { router, pending } = harness(t);
  assert.equal(await router.accept({ id: "clip~1", text: "Steve, run the tests", capturedAt: Date.now(), backend: "fluidaudio", words: [] }), true);
  assert.equal(await router.accept({ id: "clip", text: EXAMPLE, capturedAt: Date.now(), backend: "fluidaudio", words: timed(EXAMPLE) }), true);
  assert.deepEqual(pending().map(card => [card.id, card.parts[0]?.text]), [
    ["clip~1", "run the tests"],
    ["clip:1", "check the build"],
    ["clip:2", "give me a report on the status of some project"],
  ]);
});

test("a Cancel after a refused part waits for it and then cancels it, not the message before", async t => {
  const { router, pending, cards } = harness(t);
  await fill(router, 49);
  const utterance: VoiceUtterance = { id: "bound", text: "Steve, check the build, bagel, Carol, run the tests, bagel, cancel",
    capturedAt: Date.now(), backend: "fluidaudio", words: [] };
  assert.equal(await router.accept(utterance), false);
  // Carol's message was refused, so the Cancel after it was not spoken yet as far as routing goes.
  assert.deepEqual(pending().filter(card => card.id.startsWith("bound:")).map(card => [card.id, card.parts[0]?.text]), [["bound:1", "check the build"]]);
  assert.equal(router.heard.list().some(entry => entry.id === "bound:3"), false);
  assert.equal(router.cancel("filler-0"), true);
  assert.equal(await router.accept(utterance), true);
  assert.equal(cards.get("bound:1")?.state, "pending");
  assert.equal(cards.get("bound:2")?.state, "cancelled");
  assert.deepEqual(router.heard.list().find(entry => entry.id === "bound:3")?.detail, "bound:2");
});

test("a retry routes the original parts against the original sessions after a separator edit and a takeover", async t => {
  const { router, pending, cards, state } = harness(t);
  await fill(router, 49);
  const spoken = "Steve, check the build, bagel, Carol, order pineapple";
  const utterance: VoiceUtterance = { id: "kept", text: spoken, capturedAt: Date.now(), backend: "fluidaudio", words: timed(spoken) };
  assert.equal(await router.accept(utterance), false);
  // Before the retry, the separator becomes the word inside Carol's message and another session takes over Carol.
  state.separatorWord = "pineapple";
  state.roster = [agent("Steve"), { ...agent("Carol"), sessionId: "carol-replacement" }];
  assert.equal(router.cancel("filler-0"), true);
  assert.equal(await router.accept(utterance), true);
  const carol = pending().find(card => card.id === "kept:2");
  assert.deepEqual([carol?.parts[0]?.text, carol?.parts[0]?.target?.sessionId], ["order pineapple", "carol"]);
  // Delivery refuses the destination the replacement session now holds.
  assert.equal(await router.sendNow("kept:2"), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cards.get("kept:2")?.state, "not-running");
});

test("a retry never routes a completed part again, however much history has been recorded since", async t => {
  const { router, pending, cards } = harness(t);
  await fill(router, 49);
  const utterance: VoiceUtterance = { id: "evict", text: EXAMPLE, capturedAt: Date.now(), backend: "fluidaudio", words: timed(EXAMPLE) };
  assert.equal(await router.accept(utterance), false);
  assert.equal(router.cancel("evict:1"), true);
  // Push the completed part's ID out of the bounded recent-capture history.
  for (let i = 0; i < 60; i++) {
    assert.equal(await router.accept({ id: `noise-${i}`, text: "morning everyone", capturedAt: Date.now(), backend: "fluidaudio", words: [] }), true);
  }
  assert.equal(await router.accept(utterance), true);
  assert.equal(cards.get("evict:1")?.state, "cancelled");
  assert.deepEqual(pending().filter(card => card.id.startsWith("evict:")).map(card => card.id), ["evict:2"]);
});

test("a completed separated capture is remembered past the recent history, and a too-late retry is refused", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { router, cards, advanceHost } = harness(t);
  const utterance: VoiceUtterance = { id: "late", text: EXAMPLE, capturedAt: now, backend: "fluidaudio", words: timed(EXAMPLE) };
  assert.equal(await router.accept(utterance), true);
  for (const id of ["late:1", "late:2"]) assert.equal(router.cancel(id), true);
  // Push the capture and its parts out of the bounded recent history.
  for (let i = 0; i < 60; i++) {
    assert.equal(await router.accept({ id: `noise-${i}`, text: "morning everyone", capturedAt: now, backend: "fluidaudio", words: [] }), true);
  }
  // Within the retry window the record answers the retry, and nothing is sent again.
  now += 6 * 60_000;
  advanceHost(6 * 60_000);
  assert.equal(await router.accept(utterance), true);
  assert.deepEqual([cards.get("late:1")?.state, cards.get("late:2")?.state], ["cancelled", "cancelled"]);
  // Past it the record is gone, and the capture is refused instead of split again.
  now += 2 * 60_000;
  advanceHost(2 * 60_000);
  assert.equal(await router.accept(utterance), false);
  assert.deepEqual([cards.get("late:1")?.state, cards.get("late:2")?.state], ["cancelled", "cancelled"]);
});

test("a Unix-only split routes at seven minutes and is refused one millisecond later", async t => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { router, cards, delivered } = harness(t, { cancelWindow: false });
  const capture: VoiceUtterance = { id: "unix-boundary", text: EXAMPLE, capturedAt: now - 420_000,
    backend: "fluidaudio", words: timed(EXAMPLE) };
  assert.equal(await router.accept({ ...capture, id: "unix-stale", capturedAt: capture.capturedAt - 1 }), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cards.size, 0);
  assert.deepEqual(delivered, []);

  assert.equal(await router.accept(capture), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered.map(({ name, text }) => [name, text]), [
    ["Steve", "check the build"],
    ["Carol", "give me a report on the status of some project"],
  ]);
});

test("a capture dated ahead of the daemon keeps its record through the expiry instant", async t => {
  const { router, cards, advanceHost, hostNow } = harness(t);
  await fill(router, 49);
  // Dated the full tolerated skew ahead, so it is exactly seven minutes old when its record expires.
  const onset = hostNow() + 1_000_000;
  const timing = { startHostUs: onset, speechStartHostUs: onset };
  const utterance: VoiceUtterance = { id: "edge", text: EXAMPLE, capturedAt: Date.now(), backend: "fluidaudio", words: timed(EXAMPLE) };
  assert.equal(await router.accept(utterance, timing), false);
  assert.equal(router.cancel("filler-0"), true);
  assert.equal(router.cancel("edge:1"), true);
  advanceHost(7 * 60_000 + 1000);
  // Not stale yet, and the record still says Steve's part routed: only Carol's part routes.
  assert.equal(await router.accept(utterance, timing), true);
  assert.equal(cards.get("edge:1")?.state, "cancelled");
  assert.equal(cards.get("edge:2")?.state, "pending");
});

test("a listener's retry past the window is refused even after a separator edit stops it splitting", async t => {
  const { router, cards, state, advanceHost, hostNow } = harness(t);
  await fill(router, 49);
  const onset = hostNow();
  const timing = { startHostUs: onset, speechStartHostUs: onset };
  const utterance: VoiceUtterance = { id: "edited", text: EXAMPLE, capturedAt: Date.now(), backend: "fluidaudio", words: timed(EXAMPLE) };
  // Steve's message routes; Carol's is refused at capacity.
  assert.equal(await router.accept(utterance, timing), false);
  assert.equal(cards.get("edited:1")?.parts[0]?.text, "check the build");
  // The record expires on the host clock, a slot opens, and the word changes so the text no longer splits.
  advanceHost(8 * 60_000);
  assert.equal(router.cancel("filler-0"), true);
  state.separatorWord = "pineapple";
  assert.equal(await router.accept(utterance, timing), false);
  // Neither a whole-transcript card nor a second split reaches Steve or Carol.
  assert.deepEqual([...cards.keys()].filter(id => id.startsWith("edited")), ["edited:1"]);
});

test("a retry that overlaps a capture still routing shares that attempt and routes each part once", async t => {
  const { router, cards } = harness(t);
  // Hold the first part's routing open, the way an inbox action can, while the retry arrives.
  const internals = router as unknown as { route: (utterance: VoiceUtterance, ...rest: unknown[]) => Promise<boolean> };
  const route = internals.route.bind(router);
  const routedIds: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  internals.route = async (utterance, ...rest) => {
    routedIds.push(utterance.id);
    if (utterance.id === "overlap:1") await held;
    return route(utterance, ...rest);
  };
  const utterance: VoiceUtterance = { id: "overlap", text: EXAMPLE, capturedAt: Date.now(), backend: "fluidaudio", words: timed(EXAMPLE) };
  const first = router.accept(utterance);
  const retry = router.accept(utterance);
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.deepEqual(await Promise.all([first, retry]), [true, true]);
  assert.deepEqual(routedIds, ["overlap:1", "overlap:2"]);
  assert.deepEqual([...cards.keys()].filter(id => id.startsWith("overlap:")), ["overlap:1", "overlap:2"]);
});

test("a clear while a part is refused retires the capture instead of keeping it for a retry", async t => {
  const { router, cards } = harness(t);
  await fill(router, 50);
  const utterance: VoiceUtterance = { id: "raced", text: EXAMPLE, capturedAt: Date.now(), backend: "fluidaudio", words: timed(EXAMPLE) };
  // Steve's part is refused at capacity; the clear runs before routing resumes.
  const first = router.accept(utterance);
  router.clearActionsAndHistory();
  assert.equal(await first, true);
  // The slots are free again, but the cleared capture opens nothing on retry.
  assert.equal(await router.accept(utterance), true);
  assert.equal([...cards.keys()].some(id => id.startsWith("raced:")), false);
});

const ONE_NAME = "Steve, check the build, bagel, then report status";

test("Push-to-talk keeps the separator as ordinary text in one message", async t => {
  for (const timing of [{ mode: "push-to-talk" as const, held: false }, { mode: "waiting-for-key" as const, held: true }]) {
    const { router, say, pending } = harness(t, { mode: timing.mode });
    assert.equal(await say(ONE_NAME, {}, { heldBeforeRelease: timing.held }), true);
    assert.deepEqual(pending().map(card => [card.parts[0]?.target?.name, card.parts[0]?.text]), [
      ["Steve", "check the build, bagel, then report status"],
    ], timing.mode);
    assert.deepEqual(router.heard.list().map(entry => entry.text), [ONE_NAME]);
  }
  // The same words in Always-on end Steve's message at the separator.
  const { router, say, pending } = harness(t);
  await say(ONE_NAME);
  assert.deepEqual(pending().map(card => card.parts[0]?.text), ["check the build"]);
  assert.deepEqual(router.heard.list().map(entry => [entry.text, entry.rule]), [["then report status", "no-name"], ["Steve, check the build", "exact"]]);
});

test("a call sign that equals the separator addresses its agent only as the first word, and a missing setting splits nothing", async t => {
  const named = harness(t, { roster: [agent("Steve"), agent("Bagel"), agent("Carol")] });
  await named.say("Bagel, check the build");
  assert.deepEqual(named.pending().map(card => [card.parts[0]?.target?.name, card.parts[0]?.text]), [["Bagel", "check the build"]]);
  // An agent named Bagel does not stop the word separating two other messages.
  await named.say(EXAMPLE);
  assert.deepEqual(named.pending().slice(1).map(card => [card.parts[0]?.target?.name, card.parts[0]?.text]), [
    ["Steve", "check the build"],
    ["Carol", "give me a report on the status of some project"],
  ]);
  await named.say("Bagel, run the tests, bagel, Carol, deploy");
  assert.deepEqual(named.pending().slice(3).map(card => [card.parts[0]?.target?.name, card.parts[0]?.text]), [
    ["Bagel", "run the tests"],
    ["Carol", "deploy"],
  ]);
  const off = harness(t, { separatorWord: null });
  await off.say(ONE_NAME);
  assert.deepEqual(off.pending().map(card => card.parts[0]?.text), ["check the build, bagel, then report status"]);
});

test("dictation into a focused field keeps the separator as typed text", async t => {
  const dictated: string[] = [];
  const questions = { dictate: (_window: string, _target: string, text: string) => { dictated.push(text); } } as unknown as VoiceQuestions;
  const { say, cards } = harness(t, { questions });
  assert.equal(await say(EXAMPLE, {}, { dictation: { windowId: "w", target: crypto.randomUUID() } }), true);
  assert.deepEqual(dictated, [EXAMPLE]);
  assert.equal(cards.size, 0);
});
