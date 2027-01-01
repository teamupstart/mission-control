import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import type { WorkflowVersion } from "../src/shared/workflow.ts";
import { EngineComparisonTable } from "../src/web/components/EngineComparisonCard.tsx";
import { tempDir } from "./temp-root.mjs";

// **V2 next to V1** in Settings: the same numbers for both engines, on a small made-up history.
// Phase 8 of docs/plans/workflows-v2.

const home = tempDir("mission-workflow-v2-comparison-");
process.env.MISSION_HOME = home;
const { closeDb, openDb } = await import("../src/server/db.ts");
const { compareEngines } = await import("../src/server/workflow-engines/comparison.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const db = openDb();
const MINUTE = 60_000;
const insert = (table: string, row: Record<string, string | number | null>) =>
  db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));

/** Two judges, a Command and the pull request. Both engines' runs are on it. */
const version = {
  graph: {
    edges: [],
    nodes: [
      { id: "ann", kind: "persona" }, { id: "ben", kind: "persona" }, { id: "tests", kind: "check" },
      { id: "retro", kind: "session_action", action: { completion: { kind: "session_turn" } } },
      { id: "pr", kind: "session_action", action: { completion: { kind: "pull_request" } } },
    ],
  },
} as unknown as WorkflowVersion;
const compare = () => compareEngines((id) => id === "v" ? version : null);
const EMPTY = { runs: 0, finished: 0, neededYou: 0, pullRequests: 0, msToPullRequest: null, roundsPerRun: null, judges: 0, judgesLeftOut: 0 };

type Row = { node: string; round?: number; outcome?: "passed" | "failed" | "skipped"; at?: number | null };

function v1Run(id: string, over: { status?: string; phase?: string; rounds?: number; nodes?: Row[]; events?: [string, object?][] } = {}): void {
  insert("workflow_runs", {
    id, binding_id: "b", workflow_version_id: "v", status: over.status ?? "completed", current_phase: over.phase ?? "completed", max_repair_rounds: 5,
    trigger_source: "manual", trigger_key: id, started_at: 0, updated_at: 0,
  });
  for (let round = 1; round <= (over.rounds ?? 1); round += 1) {
    insert("workflow_submissions", {
      id: `${id}-${round}`, run_id: id, round, mode: "full", trigger_source: "manual", trigger_key: `${id}-${round}`, evidence_fingerprint: "",
      context_json: "{}", evidence_json: "{}", status: "completed", created_at: 0, updated_at: 0,
    });
  }
  for (const { node, round = 1, outcome = "passed", at = 0 } of over.nodes ?? []) {
    insert("workflow_node_attempts", {
      id: `${id}-${round}-${node}`, submission_id: `${id}-${round}`, node_id: node, attempt: 1, state: "completed", input_fingerprint: "", created_at: 0, updated_at: 0,
      output_json: outcome === "skipped" ? JSON.stringify(node === "ann" ? { disabled: true } : { judgeRepairSkip: { round } }) : "{}", finished_at: at,
    });
  }
  for (const [kind, payload] of over.events ?? []) insert("workflow_events", { run_id: id, ts: 0, event_kind: kind, payload_json: JSON.stringify(payload ?? {}) });
}

function v2Run(id: string, over: { state?: string; rounds?: number; nodes?: Row[]; events?: string[] } = {}): void {
  insert("workflow2_runs", {
    id, binding_id: `b-${id}`, workflow_version_id: "v", state: over.state ?? "finished", round: over.rounds ?? 1, members_json: "{}", created_at: 0, updated_at: 0,
  });
  for (const { node, round = 1, outcome = "passed", at = 0 } of over.nodes ?? []) {
    insert("workflow2_results", {
      id: `${id}-${round}-${node}`, run_id: id, round, node_id: node, kind: "judge", state: "done", outcome, created_at: 0, updated_at: 0, finished_at: at,
    });
  }
  (over.events ?? []).forEach((kind, index) =>
    insert("workflow2_events", { id: `${id}-${index}`, binding_id: `b-${id}`, run_id: id, kind, text: "", created_at: 0 }));
}

beforeEach(() => {
  db.exec("PRAGMA foreign_keys = OFF");
  for (const table of ["workflow_runs", "workflow_submissions", "workflow_node_attempts", "workflow_events", "workflow2_runs", "workflow2_results", "workflow2_events"]) {
    db.exec(`DELETE FROM ${table}`);
  }
});

test("without a history there is nothing to compare", () => {
  assert.deepEqual(compare(), { v1: EMPTY, v2: EMPTY });
});

test("the same history gives both engines the same numbers", () => {
  const passed = (at: number): Row[] => [{ node: "ann" }, { node: "ben" }, { node: "tests" }, { node: "retro", at: 1 }, { node: "pr", at }];
  // Three finished runs with a pull request, one of them after two rounds, and one that is still going.
  for (const run of [v1Run, v2Run]) {
    run("one", { nodes: passed(10 * MINUTE) });
    run("two", { rounds: 2, nodes: [{ node: "ann", outcome: "failed" }, { node: "ann", round: 2 }, { node: "ben", round: 2, outcome: "skipped" }, { node: "pr", round: 2, at: 50 * MINUTE }] });
    run("three", { rounds: 3, nodes: [{ node: "ann", outcome: "skipped" }, { node: "ann", round: 2 }, { node: "pr", at: 20 * MINUTE }] });
  }
  v1Run("going", { status: "running", rounds: 4, nodes: [{ node: "ann" }], events: [["persona_infrastructure_exhausted"]] });
  v2Run("going", { state: "judging", rounds: 4, nodes: [{ node: "ann" }], events: ["card_opened"] });
  const expected = {
    runs: 4, finished: 3, neededYou: 1, pullRequests: 3,
    // The middle time, so one run that was left overnight doesn't decide it.
    msToPullRequest: 20 * MINUTE,
    // Finished runs only.
    roundsPerRun: 2,
    // A judge counts once for each run, and as left out when any round left it out.
    judges: 6, judgesLeftOut: 2,
  };
  assert.deepEqual(compare(), { v1: expected, v2: expected });
});

test("an even number of pull requests takes the time between the middle two", () => {
  v2Run("one", { nodes: [{ node: "pr", at: 10 * MINUTE }] });
  v2Run("two", { nodes: [{ node: "pr", at: 30 * MINUTE }] });
  assert.equal(compare().v2.msToPullRequest, 20 * MINUTE);
});

test("V1 needed you when it blocked, however it ended after that", () => {
  v1Run("blocked", { status: "blocked" });
  v1Run("resolved", { events: [["repair_rounds_granted"]] });
  v1Run("gate", { events: [["workflow_completion_blocked", { runStatus: "blocked" }]] });
  v1Run("only waited", { events: [["workflow_completion_blocked", { runStatus: "waiting_for_pr" }], ["submission_created"]] });
  assert.deepEqual([compare().v1.runs, compare().v1.neededYou], [4, 3]);
});

test("a V2 member its run never got to is no judge that was left out", () => {
  v2Run("stopped", { state: "stopped", nodes: [{ node: "ann", outcome: "failed" }, { node: "ben", outcome: "skipped", at: null }] });
  assert.deepEqual([compare().v2.judges, compare().v2.judgesLeftOut], [1, 0]);
});

test("a run whose workflow is gone still counts as a run", () => {
  v2Run("orphan", { nodes: [{ node: "ann" }] });
  assert.deepEqual(compareEngines(() => null).v2, { ...EMPTY, runs: 1, finished: 1, roundsPerRun: 1 });
});

test("Settings shows the numbers side by side, and a dash where there is none", () => {
  v1Run("one", { rounds: 3, nodes: [{ node: "ann", outcome: "skipped" }, { node: "ben" }, { node: "pr", at: 95 * MINUTE }] });
  const html = renderToStaticMarkup(React.createElement(EngineComparisonTable, { comparison: compare() }));
  // The hint of each row is in the markup too, right after its label.
  const text = html.replace(/<span[^>]*class="tt-desc"[^>]*>.*?<\/span>/g, "").replace(/<\/t[hd]>/g, "|").replace(/<\/tr>/g, "\n").replace(/<[^>]+>/g, "").trim();
  assert.deepEqual(text.split("\n"), [
    "Kept runs|V1|V2|",
    "Runs finished|1 of 1 (100%)|-|",
    "Needed you|0 of 1 (0%)|-|",
    "Time to the pull request|1 h 35 min|-|",
    "Rounds per run|3.0|-|",
    "Judges skipped or off|1 of 2 (50%)|-|",
  ]);
});
