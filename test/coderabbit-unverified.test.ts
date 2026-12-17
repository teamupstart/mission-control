// A CodeRabbit review that finishes but could not verify some findings (CLI 0.9.5): a `complete`
// event whose gate is "incomplete", alongside `unverified_finding` events that carry no severity.
// Verified findings decide the review; unverified ones are advisory and never block.
// Every fixture is synthetic. No fixture invokes a real reviewer.
import assert from "node:assert/strict";
import test from "node:test";
import { CodeRabbitResultParser, CODERABBIT_RESULT_LIMITS } from "../src/server/workflows/coderabbit-result.ts";
import type { ReviewChangedPaths } from "../src/server/workflows/review-comparison.ts";

const verified = (severity: string) => ({ type: "finding", severity, fileName: "src/a.ts", title: `Synthetic ${severity}`, comment: "Synthetic verified comment", startLine: 1, endLine: 2 });
const unverified = (n: number) => ({ type: "unverified_finding", verificationUnavailable: true, fileName: "src/b.ts", startLine: n, endLine: n, comment: `Synthetic unverified note ${n}` });
const paths: ReviewChangedPaths = { required: ["src/a.ts", "src/b.ts"], allowed: ["src/a.ts", "src/b.ts"] };
// `unverifiedFindings` null omits the field; the default of 2 matches the two events most cases send.
const complete = (over: Record<string, unknown> = {}, blocking = 0, findings = 0, unverifiedFindings: number | null = 2) => ({
  type: "complete", status: "review_completed", outcome: "completed", message: "Synthetic vendor prose that must never be repeated",
  findings, ...(unverifiedFindings === null ? {} : { unverifiedFindings }), reviewedFiles: ["src/a.ts", "src/b.ts"],
  gate: { threshold: "major", status: "incomplete", blockingFindings: blocking }, ...over,
});
function parse(events: unknown[], exit = 1, empty = false, changed: ReviewChangedPaths | null = paths) {
  const parser = new CodeRabbitResultParser("attempt", "major", changed);
  parser.push(Buffer.from(events.map((e) => JSON.stringify(e)).join("\n") + "\n"));
  return parser.finish(exit, empty);
}
const rows = (body: Buffer) => body.toString().trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);

test("verified minor findings plus unverified findings pass with a warning and no fix round", () => {
  const r = parse([verified("minor"), unverified(1), unverified(2), complete({}, 0, 1)]);
  assert.equal(r.status, "passed", r.diagnostic);
  assert.equal(r.counts.minor, 1);
  assert.equal(r.unverified, 2);
  // Nothing the session or a reviewer reads (the diagnostic reaches the verdict note) mentions them.
  assert.doesNotMatch(r.diagnostic, /unverified/i);
  assert.equal(r.unverifiedTitles.length, 2);
  assert.match(r.unverifiedTitles[0]!, /^unverified, may be wrong: Synthetic unverified note 1 \(src\/b\.ts:1\)$/);
  // Unverified findings are in no verified count.
  assert.equal(Object.values(r.counts).reduce((n, c) => n + c, 0), 1);
});

test("only unverified findings pass with the stronger nothing-was-verified warning", () => {
  const r = parse([unverified(1), unverified(2), complete()]);
  assert.equal(r.status, "passed", r.diagnostic);
  assert.equal(r.unverified, 2);
  assert.match(r.diagnostic, /all 0 verified findings retained$/);
  assert.doesNotMatch(r.diagnostic, /unverified/i);
  assert.equal(Object.values(r.counts).reduce((n, c) => n + c, 0), 0);
});

test("verified blocking findings plus unverified findings fail on the verified findings alone", () => {
  for (const exit of [1, 2]) {
    const r = parse([verified("major"), verified("critical"), unverified(1), unverified(2), complete({}, 2, 2)], exit);
    assert.equal(r.status, "failed", `exit ${exit}: ${r.diagnostic}`);
    assert.equal(r.counts.major, 1); assert.equal(r.counts.critical, 1);
    assert.equal(r.unverified, 2);
  }
});

test("the retained findings body lists verified findings first, then labelled unverified ones", () => {
  const r = parse([unverified(1), verified("minor"), unverified(2), complete({}, 0, 1)]);
  const lines = rows(r.body);
  assert.deepEqual(lines.map((line) => line.type), ["finding", "unverified_finding", "unverified_finding"]);
  assert.equal(lines[1]!.verified, false);
  assert.equal(lines[1]!.label, "unverified, may be wrong");
  assert.equal(lines[1]!.id, "attempt:u1");
  assert.equal(lines[1]!.comment, "Synthetic unverified note 1");
  // Nothing but the documented fields travels with an unverified finding.
  assert.deepEqual(Object.keys(lines[1]!).sort(), ["comment", "displayPath", "endLine", "fileName", "id", "label", "startLine", "type", "verificationUnavailable", "verified"]);
});

test("vendor prose and unknown fields on the completion are never repeated", () => {
  const r = parse([unverified(1), complete({ extraVendorField: "Synthetic secret-looking text" }, 0, 0, 1)]);
  assert.equal(r.status, "passed");
  for (const text of [r.diagnostic, ...r.titles, ...r.unverifiedTitles, r.body.toString()]) {
    assert.doesNotMatch(text, /Synthetic vendor prose|secret-looking/);
  }
});

test("a gate-incomplete review accepts any exit code the CLI defines and decides by its verified findings", () => {
  // The real exit code is not retained, so 0, 1 and 2 are all accepted; verified findings alone decide.
  for (const exit of [0, 1, 2]) {
    assert.equal(parse([verified("minor"), unverified(1), complete({}, 0, 1, 1)], exit).status, "passed", `exit ${exit}`);
    assert.equal(parse([verified("major"), unverified(1), complete({}, 1, 1, 1)], exit).status, "failed", `exit ${exit}`);
  }
  for (const exit of [3, 126, 137]) {
    const r = parse([verified("minor"), unverified(1), complete({}, 0, 1, 1)], exit);
    assert.equal(r.status, "incomplete", `exit ${exit}`);
    assert.match(r.diagnostic, new RegExp(`exited with code ${exit}, which is not one the CLI defines \\(0, 1 or 2\\)`));
  }
  assert.match(parse([unverified(1), complete({}, 0, 0, 1)], -1).diagnostic, /did not exit normally/);
});

// Each strict case from the operator's decision, with the cause it must name.
const strict: Array<[string, unknown[], number, RegExp]> = [
  ["a count above the events", [unverified(1), complete({}, 0, 0, 2)], 1, /reported 2 unverified findings but sent 1/],
  ["a count below the events", [unverified(1), unverified(2), complete({}, 0, 0, 1)], 1, /reported 1 unverified finding but sent 2/],
  ["events with no count", [unverified(1), complete({}, 0, 0, null)], 1, /sent 1 unverified findings but no count/],
  ["a count with no events", [complete({}, 0, 0, 3)], 1, /reported 3 unverified findings but sent 0/],
  ["a gate incomplete with nothing unverified", [complete({}, 0, 0, 0)], 1, /incomplete for a reason other than unverified findings/],
  ["a failed outcome", [unverified(1), complete({ outcome: "failed" }, 0, 0, 1)], 1, /reported that the review failed/],
  ["a non-completed outcome", [unverified(1), complete({ outcome: "completed_with_warnings" }, 0, 0, 1)], 1, /reported the outcome completed_with_warnings, not completed/],
  ["a missing outcome", [unverified(1), complete({ outcome: undefined }, 0, 0, 1)], 1, /did not report an outcome/],
  ["a skipped review", [unverified(1), complete({ status: "review_skipped" }, 0, 0, 1)], 1, /reported the review as skipped while its gate was incomplete/],
  ["unreviewed files", [unverified(1), complete({ unreviewedFileCount: 2, reviewedFiles: undefined }, 0, 0, 1)], 1, /left 2 changed files unreviewed/],
  ["a coverage gap", [unverified(1), complete({ reviewedFiles: ["src/a.ts"] }, 0, 0, 1)], 1, /coverage disagrees with the pinned comparison: 1 of 2/],
  ["no coverage at all", [unverified(1), complete({ reviewedFiles: undefined }, 0, 0, 1)], 1, /did not list the files it reviewed/],
  ["a gate-incomplete completion without the verified finding count", [verified("minor"), unverified(1), complete({ findings: undefined }, 0, 1, 1)], 1, /did not report its verified finding count/],
  ["the legacy unreviewed-file count without a file list", [verified("minor"), unverified(1), complete({ reviewedFiles: undefined, unreviewedFileCount: 0 }, 0, 1, 1)], 1, /did not list the files it reviewed, so its coverage cannot be checked against the pinned comparison/],
  ["a reused review", [unverified(1), complete({ reused: true }, 0, 0, 1)], 1, /reused an earlier review/],
  ["a different threshold", [unverified(1), complete({ gate: { threshold: "minor", status: "incomplete", blockingFindings: 0 } }, 0, 0, 1)], 1, /gated at minor but the review was pinned to major/],
  ["a blocking count that disagrees with the verified findings", [verified("major"), unverified(1), complete({}, 0, 1, 1)], 1, /gate counted 0 blocking findings but its verified findings contain 1 at or above major/],
  ["a findings count that disagrees with the verified events", [verified("minor"), unverified(1), complete({}, 0, 3, 1)], 1, /reported 3 verified findings but sent 1/],
  ["an undefined exit code", [verified("minor"), unverified(1), complete({}, 0, 1, 1)], 3, /exited with code 3, which is not one the CLI defines/],
  ["an unverified finding under a passed gate", [unverified(1), complete({ gate: { threshold: "major", status: "passed", blockingFindings: 0 } }, 0, 0, 1)], 0, /unverified findings but its gate was not incomplete/],
  ["a duplicate completion", [unverified(1), complete({}, 0, 0, 1), complete({}, 0, 0, 1)], 1, /sent a second completion event after the first/],
  ["a verified finding after the completion", [unverified(1), complete({}, 0, 0, 1), verified("minor")], 1, /sent a finding after its completion event/],
  ["an unverified finding after the completion", [complete({}, 0, 0, 1), unverified(1)], 1, /sent an unverified finding after its completion event/],
  ["no completion", [unverified(1)], 1, /ended without a completion event \(exit code 1\)/],
  ["no completion and no exit code", [unverified(1)], -1, /without a completion event or an exit code/],
  ["a rate limit error event", [unverified(1), { type: "error", errorType: "rate_limit" }, complete({}, 0, 0, 1)], 1, /reported a rate limit\. Wait for the vendor wait/],
  ["a rate_limit event", [unverified(1), { type: "rate_limit" }, complete({}, 0, 0, 1)], 1, /reported a rate limit/],
  ["an auth event", [unverified(1), { type: "auth" }, complete({}, 0, 0, 1)], 1, /reported an authentication problem/],
  ["an auth error event", [unverified(1), { type: "error", errorType: "authentication" }, complete({}, 0, 0, 1)], 1, /reported an authentication problem/],
  ["a usage event", [unverified(1), { type: "usage" }, complete({}, 0, 0, 1)], 1, /reported a usage or credit limit/],
  ["a credit status event", [unverified(1), { type: "status", status: "credit_required" }, complete({}, 0, 0, 1)], 1, /reported a usage or credit limit/],
  ["an action_required event", [unverified(1), { type: "action_required" }, complete({}, 0, 0, 1)], 1, /reported that it needs operator action/],
  ["an internal error event", [unverified(1), { type: "error", errorType: "internal" }, complete({}, 0, 0, 1)], 1, /reported an error\. Check the retained output/],
  ["a non-recoverable connection error", [unverified(1), { type: "error", errorType: "connection", recoverable: false }, complete({}, 0, 0, 1)], 1, /connection error it did not mark recoverable/],
  ["a completion whose unverified count fails its schema", [unverified(1), complete({ unverifiedFindings: "three" }, 0, 0, 1)], 1, /Invalid CodeRabbit completion\/gate \(field unverifiedFindings\)/],
  ["a malformed unverified finding", [{ ...unverified(1), verificationUnavailable: false }, complete({}, 0, 0, 1)], 1, /Invalid CodeRabbit unverified finding/],
  ["an unverified finding with no comment", [{ ...unverified(1), comment: "" }, complete({}, 0, 0, 1)], 1, /Invalid CodeRabbit unverified finding/],
  ["an unverified finding with a bad line range", [{ ...unverified(1), startLine: 5, endLine: 2 }, complete({}, 0, 0, 1)], 1, /Invalid CodeRabbit line range/],
  ["an unverified finding missing its start line", [{ ...unverified(1), startLine: undefined }, complete({}, 0, 0, 1)], 1, /Invalid CodeRabbit unverified finding \(field startLine\)/],
  ["an unverified finding missing its end line", [{ ...unverified(1), endLine: undefined }, complete({}, 0, 0, 1)], 1, /Invalid CodeRabbit unverified finding \(field endLine\)/],
  ["an unverified finding whose only defect is a severity", [{ ...unverified(1), severity: "major" }, complete({}, 0, 0, 1)], 1, /carries a severity, which the CLI documents it does not/],
];
// Every diagnostic any strict case produces, collected so the redactor is checked against the parser's own wording.
const seenDiagnostics: string[] = [];
for (const [name, events, exit, cause] of strict) {
  test(`${name} stays incomplete with a cause-specific diagnostic`, () => {
    const r = parse(events, exit);
    seenDiagnostics.push(r.diagnostic);
    assert.equal(r.status, "incomplete", r.diagnostic);
    assert.match(r.diagnostic, cause);
    assert.doesNotMatch(r.diagnostic, /did not complete with full fresh coverage/);
    assert.doesNotMatch(r.diagnostic, /Synthetic vendor prose/);
  });
}

test("an oversized or over-numerous set of unverified findings is incomplete", () => {
  const big = { ...unverified(1), comment: "x".repeat(200_000) };
  assert.equal(parse([...Array.from({ length: 24 }, () => big), complete({}, 0, 0, 24)]).status, "incomplete");
  const many = Array.from({ length: CODERABBIT_RESULT_LIMITS.unverifiedFindings + 1 }, (_, i) => unverified(i + 1));
  const r = parse([...many, complete({}, 0, 0, many.length)]);
  assert.equal(r.status, "incomplete");
  assert.match(r.diagnostic, /capacity exceeded/);
  // Verified and unverified findings draw on one byte budget.
  const verifiedBig = { ...verified("minor"), comment: "y".repeat(200_000) };
  const mixed = parse([...Array.from({ length: 12 }, () => verifiedBig), ...Array.from({ length: 12 }, () => big), complete({}, 0, 12, 12)]);
  assert.equal(mixed.status, "incomplete");
});

test("an unsafe unverified path is retained but never displayed as a location", () => {
  const r = parse([{ ...unverified(1), fileName: "../escape" }, complete({}, 0, 0, 1)]);
  assert.equal(r.status, "passed");
  assert.equal(rows(r.body)[0]!.displayPath, null);
  assert.match(r.unverifiedTitles[0]!, /unsafe path omitted/);
});

test("unverified findings split across chunks parse identically", () => {
  const parser = new CodeRabbitResultParser("attempt", "major", paths);
  const bytes = Buffer.from([verified("minor"), unverified(1), complete({}, 0, 1, 1)].map((e) => JSON.stringify(e)).join("\n"));
  for (const byte of bytes) parser.push(Buffer.from([byte]));
  const r = parser.finish(1, false);
  assert.equal(r.status, "passed");
  assert.equal(r.unverified, 1);
});

test("a clean review reports nothing unverified and keeps the unqualified diagnostic", () => {
  const r = parse([{ ...complete({ gate: { threshold: "major", status: "passed", blockingFindings: 0 } }, 0, 0, null) }], 0);
  assert.equal(r.status, "passed");
  assert.equal(r.unverified, 0);
  assert.doesNotMatch(r.diagnostic, /Warning|unverified/);
});

test("a retryable connection failure keeps its recovery path alongside unverified findings", () => {
  const r = parse([unverified(1), { type: "error", errorType: "connection", recoverable: true, message: "Connection failed: WebSocket closed" }], 1);
  assert.equal(r.status, "incomplete");
  assert.equal(r.retryableConnection, true);
});

// The same specificity holds for reviews with nothing unverified.
test("a review with no unverified findings names its own disagreement too", () => {
  const passedGate = { threshold: "major", status: "passed", blockingFindings: 0 };
  const clean = { type: "complete", status: "review_completed", outcome: "completed", findings: 0, reviewedFiles: ["src/a.ts", "src/b.ts"], gate: passedGate };
  assert.match(parse([clean], 2).diagnostic, /exited with code 2, but its 0 blocking findings imply 0/);
  const blockedFinding = { ...clean, findings: 1, gate: { threshold: "major", status: "passed", blockingFindings: 1 } };
  assert.match(parse([verified("major"), blockedFinding], 2).diagnostic, /gate status passed disagrees with its 1 blocking findings/);
  assert.match(parse([{ ...clean, gate: { ...passedGate, threshold: "info" } }], 0).diagnostic, /gated at info but the review was pinned to major/);
});
test("the no-change checks each name their own cause", () => {
  const skipped = { type: "complete", status: "review_skipped", outcome: "completed", findings: 0, reviewedFiles: [], gate: { threshold: "major", status: "passed", blockingFindings: 0 } };
  assert.match(parse([skipped], 0, false, { required: [], allowed: [] }).diagnostic, /skipped the review as having no changes, but the pinned comparison has changes/);
  assert.match(parse([{ ...skipped, status: "review_completed" }], 0, true, { required: [], allowed: [] }).diagnostic, /completed a review, but the pinned comparison has no changes/);
  assert.equal(parse([skipped], 0, true, { required: [], allowed: [] }).status, "skipped");
});

test("event diagnostics are distinct, fixed wording that never repeats vendor text", () => {
  const events = [
    [{ type: "error", errorType: "rate_limit", message: "Synthetic vendor words" }],
    [{ type: "auth", message: "Synthetic vendor words" }],
    [{ type: "usage", message: "Synthetic vendor words" }],
    [{ type: "action_required", message: "Synthetic vendor words" }],
    [{ type: "error", errorType: "synthetic_unknown", message: "Synthetic vendor words" }],
  ];
  const seen = events.map((event) => parse([...event, complete({}, 0, 0, 0)], 1).diagnostic);
  assert.equal(new Set(seen).size, seen.length, "each cause has its own diagnostic");
  for (const text of seen) assert.doesNotMatch(text, /Synthetic|synthetic_unknown/);
});

test("the legacy unreviewed-file count still covers an ordinary review, only the gate-incomplete exception needs the list", () => {
  const legacy = { type: "complete", status: "review_completed", outcome: "completed", unreviewedFileCount: 0, findings: 0, gate: { threshold: "major", status: "passed", blockingFindings: 0 } };
  assert.equal(parse([legacy], 0).status, "passed");
});

test("the retained body never exceeds the byte budget it was accepted under, labels included", () => {
  const big = { ...unverified(1), comment: "x".repeat(200_000) };
  const accepted = parse([...Array.from({ length: 20 }, () => big), complete({}, 0, 0, 20)]);
  assert.equal(accepted.status, "passed", accepted.diagnostic);
  assert.ok(accepted.body.length <= CODERABBIT_RESULT_LIMITS.findingsBytes, `${accepted.body.length} bytes`);
  const over = parse([...Array.from({ length: 22 }, () => big), complete({}, 0, 0, 22)]);
  assert.equal(over.status, "incomplete");
  assert.match(over.diagnostic, /capacity exceeded/);
});

test("the first failure event is the cause: a later one never relabels it or makes it recoverable", () => {
  const first = parse([{ type: "error", errorType: "rate_limit" }, { type: "auth" }, complete({}, 0, 0, 0)], 1);
  assert.match(first.diagnostic, /reported a rate limit/);
  const stays = parse([{ type: "auth" }, { type: "error", errorType: "connection", recoverable: true, message: "Connection failed: WebSocket closed" }], 1);
  assert.match(stays.diagnostic, /reported an authentication problem/);
  assert.equal(stays.retryableConnection, undefined, "a later recoverable connection error cannot revive a non-recoverable failure");
  // A recoverable connection failure IS replaced by a later auth failure (existing behavior).
  const revoked = parse([{ type: "error", errorType: "connection", recoverable: true }, { type: "auth" }], 1);
  assert.match(revoked.diagnostic, /reported an authentication problem/);
  assert.equal(revoked.retryableConnection, undefined);
});

test("an invalid record names the schema field it failed on, never a value", () => {
  const r = parse([{ type: "complete", status: "review_completed", outcome: "completed", gate: { threshold: "major", status: "synthetic-secret-value", blockingFindings: 0 } }], 0);
  assert.match(r.diagnostic, /Invalid CodeRabbit completion\/gate \(field gate\.status\)/);
  assert.doesNotMatch(r.diagnostic, /synthetic-secret-value/);
});

test("the verified finding count is only required for a gate-incomplete completion", () => {
  const ordinary = { type: "complete", status: "review_completed", outcome: "completed", reviewedFiles: ["src/a.ts", "src/b.ts"], gate: { threshold: "major", status: "passed", blockingFindings: 0 } };
  assert.equal(parse([ordinary], 0).status, "passed", "a legacy completion without the count keeps working");
});

// The retention limits at their exact edges: accepted AT the limit, refused one past it.
test("exactly the configured number of unverified findings is accepted and one more is refused", () => {
  const atCap = Array.from({ length: CODERABBIT_RESULT_LIMITS.unverifiedFindings }, (_, i) => unverified(i + 1));
  const accepted = parse([...atCap, complete({}, 0, 0, atCap.length)]);
  assert.equal(accepted.status, "passed", accepted.diagnostic);
  assert.equal(accepted.unverified, CODERABBIT_RESULT_LIMITS.unverifiedFindings);
  assert.equal(rows(accepted.body).length, CODERABBIT_RESULT_LIMITS.unverifiedFindings);
  const over = [...atCap, unverified(atCap.length + 1)];
  const refused = parse([...over, complete({}, 0, 0, over.length)]);
  assert.equal(refused.status, "incomplete");
  assert.match(refused.diagnostic, /capacity exceeded/);
});

test("exactly the configured serialized byte budget is accepted and one more byte is refused", () => {
  const count = 20;
  const limit = CODERABBIT_RESULT_LIMITS.findingsBytes;
  const rowWith = (index: number, commentLength: number) => ({ ...unverified(index), comment: "x".repeat(commentLength) });
  const run = (lengths: number[]) => parse([...lengths.map((length, i) => rowWith(i + 1, length)), complete({}, 0, 0, lengths.length)]);
  // The accounted size of a retained row is its serialized bytes INCLUDING the label and the newline, which
  // is what lands in the body, so the body length is the measure. One-character comments give the base.
  const base = run(Array.from({ length: count }, () => 1));
  assert.equal(base.status, "passed", base.diagnostic);
  const baseBytes = base.body.length;
  // Distribute the rest of the budget over the rows so the body is EXACTLY the limit.
  const room = limit - baseBytes;
  const each = Math.floor(room / count);
  const extra = room - each * count;
  const lengths = Array.from({ length: count }, (_, i) => 1 + each + (i < extra ? 1 : 0));
  const atLimit = run(lengths);
  assert.equal(atLimit.status, "passed", atLimit.diagnostic);
  assert.equal(atLimit.body.length, limit, "the retained body is exactly the budget");
  const oneOver = run(lengths.map((length, i) => i === 0 ? length + 1 : length));
  assert.equal(oneOver.status, "incomplete");
  assert.match(oneOver.diagnostic, /capacity exceeded/);
  // Verified and unverified rows draw on the same budget: the same edge holds with a verified row in front.
  const verifiedRow = { ...verified("minor"), comment: "v".repeat(1_000) };
  const mixed = (lengths: number[]) => parse([verifiedRow, ...lengths.map((length, i) => rowWith(i + 1, length)), complete({}, 0, 1, lengths.length)]);
  const mixedBase = mixed(Array.from({ length: count }, () => 1));
  assert.equal(mixedBase.status, "passed", mixedBase.diagnostic);
  const mixedRoom = limit - mixedBase.body.length;
  const mixedEach = Math.floor(mixedRoom / count);
  const mixedExtra = mixedRoom - mixedEach * count;
  const mixedLengths = Array.from({ length: count }, (_, i) => 1 + mixedEach + (i < mixedExtra ? 1 : 0));
  const mixedAt = mixed(mixedLengths);
  assert.equal(mixedAt.status, "passed", mixedAt.diagnostic);
  assert.equal(mixedAt.body.length, limit, "verified and unverified rows together fill exactly the budget");
  const mixedOver = mixed(mixedLengths.map((length, i) => i === 0 ? length + 1 : length));
  assert.equal(mixedOver.status, "incomplete");
  assert.match(mixedOver.diagnostic, /capacity exceeded/);
});

test("no diagnostic the parser can word reaches a session with an unverified count, field or cause intact", async () => {
  const { redactUnverifiedForSession } = await import("../src/server/workflows/session-redaction.ts");
  assert.ok(seenDiagnostics.length >= 30, "the strict table produced its diagnostics before this runs");
  // Plus the ones with no table row: gate-incomplete-for-another-reason variants and the exit-code wording.
  const extra = [parse([verified("minor"), unverified(1), complete({}, 0, 1, 1)], 3).diagnostic,
    parse([unverified(1), complete({ reviewedFiles: undefined }, 0, 0, 1)], 1).diagnostic];
  for (const diagnostic of [...seenDiagnostics, ...extra]) {
    const record = { attempts: [{ error: "Error: " + diagnostic + ".", output: { review: { comparison: {}, counts: {}, diagnostic } } }] };
    const text = JSON.stringify(redactUnverifiedForSession(JSON.parse(JSON.stringify(record))));
    assert.doesNotMatch(text, /unverified/i, diagnostic);
  }
});
