import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertStrictJsonSchema } from "./helpers/strict-json-schema.ts";
import type {
  ClaudeSdkMessage,
  ClaudeSdkOneShotDeps,
  ClaudeSdkOneShotQueryOptions,
} from "../src/server/harness/claude/sdk-types.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("foreman-codex-runner-");
const argvPath = join(home, "argv");
const schemaPath = join(home, "schema.json");
const replyPath = join(home, "reply.json");
const fake = join(home, "codex");
process.env.HARNESS_HOME = join(home, "state");
process.env.MISSION_CODEX_BIN = fake;
process.env.CODEX_TEST_ARGV = argvPath;
process.env.CODEX_TEST_SCHEMA = schemaPath;
process.env.CODEX_TEST_REPLY = replyPath;
// The verdict arrives the way the real CLI delivers it under `--json`: as the `text` of an
// `agent_message` item, not as bare stdout. That is the runner's contract now, and a fake
// still printing raw text would be asserting against a CLI this code no longer speaks to.
//
// The reply comes from a FILE rather than being baked in, for the reason `goal-refiner.test.ts`
// uses the same trick: `codex.ts` resolves `MISSION_CODEX_BIN` at module load, so the fake
// cannot be swapped once the imports below have run, and different call sites need differently
// shaped replies. The schema is copied out for the same reason it is in `llm-runner-contract`:
// `materializeSchema` deletes the file the moment the run settles.
writeFileSync(fake, `#!/bin/sh
printf '%s\\n' "$@" > "$CODEX_TEST_ARGV"
rm -f "$CODEX_TEST_SCHEMA"
want=0
for a in "$@"; do
  if [ "$want" = "1" ]; then cp "$a" "$CODEX_TEST_SCHEMA"; want=0; fi
  if [ "$a" = "--output-schema" ]; then want=1; fi
done
cat >/dev/null
printf '%s\\n' '{"type":"thread.started","thread_id":"thread-review"}'
printf '{"type":"item.completed","item":{"type":"agent_message","text":%s}}\\n' "$(cat "$CODEX_TEST_REPLY")"
printf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":900,"cached_input_tokens":0,"cache_write_input_tokens":0,"output_tokens":30,"reasoning_output_tokens":0}}'
`);
chmodSync(fake, 0o755);

/** Set the next reply, JSON-encoded as the string the `agent_message.text` field carries. */
function replyWith(value: unknown): void {
  writeFileSync(replyPath, JSON.stringify(JSON.stringify(value)));
}
replyWith({
  purpose: "Routine dependency approval.",
  classification: "access",
  action: "answer",
  answer: { text: "Approve.", submit: true },
  confidence: 0.99,
});

const { reviewSession } = await import("../src/server/foreman/review.ts");
const { verifyItem } = await import("../src/server/foreman/queue-verify.ts");
const { configureClaudeRunnerTransport } = await import("../src/server/llm/claude.ts");

after(() => rmSync(home, { recursive: true, force: true }));

test("Foreman structured review actually routes through Codex with the selected model", async () => {
  const result = await reviewSession({
    session: {
      agent: "codex",
      runtime: "terminal",
      name: "worker",
      cwd: "/repo",
      gitBranch: "feature",
      state: "idle",
      activity: "waiting",
      goal: "Finish the change",
    },
    surface: "input-review",
    question: "May I read package.json?",
    transcript: [],
    truncated: false,
    instructions: "",
  }, "gpt-5.6-terra", "codex", "low");

  assert.equal(result.kind, "verdict");
  const argv = readFileSync(argvPath, "utf8").split("\n");
  assert.ok(argv.includes("exec"));
  assert.ok(argv.includes("gpt-5.6-terra"));
  assert.ok(argv.includes("features.shell_tool=false"));
  assert.ok(argv.includes("model_reasoning_effort=low"));
});

// `reviewSession` above sends NO schema, which is why it kept working while the schema-backed
// Foreman calls did not. This is the one that would have failed: `verifyItem` hands Codex the
// real `QUEUE_VERDICT_JSON_SCHEMA` the module holds, and before the fix that schema left
// `gaps`, `resolved` and `confidence` out of `required` - which strict Structured Outputs
// rejects outright with `invalid_json_schema`, failing the call rather than degrading it.
//
// Latent rather than live only because Foreman currently runs on Claude. The moment an
// operator selects Codex, every queue verification stops.
test("Foreman queue verification hands Codex a strict schema and still reads a spare reply", async () => {
  // Every semantic optional declined the way a strict provider declines one: with null, since
  // the key is now always present. This is the reply shape the fix has to keep readable.
  replyWith({
    complete: true,
    summary: "The change is done.",
    gaps: null,
    resolved: null,
    confidence: null,
  });

  const result = await verifyItem(
    {
      session: { name: "worker", cwd: "/repo", gitBranch: "feature" },
      intent: "Finish the change",
      round: 1,
      diff: "diff --git a/a.ts b/a.ts",
      diffTruncated: false,
      diffMayIncludeOtherWork: false,
      transcript: [],
      transcriptTruncated: false,
      standards: [],
      standardsTruncated: false,
      instructions: "",
      priorGaps: [],
    },
    "gpt-5.6-terra",
    "codex",
  );

  assert.equal(result.kind, "verdict");
  assert.equal(result.kind === "verdict" && result.verdict.complete, true);
  // The nulls landed on exactly the defaults an omitted key used to produce. `confidence`
  // matters most: it gates whether the verdict is acted on at all, so a null that failed the
  // parse would have discarded a complete verdict.
  assert.deepEqual(result.kind === "verdict" ? result.verdict.gaps : null, []);
  assert.deepEqual(result.kind === "verdict" ? result.verdict.resolved : null, []);
  assert.equal(result.kind === "verdict" ? result.verdict.confidence : null, 0.5);

  const argv = readFileSync(argvPath, "utf8").split("\n");
  assert.ok(argv.every((arg) => !arg.startsWith("model_reasoning_effort=")));
  assert.ok(argv.includes("--output-schema"), "the verifier must send its schema at all");
  const sent: unknown = JSON.parse(readFileSync(schemaPath, "utf8"));
  assertStrictJsonSchema(sent, "QUEUE_VERDICT_JSON_SCHEMA as handed to codex exec");
});

test("Foreman structured review routes through the SDK transport with tools disabled", async () => {
  let options!: ClaudeSdkOneShotQueryOptions;
  let calls = 0;
  const verdict = {
    purpose: "Routine dependency approval.",
    classification: "access",
    action: "answer",
    answer: { text: "Approve.", submit: true },
    confidence: 0.99,
  };
  const deps: ClaudeSdkOneShotDeps = {
    executable: async () => "/fake/bin/claude",
    env: () => ({ PATH: "/usr/bin" }),
    query: async (params) => {
      calls += 1;
      options = params.options;
      return {
        async *[Symbol.asyncIterator]() {
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            result: JSON.stringify(verdict),
            session_id: "foreman-sdk-review",
          } satisfies ClaudeSdkMessage;
        },
      };
    },
  };
  const restore = configureClaudeRunnerTransport(() => "sdk", deps);
  try {
    const result = await reviewSession({
      session: {
        agent: "claude",
        runtime: "terminal",
        name: "worker",
        cwd: "/repo",
        gitBranch: "feature",
        state: "idle",
        activity: "waiting",
        goal: "Finish the change",
      },
      surface: "input-review",
      question: "May I read package.json?",
      transcript: [],
      truncated: false,
      instructions: "",
    }, "claude-opus-5", "claude");

    assert.deepEqual(result, { kind: "verdict", verdict });
    assert.equal(calls, 1);
    assert.equal(options.model, "claude-opus-5");
    assert.deepEqual(options.tools, []);
    assert.deepEqual(options.settingSources, []);
    assert.equal(options.maxTurns, 1);
    for (const absent of ["resume", "sessionId", "forkSession"]) {
      assert.equal(Object.hasOwn(options, absent), false, `${absent} leaked context into the review`);
    }
  } finally {
    restore();
  }
});

function completionVerifier(t: TestContext) {
  const intent = "Verify the push-to-talk change on the latest revision.";
  const request = "Wait for both CI and Inspector before finishing.";
  const retry = "Retrying CI on 42d8389e0.";
  const ci = "CI green on ac61e0fe1.";
  const inspector = "Inspector clean on ac61e0fe1.";
  let received = "";
  // Stand in for the tool-less verifier at the transport boundary. Only the
  // current head's two results satisfy the fixture's operator request.
  t.after(configureClaudeRunnerTransport(() => "sdk", {
    executable: async () => "/fake/bin/claude",
    env: () => ({}),
    query: async ({ prompt }) => {
      assert.ok(typeof prompt === "string");
      received = prompt;
      const complete = received.includes(ci) && received.includes(inspector);
      return {
        async *[Symbol.asyncIterator]() {
          yield {
            type: "result", subtype: "success", is_error: false, session_id: "verify",
            structured_output: { complete, summary: complete ? "Verified." : "Current-head result missing." },
          };
        },
      };
    },
  }));
  async function verify(transcript: Parameters<typeof verifyItem>[0]["transcript"]) {
    received = "";
    const result = await verifyItem({
      session: { name: "push-to-talk", cwd: "/repo", gitBranch: "feature" },
      intent, round: 1, diff: "", diffTruncated: false, diffMayIncludeOtherWork: false,
      transcript,
      transcriptTruncated: false, standards: [], standardsTruncated: false,
      instructions: "", priorGaps: [],
    }, "claude-opus-5", "claude");
    assert.equal(result.kind, "verdict", result.kind === "failed" ? result.reason : undefined);
    assert.ok(received.includes(intent));
    const body = received.match(/## What the agent did \(transcript since this item was delivered; truncated for length\)\n([\s\S]*?)\n\n----- END UNTRUSTED EVIDENCE/)?.[1];
    assert.ok(body, "the truncated transcript remains inside the evidence fence");
    assert.ok(body.length <= 60_000, "the transcript including its omission marker fits the budget");
    return { body, verdict: result.verdict };
  }
  return { intent, request, retry, ci, inspector, verify };
}

test("verifyItem fits current-head evidence across closing update sequences", async (t) => {
  const { formatTranscript } = await import("../src/server/foreman/prompt.ts");
  const { planPromptedWrapup } = await import("../src/server/foreman/prompted-wrapup.ts");
  const { intent, request, retry, ci, inspector, verify } = completionVerifier(t);
  type Transcript = Parameters<typeof verifyItem>[0]["transcript"];
  const turn = (id: string, text: string, tools: Transcript[number]["tools"] = []) =>
    ({ id, ts: 0, role: "assistant" as const, text, tools });
  const omission = "\n\n… (middle of transcript omitted) …\n\n";
  const marker = "… (input shortened)";
  const limit = Math.ceil((60_000 - omission.length) / 2);
  const ask = { ...turn("ask", request), role: "user" as const };
  const staleRetry = turn("retry", retry);
  const longOpening = { ...ask, text: request.padEnd(59_000, "x") };
  const traffic = Array.from({ length: 48 }, (_, i) => turn(`progress-${i}`, "Checking progress.", [
    { name: "poll", input: "p".repeat(1_800) },
  ]));
  const review = turn("review", inspector);
  const scenarios: {
    name: string;
    transcript: Transcript;
    opening: string;
    closing: string;
    context?: string[];
    missing?: "ci" | "inspector";
  }[] = [
    { name: "the closing pair crosses the minimum before the wait", reportSize: 14_000, pairSize: 16_000 },
    { name: "the wait brings the pair across the minimum", reportSize: 15_000, pairSize: 14_500 },
    { name: "a prose update precedes CI", reportSize: 14_000, pairSize: 16_000, updateFirst: true },
    { name: "a tool-bearing update precedes CI", reportSize: 14_000, pairSize: 16_000, updateFirst: true, toolUpdate: true },
    { name: "a tool-bearing update follows CI", reportSize: 13_000, pairSize: 16_000, toolUpdate: true },
    { name: "a prose CI report precedes a prose wait", reportSize: 1_500, pairSize: 28_500, proseCI: true },
    { name: "a user update follows the CI report", reportSize: 13_000, pairSize: 16_000, userUpdate: true },
  ].map(({ name, reportSize, pairSize, updateFirst, toolUpdate, proseCI, userUpdate }) => {
    const check = { name: "check", input: ci };
    const report = proseCI ? turn("ci", ci) : turn("ci", "", [check]);
    const ciText = ci.padStart(ci.length + reportSize - formatTranscript([report]).length, "c");
    if (proseCI) report.text = ciText;
    else check.input = ciText;
    const status = { name: "poll", input: "pending" };
    const update: Transcript[number] = { ...turn("update", "Waiting for Inspector.", toolUpdate ? [status] : []),
      role: userUpdate ? "user" : "assistant" };
    const padding = ".".repeat(1_000 - formatTranscript([update]).length);
    if (toolUpdate) status.input += padding;
    else update.text += padding;

    const polls = Array.from({ length: 7 }, (_, i) => ({ name: "poll", input: String(i).padEnd(1_800, "x") }));
    const last = { name: "poll", input: "p" };
    const polling = turn("polling", "Polling.", [...polls, last]);
    last.input += "p".repeat(pairSize - formatTranscript([polling, review]).length);
    assert.equal(formatTranscript([report]).length, reportSize);
    assert.equal(formatTranscript([update]).length, 1_000);
    assert.equal(formatTranscript([polling, review]).length, pairSize);
    const kept = updateFirst ? [report] : [report, update];
    const excess = formatTranscript([...kept, polling, review]).length - limit;
    assert.ok(excess > 0 && excess <= last.input.length - marker.length);
    const fitted = { ...last, input: last.input.slice(0, -excess - marker.length) + marker };
    const expected = formatTranscript([...kept, { ...polling, tools: [...polls, fitted] }, review]);
    return { name, transcript: [longOpening, staleRetry, ...traffic, ...(updateFirst ? [update] : []), ...kept, polling, review],
      opening: formatTranscript([ask]), closing: omission + expected };
  });

  const retainedCI = turn("ci", "", [{ name: "check", input: ci.padStart(1_800, "c") }]);
  const proseUpdates = Array.from({ length: 9 }, (_, i) =>
    turn(`wait-${i}`, `Waiting for review, update ${i}.`.padEnd(1_800, ".")));
  for (const updates of [7, 9]) {
    const retained = [retainedCI, ...proseUpdates.slice(0, updates), review];
    const poll = { name: "poll", input: "p" };
    const olderPoll = turn("older-poll", "Polling.", [poll]);
    poll.input += "p".repeat(limit + 500 - formatTranscript([olderPoll, ...retained]).length);
    assert.equal(formatTranscript([olderPoll, ...retained]).length - limit, 500);
    assert.equal(formatTranscript(retained).length < Math.ceil(limit / 2), updates === 7);
    scenarios.push({
      name: `fitting an older poll preserves the full retained CI input before ${updates} updates and Inspector`,
      transcript: [ask, staleRetry, ...traffic, olderPoll, ...retained],
      opening: formatTranscript([ask, staleRetry]), closing: formatTranscript(retained),
    });
  }

  // With a large protected opening, the only Inspector result is at the end
  // of the final turn's second argument. The earlier poll can pay the excess.
  const instructions = [ask, staleRetry, ...Array.from({ length: 32 }, (_, i) => ({
    ...ask, id: `instruction-${i}`, text: `Verify release requirement ${i}. `.padEnd(1_790, "x"),
  }))];
  const opening = formatTranscript(instructions);
  for (const complete of [true, false]) {
    const poll = "Polling run status.".padEnd(1_800, "p");
    const ciReport = turn("ci", ci, [{ name: "check", input: poll }]);
    const finalReport = turn("review", "Recorded the review status.", [
      { name: "check", input: "Review for head ac61e0fe1" },
      { name: "review", input: (complete ? inspector : "Review pending.").padStart(1_200, "r") },
    ]);
    const excess = opening.length + omission.length + formatTranscript([ciReport, finalReport]).length - 60_000;
    assert.ok(excess > 0 && excess <= poll.length - marker.length);
    const fitted = turn("ci", ci, [{ name: "check", input: poll.slice(0, -excess - marker.length) + marker }]);
    scenarios.push({ name: complete ? "the final second argument carries Inspector" : "a missing Inspector result holds",
      transcript: [...instructions, ciReport, finalReport], opening, closing: formatTranscript([fitted, finalReport]), missing: complete ? undefined : "inspector" });
  }

  const status = { name: "check", input: "Run status" };
  for (const { name, input, middle } of [
    { name: "plain polling", input: "Run status.".padEnd(1_200, "p") },
    { name: "polling with a leading revision", input: "Poll ac61e0fe1.".padEnd(1_200, "p") },
    { name: "polling with a trailing revision", input: " for ac61e0fe1.".padStart(1_200, "p") },
    { name: "a result in the middle of a tool input and polling of the same head", input: " for ac61e0fe1.".padStart(1_200, "p"), middle: true },
  ]) {
    // Preserve the whole source, even if keeping both ends would erase the outcome.
    const ciInInput = turn("ci", "Recorded the run.", [
      { name: "poll", input: middle ? ("c".repeat(880) + ci).padEnd(1_800, "c") : ci.padStart(1_800, "c") },
    ]);
    const poll = { name: "Bash", input };
    const finalWithPoll = turn("review", inspector, [status, poll]);
    const pairSize = formatTranscript([ciInInput, finalWithPoll]).length;
    const trim = opening.length + omission.length + pairSize - 60_000 - 500;
    const last = instructions.at(-1)!;
    assert.ok(trim > 0 && trim < last.text.length);
    const protectedInstructions = [...instructions.slice(0, -1), { ...last, text: last.text.slice(0, -trim) }];
    const protectedOpening = formatTranscript(protectedInstructions);
    assert.equal(protectedOpening.length + omission.length + pairSize - 60_000, 500);
    scenarios.push({
      name: `CI and Inspector survive a 500-character overflow with ${name} in the final turn`,
      transcript: [...protectedInstructions, ciInInput, finalWithPoll], opening: protectedOpening,
      closing: inspector,
    });
  }

  // Tool names also consume the budget after every polling argument has yielded.
  // Exercise both moving the cut and taking whole source calls from an oversized turn.
  const fullCI = ("c".repeat(880) + ci).padEnd(1_800, "c");
  const fullReview = ("r".repeat(580) + inspector).padEnd(1_200, "r");
  const inspectorInput = turn("review", "Finished review.", [{ name: "Bash", input: fullReview }]);
  const prefix = [ask, staleRetry, ...traffic.slice(0, 15)];
  const prefixReport = turn("ci", "Recorded CI.", [{ name: "Bash", input: fullCI }]);
  const prefixWithPolling = { ...prefixReport, tools: [...prefixReport.tools,
    ...Array.from({ length: 300 }, () => ({ name: "read_poll_status" }))] };
  assert.ok(formatTranscript([...prefix, prefixReport]).length < limit);
  assert.ok(formatTranscript([...prefix, prefixWithPolling]).length > limit);
  scenarios.push({
    name: "a cut through polling at the opening boundary keeps the preceding complete CI input",
    transcript: [...prefix, prefixWithPolling, ...traffic, inspectorInput], opening: formatTranscript([ask, staleRetry]),
    closing: formatTranscript([inspectorInput]),
  });

  for (const calls of [2_000, 4_000]) {
    const polling = Array.from({ length: calls }, () => ({ name: "read_poll_status" }));
    const mixed = turn("mixed", "Run report.", [{ name: "Bash", input: fullCI }, ...polling]);
    const pair = [mixed, inspectorInput];
    const size = formatTranscript(pair).length;
    assert.ok(size > limit);
    assert.equal(size > 60_000, calls === 4_000);
    const operatorTurns = instructions.slice(0, -2);
    scenarios.push({
      name: `both report inputs stay whole when ${calls} polling calls push the cut into their turn`,
      transcript: [...operatorTurns, ...traffic, ...pair], opening: formatTranscript(operatorTurns),
      closing: formatTranscript([inspectorInput]),
    });
  }

  const pollingOnly = turn("polling", "Polling.", Array.from({ length: 4_000 }, () => ({ name: "read_poll_status" })));
  assert.ok(formatTranscript([pollingOnly]).length > 60_000);
  for (const current of [true, false]) {
    const proseCI = turn("ci", current ? ci : "CI green on 42d8389e0.");
    scenarios.push({
      name: current ? "prose CI and Inspector survive 4,000 intervening argument-free polling calls"
        : "obsolete prose CI before the oversized polling turn still holds completion",
      transcript: [ask, staleRetry, ...traffic, proseCI, pollingOnly, review],
      opening: formatTranscript([ask]), closing: formatTranscript([proseCI, review]),
      context: [formatTranscript([staleRetry]), "(closing excerpts; other turns and tool calls omitted)"],
      missing: current ? undefined : "ci",
    });
  }

  const priorRuns = Array.from({ length: 40 }, (_, i) => ({
    name: "check", input: `CI failed for run ${i} on 42d8389e0.`.padEnd(1_800, "x"),
  }));
  const clarification = { ...ask, id: "clarify", text: "Verify the signed release build on Apple silicon." };
  const clarified = [...instructions.slice(0, 25), clarification];
  assert.ok(formatTranscript(clarified).length > 40_000);
  const runs = turn("runs", "", [...priorRuns, { name: "check", input: fullCI }]);
  for (const { name, operator } of [
    { name: "when all source calls exceed the cap the newest complete reports fit beside the request", operator: [ask, staleRetry] },
    { name: "closing excerpts retain the operator clarifications alongside current CI and Inspector", operator: clarified },
  ]) {
    scenarios.push({
      name, transcript: [...operator, ...traffic, runs, inspectorInput],
      opening: formatTranscript(operator), closing: formatTranscript([inspectorInput]),
    });
  }
  scenarios.push({
    name: "when all clarifications and both newest sources cannot fit, the newest sources stay complete",
    transcript: [...instructions, ...traffic, runs, inspectorInput],
    opening: formatTranscript(instructions.slice(0, -1)), closing: formatTranscript([inspectorInput]),
  });

  const progress = Array.from({ length: 25 }, (_, i) =>
    turn(`work-${i}`, `Working on step ${i}. `.padEnd(1_790, ".")));
  const proseReport = turn("ci", ci.padStart(1_400, "."));
  // CI is the middle assistant turn between the request and clarification.
  scenarios.push({
    name: "opening compaction preserves CI reported in prose midway between operator instructions",
    transcript: [ask, staleRetry, ...progress.slice(0, 12), proseReport, ...progress.slice(12), clarification, ...traffic, review],
    opening: formatTranscript([ask, staleRetry]), closing: formatTranscript([review]),
    context: [formatTranscript([proseReport]), formatTranscript([clarification]), "… (progress text omitted)"],
  });

  const staleGreen = turn("old-ci", "", [{ name: "check", input: "CI green on 42d8389e0." }]);
  scenarios.push({
    name: "a green result for the obsolete head holds when current-head CI is missing",
    transcript: [ask, staleRetry, ...traffic, staleGreen, inspectorInput],
    opening: formatTranscript([ask, staleRetry]), closing: formatTranscript([staleGreen, inspectorInput]), missing: "ci",
  });

  for (const { name, transcript, opening, closing, context = [], missing } of scenarios) {
    await t.test(name, async () => {
      assert.ok(formatTranscript(transcript).length > 60_000);
      const { body, verdict } = await verify(transcript.map((message, ts) => ({ ...message, ts })));
      assert.ok(body.startsWith(opening), "operator instructions");
      assert.ok(body.includes(omission) || body.includes(marker), "shortening is marked in the evidence");
      assert.equal(body.includes(ci), missing !== "ci", "current-head CI");
      assert.equal(body.includes(inspector), missing !== "inspector", "current-head Inspector");
      for (const excerpt of context) assert.ok(body.includes(excerpt), "expected transcript excerpt");
      for (const { tools } of transcript) {
        for (const { input } of tools) {
          if (input && (input.includes(ci) || input.includes(inspector))) {
            assert.ok(body.includes(input), "the verifier receives the entire original report argument");
          }
        }
      }
      assert.ok(body.endsWith(closing), "complete closing evidence in transcript order");
      const plan = planPromptedWrapup(intent, verdict, {
        triggers: ["prompted"], wrapup: "ask", settleMs: 0,
        skipScoutWrapup: true, skipReviewArtifactWrapup: true,
      }, true);
      assert.equal(plan.kind, missing ? "hold" : "ask-wrapup");
    });
  }
});

test("long completion transcripts deliver the task and current-head results to the verifier", async (t) => {
  const { planPromptedWrapup } = await import("../src/server/foreman/prompted-wrapup.ts");
  const { intent, request, retry, ci, inspector, verify } = completionVerifier(t);
  const traffic = Array.from({ length: 48 }, (_, i) => ({
    id: `tool-${i}`, ts: i + 2, role: "assistant" as const, text: "Checking progress.",
    tools: [{ name: "Bash", input: "x".repeat(1800) }],
  }));
  const lateRequirement = "Verify the release build on Apple silicon.";
  const completeReply = [ci + " " + inspector];
  const oversizedOpening = request.padEnd(59_000, "x");
  const splitResults = [ci, inspector.padEnd(1_188, "y")];
  const distinctProgress = {
    id: "distinct", ts: 59, role: "assistant" as const, text: "Waiting for Inspector.",
    tools: Array.from({ length: 18 }, (_, i) => ({ name: "check", input: String(i).padEnd(1_800, "x") })),
  };
  const ciTurn = { id: "verified", ts: 58, role: "assistant" as const, text: ci, tools: [] };
  const repeatedInputs = ["poll alpha".padEnd(1_800, "a"), "poll beta".padEnd(1_800, "b")];
  const repeats = Array.from({ length: 16 }, (_, i) => ({ name: `call${i}`, input: repeatedInputs[i % 2]! }));
  const referenceCases = [-1, 0, 1].map((offset, i) => {
    // Tool 1 carries CI, followed by the 16 interleaved calls above.
    const reference = `(same input as tool ${2 + repeats.length + 2 * i})`;
    const input = `argument ${i}`.padEnd(reference.length + offset, "x");
    return { input, expectedRepeat: offset > 0 ? reference : input };
  });
  const normalClosing = [...traffic, ciTurn, { ...ciTurn, id: "poll", text: "Waiting.", tools: [{ name: "poll", input: "status" }] },
    { ...distinctProgress, tools: distinctProgress.tools.slice(0, 9) }];
  const { formatTranscript } = await import("../src/server/foreman/prompt.ts");
  const waitingForReview = "Waiting for Inspector.";
  const closingUpdates = [{ ...ciTurn, text: waitingForReview }, { ...ciTurn, text: inspector }];
  const poll = { ...ciTurn, id: "poll", text: "Polling.", tools: [{ name: "poll", input: "p" }] };
  const omission = "\n\n… (middle of transcript omitted) …\n\n";
  const minimumTail = Math.ceil((60_000 - omission.length) / 4);
  poll.tools[0]!.input += "p".repeat(minimumTail - 1 - formatTranscript([poll, ...closingUpdates]).length);
  assert.equal(formatTranscript([poll, ...closingUpdates]).length, minimumTail - 1);
  const straddlingReport = {
    customTraffic: [...traffic, ciTurn, poll], closing: [waitingForReview, inspector], hasInspector: true,
    expectedClosing: formatTranscript([ciTurn, poll, ...closingUpdates]),
  };
  const proseUpdates = Array.from({ length: 9 }, (_, i) => `Review update ${i}.`.padEnd(1_800, "x"));
  const shortened = "… (input shortened)";
  const overflowTurn = {
    ...distinctProgress, text: "Recorded the run result.",
    tools: [{ name: "Evidence", input: ci.padEnd(1_800, "x") }, ...Array.from({ length: 34 }, (_, i) => ({
      name: "poll", input: String(i).padEnd(1_800, "y"),
    }))],
  };
  const pairSpace = 60_000 - omission.length - ("[user] " + request).length;
  const lastSaving = overflowTurn.tools.at(-1)!.input.length - shortened.length;
  const desiredLength = pairSpace + lastSaving + 1;
  const closingLength = formatTranscript([overflowTurn, { ...ciTurn, text: inspector }]).length;
  overflowTurn.tools[1]!.input = "z".repeat(1_800 + desiredLength - closingLength);
  assert.equal(formatTranscript([overflowTurn, { ...ciTurn, text: inspector }]).length, desiredLength);
  const ciThroughWaiting = [
    { ...ciTurn, tools: [{ name: "read_check", input: "latest run" }] },
    { ...ciTurn, id: "wait", text: "Awaiting review." },
    { ...distinctProgress, tools: distinctProgress.tools.slice(0, 9) },
  ];
  const closingWithWait = {
    customTraffic: [...traffic, ...ciThroughWaiting], closing: [inspector], hasInspector: true,
    expectedClosing: formatTranscript([...ciThroughWaiting, { ...ciTurn, text: inspector }]),
  };
  const inspectorReport = { ...ciTurn, id: "review", text: "Review finished.",
    tools: [{ name: "review", input: inspector.padEnd(1_200, "y") }] };
  const ciWithPolls = { ...ciTurn, tools: Array.from({ length: 34 }, (_, i) => ({
    name: "poll", input: String(i).padEnd(1_750, "x"),
  })) };
  const overflow = inspectorReport.tools[0]!.input.length - shortened.length;
  const lastPoll = ciWithPolls.tools.at(-1)!;
  lastPoll.input = "z".repeat(lastPoll.input.length + pairSpace + overflow - formatTranscript([ciWithPolls, inspectorReport]).length);
  assert.equal(formatTranscript([ciWithPolls, inspectorReport]).length - pairSpace, overflow);
  const inspectorVerdict = { ...ciTurn, id: "review", ts: 60, text: inspector };
  const exactLastPoll = { name: "poll", input: "z" };
  const exactPoll = { ...distinctProgress, tools: [...ciWithPolls.tools.slice(0, -1), exactLastPoll] };
  exactLastPoll.input += "z".repeat(pairSpace - formatTranscript([exactPoll, inspectorVerdict]).length);
  assert.equal(formatTranscript([exactPoll, inspectorVerdict]).length, pairSpace);
  const overByOnePoll = { ...exactPoll, tools: [...exactPoll.tools.slice(0, -1), { ...exactLastPoll, input: exactLastPoll.input + "z" }] };
  assert.equal(formatTranscript([overByOnePoll, inspectorVerdict]).length, pairSpace + 1);
  const smallLastInput = { name: "poll", input: "p" };
  const smallerPoll = { ...poll, ts: 59, tools: [...distinctProgress.tools.slice(0, 8), smallLastInput] };
  smallLastInput.input += "p".repeat(minimumTail - 100 - formatTranscript([smallerPoll, inspectorVerdict]).length);
  const crossingReport = { ...ciTurn, text: "Recorded the run.", tools: [{ name: "check", input: ci }] };
  crossingReport.tools[0]!.input += "x".repeat(150 - formatTranscript([crossingReport]).length);
  assert.equal(formatTranscript([smallerPoll, inspectorVerdict]).length, minimumTail - 100);
  assert.equal(formatTranscript([crossingReport]).length, 150);
  const completeTail = [crossingReport, smallerPoll, inspectorVerdict];
  const tailSavings = completeTail.flatMap(turn => turn.tools)
    .reduce((sum, tool) => sum + Math.max(0, tool.input.length - shortened.length), 0);
  const toolOnlyCI = { ...crossingReport, text: "", ts: 57 };
  const waitingUpdate = { ...ciTurn, id: "wait", text: waitingForReview };
  const afterCI = [waitingUpdate, smallerPoll, inspectorVerdict];
  waitingUpdate.text += ".".repeat(minimumTail + 1 - formatTranscript(afterCI).length);
  assert.equal(formatTranscript(afterCI).length, minimumTail + 1);
  const ciBeforeMinimum = {
    customTraffic: [...traffic, toolOnlyCI, waitingUpdate, smallerPoll], closing: [inspector], hasInspector: true,
    expectedClosing: formatTranscript([toolOnlyCI, ...afterCI]),
  };
  const operatorInstructions = Array.from({ length: 23 }, (_, i) => ({
    id: `instruction-${i}`, ts: i + 2, role: "user" as const, tools: [],
    text: `Verify release requirement ${i}. `.padEnd(1_730, "x") + (i === 22 ? lateRequirement : ""),
  }));
  const openingThroughInstructions = formatTranscript([
    { id: "request", ts: 0, role: "user", text: request, tools: [] },
    { ...ciTurn, id: "retry", ts: 1, text: retry }, ...operatorInstructions,
  ]);
  const closingPoll = { ...distinctProgress, tools: distinctProgress.tools.slice(0, 14) };
  assert.ok(openingThroughInstructions.length > 40_000 && openingThroughInstructions.length < 41_000);
  assert.ok(formatTranscript([closingPoll]).length > 25_000 && formatTranscript([closingPoll]).length < 26_000);
  const scenarios: {
    name: string;
    opening: string;
    closing: string[];
    hasInspector: boolean;
    clarification?: string;
    acknowledgment?: string;
    progressBurst?: true | "after waiting" | "one turn";
    lateClarification?: true | "prose" | "mixed" | "after CI" | "before closing input" | "CI input";
    operatorBlock?: number;
    toolReport?: true | "oversized" | "overflow";
    customTraffic?: Parameters<typeof verifyItem>[0]["transcript"];
    waiting?: boolean;
    expectedClosing?: string;
    expectedThroughReport?: string;
    fillsClosingBudget?: boolean;
  }[] = [
    { name: "current-head CI and Inspector permit wrap-up", opening: request, closing: completeReply, hasInspector: true },
    { name: "missing current-head Inspector holds completion", opening: request, closing: [ci], hasInspector: false },
    {
      name: "a requirement past character 35,000 and current-head results reach the verifier",
      opening: request + "\n" + "Task context. ".repeat(2_600) + lateRequirement,
      closing: completeReply,
      hasInspector: true,
    },
    {
      name: "adjacent CI and Inspector turns survive in full when the opening request fills its budget",
      opening: oversizedOpening,
      closing: splitResults,
      hasInspector: true,
    },
    {
      name: "a later opening clarification survives expansion of an oversized first request",
      opening: oversizedOpening,
      clarification: lateRequirement,
      closing: splitResults,
      hasInspector: true,
    },
    {
      name: "a requirement beyond the second user excerpt and CI before a waiting update reach the verifier",
      opening: oversizedOpening,
      clarification: "More context. ".repeat(200) + lateRequirement,
      closing: [ci, "Waiting for Inspector.", splitResults[1]!],
      hasInspector: true,
    },
    {
      name: "an early clarification after an acknowledgment survives opening expansion",
      opening: oversizedOpening, acknowledgment: "Understood.", clarification: lateRequirement,
      closing: completeReply, hasInspector: true,
    },
    {
      name: "current-head CI survives nine tool updates before Inspector",
      opening: oversizedOpening, progressBurst: true,
      closing: ["Waiting for Inspector.", inspector], hasInspector: true,
    },
    {
      name: "CI and a waiting message before nine tool updates reach the verifier",
      opening: oversizedOpening, progressBurst: "after waiting", closing: [inspector], hasInspector: true,
    },
    {
      name: "the release-build clarification after 48,000 characters of traffic reaches the verifier",
      opening: request, lateClarification: true, closing: completeReply, hasInspector: true,
    },
    {
      name: "CI survives a single progress turn with nine tool inputs before Inspector",
      opening: oversizedOpening, progressBurst: "one turn", closing: [inspector], hasInspector: true,
    },
    {
      name: "the release-build clarification survives 48,000 characters of prose-only progress",
      opening: request, lateClarification: "prose", closing: completeReply, hasInspector: true,
    },
    {
      name: "CI reported alongside a tool call survives the tool-heavy closing pair",
      opening: oversizedOpening, progressBurst: "one turn", toolReport: true, closing: [inspector], hasInspector: true,
    },
    {
      name: "forty thousand characters of operator instructions and both final results fit together",
      opening: request, operatorBlock: 22, closing: [inspector], hasInspector: true,
    },
    {
      name: "an oversized closing pair keeps CI and substitutes repeated arguments only when their references are shorter",
      opening: oversizedOpening, toolReport: "oversized", closing: [inspector], hasInspector: true,
    },
    {
      name: "46,000 characters of operator instructions reclaim space from progress before the final results",
      opening: request, operatorBlock: 26, closing: completeReply, hasInspector: true,
    },
    {
      name: "CI immediately before a distinct 32K tool turn survives with the opening request",
      opening: request, customTraffic: [...traffic, ciTurn, distinctProgress], closing: [inspector], hasInspector: true,
    },
    {
      name: "a release requirement after 29 mixed prose and tool turns survives with both results",
      opening: request, lateClarification: "mixed", closing: [inspector], hasInspector: true,
      customTraffic: [
        ...traffic.slice(0, 29).map(turn => ({
          ...turn, text: turn.text.padEnd(1_800, "x"), tools: [{ name: "check", input: "CI" }],
        })),
        { id: "release", ts: 32, role: "user" as const, text: lateRequirement, tools: [] },
        ...traffic.slice(30),
        { ...ciTurn, tools: distinctProgress.tools.slice(0, 6) },
      ],
    },
    {
      name: "CI and a waiting update survive before an oversized distinct closing pair",
      opening: request, closing: [inspector], hasInspector: true,
      waiting: true, customTraffic: [...traffic, ciTurn, { ...ciTurn, id: "wait", text: "Awaiting review." }, distinctProgress],
    },
    {
      name: "CI immediately before a clarification survives prose compaction",
      opening: request, lateClarification: "after CI", closing: [inspector], hasInspector: true,
      customTraffic: [
        ...traffic.slice(0, 26).map(turn => ({ ...turn, text: turn.text.padEnd(1_770, "x"), tools: [] })),
        { ...ciTurn, ts: 28, text: ci.padEnd(1_000, "x") },
        { id: "release", ts: 29, role: "user" as const, text: lateRequirement, tools: [] },
        ...traffic.slice(30, 42),
      ],
    },
    {
      name: "CI survives consecutive tool-bearing updates before Inspector",
      opening: request, closing: [inspector], hasInspector: true,
      customTraffic: [...traffic, ciTurn,
        { ...ciTurn, id: "poll", text: "Awaiting review.", tools: [{ name: "poll", input: "status" }] },
        distinctProgress],
    },
    {
      name: "CI in the tool input immediately before a clarification survives compaction",
      opening: request, lateClarification: true, closing: [inspector], hasInspector: true,
      customTraffic: [
        ...traffic.slice(0, 26),
        { ...ciTurn, ts: 28, text: "Recorded the run.", tools: [{ name: "check", input: ci.padEnd(1_000, "x") }] },
        { id: "release", ts: 29, role: "user" as const, text: lateRequirement, tools: [] },
        ...traffic.slice(27, 42),
      ],
    },
    {
      name: "older prose yields space for the full CI tool input next to an operator clarification",
      opening: request, lateClarification: "CI input", closing: [inspector], hasInspector: true,
      customTraffic: [
        ...traffic.slice(0, 27).map(turn => ({ ...turn, tools: [], text: turn.text.padEnd(1_770, "x") })),
        { ...ciTurn, ts: 29, text: "Recorded the run.", tools: [{ name: "result", input: ci.padEnd(1_200, "y") }] },
        { id: "release", ts: 30, role: "user" as const, text: lateRequirement, tools: [] },
        ...traffic.slice(29, 44),
      ],
    },
    {
      name: "later progress yields space for the full CI input following the obsolete retry",
      opening: request, lateClarification: "CI input", closing: [inspector], hasInspector: true,
      customTraffic: [
        { ...ciTurn, ts: 2, text: "Recorded the run.", tools: [{ name: "result", input: ci.padEnd(1_200, "y") }] },
        ...traffic.slice(0, 27).map((turn, i) => ({
          ...turn, ts: 3 + i, tools: [], text: `Progress update ${i}.`.padEnd(1_770, "x"),
        })),
        { id: "release", ts: 30, role: "user" as const, text: lateRequirement, tools: [] },
        ...traffic.slice(29, 44),
      ],
    },
    {
      name: "CI before nine prose-only updates reaches the verifier with a short request",
      opening: request, closing: [ci, ...proseUpdates, inspector], hasInspector: true,
    },
    {
      name: "CI before nine prose-only updates reaches the verifier with a long request",
      opening: oversizedOpening, closing: [ci, ...proseUpdates, inspector], hasInspector: true,
    },
    {
      name: "CI straddling the minimum closing window reaches the verifier with a short request",
      opening: request, ...straddlingReport,
    },
    {
      name: "CI straddling the minimum closing window reaches the verifier with a long request",
      opening: oversizedOpening, ...straddlingReport,
    },
    {
      name: "tool-only CI survives a waiting update crossing the minimum with a short request",
      opening: request, ...ciBeforeMinimum,
    },
    {
      name: "tool-only CI survives a waiting update crossing the minimum with a full opening allocation",
      opening: oversizedOpening, ...ciBeforeMinimum,
    },
    ...[
      { boundary: "exact fit", overBy: 0 },
      { boundary: "one character to recover", overBy: 1 },
      { boundary: "one character short of savings", overBy: tailSavings + 1 },
    ].map(({ boundary, overBy }) => {
      const maximum = Math.ceil((60_000 - omission.length) / 2);
      const last = { name: "poll", input: "z" };
      const olderPoll = { ...distinctProgress, ts: 55, tools: [...distinctProgress.tools.slice(0, 8), last] };
      const withOlder = [olderPoll, ...completeTail];
      last.input += "z".repeat(maximum + overBy - formatTranscript(withOlder).length);
      assert.equal(formatTranscript(withOlder).length, maximum + overBy);
      const fittedPoll = { ...smallerPoll, tools: [...smallerPoll.tools.slice(0, -1),
        { ...smallLastInput, input: smallLastInput.input.slice(0, -shortened.length - 1) + shortened }] };
      const expected = overBy > tailSavings ? completeTail
        : [olderPoll, crossingReport, overBy === 0 ? smallerPoll : fittedPoll, inspectorVerdict];
      return {
        name: `a CI tool input crossing the minimum survives an older polling turn (${boundary})`,
        opening: oversizedOpening, hasInspector: true, closing: [inspector],
        customTraffic: [...traffic, olderPoll, crossingReport, smallerPoll],
        expectedClosing: omission + formatTranscript(expected),
      };
    }),
    {
      name: "CI survives consecutive tool updates in a normal closing window with a short request",
      opening: request, customTraffic: normalClosing, closing: [inspector], hasInspector: true,
    },
    {
      name: "CI survives consecutive tool updates in a normal closing window with a long request",
      opening: oversizedOpening, customTraffic: normalClosing, closing: [inspector], hasInspector: true,
    },
    {
      name: "a tool-bearing CI report before a prose wait and polling reaches the verifier with a short request",
      opening: request, ...closingWithWait,
    },
    {
      name: "a tool-bearing CI report before a prose wait and polling survives a full opening allocation",
      opening: oversizedOpening, ...closingWithWait,
    },
    {
      name: "an earlier tool turn beyond the closing limit leaves the retained CI report intact",
      opening: oversizedOpening, closing: [inspector], hasInspector: true,
      customTraffic: [...traffic, { ...distinctProgress, id: "older-poll", ts: 55 }, ciTurn, ...ciThroughWaiting.slice(1)],
      expectedClosing: formatTranscript([ciTurn, ...ciThroughWaiting.slice(1), { ...ciTurn, text: inspector }]),
    },
    {
      name: "earlier polling inputs yield space for the full final Inspector input at exact overflow",
      opening: request, customTraffic: [...traffic, ciWithPolls, inspectorReport], closing: [], hasInspector: true,
      expectedClosing: formatTranscript([inspectorReport]), fillsClosingBudget: true,
    },
    ...[ciTurn, { ...ciTurn, text: "Recorded the run.", tools: [{ name: "check", input: ci }] }].flatMap(report => {
      const reportSpace = formatTranscript([report]).length + "\n\n".length;
      const keptInput = exactLastPoll.input.slice(0, -shortened.length - reportSpace) + shortened;
      const expectedPoll = { ...exactPoll, tools: [...exactPoll.tools.slice(0, -1), { ...exactLastPoll, input: keptInput }] };
      return [exactPoll, overByOnePoll].map(pollTurn => ({
        name: `a closing pair ${pollTurn === exactPoll ? "at capacity" : "one character over capacity"} yields space for CI in the preceding ${report.tools.length ? "tool input" : "prose"}`,
        opening: request, customTraffic: [report, pollTurn], closing: [inspector], hasInspector: true,
        expectedClosing: formatTranscript([report, expectedPoll, inspectorVerdict]), fillsClosingBudget: true,
      }));
    }),
    {
      name: "the first argument retains CI when overflow shortens the last argument and one more character",
      opening: request, toolReport: "overflow", closing: [inspector], hasInspector: true,
    },
    {
      name: "a 40K operator block retains its final requirement beside 32K of polling inputs",
      opening: request, operatorBlock: 23, closing: [inspector], hasInspector: true,
    },
    ...[false, true].map(interveningProgress => ({
      name: `40K of operator instructions and tool-only CI survive 25K of polling ${interveningProgress ? "with intervening progress" : "in adjacent turns"}`,
      opening: request, closing: [inspector], hasInspector: true,
      customTraffic: [...operatorInstructions, ...(interveningProgress ? [traffic[30]!] : []), crossingReport, closingPoll],
      expectedThroughReport: openingThroughInstructions + (interveningProgress ? omission : "\n\n") + formatTranscript([crossingReport]),
    })),
    {
      name: "earlier prose overflowing the normal window does not evict an already retained CI report",
      opening: oversizedOpening, closing: [inspector], hasInspector: true,
      customTraffic: [...traffic, ...traffic.slice(0, 9).map((turn, i) => ({
        ...turn, id: `older-prose-${i}`, text: turn.text.padEnd(1_800, "x"), tools: [],
      })), { ...ciTurn, tools: [{ name: "check", input: "current head" }] },
      { ...distinctProgress, tools: distinctProgress.tools.slice(0, 9) }],
    },
    {
      name: "a closing pair yields polling arguments to a complete early operator clarification",
      opening: request.padEnd(1_000, "x"), clarification: lateRequirement.padStart(1_200, "y"),
      toolReport: "overflow", closing: [inspector], hasInspector: true,
    },
    {
      name: "opening progress is compacted before the closing input containing the only CI result",
      opening: request, lateClarification: "before closing input", closing: [inspector], hasInspector: true,
      customTraffic: [
        ...Array.from({ length: 23 }, (_, i) => ({
          id: `instruction-${i}`, ts: i + 2, role: "user" as const, tools: [],
          text: `Requirement ${i}`.padEnd(1_730, "x"),
        })),
        ...traffic.slice(0, 9).map((turn, i) => ({ ...turn, ts: i + 25, tools: [], text: turn.text.padEnd(1_650, "x") })),
        { id: "release", ts: 34, role: "user" as const, text: lateRequirement, tools: [] },
        ...traffic.slice(10, 24),
        { ...ciTurn, text: "Recorded the result.", tools: [
          ...distinctProgress.tools.slice(0, 5), { name: "result", input: ci.padEnd(1_200, "y") },
        ] },
      ],
    },
  ];
  for (const { name, opening, clarification, acknowledgment, progressBurst, lateClarification, operatorBlock,
    toolReport, customTraffic, waiting, closing, expectedClosing, expectedThroughReport, fillsClosingBudget, hasInspector } of scenarios) {
    await t.test(name, async () => {
      const { body, verdict } = await verify([
        { id: "request", ts: 0, role: "user", text: opening, tools: [] },
        ...(acknowledgment ? [{ id: "ack", ts: 0, role: "assistant" as const, text: acknowledgment, tools: [] }] : []),
        ...(clarification ? [{ id: "clarify", ts: 0, role: "user" as const, text: clarification, tools: [] }] : []),
        { id: "retry", ts: 1, role: "assistant", text: retry, tools: [] },
        ...(customTraffic ?? (operatorBlock ? [
          ...Array.from({ length: operatorBlock }, (_, i) => ({
            id: `instruction-${i}`, ts: 2 + i, role: "user" as const, tools: [],
            text: ("Requirement " + i).padEnd(1_750, "x") + (i === operatorBlock - 1 ? lateRequirement : ""),
          })),
          traffic[0]!,
          ...traffic.slice(1, operatorBlock === 26 ? 26 : 9).map(turn => ({ ...turn, tools: [], text: turn.text.padEnd(1_620, "x") })),
          ...(operatorBlock !== 26 ? [{ ...ciTurn,
            tools: operatorBlock === 23 ? distinctProgress.tools : traffic.slice(0, 9).flatMap(turn => turn.tools),
          }] : []),
        ] : [
          ...traffic.slice(0, 26).map(turn => lateClarification === "prose"
            ? { ...turn, tools: [], text: turn.text.padEnd(1_800, "x") } : turn),
          ...(lateClarification ? [{ id: "release", ts: 27, role: "user" as const, text: lateRequirement, tools: [] }] : []),
          ...traffic.slice(26),
        ])),
        ...(progressBurst ? [
          { id: "ci", ts: 50, role: "assistant" as const, text: ci, tools: toolReport ? [{ name: "Bash", input: "check CI" }] : [] },
          ...(progressBurst === "after waiting" ? [{ id: "waiting", ts: 50, role: "assistant" as const, text: "Waiting for Inspector.", tools: [] }] : []),
          ...(progressBurst === "one turn"
            ? [{ ...traffic[0]!, id: "progress", ts: 51, tools: traffic.slice(0, 9).flatMap(turn => turn.tools) }]
            : traffic.slice(0, 9).map((turn, i) => ({ ...turn, id: `progress-${i}`, ts: 51 + i }))),
        ] : []),
        ...(toolReport === "oversized" ? [{
          id: "ci-report", ts: 59, role: "assistant" as const, text: "Recorded the run result.",
          tools: [{ name: "Evidence", input: ci.padEnd(1_800, "x") }, ...repeats,
            ...referenceCases.flatMap(({ input }, i) => [{ name: `first${i}`, input }, { name: `again${i}`, input }])],
        }] : []),
        ...(toolReport === "overflow" ? [{
          ...overflowTurn, tools: clarification ? overflowTurn.tools.slice(0, -2) : overflowTurn.tools,
        }] : []),
        ...closing.map((text, i) => ({
          id: `result-${i}`, ts: 60 + i, role: "assistant" as const, text, tools: [],
        })),
      ]);
      assert.ok(body.startsWith("[user] " + request), "opening task marker");
      if (opening === oversizedOpening) {
        assert.ok(!body.includes(opening), "the opening request exceeds its available space");
      } else {
        assert.ok(body.includes(opening), "the entire opening task context reaches the verifier");
      }
      if (toolReport === "oversized" || toolReport === "overflow") {
        assert.ok(body.includes("[assistant] (tools: Evidence(" + ci.padEnd(1_800, "x") + ")"));
        if (toolReport === "oversized") {
          const calls = repeats.map(({ name, input }, i) =>
            `${name}(${i < 2 ? input : `(same input as tool ${2 + i % 2})`})`);
          assert.ok(body.includes(calls.join(", ")), "each duplicate identifies its own first occurrence");
          for (const [i, { input, expectedRepeat }] of referenceCases.entries()) {
            assert.ok(body.includes(`first${i}(${input}), again${i}(${expectedRepeat})`), "use a reference only when it saves space");
          }
        } else {
          if (!clarification) {
            const penultimate = overflowTurn.tools.at(-2)!.input;
            const expected = penultimate.slice(0, penultimate.length - shortened.length - 1) + shortened;
            assert.ok(body.includes(`poll(${expected}), poll(${shortened})`), "the last two arguments absorb the exact excess");
          }
        }
        assert.ok(body.includes("Recorded the run result."));
      }
      if (waiting) {
        assert.ok(body.includes(`[assistant] ${ci}\n\n[assistant] Awaiting review.\n\n[assistant] (tools: check(`));
      }
      if (operatorBlock) assert.ok(body.includes(lateRequirement), "last operator requirement");
      if (lateClarification) {
        assert.ok(body.includes("[user] " + lateRequirement), "release-build clarification");
        assert.ok(body.includes(lateClarification !== true ? "(progress text omitted)" : "Bash(… (input omitted))"));
      }
      if (lateClarification === "after CI") {
        assert.ok(body.includes("[assistant] " + ci.padEnd(1_000, "x") + "\n\n[user] " + lateRequirement));
      }
      if (lateClarification === "before closing input" || lateClarification === "CI input") {
        assert.ok(body.includes(`result(${ci.padEnd(1_200, "y")})`), "the full CI-bearing argument survives");
      }
      if (lateClarification === "mixed") {
        assert.ok(body.includes("check(CI)) … (progress text omitted)"), "the short input is preserved");
      }
      if (clarification) assert.ok(body.includes("[user] " + clarification), "second opening instruction");
      assert.ok(body.endsWith(expectedClosing ?? closing.map((text) => "[assistant] " + text).join("\n\n")), "complete closing turns");
      if (fillsClosingBudget) {
        assert.equal(body.length, 60_000);
        assert.ok(body.startsWith("[user] " + opening + omission + "[assistant]"));
        assert.ok(body.includes(shortened + ")"), "earlier polling absorbed the overflow");
      } else if (opening === request && toolReport !== "overflow") {
        assert.ok(body.includes(retry), "obsolete CI retry remains visible");
      }
      if (expectedThroughReport) {
        assert.ok(body.startsWith(expectedThroughReport), "the full opening and selected CI report reach the verifier");
        assert.ok(body.includes(shortened + ")"), "later polling yields space for CI");
      }
      assert.equal(body.includes(omission), expectedThroughReport?.includes(omission) ?? true);
      assert.ok(body.includes(ci), "current-head CI result reached the verifier");
      assert.equal(body.includes(inspector), hasInspector, "current-head Inspector result");
      const plan = planPromptedWrapup(intent, verdict, {
        triggers: ["prompted"], wrapup: "ask", settleMs: 0,
        skipScoutWrapup: true, skipReviewArtifactWrapup: true,
      }, true);
      assert.equal(plan.kind, hasInspector ? "ask-wrapup" : "hold");
    });
  }
});
