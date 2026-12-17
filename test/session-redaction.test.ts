// What a session may read of a run: the operator's record without unverified CodeRabbit findings.
import assert from "node:assert/strict";
import test from "node:test";
import { redactUnverifiedForSession, redactUnverifiedResponse } from "../src/server/workflows/session-redaction.ts";

const summary = (unverified?: number) => ({
  comparison: { head: "a".repeat(40) }, status: "complete", counts: { major: 1 }, diagnostic: "Complete CodeRabbit review", titles: ["major: Synthetic (a.ts:1)"],
  ...(unverified ? { unverified, unverifiedTitles: ["unverified, may be wrong: Synthetic note (b.ts:1)"] } : {}),
});
const detail = (unverified?: number) => ({
  run: { id: "run" },
  attempts: [{ id: "a1", output: { slot: "coderabbit", status: "passed", warning: unverified ? "2 findings could not be verified" : undefined, note: "n", review: summary(unverified) } }],
  events: [{ kind: "check_outcome", payload: { outcome: { slot: "coderabbit", warning: unverified ? "w" : undefined, review: summary(unverified) } } }],
});

test("a session's view of a run drops the unverified count, titles and warning wherever the review appears", () => {
  const redacted = redactUnverifiedForSession(JSON.parse(JSON.stringify(detail(2))));
  assert.doesNotMatch(JSON.stringify(redacted), /unverified|could not be verified/i);
  const output = redacted.attempts[0]!.output as { review: { counts: unknown; titles: unknown; diagnostic: string }; status: string; note: string };
  assert.equal(output.status, "passed");
  assert.equal(output.note, "n");
  assert.deepEqual(output.review.counts, { major: 1 }, "the verified record is untouched");
  assert.deepEqual(output.review.titles, ["major: Synthetic (a.ts:1)"]);
});

test("a run with nothing unverified, and a skipped-review warning, are left exactly as recorded", () => {
  const clean = JSON.parse(JSON.stringify(detail()));
  assert.deepEqual(redactUnverifiedForSession(JSON.parse(JSON.stringify(clean))), clean);
  const skipped = { slot: "coderabbit", status: "skipped", warning: "CodeRabbit review skipped: YAML disabled", review: { ...summary(), status: "skipped" } };
  assert.deepEqual(redactUnverifiedForSession(JSON.parse(JSON.stringify(skipped))), skipped, "only the unverified warning is dropped");
});

test("the response form redacts JSON bodies, keeps status and type, and passes errors and non-JSON through", async () => {
  const ok = await redactUnverifiedResponse(new Response(JSON.stringify(detail(3)), { status: 200, headers: { "content-type": "application/json" } }));
  assert.equal(ok.status, 200);
  assert.doesNotMatch(await ok.text(), /unverified/i);
  const error = await redactUnverifiedResponse(new Response("nope", { status: 404 }));
  assert.equal(error.status, 404);
  assert.equal(await error.text(), "nope");
  assert.equal(await (await redactUnverifiedResponse(new Response("plain text unverified", { status: 200 }))).text(), "plain text unverified");
});

test("a diagnostic that speaks of unverified findings is replaced by safe incomplete wording wherever it appears", () => {
  const diagnostics = [
    "CodeRabbit reported 3 unverified findings but sent 0",
    "CodeRabbit sent 2 unverified findings but no count of them",
    "CodeRabbit sent an unverified finding after its completion event",
    "Invalid CodeRabbit unverified finding (field startLine)",
    "CodeRabbit unverified finding carries a severity, which the CLI documents it does not",
    "CodeRabbit gate was incomplete for a reason other than unverified findings (it reported none)",
    "CodeRabbit reported unverified findings but its gate was not incomplete",
  ];
  for (const diagnostic of diagnostics) {
    const detail = {
      attempts: [{ error: "Error: " + diagnostic + ". Inspect this attempt's retained CodeRabbit output.",
        output: { review: { comparison: {}, counts: {}, status: "incomplete", diagnostic } } }],
      events: [{ kind: "command_action_required", payload: { error: "Error: " + diagnostic + "." } }],
    };
    const text = JSON.stringify(redactUnverifiedForSession(JSON.parse(JSON.stringify(detail))));
    assert.doesNotMatch(text, /unverified/i, diagnostic);
    assert.match(text, /did not complete consistently/, diagnostic);
    assert.match(text, /Inspect this attempt's retained CodeRabbit output/, "the rest of the sentence is kept");
  }
  // Diagnostics that name no unverified finding are untouched.
  const clean = { review: { comparison: {}, counts: {}, diagnostic: "CodeRabbit reported 3 findings but sent 2" } };
  assert.deepEqual(redactUnverifiedForSession(JSON.parse(JSON.stringify(clean))), clean);
});

test("only diagnostic fields are rewritten: a verified finding that mentions both words is the session's to read", () => {
  const sentence = "CodeRabbit flagged an unverified cast here";
  const detail = {
    attempts: [{ verdict: { requestedChanges: [{ title: sentence, rationale: sentence, evidence: [{ quote: sentence }] }] },
      output: { output: sentence, note: sentence, review: { comparison: {}, counts: {}, titles: ["major: " + sentence], diagnostic: "Complete CodeRabbit review" } } }],
  };
  assert.deepEqual(redactUnverifiedForSession(JSON.parse(JSON.stringify(detail))), detail);
});

test("a binary or non-JSON response is returned byte for byte", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0xda, 0xfc, 0xcf]);
  const image = await redactUnverifiedResponse(new Response(png, { status: 200, headers: { "content-type": "image/png" } }));
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png, "the bytes of an image are not rewritten");
  assert.equal(image.headers.get("content-type"), "image/png");
  const download = await redactUnverifiedResponse(new Response("a,b\n1,2", { status: 200, headers: { "content-type": "text/csv" } }));
  assert.equal(await download.text(), "a,b\n1,2");
  // A JSON body with a charset parameter is still redacted.
  const json = await redactUnverifiedResponse(new Response(JSON.stringify({ review: { comparison: {}, counts: {}, diagnostic: "d", unverified: 2 } }), { status: 200, headers: { "content-type": "application/json; charset=UTF-8" } }));
  assert.doesNotMatch(await json.text(), /unverified/);
});
