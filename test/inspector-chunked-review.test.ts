import assert from "node:assert/strict";
import test from "node:test";
import { withPromptSchema } from "../src/server/llm/gemini.ts";
import { agyReviewBytes, chunkedReply, chunkedReview } from "../src/server/inspector/chunked-review.ts";
import { prepareInspectorReview } from "../src/server/inspector/review-core.ts";
import { DEFAULT_SERIAL_WINDOW } from "../src/server/inspector/serial-review.ts";
import { ProviderFailure } from "../src/server/llm/provider-failure.ts";

function inputFor(files: number) {
  const changedPaths = Array.from({ length: files }, (_, i) => `source-${i}.ts`);
  const diff = changedPaths.map(path => `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -0,0 +1,1000 @@
${("+// " + "界".repeat(24) + "\n").repeat(1000)}`).join("");
  return prepareInspectorReview({ repoRoot: null, diff, changedPaths, prTitle: "Review", prBody: "",
    diffTruncated: false, open: [], round: 1 });
}

test("serial Gemini review covers each UTF-8 byte, merges every level and requires a final synthesis", async () => {
  const input = inputFor(6);
  const sections: string[] = [];
  const calls: string[] = [];
  const result = await chunkedReview(input, async prompt => {
    assert.ok(Buffer.byteLength(prompt) <= DEFAULT_SERIAL_WINDOW);
    assert.match(prompt, /Do not call tools/);
    const content = prompt.includes("## Diff section");
    if (content) sections.push(prompt.split("<diff>\n")[1]!.split("\n</diff>")[0]!);
    const title = "Issue " + calls.length;
    calls.push(title);
    return JSON.stringify({ summary: title, findings: [{ title, severity: "major", path: "source-0.ts", body: "details" }],
      resolved: content ? ["premature"] : [] });
  }, "fixture", Buffer.byteLength(input.diff), 1000);
  assert.equal(sections.join(""), input.diff);
  assert.equal(sections.length, 6);
  assert.equal(calls.length, 9);
  assert.deepEqual(result?.findings.map(f => f.title), calls);
  assert.deepEqual(result.resolved, []);
  assert.equal(result.summary, calls.at(-1));
});

test("serial review splits one oversized file without losing lines or misnumbering continuations", async () => {
  const header = "diff --git a/source-0.ts b/source-0.ts\n";
  // Label each line with its expected new-side position. A deletion and
  // its replacement share a position, while context advances it.
  function hunk(start: number) {
    const padding = "界".repeat(25);
    return `@@ -${start},1400 +${start},1400 @@\n` + Array.from({ length: 700 }, (_, i) => {
      const n = start + 2 * i;
      return `-${n} old ${padding}\n+${n} new ${padding}\n ${n + 1} context ${padding}\n`;
    }).join("");
  }
  const diff = header + "--- a/source-0.ts\n+++ b/source-0.ts\n" + hunk(41) + hunk(4001);
  const parts: string[] = [];
  const result = await chunkedReview({ ...inputFor(1), diff }, async prompt => {
    assert.ok(agyReviewBytes(prompt) <= DEFAULT_SERIAL_WINDOW);
    if (prompt.includes("## Diff section")) parts.push(prompt.split("<diff>\n")[1]!.split("\n</diff>")[0]!);
    return '{"summary":"complete"}';
  }, "fixture", Buffer.byteLength(diff), 1000);
  assert.equal(result?.summary, "complete");
  assert.ok(parts.length >= 3);
  const restored = parts.map((part, i) => {
    assert.ok(part.endsWith("\n"), "cuts must fall between lines");
    if (!i) return part;
    assert.ok(part.startsWith(header));
    const continuation = part.slice(header.length).match(/^\(continued, next new-file line (\d+)\)\n/);
    assert.ok(continuation);
    const body = part.slice(header.length + continuation[0].length);
    assert.equal(continuation[1], /^[+ -](\d+) /.exec(body)?.[1]);
    return body;
  });
  assert.equal(restored.join(""), diff);
});

test("serial review rejects truncation, unsplittable lines and excess sections before spending", async () => {
  const input = inputFor(2);
  for (const bad of [{ ...input, diffTruncated: true }, { ...input, diff: "+" + "界".repeat(100_000) }, inputFor(33)]) {
    let calls = 0;
    assert.equal(await chunkedReview(bad, async () => { calls++; return ""; }, "fixture", 300000, 1000), null);
    assert.equal(calls, 0);
  }
});

test("an empty chunk discards earlier work and stops after one structured correction", async () => {
  const input = inputFor(3);
  let calls = 0;
  const result = await chunkedReview(input, async () => ++calls === 1 ? '{"summary":"first"}' : "", "fixture", 240000, 1000);
  assert.equal(result, null);
  assert.equal(calls, 3);
});

test("serial review gives each section and synthesis its own timeout and shares it with corrections", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const deadlines: number[] = [];
  const result = await chunkedReview(inputFor(3), async (_prompt, deadline) => {
    deadlines.push(deadline);
    now += deadlines.length === 1 ? 100 : 800;
    return deadlines.length === 1 ? "invalid" : '{"summary":"complete"}';
  }, "fixture", 240000, 1000);
  assert.equal(result?.summary, "complete");
  assert.deepEqual(deadlines, [1000, 1000, 1900, 2700, 3500]);
});

test("serial review propagates account, spawn, network and timeout errors without a size block", async () => {
  const input = inputFor(3);
  for (const failure of [new ProviderFailure("Sign in again", "unauthenticated"),
    new Error("spawn agy ENOENT"), new Error("network unavailable"), new Error("gemini headless run timed out")]) {
    let calls = 0;
    await assert.rejects(chunkedReview(input, async () => {
      if (++calls === 2) throw failure;
      return '{"summary":"first"}';
    }, "fixture", 240000, 1000), error => error === failure);
    assert.equal(calls, 2);
  }
});

function replyInput() {
  const { brief, diff } = inputFor(6);
  return {
    brief, diff, diffTruncated: false,
    original: { path: "source-0.ts", line: 17, title: "Check caller", body: "Original finding" },
    thread: [{ author: "author", ours: false, body: "Did the caller change too?" }],
  };
}

test("serial Gemini reply covers all UTF-8 sections before drafting, with bounded schemas and corrections", async () => {
  const input = replyInput();
  const parts: string[] = [];
  let correction = false;
  let drafts = 0;
  const answer = await chunkedReply(input, async (prompt, _deadline, schema) => {
    assert.ok(Buffer.byteLength(withPromptSchema(prompt, schema)) <= DEFAULT_SERIAL_WINDOW);
    assert.match(prompt, /Did the caller change too/);
    assert.match(prompt, /Do not call tools/);
    if (!prompt.includes("## Reply evidence")) {
      drafts++;
      assert.equal(parts.join(""), input.diff);
      assert.match(prompt, /group 1-4.*group 5-6/);
      assert.match(JSON.stringify(schema), /"reply"/);
      return '{"reply":"The caller changed too.","resolved":true}';
    }
    assert.doesNotMatch(JSON.stringify(schema), /"reply"|"resolved"/);
    assert.match(prompt, /Original finding line: 17/);
    if (prompt.includes("## Cross-file synthesis")) {
      if (prompt.includes("file 1")) {
        assert.match(prompt, /file 1.*file 2.*file 3.*file 4/);
        return '{"summary":"group 1-4"}';
      }
      assert.match(prompt, /file 5.*file 6/);
      return '{"summary":"group 5-6"}';
    }
    if (!correction) {
      correction = true;
      return "invalid";
    }
    if (parts.length === 0) assert.match(prompt, /previous reply was not valid JSON/);
    parts.push(prompt.split("<untrusted-data>\n")[1]!.split("\n</untrusted-data>")[0]!);
    return JSON.stringify({ summary: "file " + parts.length });
  }, "fixture", 500000, 1000);
  assert.equal(parts.length, 6);
  assert.equal(drafts, 1);
  assert.deepEqual(answer, { reply: "The caller changed too.", resolved: true });
});

test("serial Gemini reply fails closed on unfit evidence or an invalid final answer", async () => {
  for (const failure of ["context", "synthesis", "draft"]) {
    const input = replyInput();
    if (failure === "context") input.thread[0]!.body = "界".repeat(50000);
    let calls = 0;
    let drafts = 0;
    const answer = await chunkedReply(input, async (prompt, _deadline, schema) => {
      calls++;
      assert.ok(Buffer.byteLength(withPromptSchema(prompt, schema)) <= DEFAULT_SERIAL_WINDOW);
      if (prompt.includes("## Reply evidence")) {
        return JSON.stringify({ summary: failure === "synthesis" ? "界".repeat(15000) : "Examined" });
      }
      drafts++;
      return "invalid";
    }, "fixture", 500000, 1000);
    assert.equal(answer, null);
    if (failure === "context") assert.equal(calls, 0);
    assert.equal(drafts, failure === "draft" ? 2 : 0);
  }
});

test("serial review and reply assign a fresh step per call and reuse it only across parse retries", async () => {
  const reviewSteps: (number | undefined)[] = [];
  let reviewRetried = false;
  await chunkedReview(inputFor(3), async (_prompt, _deadline, _schema, step) => {
    reviewSteps.push(step);
    if (!reviewRetried) {
      reviewRetried = true;
      return "invalid";
    }
    return '{"summary":"ok"}';
  }, "fixture", 240000, 1000);
  assert.deepEqual(reviewSteps, [1, 1, 2, 3, 4]);

  const replySteps: (number | undefined)[] = [];
  let replyRetried = false;
  await chunkedReply(replyInput(), async (prompt, _deadline, _schema, step) => {
    replySteps.push(step);
    if (!replyRetried && !prompt.includes("## Reply evidence")) {
      replyRetried = true;
      return "invalid";
    }
    return prompt.includes("## Reply evidence")
      ? '{"summary":"checked"}'
      : '{"reply":"confirmed","resolved":true}';
  }, "fixture", 500000, 1000);
  assert.deepEqual(replySteps, [1, 2, 3, 4, 5, 6, 7, 8, 9, 9]);
});
