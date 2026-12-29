import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { InspectorSummary, Session, TaskRepoPrSummary } from "../src/shared/types.ts";
import { WorkflowRunPrStatus } from "../src/web/components/WorkflowRunPrStatus.tsx";
import { mkSession, mkTaskSummary } from "./helpers/session-fixture.ts";

const URL = "https://github.com/acme/app/pull/41";

const inspector = (over: Partial<InspectorSummary> = {}): InspectorSummary => ({
  prKey: "acme/app#41", url: URL, mode: "live", open: 0, postedOpen: 0, round: 1,
  lastReviewedAt: 1, failed: false, ...over,
});

const open = (over: Partial<Session> = {}) =>
  mkSession({ prUrl: URL, prNumber: 41, prState: "open", ...over });

const render = (session: Session, repoRoot?: string): string =>
  renderToStaticMarkup(createElement(WorkflowRunPrStatus, { run: { repoRoot }, session }));

/** The visible words, one entry per pill, in the order they are drawn. */
function words(session: Session, repoRoot?: string): string[] {
  const html = render(session, repoRoot);
  return [...html.matchAll(/<span class="(?:pr-num|insp-label)">(.*?)<\/span>/g)]
    .map((match) => match[1]!.replaceAll("<!-- -->", ""));
}

test("a run with no pull request says so and draws nothing else", () => {
  assert.deepEqual(words(mkSession({ prUrl: null, prChecks: "failing" })), ["No pull request yet"]);
});

test("an open pull request words its CI result", () => {
  assert.deepEqual(words(open({ prChecks: "pending" })), ["#41 · Open", "CI running"]);
  assert.deepEqual(words(open({ prChecks: "passing" })), ["#41 · Open", "CI passing"]);
  assert.deepEqual(words(open({ prChecks: null })), ["#41 · Open"]);
  assert.deepEqual(words(open({ prChecks: "failing", prCheckDetails: { complete: true, results: [
    { name: "build", conclusion: "FAILURE", url: null },
    { name: "lint", conclusion: "ERROR", url: null },
    { name: "docs", conclusion: "SUCCESS", url: null },
  ] } })), ["#41 · Open", "CI failing · 2 checks"]);
  // Cancellations alone raise the board's alarm too, with no failure to count.
  assert.deepEqual(words(open({ prChecks: "failing", prCheckDetails: { complete: true, results: [
    { name: "build", conclusion: "CANCELLED", url: null },
  ] } })), ["#41 · Open", "CI failing"]);
  // A truncated list may hide more failures, so the pill gives no number.
  assert.deepEqual(words(open({ prChecks: "failing", prCheckDetails: { complete: false, results: [
    { name: "build", conclusion: "FAILURE", url: null },
  ] } })), ["#41 · Open", "CI failing"]);
});

test("the CI control's accessible name starts with its visible words", () => {
  assert.match(render(open({ prChecks: "failing", prCheckDetails: { complete: true, results: [
    { name: "build", conclusion: "FAILURE", url: null },
  ] } })), /aria-label="CI failing · 1 check\. 1 CI check reported failure - view check results"/);
});

test("a finished pull request drops stale CI progress but keeps the board's failure alarm", () => {
  for (const [prState, word] of [["merged", "Merged"], ["closed", "Closed"]] as const) {
    assert.deepEqual(words(open({ prState, prChecks: "pending" })), [`#41 · ${word}`]);
    assert.deepEqual(words(open({ prState, prChecks: "passing" })), [`#41 · ${word}`]);
    assert.deepEqual(words(open({ prState, prChecks: "failing" })), [`#41 · ${word}`, "CI failing"]);
  }
});

test("the Inspector is said in words and keeps the board's tone, dry-run mark and name", () => {
  const head = { reviewedHeadSha: "a", observedHeadSha: "a" };
  for (const [over, word, tone] of [
    [{ round: 0 }, "Queued", "insp-queued"],
    [{ ...head }, "Review pending", "insp-queued"],
    [{ ...head, cleanReviewHeadSha: "a" }, "Clean", "insp-clean"],
    [{ open: 1 }, "1 finding", "insp-findings"],
    [{ open: 3 }, "3 findings", "insp-findings"],
    [{ failed: true }, "Review failed", "insp-failed"],
  ] as const) {
    const session = open({ inspector: inspector(over) });
    assert.deepEqual(words(session), ["#41 · Open", word]);
    assert.match(render(session), new RegExp(`class="insp-chip ${tone}"[^>]*aria-label="${word}\\. GitHub Inspector: `));
  }
  assert.match(
    render(open({ inspector: inspector({ failed: true, mode: "dry-run" }) })),
    /class="insp-chip insp-failed insp-dry"/,
  );
});

test("a run on an attached repository reads that repository's pull request", () => {
  const entry = (over: Partial<TaskRepoPrSummary>): TaskRepoPrSummary => ({
    repoRoot: "/work/api", primary: true, prUrl: URL, prState: "open", mergedAt: null, feedback: null, ...over,
  });
  const attachedUrl = "https://github.com/acme/web/pull/7";
  const session = (attached: Partial<TaskRepoPrSummary>) => open({
    prChecks: "passing",
    task: mkTaskSummary({ repoPrs: [
      entry({}), entry({ repoRoot: "/work/web", primary: false, prUrl: attachedUrl, ...attached }),
    ] }),
  });
  const failing = session({ feedback: {
    prNumber: 7, prChecks: "failing", inspector: inspector({ prKey: "acme/web#7", url: attachedUrl, open: 2 }),
  } });
  assert.deepEqual(words(failing, "/work/web"), ["#7 · Open", "CI failing", "2 findings"]);
  assert.deepEqual(words(failing, "/work/api"), ["#41 · Open", "CI passing"]);
  // Merged: the daemon retracts the live feedback and keeps the association.
  assert.deepEqual(words(session({ prState: "merged" }), "/work/web"), ["#7 · Merged"]);
  assert.deepEqual(words(session({ prUrl: null, prState: null }), "/work/web"), ["No pull request yet"]);
});
