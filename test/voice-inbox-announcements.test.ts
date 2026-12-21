import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";

Object.assign(process.env, fixtureSupervisorEnv);

const home = tempDir("voice-inbox-announcements-");
// Set before importing anything that resolves the state dir.
process.env.MISSION_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { VOICE_SPEECH_NEURAL_VOICES } = await import("../src/shared/voice-models.ts");
const { VOICE_CONFIG_DEFAULTS, applyVoiceConfigPatch, VoiceConfigPatchSchema, VoiceConfigSchema } = await import("../src/shared/voice.ts");
const {
  SPEAKER_VOICE_IDS, boundedSpokenLine, inboxAnnouncementLine, speakerCallSign, speechSafeTopic, VOICE_SPOKEN_REPLIES_FLAG, withCallSign,
} = await import("../src/shared/voice-announcements.ts");
const { DIRECT_ANSWER_FALLBACK, directAnswerLine } = await import("../src/shared/voice-direct-answers.ts");
type SpokenName = import("../src/shared/voice-names.ts").SpokenName;
const { ResidentIdentitySectionSchema } = await import("../src/shared/residents.ts");
const { SpeakerStore } = await import("../src/server/voice/speakers.ts");
const { InboxAnnouncer } = await import("../src/server/voice/announcements.ts");
const { announcementClaims } = await import("../src/server/voice/announcement-claims.ts");
type AnnouncementJob = import("../src/server/voice/speech.ts").AnnouncementJob;
type ReviewItem = import("../src/shared/types.ts").ReviewItem;
type ReportItem = import("../src/shared/reports.ts").ReportItem;
type VoiceConfig = import("../src/shared/voice.ts").VoiceConfig;

before(() => ensureNativeStateLockAddon());
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => openDb().exec("DELETE FROM voice_speakers; DELETE FROM voice_announcements;"));

// ---- wording and budget ----

test("a spoken line holds at most two sentences and 25 words, and is never cropped", () => {
  const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
  assert.equal(boundedSpokenLine(`${words(25)}.`), `${words(25)}.`);
  assert.equal(boundedSpokenLine(`${words(12)}. ${words(13)}.`), `${words(12)}. ${words(13)}.`);
  assert.equal(boundedSpokenLine(`${words(26)}.`), null);
  assert.equal(boundedSpokenLine("One. Two. Three."), null);
  assert.equal(boundedSpokenLine("   "), null);
});

test("only short plain topics are said aloud; code, links, paths and secrets fall back to generic words", () => {
  assert.equal(speechSafeTopic("Build status"), "Build status");
  assert.equal(speechSafeTopic("Release date?"), "Release date");
  for (const unsafe of [
    "See https://example.com/run", "Fix `npm test`", "src/server/db.ts failing", "C:\\Users\\me", "token sk-abcdef123456",
    "a1b2c3d4e5f6a7b8c9d0e1f2", "ops@example.com", "<b>bold</b>", "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen", "",
  ]) assert.equal(speechSafeTopic(unsafe), null, unsafe);
  assert.equal(inboxAnnouncementLine("report", "Build status", false), "I published “Build status” in your inbox.");
  assert.equal(inboxAnnouncementLine("report", "Build status", true), "I published a report in your inbox.");
  assert.equal(inboxAnnouncementLine("question", "Release date", false), "I need your answer in the inbox: Release date.");
  assert.equal(inboxAnnouncementLine("decisions", "https://x.test", false), "I need your decisions in the inbox.");
  assert.equal(inboxAnnouncementLine("question", "First thing. Second thing. Third thing", false), "I need your answer in the inbox.");
});

test("the speaker voices are the Supertonic 3 catalog, and a resident revision without one still parses", () => {
  assert.deepEqual(SPEAKER_VOICE_IDS, VOICE_SPEECH_NEURAL_VOICES.map(voice => voice.id));
  assert.equal(SPEAKER_VOICE_IDS.length, 10);
  assert.deepEqual(ResidentIdentitySectionSchema.parse({ name: "Finch" }), { name: "Finch", description: "" });
  assert.equal(ResidentIdentitySectionSchema.parse({ name: "Finch", voice: "supertonic-3/M4" }).voice, "supertonic-3/M4");
  assert.equal(ResidentIdentitySectionSchema.safeParse({ name: "Finch", voice: "system:Samantha" }).success, false);
});

test("the inbox switches start on, private announcements off, and older configs parse with those defaults", () => {
  assert.deepEqual(VOICE_CONFIG_DEFAULTS.spokenReplies, { workStarted: false, completionAcknowledgment: false, directAnswers: true, scope: "addressed", intent: "questions", inboxQuestions: true, reports: true, privateAnnouncements: false, sayCallSign: false, speakerOverlay: true, liveCaptions: false, muteDuringCalls: true, holdDuringCalls: true, replyFiling: "unspoken", replyScope: "voice", replyRetentionDays: 7, answerLength: "brief" });
  assert.deepEqual(VoiceConfigSchema.parse({ speech: { playback: true } }).spokenReplies, VOICE_CONFIG_DEFAULTS.spokenReplies);
  const patched = applyVoiceConfigPatch(VOICE_CONFIG_DEFAULTS, { spokenReplies: { reports: false } });
  assert.deepEqual(patched.spokenReplies, { workStarted: false, completionAcknowledgment: false, directAnswers: true, scope: "addressed", intent: "questions", inboxQuestions: true, reports: false, privateAnnouncements: false, sayCallSign: false, speakerOverlay: true, liveCaptions: false, muteDuringCalls: true, holdDuringCalls: true, replyFiling: "unspoken", replyScope: "voice", replyRetentionDays: 7, answerLength: "brief" });
});

test("spoken reply patches validate the same fields as saved settings and leave omitted fields alone", () => {
  const settings = {
    workStarted: true, completionAcknowledgment: true, directAnswers: false, scope: "explicit", intent: "invitations",
    inboxQuestions: false, reports: false, privateAnnouncements: true, sayCallSign: true, speakerOverlay: false, liveCaptions: true, muteDuringCalls: true, holdDuringCalls: false,
    replyFiling: "always", replyScope: "all", replyRetentionDays: 3, answerLength: "extended",
  } satisfies VoiceConfig["spokenReplies"];
  const saved = VoiceConfigSchema.parse({ spokenReplies: settings });
  assert.deepEqual(saved.spokenReplies, settings);
  for (const [key, value] of Object.entries(settings)) {
    // A stored `holdDuringCalls` alone is the old single switch (migrated, see the next test), so say muting is on.
    const oneField = { spokenReplies: key === "holdDuringCalls" ? { muteDuringCalls: true, [key]: value } : { [key]: value } };
    assert.deepEqual(VoiceConfigPatchSchema.parse(oneField), oneField);
    assert.deepEqual(VoiceConfigSchema.parse(oneField).spokenReplies, { ...VOICE_CONFIG_DEFAULTS.spokenReplies, [key]: value });
    const invalid = { spokenReplies: { [key]: "unsupported" } };
    assert.equal(VoiceConfigSchema.safeParse(invalid).success, false, key);
    assert.equal(VoiceConfigPatchSchema.safeParse(invalid).success, false, key);
  }
  const empty = VoiceConfigPatchSchema.parse({ spokenReplies: {} });
  assert.deepEqual(applyVoiceConfigPatch(saved, empty).spokenReplies, settings);
  const unknown = { spokenReplies: { futureOption: true } };
  assert.equal(VoiceConfigPatchSchema.safeParse(unknown).success, false);
  assert.deepEqual(VoiceConfigSchema.parse(unknown).spokenReplies, VOICE_CONFIG_DEFAULTS.spokenReplies);
});

test("saying the call sign starts off, and a config stored before it existed reads it as off", () => {
  assert.equal(VOICE_CONFIG_DEFAULTS.spokenReplies.sayCallSign, false);
  // Every field an older build wrote, without the new one: it parses, keeps them, and stays off.
  const older = { workStarted: true, completionAcknowledgment: true, directAnswers: false, scope: "explicit", intent: "invitations",
    inboxQuestions: false, reports: false, privateAnnouncements: true } as const;
  const read = VoiceConfigSchema.parse({ spokenReplies: older });
  assert.deepEqual(read.spokenReplies, { ...older, sayCallSign: false, speakerOverlay: true, liveCaptions: false, muteDuringCalls: true, holdDuringCalls: true, replyFiling: "unspoken", replyScope: "voice", replyRetentionDays: 7, answerLength: "brief" });
  assert.equal(applyVoiceConfigPatch(read, { spokenReplies: { sayCallSign: true } }).spokenReplies.sayCallSign, true);
});

// ---- the speaker's call sign ----

const wordsLine = (n: number) => Array.from({ length: n }, (_, i) => "word" + String(i)).join(" ") + ".";

test("the call sign goes first in the colon form, once, and a speaker without one says the line unchanged", () => {
  assert.equal(withCallSign("CI passed on the branch.", "Finch"), "Finch: CI passed on the branch.");
  assert.equal(withCallSign("I’m on it.", "Pied Piper"), "Pied Piper: I’m on it.");
  assert.equal(withCallSign("CI passed.", "  Pied   Piper "), "Pied Piper: CI passed.", "stored spacing is said as one name");
  for (const none of [null, undefined, "", "   "]) assert.equal(withCallSign("CI passed.", none), "CI passed.");
  // A line that already starts with the name, in any case or after an opening quote, is not doubled.
  for (const already of ["Finch here. CI passed.", "finch: CI passed.", "FINCH, CI passed.", "“Finch” is done.", "Finch."]) {
    assert.equal(withCallSign(already, "Finch"), already, already);
  }
  assert.equal(withCallSign("Pied   Piper here.", "Pied Piper"), "Pied   Piper here.");
  // A name that itself opens with punctuation matches the line as written, and still only once.
  assert.equal(withCallSign("(Finch): CI passed.", "(Finch)"), "(Finch): CI passed.");
  assert.equal(withCallSign("CI passed.", "(Finch)"), "(Finch): CI passed.");
  assert.equal(withCallSign("“Atlas” here.", "“Atlas”"), "“Atlas” here.");
  // Only the whole name counts: a longer word, or the name later in the line, still takes the prefix.
  assert.equal(withCallSign("Finchley merged.", "Finch"), "Finch: Finchley merged.");
  assert.equal(withCallSign("Ask Finch later.", "Finch"), "Finch: Ask Finch later.");
});

test("the fallback and every producer's line take the call sign, which never counts against the takeaway budget", () => {
  assert.equal(withCallSign(DIRECT_ANSWER_FALLBACK, "Finch"), "Finch: My reply is ready.");
  assert.equal(withCallSign(directAnswerLine(wordsLine(30)), "Finch"), "Finch: My reply is ready.", "an over-budget takeaway falls back first");
  const full = directAnswerLine(wordsLine(25));
  assert.equal(full, wordsLine(25), "the agent's own 25 words fit the budget");
  assert.equal(withCallSign(full, "Finch"), "Finch: " + wordsLine(25), "and the name is added after it, uncounted");
  assert.equal(withCallSign("I’m on it.", "Finch"), "Finch: I’m on it.");
  assert.equal(withCallSign(inboxAnnouncementLine("question", "Release date", false), "Finch"), "Finch: I need your answer in the inbox: Release date.");
  assert.equal(withCallSign(inboxAnnouncementLine("decisions", "Launch plan", false), "Finch"), "Finch: I need your decisions in the inbox: Launch plan.");
  assert.equal(withCallSign(inboxAnnouncementLine("report", "Build status", true), "Finch"), "Finch: I published a report in your inbox.");
});

test("a speaker's call sign is its roster name: a resident's reference or profile name, a session's task call sign, never a title", () => {
  const entry = (patch: Partial<SpokenName>) => ({
    key: "task:t-1", name: "Finch", kind: "session" as const, sessionId: "s-1", state: "running" as const, ...patch,
  });
  const roster = [
    entry({ key: "resident:p-1", name: "Atlas", kind: "resident", sessionId: "s-9" }),
    entry({ key: "task:t-old", name: "Wren", sessionId: "s-2", state: "not-running" }),
    entry({ key: "task:t-2", name: "Heron", sessionId: "s-2" }),
    entry({}),
  ];
  assert.equal(speakerCallSign("session:s-1", roster), "Finch");
  assert.equal(speakerCallSign("resident:p-1", roster), "Atlas");
  assert.equal(speakerCallSign("session:s-2", roster), "Heron", "the running task's name wins over a stale entry");
  // A resident's run session speaks as the resident, so its own session key has no name to say.
  assert.equal(speakerCallSign("session:s-9", roster), null);
  assert.equal(speakerCallSign("session:untitled", roster), null, "a session whose task has no call sign has nothing to say");
  assert.equal(speakerCallSign("resident:p-2", roster), null);
  for (const malformed of ["", "session:", ":s-1", "task:t-1"]) assert.equal(speakerCallSign(malformed, roster), null, malformed);
});

// ---- speaker identity ----

test("every built-in voice can be drawn, a draw happens once per speaker, and repeats across speakers are allowed", () => {
  for (const [index, id] of SPEAKER_VOICE_IDS.entries()) {
    const store = new SpeakerStore({ random: () => index });
    assert.equal(store.voice(`session:s-${index}`), id);
    // A second store (another request, a restart) reads the same single allocation.
    assert.equal(new SpeakerStore({ random: () => (index + 1) % 10 }).voice(`session:s-${index}`), id);
  }
  const same = new SpeakerStore({ random: () => 3 });
  assert.equal(same.voice("session:a"), same.voice("session:b"));
  assert.equal((openDb().prepare("SELECT COUNT(*) AS n FROM voice_speakers").get() as { n: number }).n, 12);
});

test("a session that moved runtimes keeps its voice and mute; a mute survives a new store", () => {
  const store = new SpeakerStore({ random: () => 7 });
  const original = store.voice("session:before");
  store.setMuted("session:before", true);
  openDb().prepare(`INSERT INTO session_runtime_transfers
    (id, revision, source_session_id, note_key, state, reason, successor_session_id, facts_json, created_at, updated_at)
    VALUES ('t-1', 1, 'before', 'note', 'adopted', 'runtime', 'after', '{}', 1, 1)`).run();
  const next = new SpeakerStore({ random: () => 0 });
  assert.equal(next.voice("session:after"), original);
  assert.equal(next.muted("session:after"), true);
  next.setMuted("session:after", false);
  assert.equal(new SpeakerStore().muted("session:after"), false);
  assert.equal(new SpeakerStore().muted("session:before"), true);
});

test("failed transfer lookup leaves identity allocation retryable", () => {
  const db = openDb();
  db.exec("SAVEPOINT speaker_lookup");
  try {
    db.exec("ALTER TABLE session_runtime_transfers RENAME TO offline_transfers");
    assert.throws(() => new SpeakerStore().voice("session:retry"), /session_runtime_transfers/);
    assert.equal(db.prepare("SELECT 1 FROM voice_speakers WHERE source_key = 'session:retry'").get(), undefined);
  } finally {
    db.exec("ROLLBACK TO speaker_lookup; RELEASE speaker_lookup");
  }
  assert.ok(new SpeakerStore().voice("session:retry"));
});

test("adoption reconciles an already opened successor with the muted source", () => {
  const source = new SpeakerStore({ random: () => 1 });
  const next = new SpeakerStore({ random: () => 2 });
  source.setMuted("session:src", true);
  assert.notEqual(next.voice("session:dst"), source.voice("session:src"));
  next.adoptSession("src", "dst");
  assert.equal(next.voice("session:dst"), source.voice("session:src"));
  assert.equal(next.muted("session:dst"), true);
  next.setMuted("session:dst", false);
  assert.equal(source.muted("session:src"), true);
});

// ---- the announcer ----

function fixture(overrides: { flags?: string[]; config?: Partial<VoiceConfig>;
  conversationQuestion?: import("../src/server/voice/announcements.ts").AnnouncerDeps["conversationQuestion"] } = {}) {
  const flags = new Set(overrides.flags ?? ["voice", VOICE_SPOKEN_REPLIES_FLAG]);
  let config: VoiceConfig = { ...VOICE_CONFIG_DEFAULTS, ...overrides.config };
  let now = 1_000;
  const reviews = new Map<string, ReviewItem>();
  let reports: ReportItem[] = [];
  let mutes: { authorKey: string }[] = [];
  const runs: Array<{ taskId: string; profileId: string; settings: { identity: { name: string; voice?: string } } }> = [];
  const sessions = new Map<string, { id: string; task?: { id: string } }>();
  const tasks = new Map<string, { sessionId: string | null }>();
  const opened: AnnouncementJob[] = [];
  const speakers = new SpeakerStore({ random: () => 2 });
  const announcer = new InboxAnnouncer({
    conversationQuestion: overrides.conversationQuestion,
    registry: {
      getSession: id => sessions.get(id) as never,
      getTask: id => tasks.get(id),
      getReview: id => reviews.get(id),
      listResidentRuns: () => runs as never,
      reportsToRead: () => reports,
      listReportMutes: () => mutes,
    },
    speakers,
    claims: announcementClaims,
    // Admission claims the event through the shared owner, as the real manager does.
    speech: () => ({ open: ((_purpose: string, _text: string, _card: null, job: AnnouncementJob) => {
      if (!announcementClaims.admit(job.eventKey)) return null;
      opened.push(job);
      return {} as never;
    }) as never, revalidate: () => {}, withdrawUnplayed: () => false }),
    enabled: id => flags.has(id),
    config: () => config,
    now: () => now,
  });
  const review = (id: string, patch: Partial<ReviewItem> = {}): ReviewItem => {
    const item = { id, sessionId: "s-1", kind: "input", title: "Release date", body: "When?", status: "pending", response: null,
      decisions: null, selections: null, resolvedBy: null, createdAt: now, resolvedAt: null, ...patch } as ReviewItem;
    reviews.set(id, item);
    return item;
  };
  const report = (id: string, patch: Partial<ReportItem> = {}): ReportItem => {
    const item = { id, sessionId: "s-1", taskId: null, author: { key: "session:s-1", name: "Finch", residentProfileId: null },
      title: "Build status", rootId: id, version: 1, supersededBy: null, readAt: null, createdAt: now, ...patch } as ReportItem;
    reports = [...reports.filter(r => r.rootId !== item.rootId), item];
    return item;
  };
  return {
    announcer, opened, reviews, speakers, runs, sessions, tasks,
    review, report,
    setConfig: (patch: Partial<VoiceConfig>) => { config = { ...config, ...patch }; },
    setFlag: (id: string, on: boolean) => { if (on) flags.add(id); else flags.delete(id); },
    advance: (ms: number) => { now += ms; },
    readAll: () => { reports = reports.map(r => ({ ...r, readAt: now })); },
    muteAuthor: (key: string) => { mutes = [{ authorKey: key }]; },
  };
}

test("with the preview, Voice or playback off nothing is announced and nothing is claimed", () => {
  for (const variant of [{ flags: ["voice"] }, { flags: [VOICE_SPOKEN_REPLIES_FLAG] },
    { config: { speech: { ...VOICE_CONFIG_DEFAULTS.speech, playback: false } } },
    { config: { spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, inboxQuestions: false, reports: false } } }]) {
    const f = fixture(variant);
    f.announcer.questionFiled(f.review("q-1"), []);
    f.announcer.reportPosted(f.report("r-1"));
    assert.equal(f.opened.length, 0);
  }
  assert.equal((openDb().prepare("SELECT COUNT(*) AS n FROM voice_announcements").get() as { n: number }).n, 0);
});

test("a generic input handoff covers its late inbox filing and replacement but leaves a distinct question audible", async t => {
  const { ConversationWork } = await import("../src/server/voice/conversation-work.ts");
  const { mkSession } = await import("./helpers/session-fixture.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const session = mkSession({ id: "s-1", state: "awaiting_input", stateConfirmed: true });
  const heard: string[] = [];
  const work = new ConversationWork({ session: () => session, now: Date.now, refresh() {},
    speak(cue) {
      assert.ok(cue.valid());
      assert.ok(announcementClaims.admit(cue.key));
      assert.ok(announcementClaims.handOff(cue.key));
      cue.handedOff?.();
      heard.push(cue.line);
      return true;
    } });
  t.after(() => work.detach());
  const f = fixture({ conversationQuestion: (...args) => work.question(...args) });
  work.attach("episode", session);
  t.mock.timers.tick(250);
  assert.deepEqual(heard, ["I need your input. Check the session."]);
  session.pendingReviews = 1;
  work.changed(session);
  const late = f.review("late", { snoozable: true });
  f.announcer.questionFiled(late, []);
  assert.ok(announcementClaims.handedOff("question:late"));
  f.reviews.set(late.id, { ...late, status: "superseded" });
  f.announcer.questionFiled(f.review("replacement", { snoozable: true }), [late]);
  assert.ok(announcementClaims.handedOff("question:replacement"));
  assert.deepEqual(heard, ["I need your input. Check the session."]);
  f.announcer.questionFiled(f.review("separate", { snoozable: true }), []);
  assert.deepEqual(heard, ["I need your input. Check the session.", "I have a question. Answer it in your inbox."]);
  assert.equal(f.opened.length, 0);
});

for (const outcome of ["available", "still refused", "resolved", "replaced", "hangup", "inbox category off"]) {
  test(`a refused conversation decision without an inbox fallback retries only while current: ${outcome}`, async t => {
    const { ConversationWork } = await import("../src/server/voice/conversation-work.ts");
    const { mkSession } = await import("./helpers/session-fixture.ts");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const session = mkSession({ id: "s-1", pendingReviews: 1 });
    const offers: string[] = [];
    const admitted: import("../src/server/voice/conversation-work.ts").WorkCue[] = [];
    const work = new ConversationWork({ session: () => session, now: Date.now, refresh() {},
      speak(cue) {
        offers.push(cue.key);
        if (offers.length === 1 || outcome === "still refused" || !announcementClaims.admit(cue.key)) return false;
        admitted.push(cue);
        return true;
      } });
    work.attach("episode", session);
    t.after(() => work.detach());
    const f = fixture({ conversationQuestion: (...args) => work.question(...args) });
    const off = outcome === "inbox category off";
    if (off) f.setConfig({ spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, inboxQuestions: false } });
    const review = f.review("approval", { kind: off ? "plan-decisions" : "plan" });
    f.announcer.questionFiled(review, []);
    t.mock.timers.tick(249);
    assert.deepEqual(offers, ["question:approval"]);
    if (outcome === "resolved") f.reviews.set(review.id, { ...review, status: "answered" });
    if (outcome === "replaced") {
      f.reviews.set(review.id, { ...review, status: "superseded" });
      f.announcer.questionFiled(f.review("replacement", { kind: "plan" }), [review]);
    }
    if (outcome === "hangup") work.detach();
    t.mock.timers.tick(1);
    const retry = outcome === "available" || off || outcome === "still refused";
    assert.equal(offers.filter(key => key === "question:approval").length, retry ? 2 : 1);
    const heard = outcome === "replaced" ? ["question:replacement"] : outcome === "available" || off ? ["question:approval"] : [];
    assert.deepEqual(admitted.map(cue => cue.key), heard);
    for (const cue of admitted) {
      assert.equal(cue.line, "I need a decision. Check your inbox.");
      assert.ok(cue.valid());
      assert.ok(announcementClaims.handOff(cue.key));
      assert.equal(announcementClaims.handOff(cue.key), false);
    }
    t.mock.timers.tick(30_000);
    assert.equal(offers.length, retry || outcome === "replaced" ? 2 : 1);
    assert.equal(f.opened.length, 0);
  });
}

test("a refused conversation question falls through to one eligible inbox handoff", async t => {
  const { ConversationWork } = await import("../src/server/voice/conversation-work.ts");
  const { mkSession } = await import("./helpers/session-fixture.ts");
  const session = mkSession({ id: "s-1", pendingReviews: 1 });
  const refused: string[] = [];
  const work = new ConversationWork({ session: () => session, now: Date.now, refresh() {},
    speak: cue => { refused.push(cue.key); return false; } });
  work.attach("episode", session);
  t.after(() => work.detach());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture({ conversationQuestion: (...args) => work.question(...args) });
  const review = f.review("refused", { snoozable: true });
  f.announcer.questionFiled(review, []);
  t.mock.timers.tick(1000);
  assert.deepEqual(refused, ["question:refused"]);
  assert.equal(f.opened.length, 1);
  const job = f.opened[0]!;
  assert.equal(job.eventKey, refused[0]);
  assert.ok(job.valid());
  assert.equal(announcementClaims.handOff(job.eventKey), true);
  job.handedOff?.();
  f.announcer.questionFiled(review, []);
  assert.equal(f.opened.length, 1);
  assert.equal(announcementClaims.handOff(job.eventKey), false);
});

test("a question is announced once in its session's voice and drops when resolved or stale", () => {
  const f = fixture();
  const filed = f.review("q-1");
  f.announcer.questionFiled(filed, []);
  f.announcer.questionFiled(filed, []);
  assert.equal(f.opened.length, 1, "a repeated producer call is the same logical event");
  const [job] = f.opened;
  assert.equal(job!.eventKey, "question:q-1");
  assert.deepEqual(job!.voice, { engine: "neural", id: f.speakers.voice("session:s-1") });
  assert.equal(job!.render(), "I need your answer in the inbox: Release date.");
  assert.equal(job!.valid(), true);
  f.reviews.set("q-1", { ...filed, status: "answered" });
  assert.equal(job!.valid(), false, "an answered question is no longer heard");

  const stale = fixture();
  stale.announcer.questionFiled(stale.review("q-2"), []);
  stale.advance(2 * 60_000);
  assert.equal(stale.opened[0]!.valid(), false, "a notice older than its freshness window is dropped");
});

test("decision forms and revisions speak, a retry that replaced a card already heard stays quiet, and plan approvals never speak", () => {
  const f = fixture();
  f.announcer.questionFiled(f.review("form-1", { kind: "plan-decisions", title: "Launch plan" }), []);
  f.announcer.questionFiled(f.review("form-2", { kind: "plan-decisions", title: "Launch plan" }), []);
  // form-1's line was handed to the listener, so a retry that replaces it is the same question.
  assert.equal(announcementClaims.handOff("question:form-1"), true);
  f.announcer.questionFiled(f.review("q-retry", { title: "Release date again" }), [f.reviews.get("form-1")!]);
  f.announcer.questionFiled(f.review("plan-1", { kind: "plan" }), []);
  assert.deepEqual(f.opened.map(job => job.eventKey), ["question:form-1", "question:form-2"]);
  assert.equal(f.opened[0]!.render(), "I need your decisions in the inbox: Launch plan.");
});

test("a report chain is announced once by root, a pending line takes the newest title, and a read chain drops", () => {
  const f = fixture();
  f.announcer.reportPosted(f.report("r-1"));
  const [job] = f.opened;
  assert.equal(job!.eventKey, "report:r-1");
  assert.equal(job!.render(), "I published “Build status” in your inbox.");
  const replacement = f.report("r-2", { rootId: "r-1", version: 2, title: "Build status final" });
  f.announcer.reportPosted(replacement);
  assert.equal(f.opened.length, 1, "a replacement is not a new announcement");
  assert.equal(job!.render(), "I published “Build status final” in your inbox.");
  f.setConfig({ spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, privateAnnouncements: true } });
  assert.equal(job!.render(), "I published a report in your inbox.", "private mode never names the title");
  assert.equal(announcementClaims.handOff(job!.eventKey), true);
  assert.equal(announcementClaims.handOff(job!.eventKey), false, "the handoff is claimed at most once");
  job!.handedOff?.();
  f.setConfig({ spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, privateAnnouncements: false } });
  f.report("r-3", { rootId: "r-1", version: 3, title: "Changed after playback" });
  assert.equal(job!.render(), "I published “Build status final” in your inbox.", "handed-off words do not follow later edits");
  f.muteAuthor("session:s-1");
  assert.equal(job!.valid(), false, "an author muted in the inbox is not announced");
  const read = fixture();
  read.announcer.reportPosted(read.report("r-9"));
  read.readAll();
  assert.equal(read.opened[0]!.valid(), false);
  const stored = openDb().prepare("SELECT * FROM voice_announcements WHERE event_key = 'report:r-1'").get() as Record<string, unknown>;
  assert.deepEqual(Object.keys(stored).sort(), ["claimed_at", "event_key", "handed_at"], "claims never hold the words");
});

test("a source mute silences new and pending lines live; a resident speaks in its pinned voice and is muted by profile", () => {
  const f = fixture();
  f.speakers.setMuted("session:s-1", true);
  f.announcer.reportPosted(f.report("r-1"));
  assert.equal(f.opened.length, 0);
  f.speakers.setMuted("session:s-1", false);
  f.announcer.reportPosted(f.report("r-2"));
  assert.equal(f.opened[0]!.valid(), true);
  f.speakers.setMuted("session:s-1", true);
  assert.equal(f.opened[0]!.valid(), false);

  const resident = fixture();
  resident.sessions.set("s-r", { id: "s-r", task: { id: "task-r" } });
  resident.tasks.set("task-r", { sessionId: "s-r" });
  resident.runs.push({ taskId: "task-r", profileId: "finch", settings: { identity: { name: "Finch", voice: "supertonic-3/M5" } } });
  resident.announcer.questionFiled(resident.review("q-r", { sessionId: "s-r" }), []);
  assert.deepEqual(resident.opened[0]!.voice, { engine: "neural", id: "supertonic-3/M5" });
  resident.speakers.setMuted("resident:finch", true);
  assert.equal(resident.opened[0]!.valid(), false);
  // A run pinned before voices existed speaks in the profile's assigned default.
  resident.runs[0]!.settings.identity = { name: "Finch" };
  resident.speakers.setMuted("resident:finch", false);
  resident.announcer.questionFiled(resident.review("q-r2", { sessionId: "s-r" }), []);
  assert.equal(resident.opened[1]!.voice.id, resident.speakers.voice("resident:finch"));
});

test("turning the preview off makes waiting lines ineligible", () => {
  const f = fixture();
  f.announcer.questionFiled(f.review("q-1"), []);
  f.setFlag(VOICE_SPOKEN_REPLIES_FLAG, false);
  assert.equal(f.opened[0]!.valid(), false);
});

test("later producers inherit producer-neutral keys: separate start and shared final slots, distinct from inbox keys", async () => {
  const { announcementKey } = await import("../src/shared/voice-announcements.ts");
  assert.equal(announcementKey.question("q-1"), "question:q-1");
  assert.equal(announcementKey.report("r-1"), "report:r-1");
  assert.equal(announcementKey.start("session:s-1", "req-1"), "start:session:s-1:req-1");
  assert.equal(announcementKey.final("session:s-1", "req-1"), "final:session:s-1:req-1");
  // One final slot per recipient and request: an answer and a completion share it, a start does not.
  assert.notEqual(announcementKey.start("session:s-1", "req-1"), announcementKey.final("session:s-1", "req-1"));
  assert.notEqual(announcementKey.final("session:s-1", "req-1"), announcementKey.final("session:s-1", "req-2"));
  // The durable claim is per key, so a second producer call for the same final slot is never heard twice.
  const insert = openDb().prepare("INSERT INTO voice_announcements (event_key, claimed_at) VALUES (?, ?) ON CONFLICT(event_key) DO NOTHING");
  assert.equal(insert.run(announcementKey.final("session:s-1", "req-1"), 1).changes, 1);
  assert.equal(insert.run(announcementKey.final("session:s-1", "req-1"), 2).changes, 0);
});

test("each inbox switch silences only its own category", () => {
  const questionsOff = fixture({ config: { spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, inboxQuestions: false } } });
  questionsOff.announcer.questionFiled(questionsOff.review("q-off"), []);
  questionsOff.announcer.questionFiled(questionsOff.review("form-off", { kind: "plan-decisions" }), []);
  questionsOff.announcer.reportPosted(questionsOff.report("r-on"));
  assert.deepEqual(questionsOff.opened.map(job => job.eventKey), ["report:r-on"]);

  const reportsOff = fixture({ config: { spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, reports: false } } });
  reportsOff.announcer.reportPosted(reportsOff.report("r-off"));
  reportsOff.announcer.questionFiled(reportsOff.review("q-on"), []);
  assert.deepEqual(reportsOff.opened.map(job => job.eventKey), ["question:q-on"]);

  // Turning one switch off later drops only that category's waiting line.
  const live = fixture();
  live.announcer.questionFiled(live.review("q-live"), []);
  live.announcer.reportPosted(live.report("r-live"));
  live.setConfig({ spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, reports: false } });
  assert.deepEqual(live.opened.map(job => [job.eventKey, job.valid()]), [["question:q-live", true], ["report:r-live", false]]);
  live.setConfig({ spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, inboxQuestions: false } });
  assert.deepEqual(live.opened.map(job => [job.eventKey, job.valid()]), [["question:q-live", false], ["report:r-live", true]]);
});

test("a running resident keeps its launch voice after a profile edit, and the next launch speaks in the new one", async () => {
  const store = await import("../src/server/residents/store.ts");
  const { residentRunSummary, ResidentProfileRevisionSchema } = await import("../src/shared/residents.ts");
  const { VoiceSpeechManager } = await import("../src/server/voice/speech.ts");
  const settings = (voice?: string) => ResidentProfileRevisionSchema.parse({
    identity: { name: "Finch", ...(voice && { voice }) }, instructions: { markdown: "Watch the release." } });
  const launch = (id: string, revision: number) => {
    assert.equal(store.reserveResidentRun({ id, profileId: "finch", profileRevision: revision, taskId: `task-${id}`,
      launchRequestId: `request-${id}`, launchInput: { version: 3, repoRoot: null, additionalRepoRoots: [], instructions: "" },
      repoSpelling: "", persona: null, runInstructions: "", at: 1 }).reserved, true);
    assert.equal(store.markResidentRunLaunched(id, null, 2), true);
    return residentRunSummary(store.getResidentRun(id)!.run)!;
  };

  // A legacy revision with no voice, then a choice, then an edit to another voice.
  store.createResidentProfile({ id: "finch", settings: settings(), at: 1 });
  const legacy = launch("run-legacy", 1);
  assert.equal(store.updateResidentProfile({ id: "finch", expectedRevision: 1, settings: settings("supertonic-3/M5"), at: 2 }).status, "ok");
  const current = launch("run-current", 2);
  assert.equal(store.updateResidentProfile({ id: "finch", expectedRevision: 2, settings: settings("supertonic-3/F2"), at: 3 }).status, "ok");
  const next = launch("run-next", 3);
  assert.equal(store.getResidentProfile("finch")!.settings.identity.voice, "supertonic-3/F2");

  // A real speech manager with a recording synthesizer and a supervised fixture player.
  const { instance, proof } = fixtureVoiceSupervisor();
  const synthesized: string[] = [];
  const speech = new VoiceSpeechManager({ directory: join(home, "resident-launch-voices"), now: Date.now, changed() {},
    setTimer: () => 0, clearTimer() {}, claims: announcementClaims, target: (_purpose, voice) => voice ? { instance, voice } : null,
    synthesizer: { warm() {}, stop() {}, synthesize: async (_text, voice) => {
      synthesized.push(voice.id);
      return { wav: new Uint8Array([1]), durationMs: 10 };
    } } });
  speech.supervised(instance, "started", proof("started"));
  const runs = [legacy, current, next];
  const speakers = new SpeakerStore({ random: () => 0 });
  const reviews = new Map<string, ReviewItem>();
  const announcer = new InboxAnnouncer({
    registry: {
      getSession: id => ({ id, task: { id: `task-${id.slice("session-".length)}` } }) as never,
      getTask: id => ({ sessionId: `session-${id.slice("task-".length)}` }),
      getReview: id => reviews.get(id), listResidentRuns: () => runs, reportsToRead: () => [], listReportMutes: () => [],
    },
    speakers, claims: announcementClaims, speech: () => speech, enabled: () => true, config: () => VOICE_CONFIG_DEFAULTS, now: Date.now,
  });
  const play = async (run: string) => {
    const review = { id: `q-${run}`, sessionId: `session-${run}`, kind: "input", title: "Release date", body: "When?", status: "pending",
      response: null, decisions: null, selections: null, resolvedBy: null, createdAt: Date.now(), resolvedAt: null } as ReviewItem;
    reviews.set(review.id, review);
    announcer.questionFiled(review, []);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const job = speech.live!;
    assert.equal(job.state, "ready");
    speech.event(job.id, instance, "ended", "finished");
  };
  try {
    await play("run-current");
    await play("run-next");
    await play("run-legacy");
  } finally { speech.dispose(); }
  assert.deepEqual(synthesized, ["supertonic-3/M5", "supertonic-3/F2", "supertonic-3/F1"],
    "the running launch keeps M5 after the edit to F2, the next launch speaks F2, and a pre-voice launch uses the profile default");
  assert.equal(speakers.voice("resident:finch"), "supertonic-3/F1", "the default is the one random draw, kept");
});

test("a session sharing a resident run's task speaks as itself; only the run's bound session speaks as the resident", () => {
  const f = fixture();
  f.runs.push({ taskId: "task-shared", profileId: "finch", settings: { identity: { name: "Finch", voice: "supertonic-3/M5" } } });
  f.tasks.set("task-shared", { sessionId: "s-resident" });
  f.sessions.set("s-resident", { id: "s-resident", task: { id: "task-shared" } });
  f.sessions.set("s-other", { id: "s-other", task: { id: "task-shared" } });
  f.announcer.questionFiled(f.review("q-resident", { sessionId: "s-resident" }), []);
  f.announcer.questionFiled(f.review("q-other", { sessionId: "s-other" }), []);
  assert.deepEqual(f.opened.map(job => job.voice.id), ["supertonic-3/M5", f.speakers.voice("session:s-other")]);
  // The speech manager reads each line's call sign from this key, so the names follow the voices.
  f.announcer.reportPosted(f.report("r-resident", { sessionId: "s-resident", taskId: "task-shared" }));
  assert.deepEqual(f.opened.map(job => job.speaker), ["resident:finch", "session:s-other", "resident:finch"]);
  // Inbox lines never carry the name themselves: the manager adds it once, after the budget.
  assert.equal(f.opened[0]!.render(), "I need your answer in the inbox: Release date.");
  // The resident's live mute silences only the resident's session.
  f.speakers.setMuted("resident:finch", true);
  assert.deepEqual(f.opened.map(job => job.valid()), [false, true, false]);
});

test("a question replaced before its line played is announced in its place; one replaced after it played stays quiet", () => {
  const f = fixture();
  const first = f.review("q-first", { title: "Release date" });
  f.announcer.questionFiled(first, []);
  // Superseded while its line was still waiting: never heard, so the fresh card speaks.
  f.reviews.set(first.id, { ...first, status: "superseded" });
  f.announcer.questionFiled(f.review("q-second", { title: "Release date, revised" }), [first]);
  assert.deepEqual(f.opened.map(job => job.eventKey), ["question:q-first", "question:q-second"]);
  assert.equal(f.opened[0]!.valid(), false);
  assert.equal(f.opened[1]!.render(), "I need your answer in the inbox: Release date, revised.");
  // Once a line was handed to the listener, its replacement is the same logical question.
  assert.equal(announcementClaims.handOff("question:q-second"), true);
  f.setConfig({ spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, inboxQuestions: false } });
  const third = f.review("q-third", { title: "Release date, again" });
  f.announcer.questionFiled(third, [f.reviews.get("q-second")!]);
  assert.equal(announcementClaims.handedOff("question:q-third"), true);
  f.setConfig({ spokenReplies: VOICE_CONFIG_DEFAULTS.spokenReplies });
  f.announcer.questionFiled(f.review("q-fourth"), [third]);
  assert.equal(announcementClaims.handedOff("question:q-fourth"), true);
  assert.equal(f.opened.length, 2);
});

test("a runtime transfer adopted before either session had a voice gives both the same one, whichever is read first", () => {
  openDb().prepare(`INSERT INTO session_runtime_transfers
    (id, revision, source_session_id, note_key, state, reason, successor_session_id, facts_json, created_at, updated_at)
    VALUES ('t-early', 1, 'early-before', 'note-early', 'adopted', 'runtime', 'early-after', '{}', 1, 1)`).run();
  let draws = 0;
  const store = new SpeakerStore({ random: () => [3, 8][draws++]! });
  const successor = store.voice("session:early-after");
  assert.equal(store.voice("session:early-before"), successor, "the predecessor was assigned at the transfer boundary");
  assert.equal(draws, 1, "one draw serves both");
});

test("a plainly labeled credential is never said aloud", () => {
  for (const title of ["Build (a1b2c3d4e5f6g7h8)", "Password hunter2", "API key rotated", "New secret for staging", "Token expired", "SSH key added", "The OTP is ready"]) {
    assert.equal(speechSafeTopic(title), null, title);
    assert.equal(inboxAnnouncementLine("report", title, false), "I published a report in your inbox.", title);
  }
  assert.equal(speechSafeTopic("Release passed review"), "Release passed review", "ordinary words that contain a label are kept");
});

test("visibly sensitive identifiers are never said aloud, by label or by shape", () => {
  for (const title of ["SSN 123456789", "Card 4111 1111 1111 1111", "Account number for Acme", "Call 555-123-4567",
    "Date of birth update", "Passport renewal", "Routing number changed", "Order 1234567"]) {
    assert.equal(speechSafeTopic(title), null, title);
    assert.equal(inboxAnnouncementLine("report", title, false), "I published a report in your inbox.", title);
  }
  for (const ordinary of ["Build 1234 passed", "Release 2026", "Q4 plan", "Version 12.3 notes"]) {
    assert.equal(speechSafeTopic(ordinary), ordinary, ordinary);
  }
});

test("links without a scheme and street addresses are never said aloud", () => {
  for (const title of ["internal.example.com", "See docs.site.io now", "Home address 123 Main Street", "Ship to 42 Elm Road",
    "Billing address changed", "Zip code update"]) {
    assert.equal(speechSafeTopic(title), null, title);
    assert.equal(inboxAnnouncementLine("report", title, false), "I published a report in your inbox.", title);
  }
  for (const ordinary of ["Version 12.3 notes", "Fix the 3 flaky tests", "Address the flaky test", "Build status"]) {
    assert.equal(speechSafeTopic(ordinary), ordinary, ordinary);
  }
});
