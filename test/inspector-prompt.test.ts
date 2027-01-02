import assert from "node:assert/strict";
import { test } from "node:test";
import { REVIEW_PROMPT_CAPS, buildLocalReviewPrompt, buildReplyPrompt, buildReviewPrompt, promptedOpenRows } from "../src/server/inspector/prompt.ts";
import { InspectorReplySchema } from "../src/server/inspector/verdict.ts";
import type { ReplyPromptInput, ReviewPromptInput } from "../src/server/inspector/prompt.ts";
import type { StandardsBundle } from "../src/server/standards.ts";
import type { InspectorComment, InspectorSeverity } from "../src/shared/types.ts";

// The review prompt embeds four inputs nothing upstream bounds: the PR title, the PR
// body, the changed-path list and the open-findings ledger. At the ledger's own ceiling
// (2000 fingerprints) the open section alone is ~348 KB, and the combined worst case was
// measured at ~944 KB - ~255k tokens on a call that may run twice. These tests drive
// each input far past its cap and check two things the caps must provide: the prompt
// stays bounded, and every cut is ANNOUNCED, because a silent cut reads as "that is
// everything" - and for changed paths it would make the model discard its own real
// findings on the cut files.

function openRow(i: number, severity: InspectorSeverity): InspectorComment {
  return {
    id: `id-${i}`,
    prKey: "owner/repo#1",
    fingerprint: `fp${String(i).padStart(10, "0")}`,
    path: `src/server/somewhere/rather/deep/module-${i}.ts`,
    line: 42,
    // Worst case the verdict schema allows: clampTo(120) on the title.
    title: `finding ${i} `.padEnd(120, "x"),
    body: "detail",
    severity,
    round: 1 + (i % 5),
    status: "open",
    replies: 0,
    answeredCommentId: null,
    createdAt: i,
    updatedAt: i,
  };
}

function standardsDoc(i: number): StandardsBundle["docs"][number] {
  return {
    path: `pkg${i}/AGENTS.md`,
    realPath: `pkg${i}/AGENTS.md`,
    text: "s".repeat(21 * 1024),
    truncated: true,
  };
}

function input(over: Partial<ReviewPromptInput> = {}): ReviewPromptInput {
  return {
    brief: { text: "Review with care.", source: "repo", truncated: false },
    standards: { docs: [], truncated: false },
    prTitle: "Fix the thing",
    prBody: "A short description.",
    diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
    diffTruncated: false,
    changedPaths: ["src/a.ts"],
    open: [],
    round: 1,
    ...over,
  };
}

test("an oversized title is clipped and says so", () => {
  const prompt = buildReviewPrompt(input({ prTitle: "t".repeat(REVIEW_PROMPT_CAPS.titleChars * 10) }));
  const titleLine = prompt.split("\n").find((l) => l.startsWith("title: "));
  assert.ok(titleLine);
  assert.ok(titleLine.endsWith("(title truncated)"));
  assert.ok(titleLine.length < REVIEW_PROMPT_CAPS.titleChars + 50);

  const short = buildReviewPrompt(input());
  assert.ok(!short.includes("(title truncated)"));
});

test("an oversized description is clipped and the cut is announced", () => {
  const body = "a".repeat(REVIEW_PROMPT_CAPS.bodyChars) + "NEVER-IN-PROMPT";
  const prompt = buildReviewPrompt(input({ prBody: body }));
  assert.ok(prompt.includes("The description is TRUNCATED for length"));
  assert.ok(!prompt.includes("NEVER-IN-PROMPT"));

  const short = buildReviewPrompt(input());
  assert.ok(!short.includes("The description is TRUNCATED"));
});

test("the changed-path list is capped, counted out, and the discard rule softens", () => {
  const paths = Array.from({ length: 3000 }, (_, i) => `src/dir${i}/file${i}.ts`);
  const prompt = buildReviewPrompt(input({ changedPaths: paths }));
  assert.ok(prompt.includes("2000 more changed files are not shown"));
  assert.ok(prompt.includes(`- src/dir${REVIEW_PROMPT_CAPS.changedPathRows - 1}/`));
  assert.ok(!prompt.includes(`- src/dir${REVIEW_PROMPT_CAPS.changedPathRows}/`));
  // The hard rule would be a lie against an incomplete list - the model would silently
  // drop real findings on the cut files - so it must be replaced, not merely prefixed.
  assert.ok(!prompt.includes("A finding that does not name one of these will be discarded."));
  assert.ok(prompt.includes("still fair to raise"));

  const short = buildReviewPrompt(input());
  assert.ok(short.includes("A finding that does not name one of these will be discarded."));
  assert.ok(!short.includes("more changed files are not shown"));
});

test("open findings keep the most severe, newest first, and announce the omitted", () => {
  // 1990 nits then 10 blockers, at the ledger's own ceiling of 2000 rows.
  const open = [
    ...Array.from({ length: 1990 }, (_, i) => openRow(i, "nit")),
    ...Array.from({ length: 10 }, (_, i) => openRow(1990 + i, "blocker")),
  ];
  const prompt = buildReviewPrompt(input({ open }));
  assert.ok(prompt.includes(`the ${REVIEW_PROMPT_CAPS.openRows} most severe of 2000`));
  assert.ok(prompt.includes("1800 omitted simply stay open"));
  // Every blocker survives the cut; the nits kept are the newest, so the oldest is gone.
  for (let i = 1990; i < 2000; i++) assert.ok(prompt.includes(openRow(i, "blocker").fingerprint));
  assert.ok(prompt.includes(openRow(1989, "nit").fingerprint));
  assert.ok(!prompt.includes(openRow(0, "nit").fingerprint));

  const few = buildReviewPrompt(input({ open: [openRow(1, "minor")] }));
  assert.ok(few.includes(openRow(1, "minor").fingerprint));
  assert.ok(!few.includes("TRUNCATED for length: the"));
});

test("the worst-case prompt is pinned, with every truncation announced", () => {
  // Every input at or far past its cap at once. The brief and standards ride at their
  // own upstream caps (MAX_BRIEF_BYTES = 24 KB, MAX_TOTAL_BYTES = 64 KB); the diff is
  // capped upstream by MAX_DIFF_BYTES and rides on top of this pin, so it is small
  // here. Budget for what the builder itself owns: ~3 KB fixed text + 24 KB brief +
  // ~66 KB standards + 0.3 KB title + 8 KB body + ~30 KB paths + ~36 KB open rows,
  // ~170 KB in all. The pin at 200k chars (~50k tokens) is what a future uncapped or
  // widened field has to break to ship - the measured unbounded worst case was ~944 KB.
  const prompt = buildReviewPrompt(
    input({
      brief: { text: "b".repeat(24 * 1024), source: "repo", truncated: true },
      standards: {
        docs: Array.from({ length: 3 }, (_, i) => standardsDoc(i)),
        truncated: true,
      },
      prTitle: "t".repeat(REVIEW_PROMPT_CAPS.titleChars * 10),
      prBody: "b".repeat(65536),
      changedPaths: Array.from({ length: 5000 }, (_, i) => `src/dir${i}/file${i}.ts`),
      open: Array.from({ length: 2000 }, (_, i) =>
        openRow(i, (["blocker", "major", "minor", "nit"] as const)[i % 4] ?? "nit"),
      ),
      diff: "d".repeat(1024),
      diffTruncated: true,
    }),
  );
  assert.ok(prompt.length < 200_000, `worst-case prompt is ${prompt.length} chars`);
  // Every cut is visible to the model. Silent truncation is the defect, not size alone.
  assert.ok(prompt.includes("(title truncated)"));
  assert.ok(prompt.includes("The description is TRUNCATED for length"));
  assert.ok(prompt.includes("4000 more changed files are not shown"));
  assert.ok(prompt.includes("1800 omitted simply stay open"));
  assert.ok(prompt.includes("Some standards documents were omitted for length."));
  assert.ok(prompt.includes("## The diff (TRUNCATED for length"));
});

// The reply prompt carries a MACHINE contract now, not just prose. Its `resolved` field is
// the only thing that can close a finding the Inspector drops in conversation, and the
// worker parses the answer with `InspectorReplySchema` - so a prompt that stopped asking
// for the object, or asked for a different shape, would silently return the subsystem to
// the defect this contract was added for: the Inspector says "dropping the finding" and the
// ledger goes on blocking the merge over it.

function replyInput(over: Partial<ReplyPromptInput> = {}): ReplyPromptInput {
  return {
    brief: { text: "Review carefully.", source: "default", truncated: false },
    original: { path: "src/example.ts", title: "Prior issue", body: "the original comment" },
    thread: [
      { author: "operator", ours: true, body: "the original comment" },
      { author: "author", ours: false, body: "handled by the guard above" },
    ],
    diff: "diff --git a/src/example.ts b/src/example.ts",
    diffTruncated: false,
    ...over,
  };
}

test("the reply prompt asks for the object the worker parses, and says what closes a finding", () => {
  const prompt = buildReplyPrompt(replyInput());

  // The shape, and an answer that validates against the schema the worker actually uses.
  assert.ok(prompt.includes('"reply"'), "the comment text is asked for by name");
  assert.ok(prompt.includes('"resolved": true | false'), "and so is the judgment");
  assert.equal(
    InspectorReplySchema.safeParse({ reply: "You are right.", resolved: true }).success,
    true,
  );

  // The one instruction that closes the gap: prose saying "dropping this" is not the act.
  assert.ok(
    prompt.includes(
      "Saying you are dropping the finding in the reply text does NOT\nclose it; this field does",
    ),
    "the prompt must separate saying it from doing it",
  );
  assert.ok(prompt.includes("False is the safe answer."), "the default is stated as safe");

  // Trailing, for recency - the review prompt does the same with its own contract.
  assert.ok(
    prompt.trimEnd().endsWith("False is the safe answer."),
    "the output contract is the last thing the model reads",
  );

  // The untrusted halves are still fenced, and the reply is still told it is public.
  assert.ok(prompt.includes("<reply from author>"));
  assert.ok(prompt.includes("<inspector>"));
  assert.ok(prompt.includes("Your reply is PUBLIC"));
});

test("the reply prompt marks a truncated diff, so absence is never read as evidence", () => {
  assert.ok(buildReplyPrompt(replyInput({ diffTruncated: true })).includes("## The diff (truncated)"));
  assert.ok(buildReplyPrompt(replyInput()).includes("## The diff"));
});

test("whole-diff reply prompts tell non-sandboxed runners not to call tools or read files", () => {
  assert.match(buildReplyPrompt(replyInput()), /There is no repository access\. Do not call tools or read files\./);
  assert.doesNotMatch(buildReplyPrompt(replyInput(), undefined, true), /Do not call tools or read files/);
});

// A drafted row never reached GitHub, so it must not be listed as "already on the pull
// request": told that, the model never raised it again and nothing posted it after a switch
// to live. Drafts get their own section, which asks only whether this push fixed them.
test("drafted findings are listed in their own section, apart from posted ones", () => {
  const posted = openRow(1, "major");
  const posting = { ...openRow(2, "minor"), status: "posting" as const };
  const drafted = { ...openRow(3, "blocker"), status: "drafted" as const };
  const prompt = buildReviewPrompt(input({ open: [posted, posting, drafted], changedPaths: [drafted.path!] }));

  const postedAt = prompt.indexOf("## Issues you raised earlier that are still open");
  const draftedAt = prompt.indexOf("## Found earlier but never posted");
  assert.ok(postedAt >= 0 && draftedAt > postedAt);
  assert.ok(prompt.includes(
    "If this push fixes one, put its fingerprint in `resolved`. Otherwise say nothing:\nMission Control posts it.",
  ));
  const postedSection = prompt.slice(postedAt, draftedAt);
  const draftedSection = prompt.slice(draftedAt, prompt.indexOf("## The diff"));
  assert.ok(postedSection.includes(posted.fingerprint) && postedSection.includes(posting.fingerprint));
  assert.ok(!postedSection.includes(drafted.fingerprint));
  assert.ok(draftedSection.includes(drafted.fingerprint));
  assert.ok(!draftedSection.includes("already on the pull request"));

  const onlyDrafts = buildReviewPrompt(input({ open: [drafted], changedPaths: [drafted.path!] }));
  assert.ok(!onlyDrafts.includes("## Issues you raised earlier that are still open"));
  const onlyPosted = buildReviewPrompt(input({ open: [posted] }));
  assert.ok(!onlyPosted.includes("## Found earlier but never posted"));
});

// The planner carries a draft only when this cut listed it, so the cut and the prompt's two
// sections must be the same rows. A draft below the cut is in neither section.
test("the drafted section lists exactly the drafts the prompted cut keeps", () => {
  const posted = Array.from({ length: REVIEW_PROMPT_CAPS.openRows }, (_, i) => openRow(i, "major"));
  const cutDraft = { ...openRow(9999, "minor"), status: "drafted" as const };
  const keptDraft = { ...openRow(9998, "blocker"), status: "drafted" as const };
  const open = [...posted, cutDraft, keptDraft];

  const kept = new Set(promptedOpenRows(open).map((c) => c.fingerprint));
  assert.ok(kept.has(keptDraft.fingerprint));
  assert.ok(!kept.has(cutDraft.fingerprint), "posted rows of higher severity fill the cap first");

  const prompt = buildReviewPrompt(input({ open, changedPaths: [keptDraft.path!, cutDraft.path!] }));
  const draftedSection = prompt.slice(prompt.indexOf("## Found earlier but never posted"));
  assert.ok(draftedSection.includes(keptDraft.fingerprint));
  assert.ok(!prompt.includes(cutDraft.fingerprint));
});

// The planner leaves a draft alone when GitHub refused it to the cap, its file left the diff,
// or no body was kept, so the prompt must not promise to post one.
test("a draft the planner will not offer is listed apart, with no promise to post it", () => {
  const offered = { ...openRow(1, "major"), status: "drafted" as const };
  const refused = { ...openRow(2, "major"), status: "drafted" as const, postRefusals: 3 };
  const leftDiff = { ...openRow(3, "major"), status: "drafted" as const };
  const noBody = { ...openRow(4, "major"), status: "drafted" as const, body: null };
  const prompt = buildReviewPrompt(input({
    open: [offered, refused, leftDiff, noBody],
    changedPaths: [offered.path!, refused.path!, noBody.path!],
  }));

  const offeredAt = prompt.indexOf("## Found earlier but never posted");
  const heldAt = prompt.indexOf("## Found earlier, never posted, and not offered again");
  assert.ok(offeredAt >= 0 && heldAt > offeredAt);
  const offeredSection = prompt.slice(offeredAt, heldAt);
  const heldSection = prompt.slice(heldAt, prompt.indexOf("## The diff"));
  assert.ok(offeredSection.includes(offered.fingerprint));
  for (const row of [refused, leftDiff, noBody]) {
    assert.ok(heldSection.includes(row.fingerprint), row.fingerprint);
    assert.ok(!offeredSection.includes(row.fingerprint), row.fingerprint);
  }
  assert.ok(!heldSection.includes("Mission Control posts it"));
  assert.ok(heldSection.includes("Mission Control will not post these"));
});

// Every round sends the whole diff, so a later round was a first read by a reviewer with no
// memory of the earlier ones, and each push bought one or two more findings. The round is
// now stated, and the bar it raises is spelled out.
test("a first round carries no later-round bar", () => {
  const prompt = buildReviewPrompt(input({ round: 1 }));
  assert.ok(!prompt.includes("## This is review round"));
});

test("a later round names itself and raises the bar before the diff", () => {
  const prompt = buildReviewPrompt(input({ round: 7 }));
  const at = prompt.indexOf("## This is review round 7");
  assert.ok(at >= 0);
  assert.ok(at < prompt.indexOf("## The diff"));
  const section = prompt.slice(at, prompt.indexOf("## The diff"));
  assert.ok(section.includes("It is not another first"));
  assert.ok(section.includes("Do not raise a narrower variant of an issue that was already fixed."));
  assert.ok(section.includes("Returning no new findings is the expected result of a later round."));
});

// "Prefer saying less" held real findings back, and what a round holds back returns on the
// next push. The policy still asks for few findings, and now asks for all of them at once.
test("the policy asks for every finding that clears the bar in one review", () => {
  const prompt = buildReviewPrompt(input());
  assert.ok(prompt.includes("raise all of it in this review"));
  assert.ok(!prompt.includes("Prefer saying less"));
});

test("the GitHub review prompt stays byte-identical with the local subject available", async () => {
  const { createHash } = await import("node:crypto");
  const { DEFAULT_BRIEF } = await import("../src/server/inspector/brief.ts");
  const prompt = buildReviewPrompt({
    brief: { source: "default", text: DEFAULT_BRIEF, truncated: false },
    standards: { docs: [{ path: "AGENTS.md", realPath: "/repo/AGENTS.md", text: "House rules", truncated: false }], truncated: false },
    prTitle: "Verify published content", prBody: "Check the updated file.",
    diff: "diff --git a/app.ts b/app.ts\n", diffTruncated: false, changedPaths: ["app.ts"], open: [], round: 2,
  }, true);
  assert.equal(createHash("sha256").update(prompt).digest("hex"),
    "f0787a359c906bd25b54e7d82ea7fb8fe220dfc4133c68cb7d4e620872537644");
});

test("the first local review uses absence-aware reads for optional repository guidance", () => {
  const { prompt } = buildLocalReviewPrompt({ goal: "Review the change", diff: "", changedPaths: [], open: [], round: 1 });
  assert.match(prompt, /verifyAbsence: true for optional guidance/);
  assert.match(prompt, /personas\/INSPECTOR\.md, then INSPECTOR\.md/);
  assert.match(prompt, /first nonempty brief/);
  assert.match(prompt, /fall back to the brief below/);
  assert.match(prompt, /AGENTS\.md, CLAUDE\.md, and applicable directory standards/);
  assert.match(prompt, /Skip optional guidance paths that report absent: true/);
});

test("the local policy distinguishes new findings from carried issues outside the diff", () => {
  const finding = { fingerprint: "older", path: "src/earlier.ts", line: 3,
    severity: "major" as const, title: "Repair the route", body: "The original defect remains." };
  const advisory = Array.from({ length: REVIEW_PROMPT_CAPS.openRows }, (_, index) => ({
    ...finding, fingerprint: `advisory-${index}`, severity: "nit" as const,
  }));
  const { prompt, prompted } = buildLocalReviewPrompt({
    goal: "Update the settings", diff: "diff for settings.ts", changedPaths: ["settings.ts"],
    open: [...advisory, finding], round: 2,
  });
  assert.match(prompt, /Your findings go directly to the author's session/);
  assert.match(prompt, /Every new finding must name a file changed in the submitted diff/);
  assert.match(prompt, /Check each finding against this checkout, including files absent from the diff/);
  assert.match(prompt, /with verifyAbsence set to true/);
  assert.match(prompt, /older - src\/earlier\.ts:3/);
  assert.match(prompt, /The rest stay open \(1 omitted\)/);
  assert.doesNotMatch(prompt, /GitHub|pull request|\bpush\b/);
  assert.equal(prompted.has(finding.fingerprint), true);
  assert.equal(prompted.has(advisory.at(-1)!.fingerprint), false);
});

test("GitHub review invites repository reads only with a tool grant", () => {
  const diffOnly = buildReviewPrompt(input(), false);
  assert.match(diffOnly, /Do not call tools or read files/);
  assert.doesNotMatch(diffOnly, /You may read files|only the diff is usually not enough/);
  assert.match(buildReviewPrompt(input(), true), /You may read files/);
});
