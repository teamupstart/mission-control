import assert from "node:assert/strict";
import { join } from "node:path";
import { deferred } from "./helpers/deferred.ts";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { setImmediate as nextTick } from "node:timers/promises";
import { claimNextPendingTurn, closeDb, createPendingTurn, retireDeliveredPendingTurnKey } from "../src/server/db.ts";
import { bindWrittenReply, stageWrittenReply, writtenReplyDisclosure, type OnWrittenFinal, type WrittenFinal, type WrittenFinalEvidence } from "../src/server/voice/direct-answer-records.ts";
import { toMessage } from "../src/server/harness/claude/transcript.ts";
import { parseCodexMessages } from "../src/server/harness/codex/transcript.ts";
import { piToMessages } from "../src/server/harness/pi/transcript.ts";
import type { DirectAnswerPolicy, SpokenReplyKind } from "../src/shared/voice-direct-answers.ts";
import { ANNOUNCEMENT_FRESH_MS } from "../src/shared/voice-announcements.ts";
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

test("operator request markers distinguish absent, addressed and explicit answer policies", async t => {
  const { markOperatorRequest } = await import("../src/server/voice/direct-answer-policy.ts");
  // The base marker. Replies in the inbox and Spoken answer length are on by default and each add
  // to it (covered below), so this test switches both off.
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  for (const id of ["voice-inbox-replies", "voice-answer-length"]) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: true }));
  }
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
  admitWrittenAnswer(registry, sessionId, requestId, "receipt", { recordId: requestId + "-final", text: "The build passed." });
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
  setVoiceConfig({ muted: true });
  assert.equal(job.valid(), true, "microphone mute does not suppress direct answers");
  setVoiceConfig({ muted: false });
  assert.equal(job.valid(), true);
  setVoiceConfig({ speech: { playback: false } });
  assert.equal(job.valid(), false, "turning Speak replies aloud off suppresses direct answers");
  setVoiceConfig({ speech: { playback: true } });
  assert.equal(job.valid(), true);
  setVoiceConfig({ spokenReplies: { scope: "explicit" } });
  assert.equal(job.valid(), true, "changing the scope affects future sends");
  setVoiceConfig({ spokenReplies: { scope: "addressed" } });
  const later = Date.now() + ANNOUNCEMENT_FRESH_MS + 1;
  const clock = t.mock.method(Date, "now", () => later);
  assert.equal(job.valid(), false);
  clock.mock.restore();
  assert.equal(job.valid(), true);
  openDb().prepare("UPDATE operator_request_deliveries SET staged_at = 1 WHERE request_id = ?").run(requestId);
  admitWrittenAnswer(registry, sessionId, requestId, "receipt", { recordId: requestId + "-final", text: "The build passed." });
  assert.equal(jobs.length, 1, "a stale final cannot open a job");
  const replacement = t.mock.method(registry, "operatorReplyIdentity", () => "replacement");
  assert.equal(job.valid(), false);
  replacement.mock.restore();
  setVoiceConfig({ spokenReplies: { directAnswers: false } });
  assert.equal(job.valid(), true, "reading eligibility leaves the admission decision intact until refresh");
  assert.equal(job.render(), "The build passed.");
  job.refreshPolicy!();
  assert.equal(job.valid(), false, "an information reply has no completion fallback");
  setVoiceConfig({ spokenReplies: { directAnswers: true } });
  job.refreshPolicy!();
  assert.equal(job.valid(), false, "re-enabling a category cannot replay the queued answer");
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
  const { tempDir } = await import("./temp-root.mjs");
  const { mkSession } = await import("./helpers/session-fixture.ts");
  const { anchorOperatorRequest, openDb } = await import("../src/server/db.ts");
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
  const finals: Array<{ requestId: string; evidence: WrittenFinalEvidence; final: WrittenFinal }> = [];
  const scan = (onFinal?: OnWrittenFinal) => scanWrittenReplies(registry, (sessionId, requestId, evidence, final) => {
    observed.push(requestId);
    finals.push({ requestId, evidence, final });
    onFinal?.(sessionId, requestId, evidence, final);
  });
  const deliver = (id: string, policy: DirectAnswerPolicy | null = "explicit", text = "Did the build pass?") => {
    const prompt = withRequestLine(text, id, policy ? { explicit: policy === "explicit" } : null);
    createPendingTurn({ noteKey: session.id, id, text, now: 1, operatorTarget: { sessionId: session.id, answerPolicy: policy } });
    const turn = claimNextPendingTurn(session.id, 2)!;
    const snapshot = transcript.read.snapshot!(path)!;
    anchorOperatorRequest(id, turn.revision, snapshot.fileId!, snapshot.size, injectionFingerprint(prompt));
    retireDeliveredPendingTurnKey(id, turn.revision, 3, null, session.id, identity);
    // The outbox clock above is synthetic; the unstaged watch window is measured from wall time.
    openDb().prepare("UPDATE operator_request_deliveries SET delivered_at = ? WHERE request_id = ?").run(Date.now(), id);
    return prompt;
  };
  const stage = (requestId: string, afterAdditionalInput?: true, writtenAnswer?: string, kind: SpokenReplyKind = "information") => stageWrittenReply(session.id, identity, { requestId, afterAdditionalInput, writtenAnswer, final: true, kind }, transcript, session.agentSessionId);
  return { append, observed, finals, scan, deliver, stage, transcript, session, identity, registry };
}

for (const [proof, title] of [
  ["receipt", "a conversation receipt final requires exact native prose even with a valid spoken block"],
  ["parent-linked", "a conversation parent-linked final requires exact native prose even with a valid spoken block"],
  ["intervening-input", "a new operator input after a mismatched parent-linked final prevents exact prose from settling the original request"],
  ["wrong-parent", "exact prose under an unrelated parent cannot settle a mismatched parent-linked final while its ancestry is live"],
] as const) {
  test(title, async t => {
    const { conversationRequest } = await import("./helpers/conversation-request.ts");
    const { verifiedAnswerDelivery } = await import("../src/server/voice/direct-answer-records.ts");
    const { conversationBlock } = await import("../src/server/voice/conversation-answer.ts");
    const { session, identity, registry, deliver, append, transcript, scan, finals } = await nativeReplyFixture("claude");
    const requestId = "conversation-" + proof;
    const call = conversationRequest(t, {
      ...registry, getTask: () => undefined, listResidentRuns: () => [], actionablePendingReviews: () => [], subscribe: () => () => {},
    }, session.id, requestId, "Did the build pass?", (_, queued) => { queued(requestId); return "sent"; });
    const prompt = deliver(requestId, "conversation");
    const writtenAnswer = "All four checks passed.\n\n<spoken>The build passed.</spoken>";
    // Visibility of the delivered user record at staging determines the proof required.
    const userId = requestId + "-user";
    const writeRequest = () => append({ type: "user", uuid: userId, parentUuid: null, message: { role: "user", content: prompt } });
    if (proof !== "receipt") writeRequest();
    const proposal = stageWrittenReply(session.id, identity, {
      requestId, writtenAnswer, final: true, kind: "information",
    }, transcript, session.agentSessionId, call);
    let suffix = "";
    if (proof === "receipt") {
      assert.ok(proposal?.receipt);
      suffix = "\n\n[mission-control:final receipt=" + proposal.receipt + "]";
      writeRequest();
    } else {
      assert.deepEqual(proposal, { instruction: "exact-prose", receipt: null });
    }
    const writeFinal = (uuid: string, text: string, parentUuid = userId) => {
      append({ type: "assistant", uuid, parentUuid, message: {
        role: "assistant", stop_reason: "end_turn", content: text + suffix,
      } });
      scan();
    };
    const changed = writtenAnswer.replace("four", "five");
    assert.equal(conversationBlock(changed), "The build passed.");
    writeFinal(requestId + "-altered", changed);
    const mismatch = await deliveryRow(requestId);
    assert.equal(mismatch.settle_blocker, "prose-mismatch");
    assert.equal(verifiedAnswerDelivery(session.id, requestId), undefined);
    assert.equal(finals.length, 0);
    if (proof === "wrong-parent") {
      assert.match(mismatch.native_reply_cursor!, /^entry:/);
      writeFinal(requestId + "-exact", writtenAnswer, "unrelated-parent");
      const rejected = await deliveryRow(requestId);
      assert.equal(rejected.native_reply_cursor, null);
      assert.equal(rejected.final_record_id, null);
      assert.equal(rejected.final_evidence, null);
      assert.equal(verifiedAnswerDelivery(session.id, requestId), undefined);
      assert.deepEqual(finals, []);
      return;
    }
    if (proof === "intervening-input") {
      assert.match(mismatch.native_reply_cursor!, /^entry:/);
      const nextUserId = requestId + "-next-user";
      append({ type: "user", uuid: nextUserId, parentUuid: requestId + "-altered",
        message: { role: "user", content: "Check the next build." } });
      scan();
      assert.equal((await deliveryRow(requestId)).native_reply_cursor, null);
      writeFinal(requestId + "-other-answer", writtenAnswer, nextUserId);
      assert.equal(verifiedAnswerDelivery(session.id, requestId), undefined);
      assert.deepEqual(finals, []);
      return;
    }
    const recordId = requestId + "-original";
    writeFinal(recordId, writtenAnswer);
    scan();
    const evidence = proof === "receipt" ? "receipt" : "exact-prose";
    assert.deepEqual(finals, [{ requestId, evidence, final: { recordId, text: writtenAnswer } }]);
  });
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

test("identical delivered tasks have independent starts and one final category in reverse reply order", async t => {
  const { admitWorkStart, admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const registry = new Registry();
  const session = "sdk:work";
  registry.registerSdkSession({ id: session, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: "work" });
  const identity = registry.operatorReplyIdentity(session)!;
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const before = getVoiceConfig().spokenReplies;
  t.after(() => setVoiceConfig({ spokenReplies: before }));
  setVoiceConfig({ spokenReplies: { workStarted: true } });
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  const jobs: AnnouncementJob[] = [];
  const withdrawn: string[] = [];
  t.mock.method(voiceStateStore.speech, "open", (_purpose: string, _text: string, _card: null, job: AnnouncementJob) => jobs.push(job));
  t.mock.method(voiceStateStore.speech, "withdrawUnplayed", (key: string) => withdrawn.push(key));
  const finals = [];
  for (const [i, words] of ["Waiting for CI.", "Access is blocked.", "CI failed.", "The PR is open."].entries()) {
    const id = "work-" + i;
    createPendingTurn({ noteKey: session, id, text: "Fix CI", now: 1, operatorTarget: { sessionId: session, answerPolicy: "explicit" } });
    assert.equal(admitWorkStart(registry, session, identity, id), false, "queued");
    const claimed = claimNextPendingTurn(session, 2)!;
    assert.equal(admitWorkStart(registry, session, identity, id), false, "sending");
    retireDeliveredPendingTurnKey(id, claimed.revision, 3, null, session, identity);
    assert.equal(admitWorkStart(registry, session, "wrong-run", id), false);
    assert.equal(admitWorkStart(registry, session, identity, id), true);
    assert.equal(admitWorkStart(registry, session, identity, id), true, "idempotent retry");
    const receipt = stageWrittenReply(session, identity, { requestId: id, kind: "work", final: true, takeaway: words })?.receipt;
    assert.ok(receipt);
    finals.push({ id, words, directAnswers: !!(i & 1), completionAcknowledgment: !!(i & 2),
      message: parsers.Claude!("work-final-" + i, words + "\n\n[mission-control:final receipt=" + receipt + "]", true) });
  }
  assert.deepEqual(jobs.map(job => job.render()), Array(4).fill("I’m on it."));
  for (const { id, words, directAnswers, completionAcknowledgment, message } of finals.reverse()) {
    setVoiceConfig({ spokenReplies: { directAnswers, completionAcknowledgment } });
    assert.equal(bindWrittenReply(identity, message), id);
    const count = jobs.length;
    admitWrittenAnswer(registry, session, id, "receipt", { recordId: id + "-final", text: "The build passed." });
    assert.equal(withdrawn.at(-1), "start:session:" + session + ":" + id);
    assert.equal(jobs.length, count + Number(directAnswers || completionAcknowledgment));
    if (jobs.length > count) {
      assert.equal(jobs[count]!.eventKey, "final:session:" + session + ":" + id);
      assert.equal(jobs[count]!.render(), directAnswers ? words : "My reply is ready.");
    }
    assert.equal(bindWrittenReply(identity, message), null);
  }
});

async function nativeWorkPlayback(t: import("node:test").TestContext, agent: "codex" | "claude" = "codex") {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const native = await nativeReplyFixture(agent);
  const { session, identity } = native;
  const registry = new Registry();
  t.mock.method(registry, "operatorReplyIdentity", () => identity);
  t.mock.method(registry, "getSession", () => session);
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  const jobs: AnnouncementJob[] = [];
  t.mock.method(voiceStateStore.speech, "open", (_purpose: string, _text: string, _card: null, job: AnnouncementJob) => jobs.push(job));
  for (const flag of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id: flag, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id: flag, enabled: false }));
  }
  const before = getVoiceConfig().spokenReplies;
  t.after(() => setVoiceConfig({ spokenReplies: before }));
  return { ...native, registry, jobs, setVoiceConfig };
}

for (const [age, expected] of [
  [ANNOUNCEMENT_FRESH_MS - 1, "The build passed."],
  [ANNOUNCEMENT_FRESH_MS, "I couldn’t get a spoken answer."],
] as const) {
  test(`a verified conversation final aged ${age} ms offers only “${expected}”`, async t => {
    const { conversationRequest } = await import("./helpers/conversation-request.ts");
    const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
    const { voiceStateStore } = await import("../src/server/voice/state.ts");
    const { registry, jobs, session, identity, deliver, append, transcript, scan, finals } = await nativeWorkPlayback(t, "claude");
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const requestId = "conversation-age-" + age;
    const call = conversationRequest(t, registry, session.id, requestId, "Did the build pass?",
      (_, queued) => { queued(requestId); return "sent"; }, () => voiceStateStore.speech);
    const prompt = deliver(requestId, "conversation");
    const userId = requestId + "-user";
    append({ type: "user", uuid: userId, parentUuid: null, message: { role: "user", content: prompt } });
    const writtenAnswer = "All four checks passed.\n\n<spoken>The build passed.</spoken>";
    assert.deepEqual(stageWrittenReply(session.id, identity, {
      requestId, writtenAnswer, final: true, kind: "information",
    }, transcript, session.agentSessionId, call), { instruction: "exact-prose", receipt: null });

    const before = jobs.length;
    now += age;
    const recordId = requestId + "-final";
    append({ type: "assistant", uuid: recordId, parentUuid: userId, message: {
      role: "assistant", stop_reason: "end_turn", content: writtenAnswer,
    } });
    scan((owner, id, evidence, final) => admitWrittenAnswer(registry, owner, id, evidence, final, undefined, () => call));
    assert.deepEqual(finals, [{ requestId, evidence: "exact-prose", final: { recordId, text: writtenAnswer } }]);
    assert.deepEqual(jobs.slice(before).map(job => job.render()), [expected]);
    assert.ok(jobs.at(-1)!.valid());
  });
}

test("an ordinary Codex work reply keeps its start queued until the owning turn's final", async t => {
  const { admitWorkStart, admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { openDb } = await import("../src/server/db.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { registry, jobs, setVoiceConfig, append, scan, deliver, stage, session, identity, observed } = await nativeWorkPlayback(t);
  setVoiceConfig({ spokenReplies: { workStarted: true, directAnswers: false, completionAcknowledgment: false } });
  const withdraw = t.mock.method(voiceStateStore.speech, "withdrawUnplayed", () => true);
  const id = "ordinary-work";
  const owner = "native-turn-" + id;
  const prompt = deliver(id, null, "Fix CI");
  const event = (payload: object) => append({ type: "event_msg", payload: { thread_id: session.agentSessionId, ...payload } });
  event({ type: "task_started", turn_id: owner });
  event({ type: "user_message", turn_id: owner, message: prompt });
  assert.equal(admitWorkStart(registry, session.id, identity, id), true);
  const [start] = jobs;
  assert.ok(start);
  assert.deepEqual(stage(id, undefined, undefined, "work"), { instruction: "ordinary", receipt: null });
  const onFinal = admitWrittenAnswer.bind(null, registry);
  const final = (itemId: string, turnId?: string) => event({ type: "item_completed", turn_id: turnId,
    item: { type: "AgentMessage", id: itemId, phase: "final_answer", content: [{ text: "CI passed." }] } });
  const finalId = () => openDb().prepare("SELECT final_record_id FROM operator_request_deliveries WHERE request_id = ?").get(id)!.final_record_id;
  for (const turnId of ["another-turn", undefined]) {
    final("work-final-" + (turnId ?? "untagged"), turnId);
    scan(onFinal);
    assert.equal(finalId(), null);
    assert.deepEqual(observed, []);
    assert.equal(withdraw.mock.callCount(), 0);
    assert.equal(start.valid(), true);
    assert.equal(start.checkHandoff!(), true);
  }
  final("owning-final", owner);
  scan(onFinal);
  scan(onFinal);
  assert.equal(finalId(), "owning-final");
  assert.deepEqual(observed, [id]);
  assert.deepEqual(withdraw.mock.calls.map(call => call.arguments), [[start.eventKey]]);
  assert.equal(start.valid(), false);
  assert.equal(jobs.length, 1, "only the start was enqueued");
});

for (const source of ["owned", "untagged", "tagged progress then untagged final"] as const) {
  test(`ordinary legacy Codex work settles once with ${source} assistant prose and no final audio`, async t => {
    const { admitWorkStart, admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
    const { openDb } = await import("../src/server/db.ts");
    const { registry, jobs, setVoiceConfig, append, scan, deliver, stage, session, identity, observed } = await nativeWorkPlayback(t);
    setVoiceConfig({ spokenReplies: { workStarted: true, directAnswers: false, completionAcknowledgment: false } });
    const id = "ordinary-legacy-" + source.replaceAll(" ", "-");
    const owner = "turn-" + id;
    const prompt = deliver(id, null, "Fix CI");
    const event = (payload: object) => append({ type: "event_msg", payload: { thread_id: session.agentSessionId, ...payload } });
    event({ type: "task_started", turn_id: owner });
    event({ type: "user_message", turn_id: owner, message: prompt });
    assert.equal(admitWorkStart(registry, session.id, identity, id), true);
    assert.deepEqual(stage(id, undefined, undefined, "work"), { instruction: "ordinary", receipt: null });
    const onFinal = admitWrittenAnswer.bind(null, registry);
    const delivery = () => openDb().prepare("SELECT legacy_final_hash, legacy_untagged_hash, final_record_id FROM operator_request_deliveries WHERE request_id = ?").get(id)!;
    if (source !== "owned") {
      event({ type: "agent_message", turn_id: source === "untagged" ? undefined : owner, message: "Checking CI." });
      scan(onFinal);
    }
    const prose = "CI is still running.";
    event({ type: "agent_message", turn_id: source === "owned" ? owner : undefined, message: prose });
    scan(onFinal);
    const candidates = delivery();
    assert.equal(candidates.legacy_final_hash !== null, source !== "untagged");
    assert.equal(candidates.legacy_untagged_hash !== null, source !== "owned");
    event({ type: "agent_message", turn_id: "another-turn", message: "An unrelated reply." });
    scan(onFinal);
    assert.deepEqual(delivery(), candidates);
    if (source === "owned") {
      event({ type: "agent_message", message: "Unattributed progress." });
      scan(onFinal);
      assert.equal(delivery().legacy_final_hash, candidates.legacy_final_hash);
    }
    assert.equal(delivery().final_record_id, null);
    assert.deepEqual(observed, []);
    assert.equal(jobs[0]!.valid(), true);
    closeDb();
    event({ type: "task_complete", turn_id: "another-turn", last_agent_message: prose });
    scan(onFinal);
    assert.equal(delivery().final_record_id, null);
    event({ type: "task_complete", turn_id: owner, last_agent_message: prose });
    scan(onFinal);
    scan(onFinal);
    assert.equal(delivery().final_record_id, `turn:${owner}:final`);
    assert.deepEqual(observed, [id]);
    assert.deepEqual(jobs.map(job => job.eventKey), [`start:session:${session.id}:${id}`]);
    assert.equal(jobs[0]!.valid(), false);
  });
}

test("only the owning Codex turn can spend a work reply's exact-prose completion cue", async t => {
  const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { openDb } = await import("../src/server/db.ts");
  const { registry, jobs, setVoiceConfig, append, scan, deliver, stage, session, observed } = await nativeWorkPlayback(t);
  setVoiceConfig({ spokenReplies: { directAnswers: false, completionAcknowledgment: true } });
  const id = "exact-prose-work";
  const owner = "owning-turn";
  const prompt = deliver(id, null, "Fix CI");
  const event = (payload: object) => append({ type: "event_msg", payload: { ...payload, thread_id: session.agentSessionId } });
  event({ type: "task_started", turn_id: owner });
  event({ type: "user_message", turn_id: owner, message: prompt });
  const prose = "The build is waiting for a signing key.";
  assert.deepEqual(stage(id, undefined, prose, "work"), { instruction: "exact-prose", receipt: null });
  const final = (itemId: string, turnId?: string) => event({ type: "item_completed", turn_id: turnId,
    item: { type: "AgentMessage", id: itemId, phase: "final_answer", content: [{ text: prose }] } });
  const finalId = () => openDb().prepare("SELECT final_record_id FROM operator_request_deliveries WHERE request_id = ?").get(id)!.final_record_id;
  const onFinal = admitWrittenAnswer.bind(null, registry);
  for (const turnId of ["other-turn", undefined]) {
    final("unowned-" + (turnId ?? "untagged"), turnId);
    scan(onFinal);
    assert.equal(finalId(), null);
    assert.deepEqual(observed, []);
    assert.equal(jobs.length, 0);
  }
  final("owned-final", owner);
  scan(onFinal);
  scan(onFinal);
  assert.equal(finalId(), "owned-final");
  assert.deepEqual(observed, [id]);
  assert.deepEqual(jobs.map(job => [job.eventKey, job.render()]), [[`final:session:${session.id}:${id}`, "My reply is ready."]]);
});

async function stagedCodexWork(t: import("node:test").TestContext, id: string) {
  const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { registry, jobs, setVoiceConfig, append, scan, deliver, stage, session, observed } = await nativeWorkPlayback(t);
  setVoiceConfig({ spokenReplies: { directAnswers: false, completionAcknowledgment: true } });
  const owner = "turn-" + id;
  const prompt = deliver(id, null, "Fix CI");
  const event = (payload: object) => append({ type: "event_msg", payload: { thread_id: session.agentSessionId, ...payload } });
  event({ type: "task_started", turn_id: owner });
  event({ type: "user_message", turn_id: owner, message: prompt });
  const prose = "CI is still running.";
  assert.deepEqual(stage(id, undefined, prose, "work"), { instruction: "exact-prose", receipt: null });
  return { owner, event, prose, scan: () => scan(admitWrittenAnswer.bind(null, registry)), jobs, session, observed };
}

test("an untagged single-input Codex final waits for the owning completion before speaking", async t => {
  const id = "untagged-final-with-completion";
  const { owner, event, prose, scan, jobs, session, observed } = await stagedCodexWork(t, id);
  event({ type: "item_completed", item: { type: "AgentMessage", id: "untagged", phase: "final_answer", content: [{ text: prose }] } });
  scan();
  event({ type: "task_complete", turn_id: "other-turn", last_agent_message: prose });
  scan();
  assert.deepEqual(observed, []);
  assert.equal(jobs.length, 0);
  closeDb();
  event({ type: "task_complete", turn_id: owner, last_agent_message: prose });
  scan();
  scan();
  assert.deepEqual(observed, [id]);
  assert.deepEqual(jobs.map(job => [job.eventKey, job.render()]), [[`final:session:${session.id}:${id}`, "My reply is ready."]]);
});

test("a late steer preserves the confirmed untagged Codex answer for the original request", async t => {
  const { stageWrittenReply } = await import("../src/server/voice/direct-answer-records.ts");
  const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { append, deliver, scan, session, identity, transcript, registry, setVoiceConfig, observed, jobs } = await nativeWorkPlayback(t);
  setVoiceConfig({ spokenReplies: { directAnswers: true } });
  const original = "original-question";
  const owner = "busy-turn";
  const prompt = deliver(original);
  const event = (payload: object) => append({ type: "event_msg", payload });
  event({ type: "task_started", turn_id: owner });
  event({ type: "user_message", turn_id: owner, message: prompt });
  const prose = "The CI build passed.";
  assert.deepEqual(stageWrittenReply(session.id, identity, { requestId: original, final: true, kind: "information",
    writtenAnswer: prose, takeaway: prose }, transcript, session.agentSessionId), { instruction: "exact-prose", receipt: null });
  event({ type: "user_message", turn_id: owner, message: deliver("subsequent-steer", null, "Check deployment too.") });
  event({ type: "item_completed", item: { type: "AgentMessage", id: "untagged", phase: "final_answer", content: [{ text: prose }] } });
  const onFinal = admitWrittenAnswer.bind(null, registry);
  scan(onFinal);
  event({ type: "task_complete", turn_id: "other-turn", last_agent_message: prose });
  scan(onFinal);
  assert.deepEqual(observed, []);
  assert.equal(jobs.length, 0);
  event({ type: "task_complete", turn_id: owner, last_agent_message: prose });
  scan(onFinal);
  scan(onFinal);
  assert.deepEqual(observed, [original]);
  assert.deepEqual(jobs.map(job => [job.eventKey, job.render()]), [[`final:session:${session.id}:${original}`, prose]]);
});

test("an owning completion with different prose cannot confirm an untagged Codex final", async t => {
  const { owner, event, prose, scan, jobs, observed } = await stagedCodexWork(t, "untagged-final-mismatch");
  event({ type: "item_completed", item: { type: "AgentMessage", id: "untagged", phase: "final_answer", content: [{ text: prose }] } });
  event({ type: "task_complete", turn_id: owner, last_agent_message: "A different result." });
  scan();
  assert.deepEqual(observed, []);
  assert.deepEqual(jobs, []);
});

for (const source of ["foreign", "untagged", "owning"] as const) {
  test(`legacy Codex completion with the first assistant message ${source}`, async t => {
    const { openDb } = await import("../src/server/db.ts");
    const id = "legacy-first-" + source;
    const { owner, event, prose, scan, jobs, session, observed } = await stagedCodexWork(t, id);
    const delivery = () => openDb().prepare("SELECT legacy_final_hash, final_record_id FROM operator_request_deliveries WHERE request_id = ?").get(id)!;
    const turnIds = { foreign: "another-turn", untagged: undefined, owning: owner };
    const messageId = source + "-message";
    event({ type: "agent_message", id: messageId, turn_id: turnIds[source], message: prose });
    scan();
    const candidate = delivery().legacy_final_hash;
    if (source === "foreign") assert.equal(candidate, null);
    else assert.ok(typeof candidate === "string" && candidate.endsWith("/" + messageId));
    assert.equal(delivery().final_record_id, null);
    assert.equal(jobs.length, 0);

    event({ type: "task_complete", turn_id: owner, last_agent_message: prose });
    scan();
    scan();
    assert.equal(delivery().final_record_id, source === "foreign" ? null : `turn:${owner}:final`);
    assert.deepEqual(observed, source === "foreign" ? [] : [id]);
    assert.deepEqual(jobs.map(job => [job.eventKey, job.render()]), source === "foreign" ? []
      : [[`final:session:${session.id}:${id}`, "My reply is ready."]]);
  });

  test(`legacy Codex completion after an intervening ${source} assistant message`, async t => {
    const id = "legacy-work-" + source;
    const { owner, event, prose, scan, jobs, session, observed } = await stagedCodexWork(t, id);
    event({ type: "agent_message", turn_id: owner, message: prose });
    scan();
    const turnIds = { foreign: "another-turn", untagged: undefined, owning: owner };
    event({ type: "agent_message", turn_id: turnIds[source], message: "Checking the logs." });
    scan();
    assert.deepEqual(observed, []);
    assert.equal(jobs.length, 0);
    event({ type: "task_complete", turn_id: owner, last_agent_message: prose });
    scan();
    scan();
    assert.deepEqual(observed, source === "owning" ? [] : [id]);
    assert.deepEqual(jobs.map(job => [job.eventKey, job.render()]), source === "owning" ? []
      : [[`final:session:${session.id}:${id}`, "My reply is ready."]]);
  });
}

test("work without an answer policy uses one generic completion when both final settings are on", async t => {
  const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { registry, jobs, setVoiceConfig, append, scan, deliver, stage, session, observed } = await nativeWorkPlayback(t);
  setVoiceConfig({ spokenReplies: { directAnswers: true, completionAcknowledgment: true } });
  const requestId = "work-without-answer-policy";
  const prompt = deliver(requestId, null, "Fix CI");
  const event = (payload: object) => append({ type: "event_msg", payload: { ...payload, turn_id: requestId } });
  event({ type: "task_started" });
  event({ type: "user_message", message: prompt });

  const prose = "The build still needs a signing key.";
  assert.deepEqual(stage(requestId, undefined, prose, "work"), { instruction: "exact-prose", receipt: null });
  const onFinal = admitWrittenAnswer.bind(null, registry);
  scan(onFinal);
  assert.equal(jobs.length, 0);
  event({ type: "item_completed", item: { type: "AgentMessage", id: "written-final", phase: "final_answer", content: [{ text: prose }] } });
  scan(onFinal);
  scan(onFinal);
  assert.deepEqual(observed, [requestId]);
  assert.deepEqual(jobs.map(job => [job.eventKey, job.render()]), [
    [`final:session:${session.id}:${requestId}`, "My reply is ready."],
  ]);
  setVoiceConfig({ spokenReplies: { completionAcknowledgment: false } });
  jobs[0]!.refreshPolicy!();
  assert.equal(jobs[0]!.valid(), false, "the queued cue belongs to Completion acknowledgment");
});

for (const settings of ["completion only", "both final categories", "direct answers only"] as const) {
  test(`a work final verified after the proposal expires: ${settings}`, async t => {
    const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
    const { registry, jobs, setVoiceConfig, append, scan, deliver, stage, session, observed } = await nativeWorkPlayback(t);
    const completionAcknowledgment = settings !== "direct answers only";
    setVoiceConfig({ spokenReplies: { directAnswers: settings !== "completion only", completionAcknowledgment } });
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const id = "late-final-" + settings.replaceAll(" ", "-");
    const prompt = deliver(id, "explicit", "Fix CI");
    const event = (payload: object) => append({ type: "event_msg", payload: { ...payload, turn_id: id } });
    event({ type: "task_started" });
    event({ type: "user_message", message: prompt });
    const prose = "CI is still running.";
    assert.deepEqual(stage(id, undefined, prose, "work"), { instruction: "exact-prose", receipt: null });

    now += ANNOUNCEMENT_FRESH_MS + 1;
    event({ type: "item_completed", item: { type: "AgentMessage", id: id + "-final", phase: "final_answer", content: [{ text: prose }] } });
    const onFinal = admitWrittenAnswer.bind(null, registry);
    scan(onFinal);
    scan(onFinal);
    assert.deepEqual(observed, [id]);
    assert.deepEqual(jobs.map(job => [job.eventKey, job.render()]), completionAcknowledgment
      ? [[`final:session:${session.id}:${id}`, "My reply is ready."]] : []);
    if (completionAcknowledgment) {
      now += ANNOUNCEMENT_FRESH_MS - 1;
      assert.equal(jobs[0]!.valid(), true);
      now++;
      assert.equal(jobs[0]!.valid(), false, "completion expires one freshness window after verification");
    }
  });
}

test("enabling completion after an ordinary Codex work reply was staged keeps its written final silent", async t => {
  const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { registry, jobs, setVoiceConfig, append, scan, deliver, stage, observed } = await nativeWorkPlayback(t);
  setVoiceConfig({ spokenReplies: { directAnswers: false, completionAcknowledgment: false } });
  const id = "late-completion-opt-in";
  const prompt = deliver(id, null, "Fix CI");
  const event = (payload: object) => append({ type: "event_msg", payload: { ...payload, turn_id: id } });
  event({ type: "task_started" });
  event({ type: "user_message", message: prompt });
  assert.deepEqual(stage(id, undefined, undefined, "work"), { instruction: "ordinary", receipt: null });
  closeDb();
  setVoiceConfig({ spokenReplies: { completionAcknowledgment: true } });
  event({ type: "item_completed", item: { type: "AgentMessage", id: id + "-final", phase: "final_answer",
    content: [{ text: "CI is waiting on a signing key." }] } });
  const onFinal = admitWrittenAnswer.bind(null, registry);
  scan(onFinal);
  scan(onFinal);
  assert.deepEqual(observed, [id], "the ordinary written final still settles once");
  assert.equal(jobs.length, 0, "turn ownership alone cannot authorize a completion cue");
});

async function readyWorkStart(t: import("node:test").TestContext, id: string) {
  const { VoiceSpeechManager } = await import("../src/server/voice/speech.ts");
  const { announcementClaims } = await import("../src/server/voice/announcement-claims.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { admitWorkStart } = await import("../src/server/voice/direct-answer-playback.ts");
  const { fixtureVoiceSupervisor } = await import("./helpers/voice-supervisor.ts");
  const { append, scan, deliver, session, identity, registry, setVoiceConfig } = await nativeWorkPlayback(t);
  setVoiceConfig({ spokenReplies: { workStarted: true } });
  const { instance } = fixtureVoiceSupervisor("dev");
  const wav = new Uint8Array([1]);
  const manager = new VoiceSpeechManager({ directory: join(session.cwd!, "voice"), now: Date.now, changed() {},
    claims: announcementClaims, target: (_purpose, voice) => voice ? { instance, voice } : null,
    synthesizer: { warm() {}, stop() {}, async synthesize() { return { wav, durationMs: 1000 }; } } });
  manager.announced.add(instance);
  t.after(() => manager.dispose());
  t.mock.getter(voiceStateStore, "speech", () => manager);

  const prompt = deliver(id, null, "Fix CI");
  const event = (payload: object) => append({ type: "event_msg", payload: { ...payload, turn_id: id } });
  event({ type: "task_started" });
  event({ type: "user_message", message: prompt });
  assert.equal(admitWorkStart(registry, session.id, identity, id), true);
  await nextTick();
  const start = manager.live;
  assert.ok(start);
  assert.equal(start.text, "I’m on it.");
  assert.equal(start.state, "ready");
  assert.ok(announcementClaims.handedOff(`start:session:${session.id}:${id}`));
  assert.deepEqual(manager.speak(instance), { id: start.id, kind: "audio", durationMs: 1000 });
  return { manager, instance, start, event, scan, wav };
}

async function playingWorkStart(t: import("node:test").TestContext, id: string) {
  const fixture = await readyWorkStart(t, id);
  const { manager, start, instance, wav } = fixture;
  assert.deepEqual(manager.audio(start.id, instance), wav);
  assert.equal(manager.event(start.id, instance, "started"), "accepted");
  assert.equal(start.state, "speaking");
  return fixture;
}

test("a native turn end stops a handed-off work start before the listener fetches audio", async t => {
  const { manager, instance, start, event, scan } = await readyWorkStart(t, "work-ending-before-audio-fetch");
  event({ type: "task_complete" });
  scan();
  manager.revalidate();
  assert.deepEqual(manager.speak(instance), { id: start.id, stop: true });
  assert.equal(manager.audio(start.id, instance), undefined);
  assert.equal(manager.event(start.id, instance, "started"), "stopping");
  assert.equal(start.state, "stopping");
  assert.equal(manager.event(start.id, instance, "ended", "stopped"), "accepted");
  assert.equal(start.state, "stopped");
});

for (const boundary of ["unscanned turn end", "scanned newer input"] as const) {
  test(`the first work-start audio fetch withholds a stale cue: ${boundary}`, async t => {
    const { manager, instance, start, event, scan } = await readyWorkStart(t, "fetch-" + boundary.replaceAll(" ", "-"));
    if (boundary === "unscanned turn end") event({ type: "task_complete" });
    else {
      event({ type: "user_message", message: "Take this other task." });
      scan();
    }
    assert.equal(manager.audio(start.id, instance), undefined);
    assert.deepEqual(manager.speak(instance), { id: start.id, stop: true });
    assert.equal(manager.event(start.id, instance, "started"), "stopping");
  });
}

test("the first work-start fetch withholds audio until a bounded ownership check catches up", async t => {
  const { manager, instance, start, event, wav } = await readyWorkStart(t, "fetch-behind-backlog");
  for (let i = 0; i < 80; i++) event({ type: "agent_message", message: "x".repeat(8192) });
  assert.equal(manager.audio(start.id, instance), undefined);
  assert.notEqual(manager.event(start.id, instance, "started"), "accepted");
  assert.equal(start.state, "ready");
  let audio;
  for (let i = 0; i < 10 && !audio; i++) audio = manager.audio(start.id, instance);
  assert.deepEqual(audio, wav);
  assert.equal(manager.event(start.id, instance, "started"), "accepted");
});

test("a delivered work start finishes normally after its native turn ends during playback", async t => {
  const { workStartCurrent } = await import("../src/server/voice/direct-answer-records.ts");
  const id = "work-ending-during-playback";
  const { manager, instance, start, event, scan } = await playingWorkStart(t, id);
  event({ type: "task_complete" });
  scan();
  assert.equal(workStartCurrent(id), false, "the scanner retired this turn for unplayed starts");
  manager.revalidate();
  assert.equal(manager.live, start);
  assert.equal(start.state, "speaking");
  assert.equal(manager.event(start.id, instance, "ended", "finished"), "accepted");
  assert.equal(start.state, "finished");
  assert.equal(manager.live, null);
});

test("a matching native abort tells the listener to stop the work start already playing", async t => {
  const { manager, instance, start, event, scan } = await playingWorkStart(t, "work-aborted-during-playback");
  event({ type: "turn_aborted", reason: "interrupted" });
  scan();
  manager.revalidate();
  assert.equal(start.state, "stopping");
  assert.deepEqual(manager.speak(instance), { id: start.id, stop: true });
  assert.equal(manager.audio(start.id, instance), undefined);
  assert.equal(manager.event(start.id, instance, "ended", "stopped"), "accepted");
  assert.equal(start.state, "stopped");
  assert.equal(manager.live, null);
});

for (const terminal of ["final answer", "legacy completion", "turn end"] as const) {
  test(`a held start survives foreign end and complete records until its own unstaged ${terminal}`, async t => {
    const { VoiceSpeechManager } = await import("../src/server/voice/speech.ts");
    const { announcementClaims } = await import("../src/server/voice/announcement-claims.ts");
    const { voiceStateStore } = await import("../src/server/voice/state.ts");
    const { admitWorkStart, admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
    const { openDb } = await import("../src/server/db.ts");
    const { append, scan, deliver, session, identity, registry, observed, finals, setVoiceConfig } = await nativeWorkPlayback(t);
    setVoiceConfig({ spokenReplies: { workStarted: true, completionAcknowledgment: true } });
    let held = true;
    const synthesize = t.mock.fn(async () => ({ wav: new Uint8Array([1]), durationMs: 30 }));
    assert.ok(session.cwd);
    const manager = new VoiceSpeechManager({ directory: session.cwd, now: Date.now, changed() {}, claims: announcementClaims,
      holdAnnouncements: () => held, target: (_purpose, voice) => voice ? { instance: "fixture-player", voice } : null,
      synthesizer: { warm() {}, stop() {}, synthesize } });
    t.after(() => manager.dispose());
    t.mock.getter(voiceStateStore, "speech", () => manager);

    const id = "held-start-" + terminal.replaceAll(" ", "-");
    const ownedTurn = "native-" + id;
    const event = (turnId: string, payload: object) => append({ type: "event_msg", payload: { turn_id: turnId, ...payload } });
    const prose = (phase: string) => ({ type: "item_completed", item: { type: "AgentMessage", id: id + "-" + phase,
      phase, content: [{ text: "The build needs a signing key." }] } });
    const prompt = deliver(id, null, "Fix CI");
    event(ownedTurn, { type: "task_started" });
    event(ownedTurn, { type: "user_message", message: prompt });
    const onFinal = admitWrittenAnswer.bind(null, registry);
    scan(onFinal);
    assert.equal(admitWorkStart(registry, session.id, identity, id), true);
    const start = manager.live;
    assert.equal(start?.state, "preparing");
    event("another-turn", prose("final_answer"));
    event(ownedTurn, prose("commentary"));
    event(ownedTurn, { type: "agent_message", message: "The build needs a signing key." });
    scan(onFinal);
    manager.revalidate();
    assert.equal(manager.live, start, "other turns and nonterminal prose leave the start queued");
    for (const foreign of [{ type: "task_complete" }, { type: "task_complete", last_agent_message: "The build needs a signing key." }]) {
      event("another-turn", foreign);
      scan(onFinal);
      manager.revalidate();
      assert.equal(manager.live, start, "a foreign terminal record leaves this start queued");
      const row = openDb().prepare(`SELECT native_reply_cursor, work_turn_ended_at FROM operator_request_deliveries
        WHERE request_id = ?`).get(id);
      assert.equal(row?.native_reply_cursor, "turn:" + ownedTurn);
      assert.equal(row?.work_turn_ended_at, null);
      assert.deepEqual(observed, []);
    }

    if (terminal === "final answer") event(ownedTurn, prose("final_answer"));
    else if (terminal === "legacy completion") event(ownedTurn, { type: "task_complete", last_agent_message: "The build needs a signing key." });
    else event(ownedTurn, { type: "task_complete" });
    scan(onFinal);
    closeDb();
    held = false;
    manager.resume();
    assert.equal(start?.state, "stopped");
    assert.equal(synthesize.mock.callCount(), 0, "release discarded the obsolete start before synthesis");
    // The turn held this request alone, so its final confirms silently (D7): no reply kind, no speech.
    assert.deepEqual(finals.map(f => [f.requestId, f.evidence, f.final.text]), terminal === "turn end" ? []
      : [[id, "unstaged-single-input", "The build needs a signing key."]], "an unstaged final grants no completion speech");
    assert.equal(manager.live, null);
  });
}

for (const scenario of ["ended while held", "ended during synthesis behind a backlog", "active behind a backlog"] as const) {
  test(`work-start handoff checks the native turn before the periodic scan: ${scenario}`, async t => {
    const { VoiceSpeechManager } = await import("../src/server/voice/speech.ts");
    const { announcementClaims } = await import("../src/server/voice/announcement-claims.ts");
    const { voiceStateStore } = await import("../src/server/voice/state.ts");
    const { admitWorkStart } = await import("../src/server/voice/direct-answer-playback.ts");
    const { fixtureVoiceSupervisor } = await import("./helpers/voice-supervisor.ts");
    const { append, deliver, session, identity, registry, setVoiceConfig } = await nativeWorkPlayback(t);
    setVoiceConfig({ spokenReplies: { workStarted: true } });
    const { instance } = fixtureVoiceSupervisor("dev");
    const synthesis = deferred();
    const synthesize = t.mock.fn(async () => {
      await synthesis.promise;
      return { wav: new Uint8Array([1]), durationMs: 30 };
    });
    let timer: (() => void) | undefined;
    let held = scenario === "ended while held";
    const manager = new VoiceSpeechManager({ directory: join(session.cwd!, "voice"), now: Date.now, changed() {}, claims: announcementClaims,
      setTimer(fn) { timer = fn; return fn; }, clearTimer() { timer = undefined; },
      holdAnnouncements: () => held, target: (_purpose, voice) => voice ? { instance, voice } : null,
      synthesizer: { warm() {}, stop() {}, synthesize } });
    manager.announced.add(instance);
    t.after(() => manager.dispose());
    t.mock.getter(voiceStateStore, "speech", () => manager);

    const id = "handoff-" + scenario.replaceAll(" ", "-");
    const key = `start:session:${session.id}:${id}`;
    const event = (payload: object) => append({ type: "event_msg", payload: { ...payload, turn_id: id } });
    const prompt = deliver(id, null, "Fix CI");
    event({ type: "task_started" });
    event({ type: "user_message", message: prompt });
    assert.equal(admitWorkStart(registry, session.id, identity, id), true);
    const start = manager.live;
    assert.ok(start);
    if (!held) {
      assert.equal(synthesize.mock.callCount(), 1);
      // Exceed the synchronous scan page so the first handoff check must yield.
      for (let i = 0; i < 80; i++) event({ type: "agent_message", message: "x".repeat(8192) });
    }
    const ended = scenario !== "active behind a backlog";
    if (ended) event({ type: "task_complete" });
    held = false;
    manager.resume();
    synthesis.resolve();
    await nextTick();
    if (scenario !== "ended while held") {
      assert.equal(start.state, "preparing");
      assert.equal(manager.speak(instance), null);
      assert.equal(announcementClaims.handedOff(key), false);
      for (let i = 0; i < 10 && start.state === "preparing"; i++) {
        assert.ok(timer, "unfinished transcript reads schedule a continuation");
        timer();
      }
    }
    assert.equal(start.state, ended ? "stopped" : "ready");
    assert.equal(announcementClaims.handedOff(key), !ended);
    assert.equal(manager.speak(instance)?.id ?? null, ended ? null : start.id);
    assert.equal(!!manager.audio(start.id, instance), !ended);
    assert.equal(synthesize.mock.callCount(), 1, "a deferred handoff reuses its prepared audio");
  });
}

for (const agent of ["claude", "codex"] as const) {
  test(`${agent} matched steer speaks one start, unread steer stays silent, and the shared turn cannot grant its final`, async t => {
    const { VoiceSpeechManager } = await import("../src/server/voice/speech.ts");
    const { announcementClaims } = await import("../src/server/voice/announcement-claims.ts");
    const { voiceStateStore } = await import("../src/server/voice/state.ts");
    const { admitWorkStart, admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
    const { fixtureVoiceSupervisor } = await import("./helpers/voice-supervisor.ts");
    const { session, identity, deliver, append, registry, setVoiceConfig, stage, scan, observed } = await nativeWorkPlayback(t, agent);
    const { instance } = fixtureVoiceSupervisor("dev");
    const lines: string[] = [];
    setVoiceConfig({ spokenReplies: { workStarted: true, completionAcknowledgment: true } });
    const manager = new VoiceSpeechManager({ directory: join(session.cwd!, "voice"), now: Date.now, changed() {},
      claims: announcementClaims, target: (_purpose, voice) => voice ? { instance, voice } : null,
      synthesizer: { warm() {}, stop() {}, async synthesize(text) { lines.push(text); return { wav: new Uint8Array([1]), durationMs: 30 }; } } });
    manager.announced.add(instance);
    t.after(() => manager.dispose());
    t.mock.getter(voiceStateStore, "speech", () => manager);
    const event = (payload: object) => append({ type: "event_msg", payload });
    if (agent === "codex") event({ type: "task_started", turn_id: "busy" });
    const id = "steered-work-" + agent;
    const prompt = deliver(id, null, "Check CI again");
    const start = () => admitWorkStart(registry, session.id, identity, id);
    assert.equal(start(), "pending");
    assert.equal(manager.speak(instance), null);
    assert.deepEqual(lines, []);
    const uptake = (text: string, id: string) => {
      if (agent === "claude") append({ type: "attachment", uuid: id, attachment: { type: "queued_command", commandMode: "prompt", prompt: text } });
      else event({ type: "user_message", message: text });
    };
    uptake(prompt.replace("Check CI again", "Other work"), "unrelated");
    assert.equal(start(), "pending", "a copied marker cannot stand in for the delivered payload");
    uptake(prompt, "taken");
    if (agent === "claude") append({ type: "user", uuid: "echo", parentUuid: "original-turn", message: { role: "user", content: prompt } });
    scan();
    closeDb();
    assert.equal(start(), true);
    assert.equal(start(), true);
    await nextTick();
    const live = manager.live;
    assert.ok(live && manager.audio(live.id, instance));
    assert.deepEqual(lines, ["I’m on it."]);
    assert.ok(announcementClaims.handedOff(`start:session:${session.id}:${id}`));
    assert.equal(manager.event(live.id, instance, "ended"), "accepted");
    const grant = stage(id, undefined, undefined, "work");
    assert.ok(grant && "instruction" in grant && grant.instruction === "append-receipt");
    const prose = "Ready.";
    const final = (text: string) => {
      if (agent === "claude") append({ type: "assistant", uuid: text, parentUuid: "original-turn", message: { role: "assistant", stop_reason: "end_turn", content: text } });
      else event({ type: "item_completed", turn_id: "busy", item: { type: "AgentMessage", id: text, phase: "final_answer", content: [{ text }] } });
      scan(admitWrittenAnswer.bind(null, registry));
    };
    final(prose);
    assert.deepEqual(observed, []);
    assert.equal(manager.speak(instance), null);
    final(prose + "\n\n[mission-control:final receipt=" + grant.receipt + "]");
    await nextTick();
    assert.deepEqual(observed, [id]);
    assert.deepEqual(lines, ["I’m on it.", "My reply is ready."]);
  });
}

test("an untagged final leaves a known-turn Codex steer's start queued for the listener", async t => {
  const { VoiceSpeechManager } = await import("../src/server/voice/speech.ts");
  const { announcementClaims } = await import("../src/server/voice/announcement-claims.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { admitWorkStart } = await import("../src/server/voice/direct-answer-playback.ts");
  const { openDb } = await import("../src/server/db.ts");
  const { instance } = (await import("./helpers/voice-supervisor.ts")).fixtureVoiceSupervisor("dev");
  const { append, scan, deliver, session, identity, registry, setVoiceConfig } = await nativeWorkPlayback(t);
  setVoiceConfig({ spokenReplies: { workStarted: true } });
  let held = true;
  const wav = new Uint8Array([1]);
  const manager = new VoiceSpeechManager({ directory: session.cwd!, now: Date.now, changed() {}, claims: announcementClaims,
    holdAnnouncements: () => held, target: (_purpose, voice) => voice ? { instance, voice } : null,
    synthesizer: { warm() {}, stop() {}, async synthesize() { return { wav, durationMs: 30 }; } } });
  manager.announced.add(instance);
  t.after(() => manager.dispose());
  t.mock.getter(voiceStateStore, "speech", () => manager);

  const event = (payload: object) => append({ type: "event_msg", payload });
  const id = "steer-in-busy-turn";
  event({ type: "task_started", turn_id: "busy" });
  const prompt = deliver(id, null, "Check CI again");
  event({ type: "user_message", turn_id: "busy", message: prompt });
  assert.equal(admitWorkStart(registry, session.id, identity, id), true);
  const start = manager.live;
  assert.ok(start && start.state === "preparing");
  const binding = () => openDb().prepare(`SELECT native_reply_cursor, native_turn_id, work_turn_ended_at
    FROM operator_request_deliveries WHERE request_id = ?`).get(id);
  const taken = binding();
  assert.equal(taken?.native_reply_cursor, "uptake");
  assert.equal(taken.native_turn_id, "busy");
  assert.equal(taken.work_turn_ended_at, null);

  event({ type: "item_completed", item: { type: "AgentMessage", id: "untagged", phase: "final_answer", content: [{ text: "Ready." }] } });
  scan();
  assert.deepEqual(binding(), taken);
  held = false;
  manager.resume();
  await nextTick();
  assert.equal(start.text, "I’m on it.");
  assert.equal(manager.speak(instance)?.id, start.id);
  assert.deepEqual(manager.audio(start.id, instance), wav);
  event({ type: "task_complete", turn_id: "busy" });
  scan();
  assert.equal(typeof binding()?.work_turn_ended_at, "number");
});

test("a later input or terminal record retires a queued steer start before handoff", async () => {
  const { recordWorkStart, workStartHandoffReady } = await import("../src/server/voice/direct-answer-records.ts");
  for (const agent of ["claude", "codex"] as const) {
    for (const boundary of ["next input", "end", "abort"] as const) {
      const { session, identity, append, deliver } = await nativeReplyFixture(agent);
      const id = "queued-steer-" + agent + "-" + boundary.replace(" ", "-");
      const event = (payload: object) => append({ type: "event_msg", payload });
      if (agent === "codex") event({ type: "task_started", turn_id: id });
      const prompt = deliver(id, null);
      if (agent === "claude") append({ type: "attachment", uuid: id, attachment: { type: "queued_command", commandMode: "prompt", prompt } });
      else event({ type: "user_message", turn_id: boundary === "end" ? undefined : id, message: prompt });
      assert.ok(recordWorkStart(session, identity, id));
      const ready = () => workStartHandoffReady(session, identity, id);
      if (agent === "codex" && boundary !== "end") event({ type: "task_complete", turn_id: "other-turn" });
      assert.equal(ready(), true);
      if (agent === "claude") {
        const role = boundary === "end" ? "assistant" : "user";
        append({ type: role, uuid: id + "-next", parentUuid: "original-turn", message: { role,
          content: boundary === "abort" ? "[Request interrupted by user]" : "Next.", stop_reason: role === "assistant" ? "end_turn" : undefined } });
      } else if (boundary === "next input") event({ type: "user_message", turn_id: id, message: "Another input." });
      else if (boundary === "abort") event({ type: "turn_aborted", turn_id: id, reason: "interrupted" });
      else event({ type: "task_complete", turn_id: id });
      assert.equal(ready(), false, agent + " " + boundary);
      assert.equal(ready(), false, "a repeated check at EOF stays silent");
    }
  }
});

test("a held Claude start reaches the listener only while its original parent chain is current", async t => {
  const { VoiceSpeechManager } = await import("../src/server/voice/speech.ts");
  const { announcementClaims } = await import("../src/server/voice/announcement-claims.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { admitWorkStart } = await import("../src/server/voice/direct-answer-playback.ts");
  const { fixtureVoiceSupervisor } = await import("./helpers/voice-supervisor.ts");
  const { openDb } = await import("../src/server/db.ts");
  const { session, identity, deliver, append, registry, setVoiceConfig } = await nativeWorkPlayback(t, "claude");
  setVoiceConfig({ spokenReplies: { workStarted: true } });
  const { instance } = fixtureVoiceSupervisor("dev");
  let held = true;
  const manager = new VoiceSpeechManager({ directory: join(session.cwd!, "voice"), now: Date.now, changed() {},
    claims: announcementClaims, holdAnnouncements: () => held, target: (_purpose, voice) => voice ? { instance, voice } : null,
    synthesizer: { warm() {}, stop() {}, async synthesize() { return { wav: new Uint8Array([1]), durationMs: 30 }; } } });
  manager.announced.add(instance);
  t.after(() => manager.dispose());
  t.mock.getter(voiceStateStore, "speech", () => manager);

  for (const interveningInput of [true, false]) {
    held = true;
    const id = interveningInput ? "work-with-another-input" : "work-with-linked-progress";
    const userId = id + "-user";
    const prompt = deliver(id, null, "Fix CI");
    append({ type: "user", uuid: userId, parentUuid: null, message: { role: "user", content: prompt } });
    assert.equal(admitWorkStart(registry, session.id, identity, id), true);
    const job = manager.live;
    assert.ok(job);
    const binding = () => openDb().prepare("SELECT request_record_id, native_reply_cursor FROM operator_request_deliveries WHERE request_id = ?").get(id)!;
    assert.equal(binding().native_reply_cursor, 'entry:["' + userId + '"]');
    assert.equal(manager.speak(instance), null);
    const nextId = id + "-next";
    const role = interveningInput ? "user" : "assistant";
    append({ type: role, uuid: nextId, parentUuid: userId, message: { role, content: interveningInput ? "One more question." : "Checking the logs." } });
    held = false;
    manager.resume();
    await nextTick();
    assert.equal(binding().request_record_id, userId, "the delivered user record remains bound");
    assert.equal(binding().native_reply_cursor, interveningInput ? null : 'entry:["' + userId + '","' + nextId + '"]');
    assert.equal(announcementClaims.handedOff(`start:session:${session.id}:${id}`), !interveningInput);
    assert.equal(job.state, interveningInput ? "stopped" : "ready");
    assert.equal(manager.speak(instance)?.id ?? null, interveningInput ? null : job.id);
    assert.equal(!!manager.audio(job.id, instance), !interveningInput);
    if (!interveningInput) assert.equal(manager.event(job.id, instance, "ended"), "accepted");
  }
});

test("a previously accepted start waits at handoff until its native user record is bound", async () => {
  const { openDb } = await import("../src/server/db.ts");
  const { workStartHandoffReady } = await import("../src/server/voice/direct-answer-records.ts");
  const { session, identity, deliver, append } = await nativeReplyFixture("codex");
  const id = "start-before-native-binding";
  const prompt = deliver(id, null, "Fix CI");
  // A receipt recorded before the binding check was introduced.
  openDb().prepare("UPDATE operator_request_deliveries SET work_started_at = ? WHERE request_id = ?").run(Date.now(), id);
  const ready = () => workStartHandoffReady(session, identity, id);
  const event = (payload: object) => append({ type: "event_msg", payload: { ...payload, turn_id: "native-work" } });
  event({ type: "task_started" });
  assert.equal(ready(), "pending", "the turn start alone cannot identify the delivered request");
  assert.equal(ready(), "pending", "unchanged EOF supplies no new evidence");
  event({ type: "user_message", message: prompt });
  assert.equal(ready(), true);
  event({ type: "task_complete" });
  assert.equal(ready(), false);
});

test("a mapped native abort invalidates a waiting work start before any final is staged", async t => {
  const { recordWorkStart, workStartCurrent } = await import("../src/server/voice/direct-answer-records.ts");
  const { admitWorkStart } = await import("../src/server/voice/direct-answer-playback.ts");
  const { append, scan, deliver, session, identity, registry, jobs, setVoiceConfig } = await nativeWorkPlayback(t);
  setVoiceConfig({ spokenReplies: { workStarted: true } });
  const id = "aborted-task";
  const prompt = deliver(id, null);
  const event = (payload: object) => append({ type: "event_msg", payload: { ...payload, turn_id: id } });
  event({ type: "task_started" });
  event({ type: "user_message", message: prompt });
  scan();
  assert.equal(admitWorkStart(registry, session.id, identity, id), true);
  assert.equal(jobs.length, 1);
  const [queuedStart] = jobs;
  assert.ok(queuedStart);
  closeDb();
  assert.equal(recordWorkStart(session, identity, id), "duplicate");
  assert.equal(workStartCurrent(id), true);
  assert.equal(queuedStart.valid(), true);
  event({ type: "turn_aborted", reason: "interrupted" });
  scan();
  assert.equal(workStartCurrent(id), false);
  assert.equal(queuedStart.valid(), false);
});

test("a mismatched final retires only the unplayed start and cannot settle the proposed reply", async t => {
  const { admitWorkStart, admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { append, scan, deliver, stage, session, identity, registry, jobs, observed, setVoiceConfig } = await nativeWorkPlayback(t);
  setVoiceConfig({ spokenReplies: { workStarted: true, completionAcknowledgment: true } });
  const id = "mismatched-started-task";
  const event = (payload: object) => append({ type: "event_msg", payload: { turn_id: id, ...payload } });
  const prompt = deliver(id, null, "Fix CI");
  event({ type: "task_started" });
  event({ type: "user_message", message: prompt });
  assert.equal(admitWorkStart(registry, session.id, identity, id), true);
  assert.deepEqual(stage(id, undefined, "CI passed.", "work"), { instruction: "exact-prose", receipt: null });
  event({ type: "item_completed", item: { type: "AgentMessage", id: id + "-final", phase: "final_answer",
    content: [{ text: "CI is still running." }] } });
  scan(admitWrittenAnswer.bind(null, registry));
  assert.deepEqual(observed, []);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.valid(), false);
  assert.equal(jobs[0]!.valid(true), true, "a start the listener already received may finish");
});

for (const scenario of ["start only", "completion only", "mismatched work final", "information final"] as const) {
  test(`independent work controls with Direct answers off: ${scenario}`, async t => {
    const { admitWorkStart, admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
    const { registry, jobs, setVoiceConfig, append, scan, deliver, stage, session, identity, observed } = await nativeWorkPlayback(t);
    const startOnly = scenario === "start only";
    setVoiceConfig({ spokenReplies: { directAnswers: false, workStarted: startOnly, completionAcknowledgment: !startOnly } });
    const id = "independent-" + scenario.replaceAll(" ", "-");
    const kind = scenario === "information final" ? "information" : "work";
    const prompt = deliver(id, null, kind === "work" ? "Fix CI" : "Did CI pass?");
    const event = (payload: object) => append({ type: "event_msg", payload: { ...payload, turn_id: id } });
    event({ type: "task_started" });
    event({ type: "user_message", message: prompt });
    if (kind === "work") {
      assert.equal(admitWorkStart(registry, session.id, identity, id), true);
      if (scenario === "completion only") {
        assert.deepEqual(jobs, []);
        setVoiceConfig({ spokenReplies: { workStarted: true } });
        assert.equal(admitWorkStart(registry, session.id, identity, id), true);
        assert.deepEqual(jobs, [], "enabling starts cannot replay an earlier receipt");
        setVoiceConfig({ spokenReplies: { workStarted: false } });
      }
    }
    const prose = "The PR is open and CI is still running.";
    if (kind === "work" && !startOnly) {
      assert.deepEqual(stage(id, undefined, undefined, kind), { needsWrittenAnswer: true });
      assert.deepEqual(stage(id, undefined, prose, kind), { instruction: "exact-prose", receipt: null });
    } else {
      assert.deepEqual(stage(id, undefined, undefined, kind), { instruction: "ordinary", receipt: null });
    }
    event({ type: "item_completed", item: { type: "AgentMessage", id: id + "-final", phase: "final_answer",
      content: [{ text: scenario === "mismatched work final" ? "The build failed." : prose }] } });
    const onFinal = admitWrittenAnswer.bind(null, registry);
    scan(onFinal);
    scan(onFinal);
    assert.deepEqual(observed, scenario === "mismatched work final" ? [] : [id]);
    const lines = startOnly ? ["I’m on it."] : scenario === "completion only" ? ["My reply is ready."] : [];
    assert.deepEqual(jobs.map(job => job.render()), lines);
  });
}

// ---- Phase 1: why staged replies were never confirmed -------------------------------------

async function deliveryRow(requestId: string) {
  const { openDb } = await import("../src/server/db.ts");
  return openDb().prepare(`SELECT final_record_id, final_evidence, settle_blocker, settle_blocker_at, cancelled_at, native_reply_cursor
    FROM operator_request_deliveries WHERE request_id = ?`).get(requestId) as {
      final_record_id: string | null; final_evidence: string | null; settle_blocker: string | null; settle_blocker_at: number | null;
      cancelled_at: number | null; native_reply_cursor: string | null;
    };
}

// The dominant cause, measured over 14 days: Claude writes each parallel tool result under its
// own tool_use record, may write them out of order, and continues the chain through hook,
// reminder and environment attachments, meta records and system notes the evidence reader
// dropped. A staged ordinary reply then never found its final.
test("a Claude final settles its staged reply through parallel tool results and CLI scaffolding, across a restart", async () => {
  const { append, scan, deliver, stage, finals } = await nativeReplyFixture("claude");
  const id = "claude-parallel";
  const prompt = deliver(id);
  append({ type: "user", uuid: "request", parentUuid: null, message: { role: "user", content: prompt } });
  assert.deepEqual({ ...stage(id) }, { instruction: "ordinary", receipt: null });
  const tool = (uuid: string, parentUuid: string) => append({ type: "assistant", uuid, parentUuid,
    message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "call-" + uuid, name: "Bash" }] } });
  const result = (uuid: string, parentUuid: string) => append({ type: "user", uuid, parentUuid, sourceToolAssistantUUID: parentUuid,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call-" + parentUuid, content: "ok" }] } });
  append({ type: "attachment", uuid: "tools-listing", parentUuid: "request", attachment: { type: "deferred_tools_record", entries: [] } });
  tool("lint", "tools-listing");
  tool("typecheck", "lint");
  tool("test", "typecheck");
  result("test-result", "test");
  result("lint-result", "lint");
  result("typecheck-result", "typecheck");
  scan();
  closeDb();
  append({ type: "attachment", uuid: "hook", parentUuid: "typecheck-result", attachment: { type: "hook_success", hookEvent: "PostToolUse" } });
  append({ type: "user", uuid: "meta", parentUuid: "hook", isMeta: true, message: { role: "user", content: "Caveat: local command output." } });
  append({ type: "system", uuid: "note", parentUuid: "meta", subtype: "informational", content: "Retrying." });
  append({ type: "assistant", uuid: "final", parentUuid: "note", message: { role: "assistant", stop_reason: "end_turn", content: "CI passed on every check." } });
  scan();
  scan();
  assert.deepEqual(finals.map(f => [f.requestId, f.evidence, f.final]), [[id, "parent-chain", { recordId: "final", text: "CI passed on every check." }]]);
  const settled = await deliveryRow(id);
  assert.deepEqual([settled.final_record_id, settled.final_evidence, settled.settle_blocker, settled.settle_blocker_at, settled.cancelled_at],
    ["final", "parent-chain", null, null, null]);
});

test("descent from the request is still required: another input, a foreign queued message or an off-chain parent keeps the reply unconfirmed", async () => {
  const { append, scan, deliver, stage, finals } = await nativeReplyFixture("claude");
  for (const scenario of ["off-chain parent", "task notification", "operator steer", "compacted"] as const) {
    const id = "claude-" + scenario.replaceAll(" ", "-");
    const prompt = deliver(id);
    append({ type: "user", uuid: id + "-request", parentUuid: null, message: { role: "user", content: prompt } });
    assert.deepEqual({ ...stage(id) }, { instruction: "ordinary", receipt: null });
    append({ type: "assistant", uuid: id + "-tool", parentUuid: id + "-request",
      message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "call", name: "Bash" }] } });
    let parent = id + "-tool";
    if (scenario === "off-chain parent") parent = "a-different-branch";
    else if (scenario === "compacted") {
      append({ type: "system", uuid: id + "-boundary", parentUuid: null, subtype: "compact_boundary" });
      parent = id + "-boundary";
    } else {
      // A background task's notice and an operator's steer are both someone else's input.
      append({ type: "attachment", uuid: id + "-queued", parentUuid: parent, attachment: scenario === "task notification"
        ? { type: "queued_command", commandMode: "task-notification", prompt: "A background task finished." }
        : { type: "queued_command", commandMode: "prompt", origin: null, prompt: "Also check deployment." } });
      parent = id + "-queued";
    }
    append({ type: "assistant", uuid: id + "-final", parentUuid: parent, message: { role: "assistant", stop_reason: "end_turn", content: "Done." } });
    scan();
    scan();
    assert.equal((await deliveryRow(id)).final_record_id, null, scenario);
    assert.equal((await deliveryRow(id)).settle_blocker, "shared-turn", scenario);
  }
  assert.deepEqual(finals, []);
});

test("an entry cursor written before the chain became a list still resumes", async () => {
  const { openDb } = await import("../src/server/db.ts");
  const { append, scan, deliver, stage, finals } = await nativeReplyFixture("pi");
  const id = "pi-legacy-cursor";
  const prompt = deliver(id);
  append({ type: "message", id: "request", parentId: null, message: { role: "user", content: prompt } });
  assert.deepEqual({ ...stage(id) }, { instruction: "ordinary", receipt: null });
  append({ type: "message", id: "progress", parentId: "request", message: { role: "assistant", stopReason: "toolUse", content: "Checking." } });
  scan();
  openDb().prepare("UPDATE operator_request_deliveries SET native_reply_cursor = 'entry:progress' WHERE request_id = ?").run(id);
  append({ type: "message", id: "final", parentId: "progress", message: { role: "assistant", stopReason: "stop", content: "Ready." } });
  scan();
  assert.deepEqual(finals.map(f => [f.requestId, f.evidence]), [[id, "parent-chain"]]);
});

for (const agent of ["claude", "codex", "pi"] as const) {
  test(`${agent}: an unstaged final confirms silently when its native turn held only that request`, async t => {
    const { openDb } = await import("../src/server/db.ts");
    const { append, scan, deliver, finals, session, identity } = await nativeReplyFixture(agent);
    const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
    const { voiceStateStore } = await import("../src/server/voice/state.ts");
    const { Registry } = await import("../src/server/registry.ts");
    const opened = t.mock.method(voiceStateStore.speech, "open", () => null);
    const registry = new Registry();
    t.mock.method(registry, "operatorReplyIdentity", () => identity);
    t.mock.method(registry, "getSession", () => session);
    const onFinal = admitWrittenAnswer.bind(null, registry);
    const request = (id: string, turn: string) => {
      const prompt = deliver(id, null, "Fix CI");
      if (agent === "codex") {
        append({ type: "event_msg", payload: { type: "task_started", turn_id: turn } });
        append({ type: "event_msg", payload: { type: "user_message", turn_id: turn, message: prompt } });
      } else if (agent === "claude") append({ type: "user", uuid: id + "-request", parentUuid: null, message: { role: "user", content: prompt } });
      else append({ type: "message", id: id + "-request", parentId: null, message: { role: "user", content: prompt } });
    };
    const reply = (id: string, turn: string, text: string, parent = id + "-request") => {
      if (agent === "codex") {
        append({ type: "event_msg", payload: { type: "item_completed", turn_id: turn,
          item: { type: "AgentMessage", id: id + "-final", phase: "final_answer", content: [{ text }] } } });
      } else if (agent === "claude") {
        append({ type: "assistant", uuid: id + "-final", parentUuid: parent, message: { role: "assistant", stop_reason: "end_turn", content: text } });
      } else append({ type: "message", id: id + "-final", parentId: parent, message: { role: "assistant", stopReason: "stop", content: text } });
    };
    const other = (id: string, turn: string, words: string) => {
      if (agent === "codex") append({ type: "event_msg", payload: { type: "user_message", turn_id: turn, message: words } });
      else if (agent === "claude") append({ type: "user", uuid: id + "-other", parentUuid: id + "-request", message: { role: "user", content: words } });
      else append({ type: "message", id: id + "-other", parentId: id + "-request", message: { role: "user", content: words } });
      return id + "-other";
    };

    const sole = agent + "-sole";
    request(sole, "turn-sole");
    scan(onFinal);
    // A restart mid-turn resumes from the stored offset and cursor.
    closeDb();
    reply(sole, "turn-sole", "CI is green.");
    scan(onFinal);
    scan(onFinal);
    assert.deepEqual(finals.map(f => [f.requestId, f.evidence, f.final.text]), [[sole, "unstaged-single-input", "CI is green."]]);
    assert.equal((await deliveryRow(sole)).final_evidence, "unstaged-single-input");
    assert.equal(opened.mock.callCount(), 0, "an unstaged final has no reply kind and speaks nothing");

    // A steered or shared turn, an abort or a cancelled request never settles this way.
    for (const scenario of ["steered", "aborted"] as const) {
      const id = agent + "-" + scenario;
      const turn = "turn-" + scenario;
      request(id, turn);
      scan(onFinal);
      let parent = id + "-request";
      if (scenario === "steered") parent = other(id, turn, "Also check deployment.");
      else if (agent === "codex") append({ type: "event_msg", payload: { type: "turn_aborted", turn_id: turn, reason: "interrupted" } });
      else if (agent === "claude") append({ type: "user", uuid: id + "-abort", parentUuid: parent, message: { role: "user", content: "[Request interrupted by user]" } });
      else {
        append({ type: "message", id: id + "-aborted", parentId: parent, message: { role: "assistant", stopReason: "aborted", content: "Stopped." } });
        parent = id + "-aborted";
      }
      reply(id, turn, "Done anyway.", parent);
      scan(onFinal);
      scan(onFinal);
      assert.equal((await deliveryRow(id)).final_record_id, null, scenario);
    }
    // Watching stops a day after delivery.
    const stale = agent + "-stale";
    request(stale, "turn-stale");
    scan(onFinal);
    openDb().prepare("UPDATE operator_request_deliveries SET delivered_at = ? WHERE request_id = ?").run(Date.now() - 25 * 60 * 60_000, stale);
    reply(stale, "turn-stale", "Late.");
    scan(onFinal);
    assert.equal((await deliveryRow(stale)).final_record_id, null);
    assert.deepEqual(finals.map(f => f.requestId), [sole]);
  });
}

test("each reason the scan gives up on a pending row is recorded as one metadata code and cleared on settlement", async t => {
  const { openDb } = await import("../src/server/db.ts");
  const { renameSync, writeFileSync, readFileSync, truncateSync } = await import("node:fs");
  const { scanWrittenReplies } = await import("../src/server/voice/direct-answer-records.ts");
  const { finalReceiptLine } = await import("../src/shared/voice-direct-answers.ts");
  const secret = "Sapphire falcon";
  const codes: Record<string, string | null> = {};
  // No column of the row may carry the request's words, the final's prose or a takeaway.
  const record = async (name: string, requestId: string) => {
    const row = openDb().prepare("SELECT * FROM operator_request_deliveries WHERE request_id = ?").get(requestId)!;
    assert.equal(JSON.stringify(row).includes(secret), false, name);
    codes[name] = (await deliveryRow(requestId)).settle_blocker;
  };

  const claude = await nativeReplyFixture("claude");
  const staged = (fixture: typeof claude, id: string, receipt = false) => {
    const prompt = fixture.deliver(id, "explicit", secret + "?");
    fixture.append({ type: "user", uuid: id + "-request", parentUuid: null, message: { role: "user", content: prompt } });
    // Staged before the reader sees the request, a reply is issued a receipt.
    const outcome = receipt
      ? stageWrittenReply(fixture.session.id, fixture.identity, { requestId: id, final: true, kind: "information", takeaway: secret + "." })
      : fixture.stage(id);
    assert.equal(!!outcome?.receipt, receipt);
    return outcome?.receipt ?? null;
  };
  const final = (fixture: typeof claude, id: string, text: string, parent = id + "-request") =>
    fixture.append({ type: "assistant", uuid: id + "-final", parentUuid: parent, message: { role: "assistant", stop_reason: "end_turn", content: text } });
  const registry = (over: Partial<{ sessionIds: () => IterableIterator<string>; operatorReplyIdentity: () => string }>) => ({
    sessionIds: () => [claude.session.id].values(), getSession: (id: string) => id === claude.session.id ? claude.session : undefined,
    operatorReplyIdentity: () => claude.identity, ...over });

  staged(claude, "gone");
  scanWrittenReplies(registry({ sessionIds: () => ["another-session"].values() }), () => {});
  await record("session-gone", "gone");

  staged(claude, "moved");
  scanWrittenReplies(registry({ operatorReplyIdentity: () => "a-relaunched-episode" }), () => {});
  await record("identity-changed", "moved");

  const receipt = staged(claude, "unsigned", true)!;
  final(claude, "unsigned", secret + " landed.");
  claude.scan();
  await record("receipt-missing", "unsigned");
  // The agent's next final carries the receipt: the row settles and its code clears.
  final(claude, "unsigned", secret + " landed.\n\n" + finalReceiptLine(receipt));
  claude.scan();
  assert.deepEqual(claude.finals.at(-1), { requestId: "unsigned", evidence: "receipt",
    final: { recordId: "unsigned-final", text: secret + " landed." } }, "the callback's text drops the receipt line");
  await record("settled", "unsigned");
  assert.equal((await deliveryRow("unsigned")).settle_blocker_at, null, "settlement clears the blocker's time with its code");

  const shared = staged(claude, "shared", true)!;
  final(claude, "shared", "Both answered.\n\n" + finalReceiptLine(shared) + "\n" + finalReceiptLine("11111111-2222-4333-8444-555555555555"));
  claude.scan();
  await record("shared-turn", "shared");

  staged(claude, "interrupted");
  claude.append({ type: "user", uuid: "abort", parentUuid: "interrupted-request", message: { role: "user", content: "[Request interrupted by user]" } });
  claude.scan();
  await record("cancelled", "interrupted");

  const codex = await nativeReplyFixture("codex");
  const prompt = codex.deliver("rewritten", "explicit", secret + "?");
  codex.append({ type: "event_msg", payload: { type: "task_started", turn_id: "rewritten-turn" } });
  codex.append({ type: "event_msg", payload: { type: "user_message", turn_id: "rewritten-turn", message: prompt } });
  assert.deepEqual({ ...codex.stage("rewritten", undefined, "The proposed answer.") }, { instruction: "exact-prose", receipt: null });
  codex.append({ type: "event_msg", payload: { type: "item_completed", turn_id: "rewritten-turn",
    item: { type: "AgentMessage", id: "rewritten-final", phase: "final_answer", content: [{ text: secret + " was rewritten." }] } } });
  codex.scan();
  await record("prose-mismatch", "rewritten");

  // Transcript failures, each on a fresh fixture so one file's state cannot hide another's.
  for (const failure of ["transcript-unavailable", "file-replaced", "transcript-shrunk", "page-misaligned", "scan-error", "oversized-abandoned"] as const) {
    const fixture = await nativeReplyFixture("claude");
    const id = "transcript-" + failure;
    staged(fixture, id);
    fixture.scan();
    fixture.append({ type: "assistant", uuid: id + "-progress", parentUuid: id + "-request",
      message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "call", name: "Bash" }] } });
    // Both readers are optional on the interface; the Claude reader provides them.
    const read = fixture.transcript.read as Required<Pick<typeof fixture.transcript.read, "snapshot" | "replyEvidenceAfter">>;
    const path = fixture.transcript.path;
    // Every row of this session is read in the same scan, so a stub lasts exactly that scan.
    let stub: { mock: { restore(): void } } | undefined;
    if (failure === "transcript-unavailable") stub = t.mock.method(read, "snapshot", () => null);
    else if (failure === "file-replaced") {
      writeFileSync(path + ".next", readFileSync(path));
      renameSync(path + ".next", path);
    } else if (failure === "transcript-shrunk") truncateSync(path, 10);
    else if (failure === "page-misaligned") stub = t.mock.method(read, "replyEvidenceAfter", () => ({ records: [], start: 1, end: 1, atEnd: true }));
    else if (failure === "scan-error") stub = t.mock.method(read, "replyEvidenceAfter", () => { throw new Error("unreadable"); });
    else {
      stub = t.mock.method(read, "replyEvidenceAfter", (_path: string, after: number) => ({ records: [], start: after, end: after, atEnd: false,
        finishOversizedRecord: () => Promise.reject(new Error("unreadable record")) }));
    }
    fixture.scan();
    stub?.mock.restore();
    await nextTick();
    await record(failure, id);
  }

  assert.deepEqual(codes, {
    "session-gone": "session-gone", "identity-changed": "identity-changed", "receipt-missing": "receipt-missing", "settled": null,
    "shared-turn": "shared-turn", "cancelled": "cancelled", "prose-mismatch": "prose-mismatch",
    "transcript-unavailable": "transcript-unavailable", "file-replaced": "file-replaced", "transcript-shrunk": "transcript-shrunk",
    "page-misaligned": "page-misaligned", "scan-error": "scan-error", "oversized-abandoned": "oversized-abandoned",
  });
  assert.equal((await deliveryRow("unsigned")).final_evidence, "receipt");
});

test("a read condition clears on the next successful read, while a rejected final's code stays until a final settles", async t => {
  const { scanWrittenReplies } = await import("../src/server/voice/direct-answer-records.ts");
  const { finalReceiptLine } = await import("../src/shared/voice-direct-answers.ts");
  const fixture = await nativeReplyFixture("claude");
  const read = fixture.transcript.read as Required<Pick<typeof fixture.transcript.read, "replyEvidenceAfter">>;
  const registry = (over: object = {}) => ({ sessionIds: () => [fixture.session.id].values(),
    getSession: (id: string) => id === fixture.session.id ? fixture.session : undefined, operatorReplyIdentity: () => fixture.identity, ...over });
  const progress = (id: string, n: number) => fixture.append({ type: "assistant", uuid: id + "-progress-" + n, parentUuid: n ? id + "-progress-" + (n - 1) : id + "-request",
    message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "call-" + n, name: "Bash" }] } });
  const code = async (id: string) => (await deliveryRow(id)).settle_blocker;

  const id = "recovers";
  const prompt = fixture.deliver(id);
  fixture.append({ type: "user", uuid: id + "-request", parentUuid: null, message: { role: "user", content: prompt } });
  assert.deepEqual({ ...fixture.stage(id) }, { instruction: "ordinary", receipt: null });
  fixture.scan();
  // The session is briefly absent, then answers as another conversation, then a read fails:
  // each condition passes, and the next good read of the row clears it.
  scanWrittenReplies(registry({ sessionIds: () => ["another-session"].values() }), () => {});
  assert.equal(await code(id), "session-gone");
  fixture.scan();
  assert.equal(await code(id), null, "the session is back and its transcript was read");
  scanWrittenReplies(registry({ operatorReplyIdentity: () => "a-relaunched-episode" }), () => {});
  assert.equal(await code(id), "identity-changed");
  fixture.scan();
  assert.equal(await code(id), null);
  progress(id, 0);
  const failing = t.mock.method(read, "replyEvidenceAfter", () => { throw new Error("unreadable"); });
  fixture.scan();
  failing.mock.restore();
  assert.equal(await code(id), "scan-error");
  fixture.scan();
  assert.equal(await code(id), null, "the page that failed was read on the next tick");

  // A final the scan rejected keeps its code while the row waits for another final.
  const signed = "signed";
  const signedPrompt = fixture.deliver(signed);
  fixture.append({ type: "user", uuid: signed + "-request", parentUuid: null, message: { role: "user", content: signedPrompt } });
  const receipt = stageWrittenReply(fixture.session.id, fixture.identity, { requestId: signed, final: true, kind: "information" })!.receipt!;
  fixture.append({ type: "assistant", uuid: signed + "-unsigned", parentUuid: signed + "-request", message: { role: "assistant", stop_reason: "end_turn", content: "Done." } });
  fixture.scan();
  assert.equal(await code(signed), "receipt-missing");
  progress(signed, 0);
  fixture.scan();
  fixture.scan();
  assert.equal(await code(signed), "receipt-missing", "later progress does not erase why the last final was refused");
  // A passing read condition can neither replace that code nor, once it clears, erase it.
  scanWrittenReplies(registry({ sessionIds: () => ["another-session"].values() }), () => {});
  scanWrittenReplies(registry({ operatorReplyIdentity: () => "a-relaunched-episode" }), () => {});
  assert.equal(await code(signed), "receipt-missing");
  fixture.scan();
  assert.equal(await code(signed), "receipt-missing");
  fixture.append({ type: "assistant", uuid: signed + "-final", parentUuid: signed + "-progress-0", message: { role: "assistant", stop_reason: "end_turn",
    content: "Done.\n\n" + finalReceiptLine(receipt) } });
  fixture.scan();
  assert.equal(await code(signed), null);
  assert.equal((await deliveryRow(signed)).final_evidence, "receipt");
});

test("an unstaged final settles only inside its window, alone, and survives a work-start check that reads it first", async () => {
  const { openDb } = await import("../src/server/db.ts");
  const { recordWorkStart, workStartHandoffReady } = await import("../src/server/voice/direct-answer-records.ts");
  const { finalReceiptLine } = await import("../src/shared/voice-direct-answers.ts");
  const { append, scan, deliver, finals, session, identity } = await nativeReplyFixture("claude");
  const request = (id: string) => append({ type: "user", uuid: id + "-request", parentUuid: null, message: { role: "user", content: deliver(id, null, "Fix CI") } });
  const final = (id: string, text: string) => append({ type: "assistant", uuid: id + "-final", parentUuid: id + "-request",
    message: { role: "assistant", stop_reason: "end_turn", content: text } });

  // A work-start check that reaches the final first stops without consuming it.
  const started = "start-reads-first";
  request(started);
  scan();
  assert.ok(recordWorkStart(session, identity, started));
  final(started, "CI is green.");
  assert.equal(workStartHandoffReady(session, identity, started), false, "the final makes the start obsolete");
  scan();
  assert.deepEqual(finals.map(f => [f.requestId, f.evidence]), [[started, "unstaged-single-input"]]);

  // A work-start check whose first read holds both the request and its final binds the request
  // and stops at the final before saving any cursor: the periodic scan still replays and settles it.
  const firstRead = "start-first-read";
  request(firstRead);
  final(firstRead, "Already done.");
  assert.equal(recordWorkStart(session, identity, firstRead), null, "no start for a request whose final is already written");
  const bound = openDb().prepare("SELECT request_record_id, native_reply_cursor, request_seen FROM operator_request_deliveries WHERE request_id = ?").get(firstRead);
  assert.deepEqual({ ...bound }, { request_record_id: firstRead + "-request", native_reply_cursor: null, request_seen: 0 });
  scan();
  assert.deepEqual(finals.map(f => [f.requestId, f.evidence]), [[started, "unstaged-single-input"], [firstRead, "unstaged-single-input"]]);

  // A final carrying other requests' receipts answers several requests: it settles none.
  const multi = "multiple-receipts";
  request(multi);
  scan();
  final(multi, "Both done.\n\n" + finalReceiptLine("11111111-2222-4333-8444-555555555555") + "\n"
    + finalReceiptLine("66666666-7777-4888-9999-000000000000"));
  scan();
  assert.equal((await deliveryRow(multi)).final_record_id, null);
  assert.equal((await deliveryRow(multi)).settle_blocker, "shared-turn");

  // A transcript first readable after the window: the request still binds, its final does not settle.
  const late = "late-transcript";
  request(late);
  final(late, "Late.");
  openDb().prepare("UPDATE operator_request_deliveries SET delivered_at = ? WHERE request_id = ?").run(Date.now() - 25 * 60 * 60_000, late);
  scan();
  scan();
  const row = openDb().prepare("SELECT request_record_id, final_record_id FROM operator_request_deliveries WHERE request_id = ?").get(late);
  assert.deepEqual({ ...row }, { request_record_id: late + "-request", final_record_id: null });
  assert.deepEqual(finals.map(f => f.requestId), [started, firstRead]);
});

test("ordinary work without a conversation grant admits a milestone only when delivered strictly after completion", async t => {
  const { recordWorkStart, liveWorkRequest } = await import("../src/server/voice/direct-answer-records.ts");
  const { session, identity, append, deliver } = await nativeReplyFixture("claude");
  const deliveredAt = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: deliveredAt });
  const id = "ordinary-work-before-call";
  const prompt = deliver(id, "explicit", "Check the build");
  append({ type: "user", uuid: id, parentUuid: null, message: { role: "user", content: prompt } });
  session.state = "working";
  session.stateConfirmed = true;
  assert.ok(recordWorkStart(session, identity, id));
  const eligible = (completedAt: number) => {
    session.workCycle = { generation: 3, active: true, logicalKey: session.agentSessionId!, updatedAt: deliveredAt + 2, completedAt };
    return liveWorkRequest(session, identity, id, false);
  };
  assert.equal(eligible(deliveredAt + 1), false, "delivered one millisecond before completion");
  assert.equal(eligible(deliveredAt), false, "delivery at the cutoff belongs to the completed turn");
  assert.equal(eligible(deliveredAt - 1), true, "delivered one millisecond after completion");
});

for (const agent of ["claude", "codex", "pi"] as const) {
  test(`${agent}: a live conversation milestone requires current native work and never consumes a final`, async () => {
    const { recordWorkStart, liveWorkRequest } = await import("../src/server/voice/direct-answer-records.ts");
    const { session, identity, append, deliver, stage } = await nativeReplyFixture(agent);
    const id = "milestone-" + agent;
    const prompt = deliver(id, "conversation", "Check the build");
    session.state = "working";
    session.stateConfirmed = true;
    session.workCycle = { generation: 3, active: true, logicalKey: session.agentSessionId!, updatedAt: Date.now(), completedAt: null };
    const ready = () => liveWorkRequest(session, identity, id, true);
    assert.equal(ready(), false);
    if (agent === "claude") append({ type: "attachment", uuid: id, attachment: { type: "queued_command", commandMode: "prompt", prompt } });
    else if (agent === "codex") {
      append({ type: "event_msg", payload: { type: "task_started", turn_id: id } });
      append({ type: "event_msg", payload: { type: "user_message", turn_id: id, message: prompt } });
    } else append({ type: "message", id, parentId: null, message: { role: "user", content: prompt } });
    assert.ok(recordWorkStart(session, identity, id));
    assert.equal(liveWorkRequest(session, identity, id, false), false);
    assert.equal(liveWorkRequest(session, "foreign", id, true), false);
    assert.equal(ready(), true);
    assert.equal(ready(), true, "rechecking before handoff is safe");
    assert.ok(stage(id, undefined, "The full result.", "work"));
    assert.equal(ready(), false, "an update cannot follow the final proposal");
  });
}

test("codex: scan continuation carries generation and mixed-provider state across polls without leaking prior turns", async () => {
  const { append, deliver, finals, scan, stage } = await nativeReplyFixture("codex");

  // 1. Multi-poll continuation: context + start + user on poll 1, final on poll 2.
  const id1 = "codex-multipoll-gen";
  const prompt1 = deliver(id1, "explicit", "Check build");
  append({ type: "turn_context", payload: { turn_id: "t1", model_provider: "openai", model: "gpt-5" } });
  append({ type: "event_msg", payload: { type: "task_started", turn_id: "t1" } });
  append({ type: "event_msg", payload: { type: "user_message", turn_id: "t1", message: prompt1 } });
  scan();
  assert.equal(finals.length, 0);
  stage(id1, undefined, "Build passed.", "information");
  append({ type: "event_msg", payload: { type: "agent_message", turn_id: "t1", message: "Build passed." } });
  append({ type: "event_msg", payload: { type: "task_complete", turn_id: "t1", last_agent_message: "Build passed." } });
  scan();
  assert.equal(finals.length, 1);
  assert.deepEqual(finals[0]!.final.generation, { provider: "openai", model: "gpt-5", endpoint: null });
  assert.equal(finals[0]!.final.mixedProviders, undefined);

  // 2. Provider change across poll boundary sets mixedProviders.
  const id2 = "codex-multipoll-mixed";
  const prompt2 = deliver(id2, "explicit", "Check deploy");
  append({ type: "turn_context", payload: { turn_id: "t2", model_provider: "openai", model: "gpt-5" } });
  append({ type: "event_msg", payload: { type: "task_started", turn_id: "t2" } });
  append({ type: "event_msg", payload: { type: "user_message", turn_id: "t2", message: prompt2 } });
  scan();
  stage(id2, undefined, "Deploy passed.", "information");
  append({ type: "turn_context", payload: { turn_id: "t2", model_provider: "openrouter", model: "gpt-5", base_url: "https://proxy.example/v1" } });
  append({ type: "event_msg", payload: { type: "agent_message", turn_id: "t2", message: "Deploy passed." } });
  append({ type: "event_msg", payload: { type: "task_complete", turn_id: "t2", last_agent_message: "Deploy passed." } });
  scan();
  assert.equal(finals.length, 2);
  assert.equal(finals[1]!.final.mixedProviders, true);

  // 3. Prior turn context (with endpoint) must not leak into a later turn that has no context.
  const id3 = "codex-prior-turn-no-leak";
  const prompt3 = deliver(id3, "explicit", "Check release");
  append({ type: "turn_context", payload: { turn_id: "t-old", model_provider: "openai", model: "gpt-5", base_url: "https://old-proxy.example/v1" } });
  append({ type: "event_msg", payload: { type: "task_started", turn_id: "t-old" } });
  append({ type: "event_msg", payload: { type: "task_started", turn_id: "t-new" } });
  append({ type: "event_msg", payload: { type: "user_message", turn_id: "t-new", message: prompt3 } });
  scan();
  stage(id3, undefined, "Release ready.", "information");
  append({ type: "event_msg", payload: { type: "agent_message", turn_id: "t-new", message: "Release ready." } });
  append({ type: "event_msg", payload: { type: "task_complete", turn_id: "t-new", last_agent_message: "Release ready." } });
  scan();
  assert.equal(finals.length, 3);
  assert.equal(finals[2]!.final.generation, undefined);
  assert.equal(finals[2]!.final.mixedProviders, undefined);
});
