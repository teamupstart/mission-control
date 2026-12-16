import assert from "node:assert/strict";
import test from "node:test";
import { spansText } from "../src/mod/pane/roles.ts";
import type { HomeDispatchStage, HomeDispatchStageMember } from "../src/shared/home-dispatch.ts";
import { cardColumns, cellWidth, sessionCard, stageDetailLine, visibleMembers, workflowBlock, workflowLines } from "../src/modv2/hooks/inbox-card.ts";
import { item, run } from "./helpers/modv2-inbox-fixtures.ts";

type Tone = HomeDispatchStage["tone"];
const m = (name: string, tone: Tone, kind: HomeDispatchStageMember["kind"] = "reviewer"): HomeDispatchStageMember => ({ name, tone, kind });
const stage = (tone: Tone, ...members: HomeDispatchStageMember[]): HomeDispatchStage => ({ name: "s", tone, members });
const text = (lines: ReturnType<typeof workflowBlock>): string[] => (lines ?? []).map((l) => spansText(l));

const RUNNING: HomeDispatchStage[] = [
  stage("passed", m("typecheck", "passed", "check"), m("test", "passed", "check"), m("lint", "passed", "check")),
  stage("passed", m("intent", "passed"), m("coverage", "passed")),
  stage("running", m("risk", "passed"), m("quality", "passed"), m("design", "running")),
  stage("waiting", m("evidence", "waiting"), m("docs", "waiting"), m("slop", "waiting")),
  stage("waiting", m("pull request", "waiting", "action")),
];
const SLUG = { slug: "no-mistakes-review" };

test("A running run reads as a name, a bar, stage columns, a detail line", () => {
  assert.deepEqual(text(workflowBlock({ ...SLUG, stages: RUNNING }, 84, 88)), [
    "no-mistakes-review",
    "████████████████ ████████████████ ▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓ ░░░░░░░░░░░░░░░░ ░░░░░░░░░░░░░░░░",
    "✓ 1              ✓ 2              ⠹ 3              ○ 4              ○ 5",
    "✓ typecheck      ✓ intent         ✓ risk           ○ evidence       ○ pull request",
    "✓ test           ✓ coverage       ✓ quality        ○ docs",
    "✓ lint                            ⠹ design         ○ slop",
    "stage 3 · 2 of 3 reviewers in · waiting on design",
  ]);
});

test("A failed check names the failure in the blocked role and the later stages wait", () => {
  const stages = [
    stage("failed", m("typecheck", "passed", "check"), m("test", "passed", "check"), m("lint", "failed", "check")),
    stage("waiting", m("intent", "waiting"), m("coverage", "waiting")),
  ];
  const lines = workflowBlock({ ...SLUG, stages }, 40, 80)!;
  assert.equal(spansText(lines[2]!), "✗ 1                 ○ 2");
  assert.equal(spansText(lines.at(-1)!), "stage 1 · ╳ lint · 2 of 3 checks passed");
  assert.equal(lines.at(-1)![0]!.role, "blocked");
  assert.match(spansText(lines[3]!), /^✓ typecheck {2,}○ intent/);
});

test("A carried stage is skipped, and parallel reviewers show side by side in the running stage", () => {
  const stages = [
    stage("skipped", m("typecheck", "skipped", "check")),
    stage("passed", m("intent", "passed")),
    stage("passed", m("risk", "passed")),
    stage("running", m("design", "running"), m("slop", "running"), m("quality", "passed")),
  ];
  const lines = text(workflowBlock({ ...SLUG, stages }, 60, 64));
  assert.match(lines[1]!, /^▒+ █+ █+ ▓+$/);
  assert.match(lines[2]!, /^– 1 +✓ 2 +✓ 3 +⠹ 4$/);
  assert.match(lines[3]!, /^– typecheck +✓ intent +✓ risk +⠹ design$/);
  assert.match(lines[4]!, /⠹ slop$/);
  assert.equal(lines.at(-1), "stage 4 · 1 of 3 reviewers in · waiting on design, slop");
});

test("A narrow pane collapses the columns to one strip and stacks only the current stage", () => {
  const lines = workflowBlock({ ...SLUG, stages: RUNNING }, 50, 54)!;
  assert.deepEqual(text(lines).slice(2), ["✓1 ✓2 ⠹3 ○4 ○5", "✓ risk", "✓ quality", "⠹ design", "stage 3 · 2 of 3 reviewers in · waiting on design"]);
  for (const line of lines) assert.ok(spansText(line).length <= 50);
});

test("A stage of six shows three and `+3 more`, and a running or failed member is never the hidden one", () => {
  const members = [m("a", "passed"), m("b", "passed"), m("c", "passed"), m("d", "waiting"), m("e", "running"), m("f", "failed")];
  const { shown, more } = visibleMembers(members);
  assert.equal(more, 3);
  assert.deepEqual(shown.map((x) => x.name), ["a", "e", "f"]);
  assert.equal(visibleMembers(members.slice(0, 4)).more, 0, "four fit without a more row");
  const lines = text(workflowBlock({ ...SLUG, stages: [stage("failed", ...members)] }, 40, 80));
  assert.deepEqual(lines.slice(3, 7), ["✓ a", "⠹ e", "✗ f", "  +3 more"]);
});

test("Every line fits `columns` at any width", () => {
  for (const pane of [20, 30, 44, 60, 80, 120]) {
    const columns = cardColumns(pane);
    for (const line of text(workflowBlock({ slug: "a-very-long-workflow-name", stages: [...RUNNING, ...RUNNING] }, columns, pane))) {
      assert.ok(line.length <= columns, `${pane}: "${line}" is ${line.length}`);
    }
  }
});

test("A run without members keeps the older bar, and a finished run keeps the words", () => {
  assert.equal(workflowBlock({ ...SLUG, stages: [{ name: "x", tone: "running" }] }, 40, 80), null);
  const old = sessionCard(item({ taskId: "t", run: run({ slug: "review", stages: [{ name: "Checks", tone: "passed" }, { name: "Review", tone: "running" }], stageIndex: 1 }) }), 60);
  assert.match(spansText(old.lines[1]!), /^review {2}█.*Review 2\/2$/);
  const done = sessionCard(item({ taskId: "t", run: run({ slug: "review", status: "completed", phase: "done", stages: RUNNING }) }), 80);
  assert.match(spansText(done.lines[1]!), /^review {2}█/, "a finished run with stages keeps the legacy bar");
  const bare = sessionCard(item({ taskId: "t", run: run({ slug: "review", status: "completed", phase: "done" }) }), 80);
  assert.equal(spansText(bare.lines[1]!), "review · done");
});

test("The card carries the block, then the rounds line", () => {
  const card = sessionCard(item({ taskId: "t", run: run({ slug: "no-mistakes-review", step: 2, of: 3, stages: RUNNING }) }), 100);
  const lines = card.lines.map((l) => spansText(l));
  assert.equal(lines[1], "no-mistakes-review");
  assert.equal(lines.at(-1), "rounds ●●○ R2/3");
  assert.equal(lines.length, 1 + 7 + 1);
});

test("The detail line is blocked-role only when something failed", () => {
  assert.equal(stageDetailLine(RUNNING, 80)[0]!.role, "meta");
});

test("A long detail line is cut to the card, not wrapped past it", () => {
  const lines = text(workflowBlock({ ...SLUG, stages: RUNNING }, 40, 44));
  assert.equal(lines.at(-1), "stage 3 · waiting on design", "counts give way before names");
});

test("The detail line names a failed stage with no failed member, and a stage not yet started", () => {
  assert.equal(spansText(stageDetailLine([stage("failed", m("a", "passed"), m("b", "passed"))], 60)), "stage 1 · ╳ failed · 2 of 2 reviewers in");
  assert.equal(spansText(stageDetailLine([stage("waiting", m("a", "waiting"), m("b", "waiting"))], 60)), "stage 1 · 0 of 2 reviewers in · waiting to start");
});

test("The run's reported stage index picks the current stage, in the narrow stack and the detail line", () => {
  const waiting = [stage("waiting", m("a", "waiting")), stage("waiting", m("b", "waiting")), stage("waiting", m("c", "waiting"))];
  assert.equal(text(workflowBlock({ ...SLUG, stages: waiting, stageIndex: 0 }, 60, 64)).at(-1), "stage 1 · 0 of 1 reviewers in · waiting to start");
  assert.equal(text(workflowBlock({ ...SLUG, stages: waiting, stageIndex: 0 }, 40, 44))[3], "○ a");
  assert.match(text(workflowBlock({ ...SLUG, stages: waiting, stageIndex: 9 }, 40, 44)).at(-1)!, /^stage 3/, "an invalid index is inferred");
});

test("An overflow row is padded to its column and counts the running and failed members it hides", () => {
  const five = [m("a", "running"), m("b", "running"), m("c", "running"), m("d", "running"), m("e", "failed")];
  const other = stage("waiting", m("w", "waiting"), m("x", "waiting"), m("y", "waiting"), m("zed", "waiting"));
  const lines = text(workflowBlock({ ...SLUG, stages: [stage("running", ...five), other] }, 41, 80));
  const more = lines.find((l) => l.includes("+2 more"))!;
  assert.ok(more.startsWith("  +2 more ⠹1 ✗1"), more);
  const header = lines[2]!;
  const zed = lines.find((l) => l.endsWith("○ zed"))!;
  assert.equal(cellWidth(zed.slice(0, zed.indexOf("○ zed"))), cellWidth(header.slice(0, header.indexOf("○ 2"))), "the fourth member sits under its own header");
});

test("Wide characters are measured in cells so later columns stay aligned", () => {
  assert.equal(cellWidth("界a"), 3);
  const stages = [stage("passed", m("界界界界界界界界界界", "passed")), stage("waiting", m("next", "waiting"))];
  const lines = text(workflowBlock({ ...SLUG, stages }, 40, 80));
  const row = lines.find((l) => l.includes("next"))!;
  const header = lines[2]!;
  assert.equal(cellWidth(row.slice(0, row.indexOf("○ next"))), cellWidth(header.slice(0, header.indexOf("○ 2"))));
  for (const l of lines) assert.ok(cellWidth(l) <= 40, l);
});

test("Five parallel reviewers: the detail line gives up its counts before it gives up their names", () => {
  const five = [m("alpha", "running"), m("bravo", "running"), m("carol", "running"), m("delta", "running"), m("echo", "running")];
  const line = spansText(stageDetailLine([stage("running", ...five)], 56));
  assert.equal(line, "stage 1 · waiting on alpha, bravo, carol, delta, echo");
  const rows = text(workflowBlock({ ...SLUG, stages: [stage("running", ...five)] }, 52, 56));
  assert.ok(rows.some((l) => l.includes("+2 more ⠹2")), "the overflow row counts the running members it hides");
});

test("A narrow column shortens the overflow wording before it drops the hidden counts", () => {
  const five = [m("a", "running"), m("b", "running"), m("c", "running"), m("d", "running"), m("e", "failed")];
  const lines = text(workflowBlock({ ...SLUG, stages: Array.from({ length: 5 }, () => stage("running", ...five)) }, 56, 60));
  assert.ok(lines.some((l) => l.includes("+2 ⠹1 ✗1")), lines.join("\n"));
});

test("A failure keeps the running members' names, and a wide-character name is cut by cells", () => {
  const stages = [stage("failed", m("a", "running"), m("b", "running"), m("c", "running"), m("d", "running"), m("e", "failed"))];
  assert.equal(spansText(stageDetailLine(stages, 80)), "stage 1 · ╳ e · 0 of 5 reviewers in · waiting on a, b, c, d");
  const wide = spansText(stageDetailLine([stage("running", m("界".repeat(40), "running"))], 30));
  assert.ok(cellWidth(wide) <= 30, wide);
});

test("A bound workflow with no run never draws wider than the line, however narrow", () => {
  const waiting = { ...item({ taskId: "mc-w", state: "running" }), workflow: { slug: "no-mistakes-review" } } as Parameters<typeof workflowLines>[0];
  for (const columns of [16, 20, 24, 40, 80]) {
    const lines = workflowLines(waiting, columns, columns + 4);
    assert.equal(lines.length, 1);
    assert.ok(spansText(lines[0]!).length <= columns, `${columns}: ${spansText(lines[0]!)}`);
  }
  assert.equal(spansText(workflowLines(waiting, 80, 84)[0]!), "no-mistakes-review · waiting to start");
});
