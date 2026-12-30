import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkflowBinding, WorkflowEngine } from "../src/shared/workflow.ts";
import type { Session } from "../src/shared/types.ts";
import { v2DoorClosed } from "../src/shared/workflow-v2/doors.ts";
import {
  enginesShown, pickableWorkflows, v2CanRun, workflowNeedsForeman, workflowOptionLabel, type WorkflowPick,
} from "../src/web/workflows/pickable.ts";
import { workflowBindingSelection } from "../src/web/workflows/WorkflowBindingDialog.tsx";

const workflow = (id: string, engine: WorkflowEngine | undefined, over: Record<string, unknown> = {}) => ({
  id, name: id, engine, archivedAt: null as number | null, currentVersionId: `${id}@1` as string | null, publishedVersion: 1 as number | null, ...over,
});
const all = [workflow("one", undefined), workflow("two", "v2")];
const ids = (pick: WorkflowPick, v2On: boolean, chosenId: string | null = null, from = all): string[] =>
  pickableWorkflows(from, { pick, v2On, chosenId }).map((item) => item.id);

test("binding a session offers V2 workflows only while the flag is on", () => {
  assert.deepEqual(ids("bind", true), ["one", "two"]);
  assert.deepEqual(ids("bind", false), ["one"]);
});

test("a task's picker offers V2 once its doors are open, and not before", () => {
  const open = { task: ["taskLaunch"], local_plan: ["taskLaunch", "localPlan"], ensemble: ["ensemble"] } as const;
  for (const [pick, doors] of Object.entries(open) as Array<[keyof typeof open, readonly (typeof open)[keyof typeof open][number][]]>) {
    const canRun = doors.every((door) => v2DoorClosed(door) === null);
    assert.equal(v2CanRun(pick), canRun, pick);
    assert.deepEqual(ids(pick, true), canRun ? ["one", "two"] : ["one"], pick);
    assert.deepEqual(ids(pick, false), ["one"], pick);
  }
});

test("a V2 workflow that is already chosen stays, whatever the flag and the doors say", () => {
  for (const pick of ["bind", "task", "local_plan", "ensemble"] as const) {
    assert.deepEqual(ids(pick, false, "two"), ["one", "two"], pick);
    assert.deepEqual(ids(pick, false, "one"), ["one"], pick);
  }
});

test("only a V1 workflow needs Foreman to launch a task", () => {
  assert.equal(workflowNeedsForeman(all, "one"), true);
  assert.equal(workflowNeedsForeman(all, "two"), false);
  assert.equal(workflowNeedsForeman(all, null), false);
  assert.equal(workflowNeedsForeman(all, "gone"), true, "one that can't be found is treated as it always was");
});

test("archived and unpublished workflows are never offered, not even when chosen", () => {
  const from = [
    workflow("archived", "v2", { archivedAt: 1 }),
    workflow("draft", "v2", { currentVersionId: null, publishedVersion: null }),
    workflow("unresolved", "v1", { publishedVersion: null }),
    workflow("old", "v1", { archivedAt: 1 }),
  ];
  for (const { id } of from) assert.deepEqual(ids("bind", true, id, from), [], id);
});

test("an option says which engine it is, in text", () => {
  assert.equal(workflowOptionLabel(workflow("Ship", "v2")), "Ship (V2) · v1");
  assert.equal(workflowOptionLabel(workflow("Ship", undefined)), "Ship · v1");
});

test("the engines are told apart while the flag is on, or once something of yours uses V2", () => {
  assert.equal(enginesShown(false, all.slice(0, 1)), false);
  assert.equal(enginesShown(true, []), true);
  assert.equal(enginesShown(false, all), true);
  assert.equal(enginesShown(false, [{ engine: "v2", builtin: true }]), false, "a built-in isn't yours");
});

test("a V2 workflow whose run is over is still the session's workflow", () => {
  const session = { id: "s" } as Session;
  const paused = (id: string) => ({ id, sessionId: "s", workflowVersionId: "two@1", state: "paused" }) as WorkflowBinding;
  assert.equal(workflowBindingSelection([paused("v2-b")], session, "two@1").existing?.id, "v2-b");
  assert.equal(workflowBindingSelection([paused("v2-b")], session, "one@1").conflict?.id, "v2-b");
  // V1's paused binding belongs to a conversation that moved on, so it has to be reattached.
  assert.deepEqual(workflowBindingSelection([paused("b")], session, "two@1"), { existing: undefined, conflict: undefined });
});
