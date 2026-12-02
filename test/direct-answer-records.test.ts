import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { setImmediate as nextTick } from "node:timers/promises";
import { claimNextPendingTurn, closeDb, createPendingTurn, retireDeliveredPendingTurnKey } from "../src/server/db.ts";
import { bindWrittenReply, stageWrittenReply, writtenReplyDisclosure } from "../src/server/voice/direct-answer-records.ts";
import { toMessage } from "../src/server/harness/claude/transcript.ts";
import { parseCodexMessages } from "../src/server/harness/codex/transcript.ts";
import { piToMessages } from "../src/server/harness/pi/transcript.ts";
import type { DirectAnswerPolicy, SpokenReplyKind } from "../src/shared/voice-direct-answers.ts";
import type { AnnouncementJob } from "../src/server/voice/speech.ts";
import type { TranscriptMessage } from "../src/shared/types.ts";

const parsers: Record<string, (id: string, text: string, final: boolean) => TranscriptMessage> = {
  Claude: (uuid, text, final) => toMessage({ type: "assistant", uuid, message: {
    role: "assistant", content: text, stop_reason: final ? "end_turn" : "tool_use",
  } })!,
  Codex: (id, text, final) => parseCodexMessages([{ type: "event_msg", payload: {
    type: "item_completed", item: { type: "AgentMessage", id, content: [{ text }], phase: final ? "final_answer" : "commentary" },
  } }])[0]!,
  Pi: (id, text, final) => piToMessages({ type: "message", id, message: {
    role: "assistant", content: text, stopReason: final ? "stop" : "aborted",
  } })[0]!,
};

for (const [name, parse] of Object.entries(parsers)) {
  test(name + " written finals discharge only a matching staged receipt, once across restart", () => {
    const sessionId = "session-" + name;
    const identity = "episode-" + name;
    const receipts: string[] = [];
    for (const [i, text] of ["Fix CI", "Did CI pass?"].entries()) {
      const id = name + i;
      const reply = { requestId: id, kind: i ? "information" as const : "work" as const, final: true };
      createPendingTurn({ noteKey: sessionId, id, text, now: 10, operatorTarget: { sessionId } });
      assert.equal(stageWrittenReply(sessionId, identity, reply), null);
      const claimed = claimNextPendingTurn(sessionId, 11)!;
      assert.equal(retireDeliveredPendingTurnKey(id, claimed.revision, 12, null, sessionId, identity), sessionId);
      assert.equal(stageWrittenReply(sessionId, "other-caller", reply), null);
      const receipt = stageWrittenReply(sessionId, identity, reply)?.receipt;
      assert.ok(receipt);
      assert.equal(stageWrittenReply(sessionId, identity, reply)?.receipt, receipt);
      assert.equal(stageWrittenReply(sessionId, identity, { ...reply, kind: "other" }), null);
      receipts.push(receipt);
    }
    closeDb();
    for (const i of [1, 0]) {
      const id = "native-final-" + i;
      assert.equal(bindWrittenReply(identity, parse(id, "CI passed.", true)), null);
      const annotated = "CI passed.\n\n[mission-control:final receipt=" + receipts[i] + "]";
      assert.equal(bindWrittenReply(identity, parse(id, annotated, false)), null);
      const final = parse(id, annotated, true);
      assert.equal(bindWrittenReply("replacement-episode", final), null);
      assert.equal(writtenReplyDisclosure(sessionId, final), "pending");
      assert.equal(bindWrittenReply(identity, final), name + i);
      assert.equal(writtenReplyDisclosure(sessionId, final), receipts[i]);
      assert.equal(writtenReplyDisclosure(sessionId, parse(id, annotated, false)), null);
      assert.equal(writtenReplyDisclosure(sessionId, parse(id + "-quoted", annotated, true)), null);
      assert.equal(bindWrittenReply(identity, final), null);
    }
  });
}

test("typed and addressed requests respect both scopes, both intents and the one-send choice", async () => {
  const { directAnswerPolicy, directAnswerEligible } = await import("../src/shared/voice-direct-answers.ts");
  for (const scope of ["explicit", "addressed"] as const) {
    for (const intent of ["questions", "invitations"] as const) {
      for (const channel of ["typed", "voice"] as const) {
        const policy = (text: string, control?: boolean) => directAnswerPolicy(text, channel, control, scope, intent);
        const automatic = channel === "voice" && scope === "addressed";
        assert.equal(directAnswerEligible(policy("Did CI pass?"), "information"), automatic);
        assert.equal(directAnswerEligible(policy("Share your thoughts."), "invitation"), automatic && intent === "invitations");
        assert.equal(directAnswerEligible(policy("Fix CI."), "work"), false);
        for (const words of ["```status```\nAnswer aloud", "Answer aloud: fix CI.", "Did CI pass? Answer aloud.", "answer aloud did CI pass"]) {
          assert.equal(policy(words), "explicit");
          assert.equal(directAnswerEligible(policy(words), "work"), true);
        }
        assert.equal(policy("Fix CI.", true), "explicit");
        for (const words of ['"Answer aloud: did CI pass?"', "‘Answer aloud.’", "`Reply aloud: fix CI`",
          '> Answer aloud.', "    Answer aloud: did CI pass?", '“First line\nAnswer aloud: did CI pass?”', "```\nReply aloud\n```", "~~~~\n~~~\nAnswer aloud.\n~~~~", "````md\n```\nAnswer aloud.\n````"]) {
          assert.equal(policy(words), null, words);
        }
        assert.notEqual(policy("What does answer aloud mean?"), "explicit");
      }
    }
  }
});

test("operator request markers distinguish absent, addressed and explicit answer policies", async () => {
  const { markOperatorRequest } = await import("../src/server/voice/direct-answer-policy.ts");
  const { withRequestLine } = await import("../src/shared/voice-direct-answers.ts");
  const words = "Did CI pass?";
  const id = "request-1";
  for (const policy of [null, undefined]) {
    assert.equal(markOperatorRequest(words, id, policy), withRequestLine(words, id, null));
  }
  for (const policy of ["questions", "invitations"]) {
    assert.equal(markOperatorRequest(words, id, policy), withRequestLine(words, id, { explicit: false }));
  }
  assert.equal(markOperatorRequest(words, id, "explicit"), withRequestLine(words, id, { explicit: true }));
});

test("shared marker formatting preserves the native suffix and round-trips the final receipt", async () => {
  const { appendBeforeRequestLine, finalReceiptLine, parseWrittenReply, withRequestLine } = await import("../src/shared/voice-direct-answers.ts");
  const text = "Review the build.  \n";
  const prompt = withRequestLine(text, "request-1", null) + "  \n";
  assert.equal(appendBeforeRequestLine(prompt, "Ask for input."), prompt.replace(text, text + "\n\nAsk for input."));
  assert.equal(appendBeforeRequestLine("", "Ask for input."), "Ask for input.");
  const receipt = "11111111-2222-4333-8444-555555555555";
  assert.deepEqual(parseWrittenReply("Build passed.\n\n" + finalReceiptLine(receipt)), { receipt, answer: "Build passed." });
});

test("two sentences totaling 25 words play intact and unusable takeaways use the generic cue", async () => {
  const { directAnswerLine, DIRECT_ANSWER_FALLBACK, withRequestLine, withoutRequestLine } =
    await import("../src/shared/voice-direct-answers.ts");
  const words = (n: number) => Array(n).fill("word").join(" ");
  const exact = words(12) + ". " + words(13) + ".";
  assert.equal(directAnswerLine(exact), exact);
  for (const bad of [undefined, "", "   ", "...", words(26), "One. Two. Three.", "She said ‘Go.’ Then I checked. It passed.", "Read https://example.com",
    "The token is secret.", "x".repeat(401)]) assert.equal(directAnswerLine(bad), DIRECT_ANSWER_FALLBACK);
  const authored = "Please explain this marker.\n[mission-control:request id=example]  ";
  assert.equal(withoutRequestLine(authored, "voice:id#2"), authored);
  assert.equal(withoutRequestLine(withRequestLine(authored, "voice:id#2", { explicit: false }), "voice:id#2"), authored);
  assert.equal(withRequestLine(authored, "bad\nid", null), authored);
});

test("a verified final rechecks the recipient, live opt-outs and freshness at handoff", async t => {
  const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { speakerStore } = await import("../src/server/voice/speakers.ts");
  const { setVoiceConfig } = await import("../src/server/voice/config.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { openDb } = await import("../src/server/db.ts");
  const registry = new Registry();
  const sessionId = "sdk:handoff";
  registry.registerSdkSession({ id: sessionId, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: "handoff" });
  const identity = registry.operatorReplyIdentity(sessionId)!;
  assert.ok(identity);
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const requestId = "handoff-question";
  const reply = { requestId, kind: "information" as const, final: true, takeaway: "The build passed." };
  createPendingTurn({ noteKey: sessionId, id: requestId, text: "Did CI pass?", now: 1,
    operatorTarget: { sessionId, answerPolicy: "questions" } });
  const turn = claimNextPendingTurn(sessionId, 2)!;
  retireDeliveredPendingTurnKey(requestId, turn.revision, 3, null, sessionId, identity);
  assert.equal(stageWrittenReply("another-session", identity, reply), null);
  const receipt = stageWrittenReply(sessionId, identity, reply)?.receipt;
  const native = parsers.Claude!("handoff-final", "The build passed.\n\n[mission-control:final receipt=" + receipt + "]", true);
  assert.equal(bindWrittenReply(identity, native), requestId);
  let blocked: string | null = null;
  t.mock.method(voiceStateStore, "speakerUnavailable", (_voice: string, _state?: unknown, queueDuringTalk?: boolean) => queueDuringTalk ? blocked : "You are holding the talk key.");
  const jobs: AnnouncementJob[] = [];
  t.mock.method(voiceStateStore.speech, "open", (_purpose: string, _text: string, _card: null, job: AnnouncementJob) => { jobs.push(job); return null; });
  admitWrittenAnswer(registry, sessionId, requestId);
  const job = jobs[0]!;
  assert.equal(job.priority, "interactive");
  assert.equal(job.eventKey, "final:session:" + sessionId + ":" + requestId);
  assert.equal(job.render(), "The build passed.");
  assert.equal(job.valid(), true);
  speakerStore.setMuted("session:" + sessionId, true);
  assert.equal(job.valid(), false);
  speakerStore.setMuted("session:" + sessionId, false);
  for (const reason of ["A call is in progress.", "This voice is unavailable."]) {
    blocked = reason;
    assert.equal(job.valid(), false);
  }
  blocked = null;
  for (const [off, on] of [
    [{ muted: true }, { muted: false }],
    [{ speech: { playback: false } }, { speech: { playback: true } }],
    [{ spokenReplies: { directAnswers: false } }, { spokenReplies: { directAnswers: true } }],
  ] as const) {
    setVoiceConfig(off);
    assert.equal(job.valid(), false);
    setVoiceConfig(on);
    assert.equal(job.valid(), true);
  }
  setVoiceConfig({ spokenReplies: { scope: "explicit" } });
  assert.equal(job.valid(), true, "changing the scope affects future sends");
  setVoiceConfig({ spokenReplies: { scope: "addressed" } });
  const later = Date.now() + (await import("../src/shared/voice-announcements.ts")).ANNOUNCEMENT_FRESH_MS + 1;
  const clock = t.mock.method(Date, "now", () => later);
  assert.equal(job.valid(), false);
  clock.mock.restore();
  assert.equal(job.valid(), true);
  openDb().prepare("UPDATE operator_request_deliveries SET staged_at = 1 WHERE request_id = ?").run(requestId);
  admitWrittenAnswer(registry, sessionId, requestId);
  assert.equal(jobs.length, 1, "a stale final cannot open a job");
  t.mock.method(registry, "operatorReplyIdentity", () => "replacement");
  assert.equal(job.valid(), false);
  assert.equal(bindWrittenReply(identity, native), null);
});

test("a resident relaunch cannot stage or settle its predecessor's written final", async () => {
  const { reserveResidentRun, markResidentRunLaunched, endResidentRun } = await import("../src/server/residents/store.ts");
  const { upsertTask, openDb } = await import("../src/server/db.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const sessionId = "sdk:resident";
  const identity = "resident-probe-episode";
  const launch = (run: string) => {
    upsertTask(mkTask({ id: run, kind: "resident", sessionId }));
    reserveResidentRun({ id: run, taskId: run, profileId: "Finch", profileRevision: 1, launchRequestId: run,
      launchInput: { version: 1, repoRoot: "/repo", additionalRepoRoots: [], instructions: "" },
      repoSpelling: "/repo", persona: null, runInstructions: "", at: 1 });
  };
  launch("old-run");
  const requestId = "resident-question";
  const input = { requestId, kind: "information" as const, final: true };
  createPendingTurn({ noteKey: sessionId, id: requestId, text: "Did CI pass?", now: 1,
    operatorTarget: { sessionId, residentTaskId: "old-run", answerPolicy: "questions" } });
  const turn = claimNextPendingTurn(sessionId, 2)!;
  retireDeliveredPendingTurnKey(requestId, turn.revision, 3, null, sessionId, identity);
  const receipt = stageWrittenReply(sessionId, identity, input)?.receipt;
  assert.ok(receipt);
  assert.equal(markResidentRunLaunched("old-run", null, 3), true);
  assert.equal(endResidentRun("old-run", 4), true);
  assert.equal(stageWrittenReply(sessionId, identity, input), null);
  launch("new-run");
  // Even a reused caller and session cannot authorize the old receipt after the run changed.
  assert.equal(stageWrittenReply(sessionId, identity, input), null);
  const text = "The build passed.\n\n[mission-control:final receipt=" + receipt + "]";
  assert.equal(bindWrittenReply(identity, parsers.Pi!("new-final", text, true)), null);
  const row = openDb().prepare("SELECT resident_run_id, final_record_id FROM operator_request_deliveries WHERE request_id = ?").get(requestId)!;
  assert.equal(row.resident_run_id, "old-run");
  assert.equal(row.final_record_id, null);
});

async function nativeReplyFixture(agent: "claude" | "pi" | "codex") {
  const { appendFileSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tempDir } = await import("./temp-root.mjs");
  const { mkSession } = await import("./helpers/session-fixture.ts");
  const { anchorOperatorRequest } = await import("../src/server/db.ts");
  const { injectionFingerprint } = await import("../src/server/injections.ts");
  const { sessionMessages } = await import("../src/server/harness/index.ts");
  const { scanWrittenReplies } = await import("../src/server/voice/direct-answer-records.ts");
  const { withRequestLine } = await import("../src/shared/voice-direct-answers.ts");
  const cwd = tempDir("native-reply-ancestry-");
  const session = mkSession({ id: agent + "-ancestry", agentSessionId: agent + "-native", cwd, agent, transcriptPath: join(cwd, "rollout.jsonl") });
  const path = session.transcriptPath!;
  const identity = session.id + "-episode";
  const registry = { sessionIds: () => [session.id].values(), getSession: (id: string) => id === session.id ? session : undefined, operatorReplyIdentity: () => identity };
  const header = { id: session.agentSessionId, cwd };
  writeFileSync(path, JSON.stringify(agent === "codex" ? { type: "session_meta", payload: header } : { type: "session", ...header }) + "\n");
  const transcript = sessionMessages(session)!;
  const append = (record: object) => appendFileSync(path, JSON.stringify(record) + "\n");
  const observed: string[] = [];
  const scan = () => scanWrittenReplies(registry, (_, requestId) => observed.push(requestId));
  const deliver = (id: string, policy: DirectAnswerPolicy | null = "explicit") => {
    const prompt = withRequestLine("Did the build pass?", id, policy ? { explicit: policy === "explicit" } : null);
    createPendingTurn({ noteKey: session.id, id, text: "Did the build pass?", now: 1, operatorTarget: { sessionId: session.id, answerPolicy: policy } });
    const turn = claimNextPendingTurn(session.id, 2)!;
    const snapshot = transcript.read.snapshot!(path)!;
    anchorOperatorRequest(id, turn.revision, snapshot.fileId!, snapshot.size, injectionFingerprint(prompt));
    retireDeliveredPendingTurnKey(id, turn.revision, 3, null, session.id, identity);
    return prompt;
  };
  const stage = (requestId: string, afterAdditionalInput?: true, writtenAnswer?: string, kind: SpokenReplyKind = "information") => stageWrittenReply(session.id, identity, { requestId, afterAdditionalInput, writtenAnswer, final: true, kind }, transcript, session.agentSessionId);
  return { append, observed, scan, deliver, stage, transcript };
}

test("a native parent chain survives tool results and restart, while an unrelated final cannot consume the proposal", async () => {
  for (const agent of ["claude", "pi"] as const) {
    const { append, observed, scan, deliver, stage } = await nativeReplyFixture(agent);
    for (const branch of ["linked", "unrelated"] as const) {
      const id = agent + "-" + branch;
      const prompt = deliver(id);
      const userId = id + "-user";
      const toolId = id + "-assistant-tool";
      const resultId = id + "-result";
      append(agent === "claude" ? { type: "user", uuid: userId, parentUuid: null, message: { role: "user", content: prompt } }
        : { type: "message", id: userId, parentId: null, message: { role: "user", content: prompt } });
      assert.deepEqual({ ...stage(id) }, { instruction: "ordinary", receipt: null });
      append(agent === "claude" ? { type: "assistant", uuid: toolId, parentUuid: userId, message: {
        role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", name: "spoken_reply", id: "tool-1" }],
      } } : { type: "message", id: toolId, parentId: userId, message: {
        role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "spoken_reply", id: "tool-1" }],
      } });
      append(agent === "claude" ? { type: "user", uuid: resultId, parentUuid: toolId, message: {
        role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "Write your full final answer as usual." },
          { type: "text", text: "<local-command-stdout>done</local-command-stdout>" }],
      } } : { type: "message", id: resultId, parentId: toolId, message: { role: "toolResult", toolCallId: "tool-1" } });
      scan();
      assert.equal(observed.includes(id), false);
      closeDb();
      const parent = branch === "linked" ? resultId : "a-different-branch";
      append(agent === "claude" ? { type: "assistant", uuid: id + "-final", parentUuid: parent, message: {
        role: "assistant", stop_reason: "end_turn", content: "The build passed.",
      } } : { type: "message", id: id + "-final", parentId: parent, message: {
        role: "assistant", stopReason: "stop", content: "The build passed.",
      } });
      scan();
      scan();
      assert.deepEqual(observed, [agent + "-linked"]);
    }
  }
});

test("silent single-input Codex replies settle by native turn without drafting their final twice", async () => {
  const { append, observed, scan, deliver, stage } = await nativeReplyFixture("codex");
  for (const [policy, kind] of [[null, "information"], ["questions", "work"]] as const) {
    const id = "silent-" + kind;
    const prompt = deliver(id, policy);
    const event = (payload: object) => append({ type: "event_msg", payload: { ...payload, turn_id: id } });
    event({ type: "task_started" });
    event({ type: "user_message", message: prompt });
    assert.deepEqual(stage(id, undefined, undefined, kind), { instruction: "ordinary", receipt: null });
    assert.deepEqual(stage(id, undefined, "Unneeded proposed prose.", kind), { instruction: "ordinary", receipt: null });
    event({ type: "item_completed", item: { type: "AgentMessage", id: id + "-final", phase: "final_answer", content: [{ text: "All done." }] } });
    scan();
    scan();
    assert.deepEqual(observed.filter(requestId => requestId === id), [id]);
  }
});

test("a late steer cannot claim different prose and a visible steer can renew the original Codex proposal", async () => {
  const { append, observed, scan, deliver, stage } = await nativeReplyFixture("codex");
  const event = (payload: object) => append({ type: "event_msg", payload });
  const request = "codex-late-steer";
  const prompt = deliver(request);
  event({ type: "task_started", turn_id: "shared" });
  event({ type: "user_message", turn_id: "shared", message: prompt });
  assert.deepEqual(stage(request), { needsWrittenAnswer: true });
  assert.deepEqual({ ...stage(request, undefined, "The original exact answer.") }, { instruction: "exact-prose", receipt: null });
  assert.deepEqual(stage(request, true), { pending: true }, "wait for the native echo before granting a receipt");
  event({ type: "user_message", turn_id: "shared", message: "Also check deployment." });
  const final = (id: string, text: string) => event({ type: "item_completed", turn_id: "shared",
    item: { type: "AgentMessage", id, phase: "final_answer", content: [{ text }] } });
  final("plain-final", "The build passed.");
  const receipt = stage(request, true)?.receipt;
  scan();
  assert.deepEqual(observed, []);
  assert.ok(receipt);
  final("signed-final", "The build passed.\n\n[mission-control:final receipt=" + receipt + "]");
  scan();
  assert.deepEqual(observed, [request]);
});

test("a plain Codex final after a buffered steer requires the pre-steer proposal and the original native turn", async () => {
  const { append, observed, scan, deliver, stage } = await nativeReplyFixture("codex");
  const event = (payload: object) => append({ type: "event_msg", payload });
  const prose = "The build and its integration checks passed.";
  for (const scenario of ["exact", "changed", "interrupted", "foreign-turn"]) {
    const first = "buffered-" + scenario;
    const turn = "turn-" + first;
    const prompt = deliver(first);
    event({ type: "task_started", turn_id: turn });
    event({ type: "user_message", turn_id: turn, message: prompt });
    assert.deepEqual({ ...stage(first, undefined, prose) }, { instruction: "exact-prose", receipt: null });
    event({ type: "user_message", turn_id: turn, message: deliver(first + "-steer") });
    scan();
    closeDb();
    if (scenario === "interrupted") event({ type: "turn_aborted", turn_id: turn, reason: "interrupted" });
    event({ type: "item_completed", turn_id: scenario === "foreign-turn" ? "other-turn" : turn,
      item: { type: "AgentMessage", id: first + "-final", phase: "final_answer",
        content: [{ text: scenario === "changed" ? "Deployment is still running." : prose }] } });
    scan();
    scan();
    assert.deepEqual(observed, ["buffered-exact"]);
  }
});

test("native lifecycle and ancestry records survive the forward scan without creating dashboard messages", async () => {
  for (const agent of ["codex", "pi", "claude"] as const) {
    const { append, transcript } = await nativeReplyFixture(agent);
    if (agent === "codex") {
      append({ type: "event_msg", payload: { type: "task_started", turn_id: "turn" } });
      append({ type: "event_msg", payload: { type: "agent_message", message: "Ready." } });
      append({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn", last_agent_message: "Ready." } });
    } else if (agent === "pi") {
      append({ type: "message", id: "result", parentId: "tool", message: { role: "toolResult", toolCallId: "call" } });
      append({ type: "message", id: "final", parentId: "result", message: { role: "assistant", content: "Ready.", stopReason: "stop" } });
    } else {
      append({ type: "user", uuid: "result", parentUuid: "tool", message: {
        role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: "ok" }],
      } });
      append({ type: "assistant", uuid: "final", parentUuid: "result", message: { role: "assistant", content: "Ready.", stop_reason: "end_turn" } });
    }
    // An image-only operator message still breaks sole-input ownership even though the
    // dashboard has no prose to show. Neither reader borrows the other reader's filters.
    if (agent === "codex") append({ type: "event_msg", payload: { type: "item_completed",
      item: { type: "UserMessage", id: "image", content: [{ type: "image" }] } } });
    else if (agent === "pi") append({ type: "message", id: "image", parentId: "final",
      message: { role: "user", content: [{ type: "image" }] } });
    else append({ type: "user", uuid: "image", parentUuid: "final", message: { role: "user", content: [{ type: "image" }] } });
    const { records, end } = transcript.read.replyEvidenceAfter!(transcript.path, 0, 40);
    assert.deepEqual(records.map(record => record.kind), agent === "codex" ? ["start", "message", "complete", "message"] : ["link", "message", "message"]);
    const boundary = records.at(-1)!;
    assert.ok(boundary.kind === "message" && boundary.role === "user" && boundary.id === "image" && boundary.text === "");
    const visible = transcript.read.after(transcript.path, 0, 40);
    assert.deepEqual(visible.messages.map(message => [message.role, message.text]), [["assistant", "Ready."]]);
    assert.equal(visible.end, end);
    if (records[0]?.kind === "link") assert.deepEqual(records[0], { kind: "link", id: "result", parentId: "tool" });
  }
});

test("a pending reply yields through an oversized partial record, resumes at its checked EOF and settles only the later final", async t => {
  const { append, observed, scan, deliver, stage, transcript } = await nativeReplyFixture("claude");
  const id = "oversized-tool-result";
  append({ type: "user", uuid: "oversized-user", message: { role: "user", content: deliver(id) } });
  const grant = stage(id);
  assert.ok(grant && "instruction" in grant && grant.instruction === "append-receipt");
  const final = { type: "assistant", uuid: "later-final", message: {
    role: "assistant", stop_reason: "end_turn", content: "Ready.\n\n[mission-control:final receipt=" + grant.receipt + "]",
  } };
  const path = transcript.path;
  const recordStart = fs.statSync(path).size;
  fs.appendFileSync(path, '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"');
  fs.appendFileSync(path, Buffer.alloc(18 * 1024 * 1024, 120));
  const partialEnd = fs.statSync(path).size;

  const reads: { start: number; end: number }[] = [];
  const read = fs.readSync;
  const ino = fs.statSync(path).ino;
  t.mock.method(fs, "readSync", (...args: unknown[]) => {
    const bytes = Reflect.apply(read, fs, args) as number;
    if (fs.fstatSync(Number(args[0])).ino === ino) reads.push({ start: Number(args[4]), end: Number(args[4]) + bytes });
    return bytes;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  scan();
  const parseEnd = reads.at(-1)!.end;
  assert.ok(parseEnd > recordStart && parseEnd < partialEnd, "timer returned before searching the oversized suffix");
  const count = reads.length;
  scan();
  assert.equal(reads.length, count, "overlapping polls share the in-flight continuation");
  while (reads.at(-1)!.end < partialEnd) {
    const before = reads.length;
    await nextTick();
    assert.equal(reads.length, before + 1, "one boundary read between event-loop turns");
    scan();
  }
  const checked = reads.length;
  scan();
  assert.equal(reads.length, checked, "an unchanged partial EOF needs no more file reads");
  assert.deepEqual(observed, []);

  // A lookalike final embedded inside the tool result must never be parsed as a record.
  fs.appendFileSync(path, JSON.stringify(JSON.stringify(final)).slice(1, -1) + '"}]}}\n');
  scan();
  await nextTick();
  assert.equal(reads[checked]?.start, partialEnd, "growth resumes at the already verified partial EOF");
  scan();
  scan();
  assert.deepEqual(observed, []);
  append(final);
  scan();
  assert.deepEqual(observed, [id]);
});
