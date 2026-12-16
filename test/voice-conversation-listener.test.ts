// Playback admission and endpointing share a physical onset, never a recipient decision.
import assert from "node:assert/strict";
import test from "node:test";
import { deferred } from "./helpers/deferred.ts";
import { ConversationCapture } from "../src/server/voice/conversation-capture.ts";
import { turnComplete } from "../src/server/voice/decide.ts";
import { VoiceChoiceProviders } from "../src/server/voice/choice-providers.ts";
import { VoiceFormProviders } from "../src/server/voice/form-providers.ts";
import { VoiceListenerHelloSchema, voiceStateOff } from "../src/shared/voice.ts";
import { listenerBlock } from "../src/server/voice/conversation-listener.ts";

function fixture() {
  const generation = crypto.randomUUID();
  const capture = new ConversationCapture(generation, "listener", "route");
  const { grant, part } = capture.offer("line", 1, 10_000);
  const playback = { generation, grant, part, startedUs: 40_000 };
  const stop = { ...playback, onsetUs: 70_000, stoppedUs: 210_000 };
  return { capture, playback, stop };
}

test("older peers and unknown capabilities keep ordinary Voice and explain Push-to-talk", () => {
  for (const backend of ["fluidaudio", "sherpa-onnx"]) {
    const hello = { version: "4.2", backend, devices: [], microphone: "granted", modelLoaded: true };
    assert.ok(VoiceListenerHelloSchema.safeParse(hello).success);
    assert.ok(VoiceListenerHelloSchema.safeParse({ ...hello, interruption: {
      route: crypto.randomUUID(), inputDevice: "built-in", method: "future",
    } }).success);
  }
  assert.match(listenerBlock({ ...voiceStateOff(), mode: "listening", muted: false }, "listener", false)!, /isolate.*Push-to-talk/);
});

test("physical start, one stopped part and a single late decode remain correlated", () => {
  const { capture, playback, stop } = fixture();
  assert.equal(capture.start("line", playback, 41_000), true);
  assert.equal(capture.stopped("other", stop, 500_000), false);
  assert.equal(capture.stopped("line", stop, 500_000), true);
  assert.equal(capture.stopped("line", stop, 500_000), false);
  assert.ok(capture.open);
  assert.equal(capture.take(stop.onsetUs)?.stoppedUs, stop.stoppedUs);
  assert.equal(capture.take(stop.onsetUs), undefined);
  assert.equal(capture.begin(stop.onsetUs), false);
  assert.equal(capture.open, false);
});

test("mismatched grants, parts, generations, invalid times and revocation never arm a turn", () => {
  for (const invalid of [{ grant: "other" }, { generation: "other" }, { part: 2 }, { onsetUs: 39_999 },
    { startedUs: 43_000 }, { stoppedUs: 20_000 }, { stoppedUs: 500_001 }]) {
    const { capture, playback, stop } = fixture();
    assert.equal(capture.start("line", playback, 41_000), true);
    assert.equal(capture.stopped("line", { ...stop, ...invalid }, 500_000), false);
    assert.equal(capture.stopped("line", stop, 500_000), false);
    assert.equal(capture.open, false);
  }
  const { capture, playback, stop } = fixture();
  assert.equal(capture.start("line", playback, 39_999), false);
  assert.equal(capture.start("line", { ...playback, startedUs: 100 }, 41_000), false);
  capture.dispose();
  assert.equal(capture.start("line", playback, 41_000), false);
  assert.equal(capture.stopped("line", stop, 500_000), false);
});

test("an interruption admits exactly 500 ms to stop and 2 s to acknowledge, with each limit inclusive", () => {
  for (const [delay, age, allowed] of [
    [500_000, 10_000, true], [500_001, 10_000, false], [140_000, 2_000_000, true], [140_000, 2_000_001, false],
  ] as const) {
    const { capture, playback, stop } = fixture();
    assert.ok(capture.start("line", playback, 41_000));
    const stoppedUs = stop.onsetUs + delay;
    assert.equal(capture.stopped("line", { ...stop, stoppedUs }, stoppedUs + age), allowed);
    assert.equal(capture.take(stop.onsetUs)?.stoppedUs, allowed ? stoppedUs : undefined);
    assert.equal(capture.take(stop.onsetUs), undefined);
  }
});

test("a natural finish carries only the matching part and a recent physical onset across the grant boundary", () => {
  for (const invalid of [{ grant: "other" }, { part: 2 }, { generation: "old" }, { startedUs: 30_000 },
    { finishedUs: 39_999 }, { finishedUs: 700_001 }]) {
    const { capture, playback } = fixture();
    assert.ok(capture.start("line", playback, 41_000));
    assert.equal(capture.finished("line", { ...playback, finishedUs: 600_000, ...invalid }, 700_000), false);
    assert.equal(capture.automatic(playback.grant, 550_000, 700_000, 710_000), false);
  }
  for (const [onset, age, allowed] of [[100_000, 2_000_000, true], [99_999, 150_000, false], [550_000, 2_000_001, false]] as const) {
    const { capture, playback } = fixture();
    assert.ok(capture.start("line", playback, 41_000));
    assert.ok(capture.finished("line", { ...playback, finishedUs: 600_000 }, 700_000));
    assert.equal(capture.automatic(playback.grant, onset, 700_000, 600_000 + age), allowed);
    assert.equal(capture.take(onset)?.overlapJob, allowed ? "line" : undefined);
    assert.equal(capture.automatic(playback.grant, 570_000, 700_000, 600_000 + age), false);
  }
});

test("four pending turns keep independent slots and a refused fifth can retry after settlement", () => {
  const { capture } = fixture();
  for (const onset of [100, 200, 300, 400]) assert.ok(capture.begin(onset));
  assert.equal(capture.begin(500), false);
  assert.equal(capture.take(500), undefined);
  assert.equal(capture.take(200)?.onsetUs, 200);
  assert.ok(capture.begin(500));
  for (const onset of [400, 100, 500, 300]) {
    assert.equal(capture.take(onset)?.onsetUs, onset);
    assert.equal(capture.take(onset), undefined);
  }
  assert.equal(capture.open, false);
});

test("a lost final holds announcements until expiry, then aborts the check and releases the hold once", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const expired = t.mock.fn();
  const capture = new ConversationCapture("call", "listener", "route", expired);
  assert.ok(capture.begin(200));
  const check = capture.check(200, 400);
  assert.ok(check);
  t.mock.timers.tick(364_999);
  assert.equal(capture.open, true);
  assert.equal(check.aborted, false);
  assert.equal(expired.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(capture.open, false);
  assert.equal(check.aborted, true);
  assert.equal(capture.take(200), undefined);
  assert.equal(expired.mock.callCount(), 1);
  t.mock.timers.tick(365_000);
  assert.equal(expired.mock.callCount(), 1);
});

test("only consecutive verified parts share capture and a new physical start retires the previous receipt", () => {
  const { capture, playback, stop } = fixture();
  assert.ok(capture.start("line", playback, 41_000));
  capture.partEnded("line", 1);
  const second = capture.offer("line", 2, 100_000);
  assert.equal(second.grant, playback.grant);
  assert.ok(capture.start("line", { ...playback, part: 2, startedUs: 105_000 }, 110_000));
  assert.equal(capture.stopped("line", stop, 300_000), false);
  assert.equal(capture.open, false);
  for (const [job, part, ended] of [["line", 3, true], ["other", 2, true], ["line", 2, false]] as const) {
    const { capture, playback } = fixture();
    assert.ok(capture.start("line", playback, 41_000));
    if (ended) capture.partEnded("line", 1);
    assert.notEqual(capture.offer(job, part, 100_000).grant, playback.grant);
  }
});

test("a resumed thought cancels the old pause and retirement aborts the new check", () => {
  const { capture } = fixture();
  assert.ok(capture.begin(200));
  const first = capture.check(200, 400);
  assert.ok(first);
  assert.equal(capture.check(200, 400), undefined);
  const next = capture.check(200, 600);
  assert.equal(first.aborted, true);
  assert.equal(next?.aborted, false);
  capture.dispose();
  assert.equal(next?.aborted, true);
  assert.equal(capture.take(200), undefined);
});

function fakeProviders(fetch: typeof globalThis.fetch) {
  return new VoiceChoiceProviders({
    decisionSettings: () => ({ preference: "openai", saved: { openai: "fake-credential" }, env: {} }),
    model: () => null, fetch,
  });
}

test("only a confident complete closes a pause, sharing just a bounded suffix with the opted-in provider", async () => {
  for (const [choice, confidence, expected] of [["complete", 1, true], ["continue", 1, false], ["complete", 0.1, false],
    ["not sure", 1, false], ["recipient", 1, false]] as const) {
    let calls = 0;
    const providers = fakeProviders(async (_, init) => {
      calls++;
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.questions[0].choices.map((c: { value: string }) => c.value), ["complete", "continue", "not sure"]);
      assert.equal(body.input, 'Speech for q1: "' + "x".repeat(120) + '"');
      return Response.json({ answers: [{ name: "q1", type: "choice", choice, confidence }] });
    });
    const check = (allowed: boolean) => turnComplete("private" + "x".repeat(240), new AbortController().signal, 1000, providers, () => allowed);
    assert.equal(await check(false), false);
    assert.equal(calls, 0);
    assert.equal(await check(true), expected);
    assert.equal(calls, 1);
  }
});

test("forms and pause checks share provider health without opening a form conversation", async () => {
  let requests = 0;
  const providers = fakeProviders(async () => {
    requests++;
    return new Response("", { status: 429 });
  });
  const signal = new AbortController().signal;
  const forms = new VoiceFormProviders(providers);
  assert.equal(await forms.resolve({
    snapshot: { formId: "dispatch", version: 0, fields: [] }, context: "keep it open", newSpeech: ["keep it open"],
  }, signal, Date.now() + 1000), null);
  assert.equal(requests, 1);
  assert.equal(await turnComplete("done", signal, 1000, providers, () => true), false);
  assert.equal(requests, 1);
});

test("a late quota response cannot shorten another request's authentication block", async () => {
  const quota = deferred();
  let key = "rejected";
  let requests = 0;
  const providers = new VoiceChoiceProviders({
    decisionSettings: () => ({ preference: "openai", saved: { openai: key }, env: {} }),
    model: () => null,
    fetch: async () => {
      if (++requests === 1) {
        await quota.promise;
        return new Response("", { status: 429, headers: { "Retry-After": "0" } });
      }
      return new Response("", { status: 401 });
    },
  });
  const signal = new AbortController().signal;
  const check = () => turnComplete("and", signal, 1000, providers, () => true);
  const pending = check();
  const forms = new VoiceFormProviders(providers);
  await forms.resolve({
    snapshot: { formId: "dispatch", version: 0, fields: [] }, context: "keep it open", newSpeech: ["keep it open"],
  }, signal, Date.now() + 1000);
  assert.equal(requests, 2);
  quota.resolve();
  await pending;
  await check();
  assert.equal(requests, 2);
  key = "replacement";
  await check();
  assert.equal(requests, 3);
});

test("an unhealthy provider leaves local grace", async () => {
  let calls = 0;
  const providers = fakeProviders(async () => {
    calls++;
    return new Response("", { status: 429 });
  });
  const signal = new AbortController().signal;
  for (let i = 0; i < 2; i++) assert.equal(await turnComplete("and", signal, 1000, providers, () => true), false);
  assert.equal(calls, 1);
});

test("the pause deadline returns false while the provider is still pending", async () => {
  const release = deferred();
  let started = false;
  const slow = fakeProviders(async () => {
    started = true;
    await release.promise;
    return Response.json({ answers: [{ name: "q1", type: "choice", choice: "complete", confidence: 1 }] });
  });
  // Keep the process alive for the unref'ed abort timer and bound a broken implementation.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("pause check waited for the provider")), 1000);
  });
  try {
    const check = turnComplete("and", new AbortController().signal, 10, slow, () => true);
    assert.equal(await Promise.race([check, timeout]), false);
    assert.ok(started);
  } finally {
    clearTimeout(timer);
    release.resolve();
  }
});

test("only an enabled signed-in runner may check a pause and resumed speech invalidates its reply", async () => {
  const prepared: string[] = [];
  const controller = new AbortController();
  const providers = new VoiceChoiceProviders({
    decisionSettings: () => ({ preference: null, saved: {}, env: {} }),
    model: () => "fake-model",
    prepare: async runner => {
      prepared.push(runner);
      return {
        credential: "fixture",
        async run(context) {
          if (context.includes("resume")) controller.abort();
          return { model: "fake-model", text: JSON.stringify({ answers: { q1: { choice: "complete", confidence: 1 } } }) };
        },
      };
    },
  });
  const check = (text: string) => turnComplete(text, controller.signal, 1000, providers, () => true);
  assert.equal(await check("ready"), true);
  assert.equal(await check("resume"), false);
  assert.equal(await check("already cancelled"), false);
  assert.deepEqual(prepared, ["codex", "codex"]);
});
