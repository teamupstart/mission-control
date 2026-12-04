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

test("long completion transcripts deliver the task and current-head results to the verifier", async (t) => {
  const { formatTranscript } = await import("../src/server/foreman/prompt.ts");
  const { planPromptedWrapup } = await import("../src/server/foreman/prompted-wrapup.ts");
  const { intent, request, retry, ci, inspector, verify } = completionVerifier(t);
  type Message = Parameters<typeof verifyItem>[0]["transcript"][number];
  const turn = (text: string, tools: Message["tools"] = []): Message => ({ id: "", ts: 0, role: "assistant", text, tools });
  const user = (text: string): Message => ({ ...turn(text), role: "user" });
  const check = (input: string) => ({ name: "check", input });
  const fullCI = "Source: " + ".".repeat(850) + ci + ".".repeat(850);
  const fullReview = "Review record: " + ".".repeat(1_100) + inspector;
  const poll = (i: number) => ({ name: "poll", input: JSON.stringify({ status: "running", cursor: String(i).padEnd(1_800, "x") }) });
  const traffic = Array.from({ length: 48 }, (_, i) => turn("Checking progress.", [poll(i)]));
  const pollBurst = turn("Polling.", Array.from({ length: 4_000 }, () => ({ name: "read_poll_status" })));
  const wait = turn("Waiting for Inspector.");
  const clarification = "Verify the signed release build on Apple silicon.";
  const longRequest = user(request.padEnd(36_000, ".") + clarification);
  const review = turn(inspector);
  const lateCI = "Working. ".padEnd(6_500, ".") + ci + " More progress.".padEnd(6_500, ".");
  const ciInput = turn("", [check(fullCI)]);
  const reviewInput = turn("", [check(fullReview)]);
  const oldRuns = Array.from({ length: 40 }, (_, i) => check(("CI failed on 42d8389e0, run " + i).padEnd(1_800, ".")));
  const requirements = Array.from({ length: 23 }, (_, i) => user(("Release requirement " + i).padEnd(1_790, ".")));
  const ordinary = [user(request), turn(retry)];
  const delegated = traffic.map((message, i): Message => ({
    ...user(message.tools[0]!.input!),
    ...(i % 2 ? { origin: "session" } : { originUnresolved: true }),
  }));
  const cases: { name: string; messages: Message[]; kept?: string[]; missing?: "ci" | "inspector" }[] = [
    {
      name: "latest final reply supersedes an obsolete retry",
      messages: [...ordinary, ...traffic, turn(ci + " " + inspector)],
    },
    {
      name: "current CI and Inspector in separate turns with intervening progress",
      messages: [...ordinary, ...traffic, ciInput, wait, ...traffic.slice(0, 9), review],
      kept: [fullCI],
    },
    {
      name: "late prose CI and Inspector before 4,000 polls survive beside a neutral final reply",
      messages: [...ordinary, ...traffic, turn(lateCI), review, pollBurst, turn("Finished the work.")],
      kept: ["Finished the work."],
    },
    {
      name: "a clarification beyond the ordinary opening excerpt is preserved",
      messages: [longRequest, turn(retry), ...traffic, ciInput, reviewInput],
      kept: [clarification, fullCI, fullReview],
    },
    {
      name: "opening instructions and newest complete calls fit beside obsolete reports",
      messages: [...ordinary, ...requirements, user(clarification), ...traffic, turn("", [...oldRuns, check(fullCI)]), reviewInput],
      kept: [...requirements.map(m => m.text), clarification, fullCI, fullReview],
    },
    {
      name: "prose CI between progress and an operator clarification survives",
      messages: [...ordinary, ...traffic.slice(0, 13), turn(ci), ...traffic.slice(13, 26), user(clarification), ...traffic, review],
      kept: [clarification],
    },
    {
      name: "delegated and unattributed updates leave room for the operator's clarification",
      messages: [...ordinary, ...delegated, user(clarification), ciInput, reviewInput],
      kept: [clarification, fullCI, fullReview],
    },
    {
      name: "obsolete green CI and current pending CI still hold completion",
      messages: [...ordinary, turn("CI green on 42d8389e0."), turn("", [check("CI pending on ac61e0fe1.")]), ...traffic, review],
      kept: ["CI pending on ac61e0fe1."], missing: "ci",
    },
    {
      name: "genuinely missing Inspector holds even with green current CI",
      messages: [...ordinary, ...traffic, ciInput], kept: [fullCI], missing: "inspector",
    },
  ];
  for (const { name, messages, kept = [], missing } of cases) {
    await t.test(name, async () => {
      assert.ok(formatTranscript(messages).length > 60_000);
      const { body, verdict } = await verify(messages.map((m, i) => ({ ...m, id: String(i), ts: i })));
      for (const text of [request, retry, ...kept]) assert.ok(body.includes(text), "expected original source excerpt");
      assert.ok(body.includes("omitted"), "the prompt discloses omissions inside the evidence fence");
      assert.equal(body.includes(ci), missing !== "ci", "current-head CI");
      assert.equal(body.includes(inspector), missing !== "inspector", "current-head Inspector");
      const plan = planPromptedWrapup(intent, verdict, {
        triggers: ["prompted"], wrapup: "ask", settleMs: 0,
        skipScoutWrapup: true, skipReviewArtifactWrapup: true,
      }, true);
      assert.equal(plan.kind, missing ? "hold" : "ask-wrapup");
    });
  }
});
