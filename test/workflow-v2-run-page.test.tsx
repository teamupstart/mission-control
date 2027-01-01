import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { V2MemberView, V2ResultView, V2RunAction, WorkflowV2RunDetails } from "../src/shared/workflow-v2/details.ts";
import { V2_RESULT_LABELS, v2RunLabel } from "../src/shared/workflow-v2/label.ts";
import {
  V2_MESSAGE_KINDS, V2_MESSAGE_STATES, V2_ROUND_STARTERS, V2_RUN_RESULTS, V2_RUN_STATES, v2RunIsOpen,
  type V2RunResult, type V2RunState,
} from "../src/shared/workflow-v2/lists.ts";
import { V2_SUMMARY_STATUS } from "../src/shared/workflow-v2/summary.ts";
import type { WorkflowRunSummary } from "../src/shared/workflow.ts";
import { WorkflowLadderPeekCard } from "../src/web/workflows/WorkflowLadderPeek.tsx";
import { runFileName } from "../src/web/workflows-v2/download.ts";
import { WorkflowV2Ladder, WorkflowV2LadderPanel } from "../src/web/workflows-v2/Ladder.tsx";
import { memberStatus, stageStatus, v2LadderProjection } from "../src/web/workflows-v2/ladder.ts";
import { WorkflowV2RunPage } from "../src/web/workflows-v2/RunPage.tsx";
import { RoundsDialog } from "../src/web/workflows-v2/RoundsDialog.tsx";
import { V2_RUN_SECTIONS } from "../src/web/workflows-v2/sections.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";

const result = (nodeId: string, over: Partial<V2ResultView> = {}): V2ResultView => ({
  id: `${nodeId}-1`, nodeId, kind: "judge", name: nodeId, state: "done", outcome: "passed", note: null, summary: `${nodeId} is happy.`, findings: [],
  reusedRound: null, tries: 1, nextAt: null, error: null, unavailable: false, runner: "claude", model: "opus", exitCode: null, outputKey: null, parts: [],
  startedAt: 1, finishedAt: 2, ...over,
});
const member = (nodeId: string, over: Partial<V2MemberView> = {}): V2MemberView => ({
  nodeId, kind: "judge", name: nodeId, limit: null, atLimit: null, off: false, feedback: null, completion: null, result: null, ...over,
});

/** A run as the daemon describes it. `over` says what the test is about. */
function details(state: V2RunState, over: Partial<WorkflowV2RunDetails> = {}): WorkflowV2RunDetails {
  const ended: V2RunResult | null = over.result ?? (state === "finished" ? "passed" : null);
  const summary = {
    id: "v2-0123456789", engine: "v2", label: v2RunLabel({ state, result: ended, round: 1 }), workflowName: "Ship it", workflowVersion: 4,
    round: 1, maxRepairRounds: 3, status: V2_SUMMARY_STATUS[state], phase: state, startedAt: 1, updatedAt: 1, bindingId: "v2-b",
    activePersonaNames: [], failedPersonaCount: 0, gate: "none",
  } as unknown as WorkflowRunSummary;
  return {
    summary, state, result: ended, endedAt: ended ? 1 : null, sentence: "This is where it stands.", waiting: null, stages: [], rounds: [], findings: [],
    evidence: [], messages: [], notes: [], pullRequests: [], events: [], card: null, actions: ["download"],
    binding: { id: "v2-b", sessionId: null, sessionName: "worker", deliveryMode: "live" }, limits: { maxRepairRounds: 3, extraRounds: 0 },
    ...over,
  };
}

const markup = (of: WorkflowV2RunDetails): string => V2_RUN_SECTIONS.map(({ Section }) => renderToStaticMarkup(withOverlayHost(
  <Section details={of} session={null} busy={null} refused={null} clearRefused={() => {}} act={async () => true} onOpenSession={() => {}} />,
))).join("\n");
const plain = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/\s+/g, " ").trim();
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/gs)].map((match) => plain(match[1]!)).filter(Boolean);

test("the emptiest run shows its state in every state, and no empty section", () => {
  for (const state of V2_RUN_STATES) {
    const html = markup(details(state));
    assert.match(plain(html), /Ship it \(V2\)/, state);
    assert.match(plain(html), /This is where it stands\./, state);
    assert.doesNotMatch(html, /<section/, state);
    assert.deepEqual(buttons(html), ["Download run"], state);
  }
  for (const ended of V2_RUN_RESULTS) assert.ok(plain(markup(details("finished", { result: ended }))).includes(V2_RESULT_LABELS[ended]), ended);
});

test("a button is there exactly when the daemon lists its action", () => {
  const stages = [[member("Ann")]];
  const names: Partial<Record<V2RunAction, string>> = {
    submit: "Submit now", "skip-step": "Skip this step", stop: "Stop", rounds: "Give more rounds", members: "Switch off", feedback: "Critical feedback",
    "review-again": "Review again", download: "Download run",
  };
  for (const [action, name] of Object.entries(names)) {
    assert.deepEqual(buttons(markup(details("working", { stages, actions: [action as V2RunAction] }))), [name], action);
  }
  assert.deepEqual(buttons(markup(details("working", { stages, actions: [] }))), []);
});

test("only a judge can be switched off or guided here", () => {
  const stages = [[member("tests", { kind: "command" }), member("open-pr", { kind: "step" })]];
  assert.deepEqual(buttons(markup(details("judging", { stages, actions: ["members", "feedback"] }))), []);
});

test("a judge says what it said, its limit, and that it is off", () => {
  const text = plain(markup(details("working", {
    actions: ["members", "feedback"],
    stages: [[
      member("Ann", { limit: 2, atLimit: "pause", result: result("Ann", { outcome: "failed", summary: "Not yet." }) }),
      member("Bob", { limit: 1, atLimit: "skip", off: true, feedback: "Read the tests first." }),
    ]],
  })));
  assert.match(text, /Ann .*Not yet\. Sends it back 2 times at most, then you are asked\./);
  assert.match(text, /Bob Sends it back 1 time at most, then it is skipped\. Your critical feedback: Read the tests first\. Switched off/);
  assert.match(text, /Switch on/);
});

test("the longest run shows its newest round, everything attached and everything sent", () => {
  const long = "word ".repeat(4_000);
  const rounds = Array.from({ length: 41 }, (_, index) => 41 - index).map((round) => ({
    round, startedBy: V2_ROUND_STARTERS[round % 3]!, summary: `Work of round ${round}. ${long}`, request: `Asked in round ${round}.`,
    startedAt: round, finishedAt: round === 41 ? null : round + 1,
    copies: [{
      repoSlot: "repo-01", repoName: "app", takenAt: round, commit: "abcdef0123456", base: "9876543210abc", note: "One file was too large.",
      filesChanged: 2, insertions: 10, deletions: 3, files: ["a.ts", "b.ts"], diffKey: round > 2 ? `diff-${round}` : null,
    }],
    results: [result("Ann", { outcome: "failed", tries: 3, findings: [{ title: `Finding of ${round}`, detail: long, path: "a.ts", line: 7 }] })],
  }));
  const events = Array.from({ length: 300 }, (_, index) => ({ id: `e${index}`, at: index + 1, kind: "round", text: `Event ${index}.` }));
  const html = markup(details("judging", {
    rounds, events, notes: ["Bob was skipped."],
    stages: Array.from({ length: 12 }, (_, stage) => [member(`Judge ${stage}`, { result: result(`Judge ${stage}`) })]),
    findings: [{ title: "Open one", detail: "Why.", nodeId: "Ann", judge: "Ann", round: 41 }],
    evidence: [
      { id: "1", kind: "image", caption: "The page", label: "page.png", round: 41, earlier: false, bytes: 2_048, mime: "image/png", exitCode: null, fileKey: "img", dropped: null },
      { id: "2", kind: "command", caption: "", label: "npm test", round: 40, earlier: true, bytes: 10, mime: "text/plain", exitCode: 1, fileKey: "out", dropped: null },
      { id: "3", kind: "text", caption: "", label: "big.txt", round: 41, earlier: false, bytes: 0, mime: "text/plain", exitCode: null, fileKey: null, dropped: "It is too large." },
    ],
    messages: V2_MESSAGE_KINDS.flatMap((kind) => V2_MESSAGE_STATES.map((state) => (
      { id: `${kind}-${state}`, kind, state, round: 1, text: `${kind} in ${state}`, createdAt: 1, sentAt: null }))),
  }));
  const text = plain(html);
  for (const label of ["Open findings", "Stages", "Notes", "Rounds", "Evidence", "Messages to the session", "What happened"]) {
    assert.ok(html.includes(`aria-label="${label}"`), label);
  }
  assert.equal([...html.matchAll(/aria-label="Round \d+"/g)].length, 41);
  assert.match(html, /aria-pressed="true" aria-label="Round 41"/);
  assert.match(text, /Finding of 41/);
  assert.doesNotMatch(text, /Finding of 40/, "one round at a time");
  assert.match(text, /3 tries/);
  assert.match(html, /<img src="\/api\/workflows-v2\/runs\/v2-0123456789\/files\/img" alt="The page"/);
  assert.match(text, /npm test From an earlier review Exit code 1/);
  assert.match(text, /Not kept: It is too large\./);
  assert.match(text, /Show all 300/);
  assert.doesNotMatch(text, /Event 287\./);
});

test("the session's ladder and the Board's tile use the same words as the run page", () => {
  const asking = details("asking", {
    sentence: "Repair rounds used up. Answer the card in the inbox.",
    stages: [
      [member("Ann", { result: result("Ann", { outcome: "failed", summary: "Not yet." })}), member("Bob", { result: result("Bob", { reusedRound: 1 }) })],
      [member("Cy")],
    ],
  });
  const ladder = plain(renderToStaticMarkup(<WorkflowV2Ladder summary={asking.summary} details={asking} onOpenRun={() => {}} />));
  assert.match(ladder, /Ship it \(V2\) v4 Asking you round 1 \/ 3 Repair rounds used up\./);
  assert.match(ladder, /Stage 1 2 judges Changes asked Ann Changes asked Not yet\. Bob Passed in round 1/);
  assert.match(ladder, /Stage 2 1 judge Not yet/);
  const tile = (of: WorkflowV2RunDetails) => plain(renderToStaticMarkup(
    <WorkflowLadderPeekCard summary={of.summary} projection={v2LadderProjection(of)} onOpenRun={() => {}} />));
  assert.match(tile(asking), /Stage 1 2 judges Changes asked .*Repair rounds used up\. Answer the card in the inbox\./);
  assert.match(tile(details("working", { stages: asking.stages })), /Ann: Not yet\./);
  assert.match(tile(details("finished", { stages: [[member("Ann", { result: result("Ann") })]] })), /Passed .*Stage 1 1 judge Passed/);
  assert.match(tile(details("stopped")), /no stage-shaped preview/, "a run whose version is gone still has its link");
});

test("a stage reads as the worst that is going on in it", () => {
  const of = (...members: V2MemberView[]) => stageStatus(members.map((item) => memberStatus(item, true))).label;
  const failed = member("a", { result: result("a", { outcome: "failed" }) });
  const running = member("b", { result: result("b", { state: "running", outcome: null }) });
  const passed = member("c", { result: result("c") });
  const skipped = member("d", { result: result("d", { outcome: "skipped" }) });
  assert.equal(of(running, failed), "Changes asked");
  assert.equal(of(passed, running), "Reviewing");
  assert.equal(of(passed, member("e")), "Not yet");
  assert.equal(of(skipped, passed), "Passed");
  assert.equal(of(skipped), "Skipped");
  assert.equal(memberStatus(member("e"), v2RunIsOpen("stopped")).label, "Didn't run");
});

test("a Command reads as a Command on the page, in its round and in the ladder", () => {
  const failed = result("Test Command", {
    kind: "command", outcome: "failed", summary: null, runner: null, model: null, exitCode: 1,
    findings: [{ title: "npm test exited 1", detail: "It failed.", output: "FAIL: greets people" }],
  });
  const command = (over: Partial<V2ResultView> = {}) => member("Test Command", { kind: "command", result: { ...failed, ...over } });
  assert.equal(memberStatus(command({ state: "running", outcome: null }), true).label, "Running");
  const step = (over: Partial<V2ResultView>) => memberStatus(member("pr", { kind: "step", result: result("pr", { kind: "step", ...over }) }), true).label;
  assert.deepEqual([step({ state: "running", outcome: null }), step({}), step({ outcome: "skipped" })], ["In progress", "Done", "Skipped"]);
  const of = details("working", {
    stages: [[command()]],
    findings: [{ ...failed.findings[0]!, nodeId: "Test Command", judge: "Test Command", round: 1 }],
    rounds: [{ round: 1, startedBy: "session", summary: "", request: "", startedAt: 1, finishedAt: 2, copies: [], results: [failed] }],
  });
  const html = markup(of);
  assert.equal([...html.matchAll(/aria-label="What Test Command printed last"[^>]*>FAIL: greets people</g)].length, 2, "as an open finding and in its round");
  assert.doesNotMatch(plain(html), /Changes asked/);
  const ladder = plain(renderToStaticMarkup(<WorkflowV2Ladder summary={of.summary} details={of} onOpenRun={() => {}} />));
  assert.match(ladder, /Stage 1 1 Command Failed Test Command Failed/);
});

test("the rounds dialog says what the run has, and shows why the daemon refused", () => {
  const html = renderToStaticMarkup(withOverlayHost(
    <RoundsDialog limits={{ maxRepairRounds: 3, extraRounds: 2 }} busy={null} refused="This run is over." act={async () => false} onClose={() => {}} />));
  assert.match(plain(html), /send this run's work back 5 times in all/);
  assert.match(html, /min="1" max="40"/);
  assert.match(plain(html), /This run is over\./);
});

test("a downloaded run is named after its workflow, with nothing a file system refuses", () => {
  const named = (workflowName: string) => runFileName({ summary: { ...details("finished").summary, workflowName } });
  assert.equal(named("Ship it / now!"), "ship-it-now-run-v2-01234567.json");
  assert.equal(named("审查"), "workflow-run-v2-01234567.json");
});

test("the run page and the ladder start afresh for each run", () => {
  const of = details("working");
  const page = WorkflowV2RunPage({ runId: of.summary.id, updatedAt: 1, sessions: [], onOpenSession: () => {}, onSelectRun: () => {} });
  const ladder = WorkflowV2LadderPanel({ run: of.summary, onOpenRun: () => {}, tileDisclosure: null, progressMeter: false, workflowDetails: true });
  assert.deepEqual([page.key, ladder.key], [of.summary.id, of.summary.id]);
});

test("nothing else reads a V2 run without starting afresh for each one", () => {
  const web = new URL("../src/web/", import.meta.url);
  const callers = (hook: string): string[] => readdirSync(web, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && new RegExp(`(?<!function )\\b${hook}\\(`).test(readFileSync(new URL(file, web), "utf8")))
    .sort();
  // `RunPage` and `LadderPanel` are the keyed components of the test above.
  assert.deepEqual(callers("useWorkflowV2Run"), ["workflows-v2/RunPage.tsx"]);
  assert.deepEqual(callers("useV2Details"), ["workflows-v2/Ladder.tsx", "workflows-v2/useWorkflowV2Run.ts"]);
});
