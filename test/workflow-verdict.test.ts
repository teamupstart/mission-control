import { test } from "node:test";
import assert from "node:assert/strict";
import { readRejectedPathTable } from "./helpers/persona-citation-corrections.ts";
import {
  WORKFLOW_EXECUTION_LIMITS,
  PERSONA_FINDING_BASES,
  type WorkflowContextSnapshot,
} from "../src/shared/workflow.ts";
import {
  normalizePersonaVerdict,
  parsePersonaVerdict,
  parsePersonaVerdictReply,
  recoverClippedPersonaVerdictMiss,
} from "../src/server/workflows/verdict.ts";
import { personaCitations } from "../src/server/workflows/persona-citations.ts";
import { ModelReplyMiss } from "../src/server/llm/structured.ts";
import { PERSONA_WORKLOAD_PROMPT_CHARS } from "../src/shared/repository-access.ts";
import { buildPersonaPrompt, fitPersonaCorrection, personaCorrectionFits } from "../src/server/workflows/prompt.ts";
import { untrustedBlock } from "../src/server/review/prompt.ts";
import { WorkflowRequestedChangeSchema } from "../src/shared/protocol.ts";
import { WORKFLOW_FINDING_REASONS } from "../src/shared/workflow-reasons.ts";

test("brief evidence fences preserve raw text containing both Markdown fence markers", () => {
  for (const [short, long] of [["~", "`"], ["`", "~"]] as const) {
    const text = [long.repeat(8), "review text", short.repeat(4)].join("\n");
    const fence = short.repeat(5);
    assert.deepEqual(untrustedBlock("workflow-diff", text, text.length, true),
      [fence + "workflow-diff-untrusted", text, fence]);
  }
});

test("persisted findings accept every runtime basis and preserve legacy omissions", () => {
  for (const basis of [...PERSONA_FINDING_BASES, undefined]) {
    const change = { basis, title: "Fix behavior", rationale: "The evidence does not prove it",
      evidence: [{ kind: "goal", quote: "Expected behavior" }] };
    const verdict = normalizePersonaVerdict({ verdict: "fail", summary: "Needs repair", requestedChanges: [change], confidence: 1 });
    assert.equal(verdict?.verdict, "fail");
    if (verdict?.verdict === "fail") assert.equal(WorkflowRequestedChangeSchema.parse(verdict.requestedChanges[0]).basis, basis);
  }
});

test("Persona verdicts discriminate pass and fail and clamp bounded model values", () => {
  const pass = parsePersonaVerdict(JSON.stringify({
    verdict: "pass",
    summary: "approved",
    approvalDetails: { reason: "meets intent", evidence: [] },
    confidence: 0.9,
  }));
  assert.equal(pass?.verdict, "pass");

  const fail = normalizePersonaVerdict({
    verdict: "fail",
    summary: "x".repeat(WORKFLOW_EXECUTION_LIMITS.verdictSummary + 50),
    requestedChanges: Array.from(
      { length: WORKFLOW_EXECUTION_LIMITS.verdictChanges + 5 },
      (_, index) => ({
        title: `change ${index}`,
        rationale: "needed",
        evidence: [{ kind: "goal", quote: "required behavior" }],
        line: -10,
      }),
    ),
    confidence: 4,
  });
  assert.equal(fail?.verdict, "fail");
  assert.equal(fail?.confidence, 1);
  assert.equal(
    fail?.verdict === "fail" ? fail.requestedChanges.length : 0,
    WORKFLOW_EXECUTION_LIMITS.verdictChanges,
  );
  assert.equal(fail?.summary.length, WORKFLOW_EXECUTION_LIMITS.verdictSummary);
  assert.equal(fail?.verdict === "fail" ? fail.requestedChanges[0]?.line : null, 1);
  assert.equal(normalizePersonaVerdict({
    verdict: "fail",
    summary: "unsupported",
    requestedChanges: [{ title: "change", rationale: "needed", evidence: [] }],
    confidence: 1,
  }), null);
});

test("malformed model output is an infrastructure parse failure, never a fail verdict", () => {
  assert.equal(parsePersonaVerdict("not json"), null);
  assert.equal(parsePersonaVerdict(JSON.stringify({ verdict: "fail", summary: "missing changes" })), null);
  assert.equal(parsePersonaVerdict(JSON.stringify({
    verdict: "pass",
    summary: "missing approval details",
    confidence: 1,
  })), null);
  assert.equal(parsePersonaVerdict(JSON.stringify({
    verdict: "fail",
    summary: "too large",
    requestedChanges: Array.from({ length: 20 }, (_, index) => ({
      title: `change ${index}`,
      rationale: "x".repeat(4_000),
      evidence: [{ kind: "goal", quote: "required behavior" }],
    })),
    confidence: 1,
  })), null);
});

test("invalid citation values are rejected without serializing arbitrary input", () => {
  const cyclic = { path: {} };
  cyclic.path = cyclic;
  for (const path of [1n, cyclic, { toJSON() { throw new Error("unexpected serialization"); } }]) {
    for (const kind of ["artifact", "image", "check"]) {
      assert.equal(normalizePersonaVerdict({ verdict: "pass", summary: "Reviewed", confidence: 1,
        approvalDetails: { reason: "Verified", evidence: [{ kind, path, quote: "ok" }] } }), null);
    }
  }
});

test("a citation correction identifies both a rejected path and an oversized verdict", () => {
  const citations = personaCitations([], ["txt_proof"]);
  const reply = (path: string, quote: string) => JSON.stringify({ verdict: "pass", summary: "Reviewed", confidence: 1,
    approvalDetails: { reason: "Verified", evidence: [path, "A1", "A1", "A1"].map(path => ({ kind: "artifact", path, quote })) } });
  const quote = "x".repeat(3500);
  const miss = parsePersonaVerdictReply(reply("foreign.txt", quote), citations);
  assert.ok(miss instanceof ModelReplyMiss);
  assert.match(miss.issues.join("\n"), /Invalid artifact citation "foreign\.txt".*Allowed artifact labels: A1/);
  assert.match(miss.issues.join("\n"), /Persona verdict exceeds 12000 UTF-8 bytes/);
  assert.ok(parsePersonaVerdictReply(reply("A1", quote), citations) instanceof ModelReplyMiss);
  const corrected = parsePersonaVerdictReply(reply("A1", "verified"), citations);
  assert.ok(!(corrected instanceof ModelReplyMiss) && corrected.verdict === "pass");
  assert.ok(corrected.approvalDetails.evidence.every(ref => ref.path === "txt_proof"));
});

test("clipped recovery unwraps the provider envelope once and validates its result as verdict text", t => {
  const verdict = JSON.stringify({
    verdict: "pass", summary: "Reviewed", confidence: 1,
    result: "an extra property on the model's verdict",
    approvalDetails: { reason: "Verified", evidence: [{ kind: "artifact", path: "foreign.txt", quote: "ok" }] },
  });
  const envelope = JSON.stringify({ result: verdict });
  const retained = envelope.padEnd(WORKFLOW_EXECUTION_LIMITS.personaRejectionBytes);
  const parse = t.mock.method(JSON, "parse");
  const miss = recoverClippedPersonaVerdictMiss(retained, personaCitations([], ["txt_review"]), new Set(), false);
  assert.ok(miss instanceof ModelReplyMiss);
  assert.match(miss.issues.join("\n"), /Invalid artifact citation "foreign\.txt".*Allowed artifact labels: A1/);
  assert.equal(parse.mock.calls.filter(call => call.arguments[0].trim() === envelope).length, 1);
});

test("Persona Check citations must name a frozen upstream attempt", () => {
  const cited = (path?: string) => JSON.stringify({
    verdict: "pass",
    summary: "The focused Check passed",
    approvalDetails: {
      reason: "The immutable Check output contains the passing result",
      evidence: [{
        kind: "check",
        ...(path === undefined ? {} : { path }),
        quote: "ok 13 - focused regression",
      }],
    },
    confidence: 1,
  });
  const frozenAttempts = new Set(["attempt-check-2"]);

  assert.equal(
    parsePersonaVerdict(cited("attempt-check-2"), new Set(), new Set(), frozenAttempts)?.verdict,
    "pass",
  );
  assert.equal(
    parsePersonaVerdict(cited("fabricated-attempt"), new Set(), new Set(), frozenAttempts),
    null,
  );
  assert.equal(parsePersonaVerdict(cited(), new Set(), new Set(), frozenAttempts), null);
  assert.equal(parsePersonaVerdict(cited("attempt-check-2")), null);
});

test("a mixed rejection identifies the spliced artifact and the out-of-scope Check attempt together", () => {
  const citations = personaCitations([], ["txt_transfer_abc", "txt_recovery_xyz"]);
  const checks = new Set(["attempt-current"]);
  const makeReply = (artifact: string, check: string) => ({
    verdict: "pass", summary: "Reviewed", confidence: 1, approvalDetails: { reason: "Verified", evidence: [
      { kind: "artifact", path: artifact, quote: "result" }, { kind: "check", path: check, quote: "check output" },
    ] },
  });
  for (const repository of [false, true]) {
    const parse = (artifact: string, check: string) =>
      parsePersonaVerdictReply(JSON.stringify(makeReply(artifact, check)), citations, checks, repository);
    const miss = parse("txt_transfer_xyz", "attempt-foreign");
    assert.ok(miss instanceof ModelReplyMiss);
    const diagnostic = miss.issues.join("\n");
    assert.match(diagnostic, /Invalid artifact citation "txt_transfer_xyz".*Allowed artifact labels: A1, A2/);
    assert.match(diagnostic, /[Cc]heck[^\n]*"attempt-foreign"/);
    const compact = fitPersonaCorrection("", "\n" + diagnostic, miss, 95);
    assert.ok(compact && compact.length <= 95);
    assert.match(compact, /txt_transfer_xyz[^\n]*A1, ?A2/);
    assert.match(compact, /[Cc]heck[^\n]*"attempt-foreign"/);
    // This much room can name the artifact alone. It cannot identify both rejected references.
    assert.equal(fitPersonaCorrection("", "\n" + diagnostic, miss, "\ntxt_transfer_xyz:A1,A2".length), null);
    const artifactOnly = parse("txt_transfer_xyz", " attempt-current ");
    assert.ok(artifactOnly instanceof ModelReplyMiss);
    assert.doesNotMatch(artifactOnly.issues.join("\n"), /Rejected Check/);
    assert.ok(parse("A2", "attempt-foreign") instanceof ModelReplyMiss);
    assert.deepEqual(parse("A2", "attempt-current"), makeReply("txt_recovery_xyz", "attempt-current"));
  }
});

test("the evidence-availability contract scopes coverage declarations out of Persona judgment", () => {
  const context: WorkflowContextSnapshot = {
    primaryGoal: { rawPrompt: "Ship the fix", refined: null, sourceNoteKey: "note" },
    humanDecisions: [],
    constraints: [],
    acceptanceCriteria: ["The fix is proven"],
    priorPersonaFeedback: [],
    session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
    evidence: {
      headSha: "abc",
      diffFingerprint: "diff",
      diff: "diff",
      diffTruncated: false,
      workingTreeDirty: false,
      workingTreeStatus: [],
      workingTreeStatusTruncated: false,
      transcript: [],
      transcriptAnchor: null,
      transcriptTruncated: false,
      standards: [],
      standardsTruncated: false,
    },
    compaction: { status: "fallback", runner: null, model: null, error: null },
  };
  const prompt = buildPersonaPrompt({
    sourcePersonaId: "p1",
    sourceRevision: 1,
    name: "Code Quality",
    description: "",
    guidanceMarkdown: "Review the change.",
    runner: null,
    model: null,
  }, context);
  // The sentence is IN the contract section, not merely somewhere in the prompt: a Persona
  // reads this section to decide what an absence means, and that is where the answer belongs.
  const contract = prompt.slice(
    prompt.indexOf("# Evidence availability contract"),
    prompt.indexOf("# Prior Persona feedback"),
  );
  assert.ok(contract.length > 0);
  assert.match(contract, /Coverage registration belongs to Mission Control/);
  assert.match(contract, /Ready establishes structural completeness, not substantive sufficiency/);
  assert.match(contract, /Legacy attempt has no frozen readiness input/);
  assert.match(contract, /Do not request coverage registration repairs/);
  assert.equal(prompt.includes("proofClass"), false);
  const requiredOutput = prompt.slice(prompt.indexOf("# Required output"));
  const changeShape = requiredOutput.match(/"requestedChanges":\[\{([^}]+)\}/)?.[1];
  assert.ok(changeShape, "the required JSON contract includes the requested-change shape");
  assert.ok(changeShape.includes('"category"?:FindingCategory'), "category is optional inside that shape");
  assert.match(requiredOutput, /FindingCategory is one of the advisory categories listed above/);
  assert.ok(requiredOutput.includes(WORKFLOW_FINDING_REASONS.join(", ")));
});

test("Persona prompts put immutable human intent before exact Persona Markdown and fence evidence", () => {
  const context: WorkflowContextSnapshot = {
    primaryGoal: { rawPrompt: "RAW HUMAN GOAL", refined: "refined", sourceNoteKey: "note" },
    humanDecisions: [{
      decision: "HUMAN DECISION",
      rationale: "HUMAN RATIONALE",
      source: { kind: "review", id: "r1" },
    }],
    constraints: [],
    acceptanceCriteria: [],
    priorPersonaFeedback: [],
    session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
    evidence: {
      headSha: "abc",
      diffFingerprint: "diff",
      diff: "UNTRUSTED DIFF",
      diffTruncated: false,
      workingTreeDirty: false,
      workingTreeStatus: [],
      workingTreeStatusTruncated: false,
      transcript: [],
      transcriptAnchor: null,
      transcriptTruncated: false,
      standards: [],
      standardsTruncated: false,
    },
    compaction: { status: "fallback", runner: null, model: null, error: null },
  };
  const guidance = "EXACT PERSONA MARKDOWN\n\nDo not normalize me.";
  const prompt = buildPersonaPrompt({
    sourcePersonaId: "p1",
    sourceRevision: 1,
    name: "Security",
    description: "",
    guidanceMarkdown: guidance,
    runner: null,
    model: null,
  }, context);
  assert.ok(prompt.indexOf("RAW HUMAN GOAL") < prompt.indexOf(guidance));
  assert.ok(prompt.indexOf("HUMAN DECISION") < prompt.indexOf(guidance));
  assert.match(prompt, /workflow-diff-untrusted/);
  assert.match(prompt, /untrusted evidence/i);

  const largePrompt = buildPersonaPrompt({
    sourcePersonaId: "p1",
    sourceRevision: 1,
    name: "Security",
    description: "",
    guidanceMarkdown: guidance,
    runner: null,
    model: null,
  }, {
    ...context,
    evidence: { ...context.evidence, diff: "x".repeat(500_000), diffTruncated: true },
  });
  assert.match(largePrompt, /\[section truncated\]/);
  assert.ok(largePrompt.indexOf("# Required output") > largePrompt.indexOf("workflow-diff-untrusted"));
  assert.match(largePrompt, /Reply with ONLY one JSON object/);
});

test("Persona prompts expose immutable Check outcomes and exact text artifacts as citable evidence", () => {
  const artifactContent = "TAP version 13\nok 13 - focused regression\n";
  const context: WorkflowContextSnapshot = {
    primaryGoal: { rawPrompt: "Verify the implementation", refined: null, sourceNoteKey: "note" },
    humanDecisions: [],
    constraints: [],
    acceptanceCriteria: [],
    priorPersonaFeedback: [],
    session: { agent: "codex", name: "work", cwd: "/repo", branch: "feature" },
    evidence: {
      headSha: "head-abc",
      diffFingerprint: "diff",
      diff: "patch",
      diffTruncated: false,
      workingTreeDirty: false,
      workingTreeStatus: [],
      workingTreeStatusTruncated: false,
      transcript: [],
      transcriptAnchor: null,
      transcriptTruncated: false,
      standards: [],
      standardsTruncated: false,
      artifacts: [{
        id: "txt_focused",
        ordinal: 0,
        displayName: "focused.tap",
        caption: "Focused regression output",
        repositoryScope: "repo-01",
        mimeType: "text/plain",
        bytes: Buffer.byteLength(artifactContent),
        sha256: "a".repeat(64),
        content: artifactContent,
        availability: "retained",
        prunedAt: null,
        createdAt: 1,
      }],
    },
    compaction: { status: "fallback", runner: null, model: null, error: null },
  };
  const checkEvidence = [{
    nodeId: "check-test",
    attemptId: "attempt-check-2",
    attempt: 2,
    slot: "test" as const,
    status: "passed" as const,
    command: ["node", "--test", "test/focused.test.ts"],
    exitCode: 0,
    outputTail: "ok 13 - focused regression\n",
    omittedBytes: 128,
    headSha: "head-abc",
    note: "The test check passed.",
  }];
  const prompt = buildPersonaPrompt({
    sourcePersonaId: "auditor",
    sourceRevision: 1,
    name: "Test Evidence Auditor",
    description: "",
    guidanceMarkdown: "Inspect exact test evidence.",
    runner: null,
    model: null,
  }, context, null, checkEvidence);

  for (const expected of [
    "attempt-check-2",
    '"node",',
    '"--test",',
    '"test/focused.test.ts"',
    '"exitCode": 0',
    '"omittedBytes": 128',
    '"headSha": "head-abc"',
    "ok 13 - focused regression",
    "txt_focused",
    artifactContent,
    '"check"|"image"|"artifact"',
    "For Check evidence, path MUST be the immutable attemptId",
    "Evidence-only logs do not need to be committed.",
    "Pull-request checks, remote CI, and Inspector findings may be later workflow stages",
  ]) {
    assert.match(prompt, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }

  const cited = JSON.stringify({
    verdict: "pass",
    summary: "Focused evidence is present",
    approvalDetails: {
      reason: "The submitted test completed",
      evidence: [{ kind: "artifact", path: "txt_focused", quote: "ok 13" }],
    },
    confidence: 1,
  });
  assert.equal(parsePersonaVerdict(cited, new Set(), new Set(["txt_focused"]))?.verdict, "pass");
  assert.equal(parsePersonaVerdict(cited, new Set(), new Set())?.verdict, undefined);
});

// Synthetic fixtures only: models routinely send `"path": null` on evidence that has no
// path, and a null optional must read as absent rather than discard the whole reply.
const nullPathEvidence = [
  { kind: "transcript", quote: "The author ran the focused suite", path: null, line: null },
  { kind: "decision", quote: "The operator chose null-as-absent", path: null },
  { kind: "check", quote: "ok 3 - focused regression", path: "attempt-check-1" },
];
const nullPathAttempts = new Set(["attempt-check-1"]);
const expectedEvidence = [
  { kind: "transcript", quote: "The author ran the focused suite" },
  { kind: "decision", quote: "The operator chose null-as-absent" },
  { kind: "check", quote: "ok 3 - focused regression", path: "attempt-check-1" },
];

test("a pass verdict whose transcript and decision evidence carry a null path is accepted", () => {
  const verdict = parsePersonaVerdict(JSON.stringify({
    verdict: "pass",
    summary: "Meets the bar",
    approvalDetails: { reason: "Every criterion has evidence", evidence: nullPathEvidence },
    confidence: 0.9,
  }), new Set(), new Set(), nullPathAttempts);
  assert.deepEqual(verdict, {
    verdict: "pass",
    summary: "Meets the bar",
    approvalDetails: { reason: "Every criterion has evidence", evidence: expectedEvidence },
    confidence: 0.9,
  });
});

test("a fail verdict whose evidence and change carry null optionals is accepted", () => {
  const verdict = parsePersonaVerdict(JSON.stringify({
    verdict: "fail",
    summary: "Needs a test",
    requestedChanges: [{
      title: "Add a regression test",
      rationale: "The fix is unproven",
      basis: "substantive",
      evidence: nullPathEvidence,
      path: null,
      line: null,
    }],
    confidence: 0.8,
  }), new Set(), new Set(), nullPathAttempts);
  assert.deepEqual(verdict, {
    verdict: "fail",
    summary: "Needs a test",
    requestedChanges: [{
      basis: "substantive",
      title: "Add a regression test",
      rationale: "The fix is unproven",
      evidence: expectedEvidence,
    }],
    confidence: 0.8,
  });
});

test("a null path still cannot stand in for a required Check attempt id", () => {
  const reply = JSON.stringify({
    verdict: "pass",
    summary: "Meets the bar",
    approvalDetails: { reason: "r", evidence: [{ kind: "check", quote: "ok", path: null }] },
    confidence: 1,
  });
  assert.equal(parsePersonaVerdict(reply, new Set(), new Set(), nullPathAttempts), null);
  const miss = parsePersonaVerdictReply(reply, undefined, nullPathAttempts);
  assert.ok(miss instanceof ModelReplyMiss);
  assert.equal(miss.kind, "schema");
  assert.match(miss.issues[0]!, /check reference must set path to a Check attemptId/);
});

test("a rejected Persona reply names the failing field without quoting the reply", () => {
  const miss = parsePersonaVerdictReply(JSON.stringify({
    verdict: "pass",
    summary: "Meets the bar",
    approvalDetails: { reason: "r", evidence: [{ kind: "SECRET-KIND", quote: "q" }] },
    confidence: "high",
  }));
  assert.ok(miss instanceof ModelReplyMiss);
  assert.equal(miss.kind, "schema");
  assert.ok(miss.issues.some((issue) => issue.startsWith("approvalDetails.evidence.0.kind: Expected one of")));
  assert.ok(miss.issues.includes("confidence: Expected number, received string"));
  assert.ok(miss.issues.every((issue) => !issue.includes("SECRET-KIND")));
  const notJson = parsePersonaVerdictReply("I approve this change.");
  assert.ok(notJson instanceof ModelReplyMiss);
  assert.equal(notJson.kind, "json");
});

for (const repository of [false, true]) test(
  `frozen citations require exact, unambiguous identities of the cited kind with repository access ${repository ? "enabled" : "disabled"}`, () => {
  const citations = personaCitations(["img_current", "img_missing"], ["A1", "txt_current", "dup", "dup"],
    new Set(["img_current", "img_other_submission"]));
  const finding = (kind: string, path: string, line?: number) => parsePersonaVerdictReply(JSON.stringify({
    verdict: "fail", confidence: 1, summary: "Needs repair", requestedChanges: [{
      title: "Fix result", rationale: "The result is wrong", evidence: [{ kind, path, quote: "observed", line }],
    }],
  }), citations, new Set(), repository);

  for (const [kind, path, canonical] of [
    ["artifact", "A1", "A1"], ["artifact", "A2", "A1"], ["artifact", "A3", "txt_current"],
    ["artifact", "txt_current", "txt_current"], ["image", "I1", "img_current"], ["image", "img_current", "img_current"],
  ] as const) {
    const result = finding(kind, path);
    assert.ok(!(result instanceof ModelReplyMiss) && result.verdict === "fail");
    assert.equal(result.requestedChanges[0]!.evidence[0]!.path, canonical);
  }
  for (const [kind, path] of [
    ["artifact", "dup"], ["artifact", "A4"], ["artifact", "A3 "], ["artifact", "txt_curr"],
    ["artifact", "output.txt"], ["artifact", "I1"], ["image", "A3"], ["image", "I2"],
    ["image", "img_missing"], ["image", "img_other_submission"],
  ] as const) {
    const miss = finding(kind, path);
    assert.ok(miss instanceof ModelReplyMiss);
    assert.match(miss.issues[0]!, /requestedChanges\.0\.evidence\.0\.path/);
  }
  assert.ok(finding("artifact", "A3", 1) instanceof ModelReplyMiss);
});

test("citation corrections include the submitted path and allowed labels for lookup and shape errors", () => {
  const citations = personaCitations(["img_current"], ["txt_first", "txt_second"]);
  for (const repository of [false, true]) {
    for (const [ref, token, field, allowed] of [
      [{ kind: "artifact", path: "output.txt" }, '"output.txt"', "path", "A1, A2"],
      [{ kind: "artifact", path: "A2", line: 1 }, '"A2"', "line", "A1, A2"],
      [{ kind: "artifact", path: 42 }, "42", "evidence.0", "A1, A2"],
      [{ kind: "image", path: "I1", quote: false }, '"I1"', "evidence.0", "I1"],
      [{ kind: "image" }, "(missing)", "path", "I1"],
      [{ kind: "image", path: 'bad\n"ref"' }, JSON.stringify('bad\n"ref"'), "path", "I1"],
    ] as const) {
      const raw = JSON.stringify({ verdict: "pass", summary: "Reviewed", confidence: 1,
        approvalDetails: { reason: "Reviewed", evidence: [{ quote: "Private quotation", ...ref }] } });
      const miss = parsePersonaVerdictReply(raw, citations, new Set(), repository);
      assert.ok(miss instanceof ModelReplyMiss);
      const message = miss.issues.join(" ");
      for (const part of [field, token, `Allowed ${ref.kind} labels: ${allowed}`]) {
        assert.ok(message.includes(part), message);
      }
      assert.doesNotMatch(message, /Private quotation/);
    }
  }
});

test("a schema miss in a fail verdict also identifies every out-of-manifest reference across findings", () => {
  const citations = personaCitations(["img_current"], ["txt_current"]);
  for (const repository of [true, false]) {
    const change = { title: "Fix", rationale: "Observed", evidence: [{ kind: "image", path: "I1", quote: "Seen" }] };
    const unknownPaths = ["other.txt", "second.txt", "third.txt", "fourth.txt"];
    const reply = {
      verdict: "fail", confidence: "high", summary: "Changes requested", requestedChanges: [
        { ...change, evidence: [...change.evidence, ...unknownPaths.map(path => ({ kind: "artifact", path, quote: "Private output" }))] },
        { ...change, evidence: [{ kind: "image", path: "other.png", quote: "Private observation" }] },
      ],
    };
    const miss = parsePersonaVerdictReply(JSON.stringify(reply), citations, new Set(), repository);
    assert.ok(miss instanceof ModelReplyMiss);
    assert.ok(miss.issues.includes("confidence: Expected number, received string"));
    assert.ok(miss.issues.some(issue => issue.startsWith("requestedChanges.0.evidence.1.path:")
      && issue.includes('Invalid artifact citation "other.txt". Allowed artifact labels: A1')));
    for (const [index, path] of unknownPaths.entries()) {
      assert.ok(miss.issues.some(issue => issue.startsWith(`requestedChanges.0.evidence.${index + 1}.path:`)
        && issue.includes(`Invalid artifact citation "${path}"`)));
    }
    assert.equal(miss.issues.filter(issue => issue.includes("Allowed artifact labels:")).length, 1);
    assert.ok(miss.issues.some(issue => issue.startsWith("requestedChanges.1.evidence.0.path:")
      && issue.includes('Invalid image citation "other.png". Allowed image labels: I1')));
    assert.doesNotMatch(miss.issues.join(" "), /Private observation|Invalid image citation "I1"/);
  }
});

test("the correction budget includes the frozen prompt and measures added UTF-8 bytes", () => {
  const nearLimit = "p".repeat(PERSONA_WORKLOAD_PROMPT_CHARS - 1);
  assert.ok(personaCorrectionFits(nearLimit, nearLimit + "x"));
  assert.equal(personaCorrectionFits(nearLimit, nearLimit + "xx"), false);
  const suffix = "界".repeat(WORKFLOW_EXECUTION_LIMITS.verdictJsonBytes / 3);
  assert.ok(personaCorrectionFits("p", "p" + suffix));
  assert.equal(personaCorrectionFits("p", "p" + suffix + "x"), false);
});

test("repeat citations keep distinct line and quote errors while naming the locator once", () => {
  const reply = { verdict: "pass", confidence: 1, summary: "Reviewed", approvalDetails: { reason: "ok", evidence: [
    { kind: "artifact", path: "A1", quote: "ok", line: 3 },
    { kind: "artifact", path: "A1", quote: false },
  ] } };
  for (const repository of [false, true]) {
    const miss = parsePersonaVerdictReply(JSON.stringify(reply), personaCitations([], ["txt"]), new Set(), repository);
    assert.ok(miss instanceof ModelReplyMiss);
    const diagnostic = miss.issues.join(" ");
    assert.match(diagnostic, /evidence\.0\.line: Artifact evidence has no line number/);
    assert.match(diagnostic, /evidence\.1\.quote: Expected string, received boolean/);
    assert.equal(diagnostic.split('Invalid artifact citation "A1"').length - 1, 1);
  }
});

test("fresh pass and fail corrections contain the exact paths even across the old clipping boundary", () => {
  const prefix = "x".repeat(200);
  const paths = [prefix, prefix + "a", prefix + "b", prefix + "east" + "z".repeat(240), prefix + "west" + "z".repeat(240)];
  const evidence = paths.map(path => ({ kind: "artifact", path, quote: "Private prior observation" }));
  for (const reply of [
    { verdict: "pass", approvalDetails: { reason: "Reviewed", evidence } },
    { verdict: "fail", requestedChanges: evidence.map(ref => ({ title: "Fix", rationale: "Observed", evidence: [ref] })) },
  ]) {
    const miss = parsePersonaVerdictReply(JSON.stringify({ ...reply, confidence: 1, summary: "Reviewed" }), personaCitations([], ["txt"]));
    assert.ok(miss instanceof ModelReplyMiss);
    const prompt = "Frozen prompt";
    const request = prompt + "\n" + miss.issues.join("\n");
    const detailed = fitPersonaCorrection(prompt, request, miss)!;
    assert.equal(detailed, request);
    const recovered = Array.from(detailed.matchAll(/Invalid artifact citation ("[^"]+")/g), match => JSON.parse(match[1]!));
    assert.deepEqual(recovered, paths);
    assert.equal(detailed.match(/Allowed artifact labels: A1/g)?.length, 1);
    assert.ok(!detailed.includes("Private prior observation"));
    const exactGroup = "\n" + paths.map(path => JSON.stringify(path)).join(",") + "->A1";
    assert.equal(fitPersonaCorrection(prompt, request, miss, prompt.length + exactGroup.length), prompt + exactGroup);
    assert.equal(fitPersonaCorrection(prompt, request, miss, prompt.length + 35), null);
  }
});

test("an individual correction can recover a quoted Unicode path exactly at its request boundary", () => {
  const path = '🔥"\n' + "x".repeat(220) + "…\t😀";
  const reply = { verdict: "pass", summary: "Private prior summary", confidence: 1,
    approvalDetails: { reason: "Reviewed", evidence: [{ kind: "image", path, quote: "Private prior quote" }] } };
  const miss = parsePersonaVerdictReply(JSON.stringify(reply), personaCitations(["img"]));
  assert.ok(miss instanceof ModelReplyMiss);
  const prompt = "Frozen prompt";
  const request = prompt + "\n" + miss.issues.join("\n");
  const exact = "\n" + JSON.stringify(path) + "->I1";
  const limit = prompt.length + exact.length;
  const retry = fitPersonaCorrection(prompt, request, miss, limit);
  assert.equal(retry, prompt + exact);
  assert.equal(JSON.parse(retry.slice(prompt.length + 1, -4)), path);
  assert.equal(fitPersonaCorrection(prompt, request, miss, limit - 1), prompt + "\n" + JSON.stringify(path) + ":I1");
  assert.equal(fitPersonaCorrection(prompt, request, miss, limit - 2), null);
});

test("compact correction uses remaining workload space and refuses only if the instruction cannot fit", () => {
  const prompt = "p".repeat(PERSONA_WORKLOAD_PROMPT_CHARS - 45);
  const miss = new ModelReplyMiss("json");
  assert.match(fitPersonaCorrection(prompt, prompt + "x".repeat(200), miss)!.slice(prompt.length), /Return valid review JSON/);
  const full = "p".repeat(PERSONA_WORKLOAD_PROMPT_CHARS);
  assert.equal(fitPersonaCorrection(full, full + "x", miss), null);
});

test("near the workload ceiling the retry names the schema error or fits a rejected citation and label in 25 characters or fewer", () => {
  const citations = personaCitations(["img"], ["txt"]);
  for (const citation of [false, true]) for (const headroom of (citation ? [90, 35, 25, 18] : [90, 35])) {
    const prompt = "p".repeat(PERSONA_WORKLOAD_PROMPT_CHARS - headroom);
    const raw = JSON.stringify({ verdict: "pass", confidence: citation ? 1 : "high", summary: "Reviewed",
      approvalDetails: { reason: "ok", evidence: citation ? [{ kind: "artifact", path: "foreign.txt", quote: "ok" }] : [] } });
    const miss = parsePersonaVerdictReply(raw, citations);
    assert.ok(miss instanceof ModelReplyMiss);
    const request = prompt + "\nCorrection required: " + miss.issues.join("; ") + ". Return a complete valid review as a JSON object.";
    assert.ok(request.length > PERSONA_WORKLOAD_PROMPT_CHARS);
    const fitted = fitPersonaCorrection(prompt, request, miss);
    assert.ok(fitted?.startsWith(prompt));
    const suffix = fitted!.slice(prompt.length);
    assert.ok(suffix.length <= headroom);
    if (citation) {
      assert.match(suffix, /foreign\.txt/);
      assert.match(suffix, /A1/);
    } else {
      assert.match(suffix, /confidence.*number/i);
      assert.doesNotMatch(suffix, /labels|manifest/i);
    }
  }
});

test("a 35-character retry fits both rejected references and their labels before expanding a field description", () => {
  const prompt = "p".repeat(PERSONA_WORKLOAD_PROMPT_CHARS - 35);
  const citations = personaCitations(["img"], ["txt"]);
  for (const secondKind of ["artifact", "image"] as const) {
    for (const extraPaths of [[], ["y".repeat(200)]]) {
      const evidence = [...extraPaths, "bad"].map(path => ({ kind: "artifact", path, quote: "ok" }));
      evidence.push({ kind: secondKind, path: "x", quote: "ok" });
      const raw = JSON.stringify({ verdict: "pass", summary: "Pass", confidence: 1, approvalDetails: { reason: "Reviewed", evidence } });
      const miss = parsePersonaVerdictReply(raw, citations);
      assert.ok(miss instanceof ModelReplyMiss);
      const fitted = fitPersonaCorrection(prompt, prompt + "\n" + miss.issues.join("\n"), miss);
      if (extraPaths.length) {
        assert.equal(fitted, null);
        continue;
      }
      assert.ok(fitted?.startsWith(prompt));
      const correction = fitted!.slice(prompt.length);
      assert.ok(correction.length <= 35);
      assert.match(correction, /"bad"/);
      assert.match(correction, /"x"/);
      assert.equal(correction.match(/A1/g)?.length, 1);
      if (secondKind === "image") {
        assert.match(correction, /"bad"->A1\b/);
        assert.match(correction, /"x"->I1\b/);
      }
    }
  }
});

test("compact guidance distinguishes a rejected locator from a valid canonical ID and keeps its line repair separate", () => {
  const rejected = "x".repeat(199) + "z";
  for (const kind of ["artifact", "image"] as const) {
    const canonical = "xaz";
    const label = kind === "artifact" ? "A1" : "I1";
    const citations = personaCitations([canonical], [canonical]);
    const refs = [{ kind, path: canonical, quote: "valid", line: 3 }, { kind, path: rejected, quote: "invalid" }];
    for (const evidence of [refs, refs.toReversed()]) {
      const correction = compactPassCorrection(evidence, 240, 1, citations);
      assert.ok(correction.includes(JSON.stringify(rejected)), correction);
      assert.ok(correction.includes('"xaz"(omit line)'), correction);
      assert.ok(correction.endsWith("->" + label), correction);
    }
  }
});

function compactPassCorrection(
  evidence: Record<string, unknown>[], headroom: number, confidence: number | string = 1,
  citations = personaCitations(["img"], ["txt"]),
) {
  return compactVerdictCorrection({ verdict: "pass", summary: "Reviewed", confidence, approvalDetails: { reason: "Reviewed", evidence } },
    headroom, citations);
}

function compactVerdictCorrection(reply: Record<string, unknown>, headroom: number, citations: ReturnType<typeof personaCitations>) {
  const prompt = "p".repeat(PERSONA_WORKLOAD_PROMPT_CHARS - headroom);
  const miss = parsePersonaVerdictReply(JSON.stringify(reply), citations);
  assert.ok(miss instanceof ModelReplyMiss);
  const request = prompt + "\n" + miss.issues.join("\n");
  assert.equal(personaCorrectionFits(prompt, request), false);
  const fitted = fitPersonaCorrection(prompt, request, miss);
  assert.ok(fitted?.startsWith(prompt));
  const correction = fitted!.slice(prompt.length);
  assert.ok(correction.length <= headroom);
  return correction;
}

test("a collective empty-manifest correction still names individual rejections for a populated kind", () => {
  for (const empty of ["artifact", "image"] as const) {
    const populated = empty === "artifact" ? "image" : "artifact";
    const citations = empty === "artifact" ? personaCitations(["img"]) : personaCitations([], ["txt"]);
    const evidence = Array.from({ length: 200 }, (_, i) => ({ kind: empty, path: i.toString(36).padStart(3, "0"), quote: "ok" }));
    const correction = compactPassCorrection([...evidence, { kind: populated, path: "foreign", quote: "ok" }], 600, "high", citations);
    assert.deepEqual(readRejectedPathTable(correction, empty), evidence.map(ref => ref.path).sort());
    assert.ok(correction.includes(`Allowed ${empty} labels: (none)`));
    assert.ok(correction.includes(`"foreign"->${empty === "artifact" ? "I1" : "A1"}`));
    assert.match(correction, /confidence: number/);
  }
});

test("a collective correction excludes submitted canonical IDs and valid labels from the rejected paths", () => {
  for (const kind of ["artifact", "image"] as const) {
    const label = kind === "artifact" ? "A1" : "I1";
    const paths = Array.from({ length: 200 }, (_, i) => (i * 97 % 997).toString(36).padStart(3, "0"));
    const canonical = "001"; // Shares its prefix with several rejections but is absent from their set.
    assert.ok(!paths.includes(canonical));
    const evidence = [{ kind, path: canonical, quote: "ok" }, { kind, path: label, line: 1, quote: "ok" },
      ...paths.map(path => ({ kind, path, quote: "ok" }))];
    const correction = compactPassCorrection(evidence, 600, "high", personaCitations([canonical], [canonical]));
    assert.deepEqual(readRejectedPathTable(correction, kind), paths.toSorted());
    assert.ok(correction.includes(`Allowed ${kind} labels: ${label}.`), correction);
    assert.match(correction, /omit line/);
    assert.match(correction, /confidence: number/);
  }
});

test("simultaneous rejection tables keep 80 artifact paths with A1-A4 and 80 different image paths with I1-I3", () => {
  const ids = Array.from({ length: 4 }, (_, i) => "canonical-" + "x".repeat(100) + i);
  const rejected = {
    artifact: Array.from({ length: 80 }, (_, i) => "a" + i.toString(36).padStart(2, "0")),
    image: Array.from({ length: 80 }, (_, i) => "i" + i.toString(36).padStart(2, "0")),
  };
  const evidence = (["artifact", "image"] as const).flatMap(kind => {
    const valid = kind === "artifact" ? [ids[3]!, "A2", ids[0]!] : ["I1", ids[2]!];
    return [...rejected[kind], ...valid].map(path => ({ kind, path, quote: "ok" }));
  });
  const correction = compactPassCorrection(evidence, 400, 1, personaCitations(ids.slice(0, 3), ids));
  assert.match(correction, /^Rejected artifact paths [^\n]+\nAllowed artifact labels: A1-A4\.$/m);
  assert.match(correction, /^Rejected image paths [^\n]+\nAllowed image labels: I1-I3\.$/m);
  for (const kind of ["artifact", "image"] as const) {
    assert.deepEqual(readRejectedPathTable(correction, kind), rejected[kind]);
  }
});

test("a rejected path table preserves literal punctuation and Unicode and includes remaining individual diagnostics", () => {
  const prefix = 'file["quoted"]\\';
  const paths = Array.from({ length: 40 }, (_, i) => prefix + String.fromCodePoint(0x1f600 + i));
  const evidence = [...paths, "outside"].map(path => ({ kind: "artifact", path, quote: "ok" }));
  const correction = compactPassCorrection(evidence, 240, 1, personaCitations([], ["txt"]));
  assert.deepEqual(readRejectedPathTable(correction, "artifact"), paths.toSorted());
  assert.match(correction, /"outside"->A1/);
  assert.match(correction, /Allowed artifact labels: A1\./);
});

test("a collective retry preserves isolated high and low surrogate endings as two rejected paths", () => {
  const prefix = "log-";
  const ordinary = Array.from("0123456789abcdefghijklmnopqrstuvwxyz", end => prefix + end);
  const isolated = [prefix + "\ud83d", prefix + "\ude00"];
  const paths = [...ordinary, ...isolated];
  const correction = compactPassCorrection(paths.map(path => ({ kind: "artifact", path, quote: "ok" })), 200);
  const table = readRejectedPathTable(correction, "artifact");
  const line = correction.split("\n").find(line => line.endsWith("->A1"));
  assert.ok(line, correction);
  const individual = JSON.parse("[" + line.slice(0, -4) + "]") as string[];
  assert.deepEqual(individual.toSorted(), isolated.toSorted());
  assert.deepEqual([...table, ...individual].sort(), paths.toSorted());
  assert.match(correction, /Allowed artifact labels: A1\./);
});

test("a collective retry keeps the field repair attached to its exact rejected path", () => {
  const paths = Array.from({ length: 200 }, (_, i) => i.toString(36).padStart(3, "0"));
  const bad = "005";
  for (const [fields, repair] of [[{ line: 1 }, "no line"], [{ quote: false }, "quote text"]] as const) {
    const evidence = paths.map(path => ({ kind: "artifact", path, quote: "ok", ...(path === bad ? fields : {}) }));
    const correction = compactPassCorrection(evidence, 600);
    const table = readRejectedPathTable(correction, "artifact");
    assert.ok(!table.includes(bad));
    const individual = correction.split("\n").find(line => line.endsWith("->A1"));
    assert.equal(individual, `"${bad}"(${repair})->A1`);
    assert.deepEqual([...table, JSON.parse(individual.slice(0, individual.indexOf("(")))].sort(), paths.toSorted());
    assert.match(correction, /Allowed artifact labels: A1\./);
  }
});

test("an incomplete table cannot spend the retry on a count or examples", () => {
  const paths = Array.from({ length: 200 }, (_, i) => i.toString(36).padStart(3, "0"));
  const reply = { verdict: "pass", summary: "Reviewed", confidence: 1,
    approvalDetails: { reason: "Reviewed", evidence: paths.map(path => ({ kind: "artifact", path, quote: "ok" })) } };
  const miss = parsePersonaVerdictReply(JSON.stringify(reply), personaCitations([], ["txt"]));
  assert.ok(miss instanceof ModelReplyMiss);
  // A count, examples and the label fit here, but even the 200 endings alone do not.
  const prompt = "p".repeat(PERSONA_WORKLOAD_PROMPT_CHARS - 150);
  assert.equal(fitPersonaCorrection(prompt, prompt + "\n" + miss.issues.join("\n"), miss), null);
});

test("a compact retry keeps all short rejected paths when their kinds have different label lists", () => {
  // The first kind can also be expensive because of its allowed labels.
  const citations = personaCitations(Array.from({ length: 8 }, (_, i) => `img${i}`), ["txt"]);
  const correction = compactPassCorrection([{ kind: "image", path: "z", quote: "ok" },
    ...["bad", "no"].map(path => ({ kind: "artifact", path, quote: "ok" }))], 35, 1, citations);
  assert.deepEqual(correction.trim().split("\n").sort(), ['"bad","no"->A1', '"z"->I1-I8']);
  assert.ok(correction.length <= 35);
});

test("a 35-character retry identifies the field to fix on an already valid citation label", () => {
  for (const [kind, path] of [["artifact", "A1"], ["image", "I1"]]) {
    const reference = { kind, path, quote: "ok" };
    const correction = compactPassCorrection([{ ...reference, line: 1 }], 35);
    assert.ok(correction.includes(JSON.stringify(path)));
    assert.match(correction, /omit line/i);
    const quoteCorrection = compactPassCorrection([{ ...reference, quote: false }], 35);
    assert.ok(quoteCorrection.includes(JSON.stringify(path)));
    assert.match(quoteCorrection, /nonblank quote|quote text/i);
    const repeated = compactPassCorrection([{ ...reference, line: 1 }, { ...reference, quote: false }], 35);
    assert.ok(repeated.includes(JSON.stringify(path)));
    assert.match(repeated, /omit line/i);
    assert.match(repeated, /nonblank quote|quote text/i);
  }
  const manyLabels = personaCitations([], Array.from({ length: 12 }, (_, i) => `txt${i}`));
  const correction = compactPassCorrection([{ kind: "artifact", path: "A1", line: 1, quote: "ok" }], 35, 1, manyLabels);
  assert.match(correction, /"A1"/);
  assert.match(correction, /omit line/i);
});

test("a compact retry reports both the rejected citation with its allowed label and the confidence type error", () => {
  const correction = compactPassCorrection([{ kind: "artifact", path: "bad", quote: "ok" }], 35, "high");
  assert.match(correction, /"bad"/);
  assert.match(correction, /A1/);
  assert.match(correction, /confidence.*number/i);
});

test("a compact retry reserves the independent schema error before repeating the line reminder", () => {
  const path = "unknown";
  const evidence = [{ kind: "artifact", path, quote: "ok", line: 1 }];
  const exact = '\n"unknown"->A1\nconfidence: number';
  assert.equal(compactPassCorrection(evidence, exact.length, "high"), exact);
  const withLine = '\n"unknown"(no line)->A1\nconfidence: number';
  assert.equal(compactPassCorrection(evidence, withLine.length, "high"), withLine);
});

test("a 20-character retry keeps the rejected path, allowed label and forbidden-line repair", () => {
  const evidence = [{ kind: "artifact", path: "unknown", quote: "ok", line: 1 }];
  const expected = "\nunknown(no line):A1";
  assert.equal(compactPassCorrection(evidence, 20), expected);
  const mixed = expected + "\nconfidence: number";
  assert.equal(compactPassCorrection(evidence, mixed.length, "high"), mixed);
});

test("a retry uses a table when individual paths fit but leave out a citation field repair", () => {
  const paths = Array.from({ length: 50 }, (_, i) => "p" + String(i).padStart(2, "0"));
  const evidence = paths.map(path => ({ kind: "artifact", path, quote: "ok", ...(path === "p01" ? { line: 1 } : {}) }));
  const room = ("\n" + paths.join(",") + ":A1").length;
  const correction = compactPassCorrection(evidence, room);
  assert.deepEqual(readRejectedPathTable(correction, "artifact"), paths.filter(path => path !== "p01"));
  assert.match(correction, /^"p01"\(no line\)->A1$/m);
});

test("a compact retry keeps an image quote repair before expanding the artifact label range", () => {
  const citations = personaCitations(["img"], Array.from({ length: 6 }, (_, i) => "txt" + i));
  const evidence = [{ kind: "artifact", path: "x", quote: "ok" }, { kind: "image", path: "unknown", quote: false }];
  const expected = '\n"x"->A1-A6\n"unknown"(quote text)->I1';
  assert.equal(compactPassCorrection(evidence, expected.length, 1, citations), expected);
});

test("a rejected path keeps its allowed labels alongside line and quote repairs in 35 characters", () => {
  const citations = personaCitations([], ["txt1", "txt2"]);
  const evidence = [{ kind: "artifact", path: "bad", line: 1, quote: false }];
  const correction = compactPassCorrection(evidence, 35, 1, citations);
  assert.match(correction, /"bad"[^\n]*->A1,A2\b/);
  assert.match(correction, /(?:no|omit) line/);
  assert.match(correction, /quote (?:text|string)|nonblank quote/);
  // At the exact cost of the path and its labels, the path still needs replacing.
  assert.equal(compactPassCorrection(evidence, '\n"bad"->A1,A2'.length, 1, citations), '\n"bad"->A1,A2');
  // A closed range leaves room for both field repairs.
  const manyLabels = personaCitations([], Array.from({ length: 15 }, (_, i) => `txt${i}`));
  const fallback = compactPassCorrection(evidence, 35, 1, manyLabels);
  assert.match(fallback, /"bad"[^\n]*->A1-A15/);
  assert.match(fallback, /no line/);
  assert.match(fallback, /quote text/);
});

test("a 35-character retry identifies the rejected paths and every allowed artifact or image label", () => {
  const ids = Array.from({ length: 15 }, (_, i) => `id${i}`);
  const citations = personaCitations(ids, ids);
  for (const kind of ["artifact", "image"]) {
    const evidence = [{ kind, path: "bad", quote: "ok" }];
    const correction = compactPassCorrection(evidence, 35, 1, citations);
    const allowed = kind === "image" ? "I1-I15" : "A1-A15";
    const shortest = `\n"bad"->${allowed}`;
    assert.equal(correction, shortest);
    assert.equal(compactPassCorrection(evidence, shortest.length, 1, citations), shortest);
    const pair = compactPassCorrection([...evidence, { kind, path: "two", quote: "ok" }], 35, 1, citations);
    assert.equal(pair, `\n"bad","two"->${allowed}`);
  }
});

test("two rejected paths share all nine allowed labels within 35 characters", () => {
  const ids = Array.from({ length: 9 }, (_, i) => `txt${i}`);
  const citations = personaCitations([], ids);
  const evidence = ["bad", "two"].map(path => ({ kind: "artifact", path, quote: "ok" }));
  const full = ids.map((_, i) => `A${i + 1}`).join(",");
  assert.equal(compactPassCorrection(evidence.slice(0, 1), 35, 1, citations), `\n"bad"->${full}`);
  assert.equal(compactPassCorrection(evidence, 35, 1, citations), `\nbad,two:${full}`);
  assert.equal(compactPassCorrection(evidence, 40, 1, citations), `\n"bad","two"->${full}`);

});

test("mixed compact corrections pair the same rejected path with its complete kind-specific label set", () => {
  const ids = Array.from({ length: 30 }, (_, i) => `id${i}`);
  const citations = personaCitations(ids, ids);
  const evidence = ["artifact", "image"].map(kind => ({ kind, path: "bad", quote: "ok" }));
  const correction = compactPassCorrection(evidence, 64, 1, citations);
  assert.match(correction, /^"bad"->A1-A30$/m);
  assert.match(correction, /^"bad"->I1-I30$/m);
});

test("compact allowed label ranges preserve gaps for reserved artifact IDs and undelivered images", () => {
  const ids = Array.from({ length: 14 }, (_, i) => `id${i + 1}`);
  const delivered = new Set(ids.filter(id => id !== "id4" && id !== "id13"));
  const citations = personaCitations(ids, [...ids, "A5"], delivered);
  const evidence = ["artifact", "image"].map(kind => ({ kind, path: "bad", quote: "ok" }));
  const correction = compactPassCorrection(evidence, 50, 1, citations);
  assert.match(correction, /^"bad"->A1-A4,A6-A16$/m);
  assert.match(correction, /^"bad"->I1-I3,I5-I12,I14$/m);
});

test("a valid citation label with a whitespace-only quote gets a nonblank quote instruction", () => {
  for (const [kind, path] of [["artifact", "A1"], ["image", "I1"]]) {
    const correction = compactPassCorrection([{ kind, path, quote: " \t\n " }], 35);
    assert.ok(correction.includes(JSON.stringify(path)));
    assert.match(correction, /nonblank quote/i);
  }
});

test("a same-kind retry identifies every distinct rejection or preserves the call", () => {
  const paths = Array.from({ length: 50 }, (_, i) => `p${String(i).padStart(2, "0")}`);
  const evidence = paths.map(path => ({ kind: "artifact", path, quote: "ok" }));
  const reply = { verdict: "pass", confidence: 1, summary: "Reviewed", approvalDetails: { reason: "ok", evidence } };
  const citations = personaCitations([], ["txt"]);
  const all = "\n" + paths.join(",") + ":A1";
  assert.equal(compactVerdictCorrection(reply, all.length, citations), all);
  const collective = compactVerdictCorrection(reply, all.length - 1, citations);
  assert.deepEqual(readRejectedPathTable(collective, "artifact"), paths);
  assert.match(collective, /Allowed artifact labels: A1\./);
  const prompt = "p".repeat(PERSONA_WORKLOAD_PROMPT_CHARS - 10);
  const miss = parsePersonaVerdictReply(JSON.stringify(reply), citations);
  assert.ok(miss instanceof ModelReplyMiss);
  assert.equal(fitPersonaCorrection(prompt, prompt + "\n" + miss.issues.join("\n"), miss), null);
});

test("a compact retry keeps both exact locators and the blocking schema error", () => {
  const paths = ["x".repeat(100), "y".repeat(100)];
  const evidence = paths.map(path => ({ kind: "artifact", path, quote: "ok" }));
  const expected = '\n' + paths.map(path => JSON.stringify(path)).join(",") + "->A1\nconfidence: number";
  assert.equal(compactPassCorrection(evidence, expected.length, "high"), expected);
});
