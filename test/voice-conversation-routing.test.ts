import assert from "node:assert/strict";
import test from "node:test";
import { mkSession } from "./helpers/session-fixture.ts";
import { requestInputReview } from "../src/shared/request-input.ts";
import { ANNOUNCEMENT_FRESH_MS } from "../src/shared/voice-announcements.ts";
import { VoiceUtteranceSchema } from "../src/shared/voice-routing.ts";
import { voiceStateOff, VOICE_CONFIG_DEFAULTS, VOICE_FLAG, type VoiceState } from "../src/shared/voice.ts";
import type { ReviewItem, ServerEvent } from "../src/shared/types.ts";
import { VoiceConversationCoordinator, type ConversationPorts } from "../src/server/voice/conversation.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { voiceChoiceProviders } from "../src/server/voice/choice-providers.ts";
import { getVoiceConfig, setVoiceConfig } from "../src/server/voice/config.ts";
import type { RecipientLookup } from "../src/server/voice/conversation-routing.ts";
import { decideRecipient, voiceModelRoutingAllowed, type RecipientDecision } from "../src/server/voice/decide.ts";
import type { AnnouncementJob, VoiceSpeechManager } from "../src/server/voice/speech.ts";
import { speakerStore } from "../src/server/voice/speakers.ts";
import type { SpokenChoice } from "../src/server/voice/conversation-questions.ts";

const drain = () => new Promise(resolve => setImmediate(resolve));

function deferredDecision() {
  let resolve!: (value: RecipientDecision) => void;
  const promise = new Promise<RecipientDecision>(complete => { resolve = complete; });
  return { promise, resolve };
}

function fixture(t: test.TestContext, mode: "always-on" | "push-to-talk" = "push-to-talk") {
  const config = structuredClone(VOICE_CONFIG_DEFAULTS);
  const roster = ["Finch", "Steve", "Luna", "Hazel"].map(name => ({
    sessionId: name, name, key: "task:" + name, taskId: name, role: "private role", agent: "claude" as const,
    kind: "session" as const, colorId: null, state: "running" as const,
  }));
  const sessions = roster.map(({ name }) => mkSession({ id: name, name, state: "idle", runtime: "sdk" }));
  const reviews: ReviewItem[] = [];
  const answers: SpokenChoice[] = [];
  const lines: AnnouncementJob[] = [];
  const rows: string[][] = [];
  const calls: { count: number; signal: AbortSignal }[] = [];
  const env: { busy: boolean; listener: string; decide: RecipientLookup } = {
    busy: false, listener: "mic", decide: async () => null,
  };
  let notify!: (event: ServerEvent) => void;
  let time = 1;
  const now = () => ++time;
  const ports: ConversationPorts = {
    registry: {
      getSession: id => sessions.find(s => s.id === id), getTask: () => undefined, listResidentRuns: () => [],
      actionablePendingReviews: () => [], operatorReplyIdentity: id => "episode-" + id,
      subscribe(listener) { notify = listener; return () => {}; },
    },
    questions: {
      forSession: id => reviews.filter(r => r.sessionId === id), privateAnnouncements: () => config.spokenReplies.privateAnnouncements,
      commit(answer) {
        answers.push(answer);
        reviews.find(r => r.id === answer.reviewId)!.status = "answered";
        call.revalidate();
        return true;
      },
    },
    config: () => config, busy: () => env.busy,
    decide: (text, count, signal) => { calls.push({ count, signal }); return env.decide(text, count, signal); },
    state: (): VoiceState => ({ ...voiceStateOff(), roster, conversation: call.projection(null, mode) }),
    listener: () => env.listener, hostNowUs: now, operatorName: () => "Private",
    unavailable: () => null, publish() {}, retract() {},
    speech: () => ({
      open: ((_purpose: string, _words: string, _card: null, job: AnnouncementJob) => {
        lines.push(job);
        return { id: job.eventKey };
      }) as VoiceSpeechManager["open"],
      stopAll() {},
    }),
    submit(turn, queued) {
      rows.push([turn.sessionId!, turn.utterance.text]);
      queued(turn.utterance.id);
      return "accepted";
    },
  };
  const call = new VoiceConversationCoordinator(ports);
  t.after(() => call.dispose());
  const start = (sessionId: string) => call.change({ action: "start", generation: call.epoch, sessionId });
  const file = (sessionId = "Steve", question = "Which database should I use?", allowed = true) => {
    const review: ReviewItem = { ...requestInputReview({ question, options: [{ label: "Postgres" }, { label: "SQLite" }] }),
      snoozable: true, id: "question-" + reviews.length, sessionId, status: "pending", response: null, createdAt: Date.now(), resolvedAt: null };
    reviews.push(review);
    call.question(review, () => true, allowed);
    return review;
  };
  const last = () => lines.at(-1)!;
  const play = (pattern: RegExp, stop = false) => {
    const job = last();
    assert.match(job.render(), pattern);
    assert.ok(job.valid(false));
    job.playbackStarted!(job.eventKey, now());
    job.settled!(stop ? "stopped" : "finished", now());
  };
  const input = (text: string) => call.input.complete(now(), time, VoiceUtteranceSchema.parse({
    id: String(time), text, backend: "sherpa-onnx", capturedAt: 20,
  }), env.listener, call.epoch, call.current)!;
  async function say(text: string) {
    const turn = input(text);
    call.accept(turn, call.input.command(undefined, text, roster, call.identity));
    await drain();
    return turn;
  }
  function remove(id: string) {
    sessions.splice(sessions.findIndex(s => s.id === id), 1);
    notify({ type: "session_remove", id });
  }
  assert.equal(start("Finch"), null);
  play(/Finch here/);
  return { call, config, file, rows, lines, answers, calls, say, input, env, last, play, remove, roster, sessions, start, now };
}

for (const mode of ["push-to-talk", "always-on"] as const) {
  for (const reason of ["expiry", "withdrawal", "opt-out"] as const) {
    test(mode + " discards a possible guest answer decoded after " + reason, async t => {
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
      const f = fixture(t, mode);
      f.config.conversationRouting = true;
      const review = f.file();
      f.play(/Steve has/);
      await drain();
      t.mock.timers.tick(44_999);
      const delayed = f.input(reason === "withdrawal" ? "SQLite" : "Use Postgres");
      if (reason === "expiry") t.mock.timers.tick(1);
      else {
        if (reason === "withdrawal") review.status = "answered";
        else f.config.conversationRouting = false;
        f.call.revalidate();
      }
      f.call.accept(delayed, null);
      await drain();
      assert.deepEqual(f.rows, []);
      assert.deepEqual(f.answers, []);
      assert.equal(f.calls.length, 0);
      assert.equal(f.call.current?.name, "Finch");
      f.play(/Nothing sent/);
      await f.say("Use Postgres");
      assert.deepEqual(f.rows, [["Finch", "Use Postgres"]]);
    });
  }

  test(mode + " keeps an unrelated instruction with Finch during guest withdrawal", async t => {
    const f = fixture(t, mode);
    f.config.conversationRouting = true;
    const review = f.file();
    f.play(/Steve has/);
    const delayed = f.input("Keep checking the build");
    review.status = "answered";
    f.call.revalidate();
    f.call.accept(delayed, null);
    assert.deepEqual(f.rows, [["Finch", "Keep checking the build"]]);
    assert.equal(f.calls.length, 0);
  });

  test(mode + " default, mentions, unannounced targets, early yes, one SQLite commit and return", async t => {
    const f = fixture(t, mode);
    f.file();
    await f.say("What does he need?");
    f.config.conversationRouting = true;
    await f.say("Use Postgres");
    assert.equal(f.lines.length, 1);
    f.file();
    f.play(/Steve has a question/);
    await f.say("Steve, check the build");
    await f.say("Keep checking the build");
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.rows.map(r => r[0]), Array(4).fill("Finch"));
    const held = await f.say("Use Postgres");
    f.play(/Finch or Steve/);
    await f.say("Luna");
    f.play(/Finch or Steve/);
    const choice = await f.say("Steve");
    assert.equal(f.call.current?.name, "Steve");
    f.play(/Steve asks/);
    const early = f.input("Use Postgres");
    f.play(/Postgres.*SQLite/);
    for (const turn of [held, choice, early]) f.call.accept(turn, null);
    assert.equal(f.call.projection(null).question?.phase, "listening");
    f.file("Luna");
    assert.match(f.last().render(), /Options/);
    await f.say("Use SQLite");
    assert.equal(f.answers.length, 0);
    const readback = f.last();
    const onset = f.now() + 2;
    f.play(/Your answer is SQLite/, true);
    f.call.input.interrupt(onset, readback.eventKey);
    const yes = { ...f.input("yes"), pressedAtUs: onset, interruptedJob: readback.eventKey };
    f.call.accept(yes, null);
    f.call.accept(yes, null);
    assert.deepEqual(f.answers.map(a => a.selections?.[0]?.selected), [["o1"]]);
    assert.equal(f.call.current?.name, "Finch");
    f.play(/Answer sent. Back to Finch/);
    assert.equal(f.calls.length, 1);
    assert.equal(f.rows.length, 4);
  });

  test(mode + " choosing Finch spends the original words once", async t => {
    const f = fixture(t, mode);
    f.config.conversationRouting = true;
    f.file();
    f.play(/Steve has/);
    await f.say("Use Postgres");
    f.play(/Finch or Steve/);
    const turn = await f.say("Finch");
    f.call.accept(turn, null);
    assert.deepEqual(f.rows, [["Finch", "Use Postgres"]]);
    assert.equal(f.call.projection(null).question, undefined);
    assert.deepEqual(f.answers, []);
  });
}

test("Decision model Off asks locally without an API request, Codex fallback or premature delivery", async t => {
  const { conversationRouting, decisionProvider } = getVoiceConfig();
  const enabled = voiceModelRoutingAllowed();
  t.after(() => {
    setVoiceConfig({ conversationRouting, decisionProvider });
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_FLAG, enabled });
  });
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: VOICE_FLAG, enabled: true }).ok);
  assert.ok(voiceModelRoutingAllowed());
  const f = fixture(t);
  Object.assign(f.config, setVoiceConfig({ conversationRouting: true, decisionProvider: "off" }));
  f.env.decide = decideRecipient;
  // Both API requests and signed-in jobs go through this boundary, after the real consent check.
  const providers = t.mock.method(voiceChoiceProviders, "resolveChoices", async () => null);
  f.file();
  f.play(/Steve has a question/);
  await f.say("Use Postgres");
  assert.equal(f.calls.length, 1);
  f.play(/^Finch or Steve\?$/);
  assert.equal(f.call.current?.name, "Finch");
  assert.equal(f.call.projection(null).question, undefined);
  assert.deepEqual(f.rows, []);
  assert.deepEqual(f.answers, []);
  await f.say("Finch");
  assert.deepEqual(f.rows, [["Finch", "Use Postgres"]]);
  assert.deepEqual(f.answers, []);
  assert.equal(providers.mock.callCount(), 0);

  // The same provider boundary is reachable as soon as only the Off setting changes.
  setVoiceConfig({ decisionProvider: null });
  await decideRecipient("Use Postgres", 1, new AbortController().signal);
  assert.equal(providers.mock.callCount(), 1);
});

test("capture deferral, suppressed notifications, private, muted, approvals and interrupted alerts", async t => {
  const f = fixture(t);
  f.config.conversationRouting = true;
  f.file("Steve", undefined, false);
  f.config.spokenReplies.privateAnnouncements = true;
  f.file();
  f.config.spokenReplies.privateAnnouncements = false;
  f.file("Steve", "Should I publish?");
  speakerStore.setMuted("session:Steve", true);
  try { f.file(); } finally { speakerStore.setMuted("session:Steve", false); }
  f.env.busy = true;
  f.file();
  assert.equal(f.lines.length, 1);
  f.env.busy = false;
  f.call.revalidate();
  f.play(/Steve has/, true);
  await f.say("Use Postgres");
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.rows, [["Finch", "Use Postgres"]]);
});

for (const reason of ["withdrawal", "revision", "opt-out", "switch", "hang-up", "replacement", "lost listener"]) {
  test(reason + " cancels a pending decision and refuses late inference", async t => {
    const f = fixture(t);
    f.config.conversationRouting = true;
    const pending = deferredDecision();
    f.env.decide = () => pending.promise;
    const q = f.file();
    f.play(/Steve has/);
    await f.say("What does he need?");
    assert.equal(f.calls.length, 1);
    if (reason === "withdrawal") q.status = "answered";
    if (reason === "revision") q.title += " changed";
    if (reason === "opt-out") f.config.conversationRouting = false;
    if (reason === "switch") await f.say("talk to Luna");
    if (reason === "hang-up") await f.say("end conversation");
    if (reason === "replacement") await f.say("changed my mind");
    if (reason === "lost listener") f.env.listener = "other";
    f.call.revalidate();
    assert.ok(f.calls[0]!.signal.aborted);
    pending.resolve({ index: 0, automatic: true });
    await drain();
    assert.deepEqual(f.rows, []);
    assert.deepEqual(f.answers, []);
    assert.notEqual(f.call.current?.name, "Steve");
  });
}

test("timeout asks locally, expiration drops the words, no late result wins", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const f = fixture(t);
  const pending = deferredDecision();
  f.env.decide = () => pending.promise;
  f.config.conversationRouting = true;
  f.file();
  f.play(/Steve has/);
  await f.say("Use Postgres");
  t.mock.timers.tick(901);
  await drain();
  f.play(/Finch or Steve/);
  t.mock.timers.tick(20_000);
  f.play(/expired/);
  pending.resolve({ index: 0, automatic: true });
  await drain();
  assert.deepEqual(f.rows, []);
});

for (const action of ["cancel", "guest loss", "opt-out", "primary loss", "switch", "expired"]) {
  test("qualified fixture opens only one question, then " + action, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const f = fixture(t);
    f.config.conversationRouting = true;
    const primary = f.sessions[0]!;
    primary.state = "working";
    primary.workCycle = { active: true, generation: 1, completedAt: null, updatedAt: 1, logicalKey: "build" };
    f.call.work.changed(primary);
    f.env.decide = async () => ({ index: 1, automatic: true });
    f.file();
    f.play(/Steve has/);
    await f.say("Use Postgres");
    f.play(/Steve asks/);
    f.play(/Options/);
    primary.state = "idle";
    primary.workCycle = { ...primary.workCycle, active: false, generation: 2, completedAt: 5 };
    if (action === "guest loss") f.remove("Steve");
    if (action === "primary loss") f.remove("Finch");
    if (action === "cancel") await f.say("cancel");
    if (action === "opt-out") {
      f.config.conversationRouting = false;
      f.call.revalidate();
    }
    if (action === "expired") t.mock.timers.tick(90_001);
    if (action === "switch") await f.say("talk to Luna");
    assert.equal(f.rows.length + f.answers.length, 0);
    if (action === "switch") assert.equal(f.call.current?.name, "Luna");
    else if (action === "primary loss") assert.equal(f.call.current, null);
    else {
      f.play(/Back to Finch/);
      t.mock.timers.tick(1300);
      f.play(/My turn has ended/);
    }
  });
}

test("a withdrawn guest's delayed answer cannot be reassigned to another heard guest", async t => {
  const f = fixture(t);
  f.config.conversationRouting = true;
  const review = f.file();
  f.play(/Steve has/);
  f.file("Luna");
  f.play(/Luna has/);
  const delayed = f.input("Use Postgres");
  review.status = "answered";
  // The release can arrive before the registry notification.
  f.call.accept(delayed, null);
  await drain();
  f.play(/Nothing sent/);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.rows, []);
  await f.say("Use Postgres");
  f.play(/^Finch or Luna\?$/);
  assert.deepEqual(f.calls.map(c => c.count), [1]);
});

test("a third heard alert leaves only the two most recent guests alongside Finch", async t => {
  const f = fixture(t);
  f.config.conversationRouting = true;
  for (const name of ["Steve", "Luna", "Hazel"]) {
    f.file(name);
    f.play(new RegExp(name + " has a question"));
  }
  await f.say("Use Postgres");
  f.play(/^Finch or Luna or Hazel\?$/);
  await f.say("Steve");
  f.play(/^Finch or Luna or Hazel\?$/);
  assert.deepEqual(f.rows, []);
  await f.say("Finch");
  assert.deepEqual(f.calls.map(c => c.count), [2]);
  assert.deepEqual(f.rows, [["Finch", "Use Postgres"]]);
  assert.deepEqual(f.answers, []);
});

for (const { deadline, playbackDelay, elapsed, eligible } of [
  { deadline: "heard alert", playbackDelay: 3000, elapsed: 44_999, eligible: true },
  { deadline: "heard alert", playbackDelay: 3000, elapsed: 45_000, eligible: false },
  { deadline: "original alert", playbackDelay: ANNOUNCEMENT_FRESH_MS - 1000, elapsed: 999, eligible: true },
  { deadline: "original alert", playbackDelay: ANNOUNCEMENT_FRESH_MS - 1000, elapsed: 1000, eligible: false },
]) {
  test(deadline + " deadline " + (eligible ? "1 ms before expiry" : "at expiry") + " (" + elapsed + " ms after playback)", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const f = fixture(t);
    f.config.conversationRouting = true;
    f.file();
    t.mock.timers.tick(playbackDelay);
    f.play(/Steve has/);
    await drain();
    t.mock.timers.tick(elapsed);
    await f.say("Use Postgres");
    if (eligible) {
      f.play(/^Finch or Steve\?$/);
      assert.deepEqual(f.rows, []);
      await f.say("Finch");
      assert.deepEqual(f.calls.map(c => c.count), [1]);
    } else {
      assert.equal(f.calls.length, 0);
      assert.equal(f.lines.length, 2);
      assert.equal(f.call.current?.name, "Finch");
      assert.equal(f.call.projection(null).question, undefined);
    }
    assert.deepEqual(f.rows, [["Finch", "Use Postgres"]]);
    assert.deepEqual(f.answers, []);
  });
}

test("a recipient index outside the held choices requires spoken clarification", async t => {
  const f = fixture(t);
  f.config.conversationRouting = true;
  f.env.decide = async () => ({ index: 2, automatic: true });
  f.file();
  f.play(/Steve has/);
  await f.say("Use Postgres");
  f.play(/^Finch or Steve\?$/);
  assert.equal(f.call.current?.name, "Finch");
  assert.deepEqual(f.rows, []);
  assert.deepEqual(f.answers, []);
  await f.say("Finch");
  assert.deepEqual(f.rows, [["Finch", "Use Postgres"]]);
});

test("a confident nonautomatic suggestion puts Steve first but waits for a spoken choice", async t => {
  const f = fixture(t);
  f.config.conversationRouting = true;
  f.env.decide = async () => ({ index: 1, automatic: false });
  f.file();
  f.play(/Steve has/);
  await f.say("Use Postgres");
  f.play(/^Steve or Finch\?$/);
  assert.equal(f.call.current?.name, "Finch");
  assert.equal(f.call.projection(null).question, undefined);
  assert.deepEqual(f.rows, []);
  assert.deepEqual(f.answers, []);
  await f.say("Steve");
  assert.equal(f.call.current?.name, "Steve");
  f.play(/Steve asks/);
  f.play(/Options/);
  assert.equal(f.call.projection(null).question?.phase, "listening");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.rows, []);
  assert.deepEqual(f.answers, []);
});

test("overlapping needs narrow to heard choices and a changed mind can cancel", async t => {
  const f = fixture(t);
  f.config.conversationRouting = true;
  f.file();
  f.play(/Steve has/);
  f.file("Luna");
  f.play(/Luna has/);
  await f.say("What do they need?");
  f.play(/Finch or Steve or Luna/);
  await f.say("Steve or Luna");
  f.play(/Finch or Steve or Luna/);
  await f.say("never mind");
  assert.equal(f.calls.length, 1);
  assert.equal(f.call.current?.name, "Finch");
  assert.deepEqual(f.rows, []);
  assert.deepEqual(f.answers, []);
});

test("identical spoken names cannot resolve by guessed order", async t => {
  const f = fixture(t);
  f.config.conversationRouting = true;
  f.roster[1]!.name = "Fin ch";
  f.file();
  f.play(/Fin ch has/);
  await f.say("What does he need?");
  f.play(/names overlap/);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.rows, []);
});

test("an alert waits for primary confirmation and rechecks eligibility before playback", async t => {
  const f = fixture(t);
  f.config.conversationRouting = true;
  f.file("Finch");
  f.play(/Finch asks/);
  f.play(/Options/);
  await f.say("SQLite");
  f.file();
  f.play(/answer is SQLite/);
  f.call.revalidate();
  assert.match(f.last().render(), /answer is SQLite/);
  await f.say("yes");
  assert.equal(f.answers.length, 1);
  assert.equal(f.calls.length, 0);
  f.call.revalidate();
  assert.match(f.last().render(), /Steve has/);
  f.config.conversationRouting = false;
  assert.equal(f.last().valid(false), false);
  f.call.revalidate();
  assert.deepEqual(f.rows, []);
});
