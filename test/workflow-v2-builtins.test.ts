import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { v1TwinOf, v2TwinOf } from "../src/shared/builtin-workflow.ts";
import type { PublishedWorkflowNode, WorkflowVersion } from "../src/shared/workflow.ts";
import { git, stepsV2 } from "./helpers/workflow-v2-steps.ts";
import { createV2Fixture } from "./helpers/workflow-v2.ts";
import { tempDir } from "./temp-root.mjs";

// The six workflows that ship with Mission Control, for V2. Phase 8 of docs/plans/workflows-v2.

const home = tempDir("mission-workflow-v2-builtins-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { WORKFLOWS_V2_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { BUILTIN_WORKFLOWS } = await import("../src/server/workflows/builtin-workflows.ts");
const { offeredWorkflows, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { createWorkflowLibraryStore } = await import("../src/server/workflow-engines/catalog.ts");
const { BUILTIN_WORKFLOWS_V2 } = await import("../src/server/workflows-v2/builtins.ts");
const { workflowStages } = await import("../src/shared/workflow-v2/walk.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

/**
 * Where V2's are not V1's, and why. A new difference fails the comparison below until V2's workflow
 * follows, or until it is written here with its reason.
 */
const DIFFERENCES: Record<string, string> = {
  description: "V1's text names its final gate, how it returns repairs and its evidence preflight. V2 has none of these.",
  completionPolicy: "V2 has no final gate. Local Inspector is a step, and the pull request is the last one.",
  evidenceReadinessPolicy: "V2 has no evidence preflight. A missing file is a note, and the judges decide.",
  "bindingDefaults.maxRepairRounds": "V1 freezes 5 in a version and puts the installation's limit over it. V2's version has that limit itself.",
  "bindingDefaults.judgeRepairPolicy": "The same for how often one judge may send work back.",
  "Pull Request.promptMarkdown": "V1's published versions keep the instructions they shipped with. V2's use today's, as a workflow of your own does.",
};

/** What a published version does, without the ids and positions each engine has of its own. */
function told(version: WorkflowVersion) {
  const member = (node: PublishedWorkflowNode): unknown => node.kind === "persona"
    ? { judge: node.persona, recheckAfterRepair: node.recheckAfterRepair ?? false }
    : node.kind === "check" ? { command: node.slot }
      : node.kind === "session_action" ? { step: node.action } : node.kind;
  const byId = new Map(version.graph.nodes.map((node) => [node.id, node]));
  return workflowStages(version.graph).map((stage) => stage.map(({ nodeId }) => member(byId.get(nodeId)!)));
}

test("each V2 built-in follows V1's newest version, but for the differences above", () => {
  assert.deepEqual(BUILTIN_WORKFLOWS_V2.map((v2) => v1TwinOf(v2.definition.id)), BUILTIN_WORKFLOWS.map((v1) => v1.definition.id));
  const found = new Set<string>();
  /** Every place where two values differ, by its path. */
  const compare = (path: string, one: unknown, other: unknown): void => {
    if (JSON.stringify(one) === JSON.stringify(other)) return;
    if (one && other && typeof one === "object" && typeof other === "object" && !Array.isArray(one)) {
      for (const key of new Set([...Object.keys(one), ...Object.keys(other)])) {
        compare(path ? `${path}.${key}` : key, (one as Record<string, unknown>)[key], (other as Record<string, unknown>)[key]);
      }
    } else found.add(path);
  };
  for (const [index, { definition: v1, versions }] of BUILTIN_WORKFLOWS.entries()) {
    const { definition: v2, versions: [...mine] } = BUILTIN_WORKFLOWS_V2[index]!;
    const [theirs, ours] = [versions.at(-1)!, mine.at(-1)!];
    compare("name", v1.name, v2.name);
    compare("description", v1.description, v2.description);
    // What a new binding starts with. A version of V1's says something older, which its store replaces.
    assert.deepEqual(v2.bindingDefaults, v1.bindingDefaults, `${v1.name} starts with other limits`);
    for (const key of ["completionPolicy", "resumptionPolicy", "evidenceReadinessPolicy"] as const) {
      if (JSON.stringify(theirs[key]) !== JSON.stringify(ours[key])) found.add(key);
    }
    compare("bindingDefaults", theirs.bindingDefaults, ours.bindingDefaults);
    const [expected, actual] = [told(theirs), told(ours)];
    assert.deepEqual(actual.map((stage) => stage.length), expected.map((stage) => stage.length), `${v1.name} has other stages`);
    expected.forEach((stage, at) => stage.forEach((member, position) => {
      const step = (member as { step?: { name: string } }).step;
      const other = actual[at]![position] as { step?: unknown };
      if (step) compare(step.name, step, other.step);
      else assert.deepEqual(other, member, `${v1.name}, stage ${at + 1}`);
    }));
  }
  assert.deepEqual([...found].sort(), Object.keys(DIFFERENCES).sort());
});

test("a published version never changes: a change is a new version", () => {
  // When this fails, put the versions here back as they were and add a new one with your change.
  const bytes = (version: WorkflowVersion): string => createHash("sha256").update(JSON.stringify(version)).digest("hex").slice(0, 16);
  assert.deepEqual(Object.fromEntries(BUILTIN_WORKFLOWS_V2.flatMap(({ versions }) => versions.map((version) => [version.id, bytes(version)]))), {
    "builtin-workflow-v2:no-mistakes-review@1": "14ceebc454da9fb4",
    "builtin-workflow-v2:general-review@1": "b1d3215444176767",
    "builtin-workflow-v2:bug-fix-review@1": "7bd24e7eab44b07b",
    "builtin-workflow-v2:plan-validation@1": "f645339023378918",
    "builtin-workflow-v2:local-plan-validation@1": "c9f1a4b281d0e292",
    "builtin-workflow-v2:documentation-review@1": "890258e775c3c8de",
  });
});

test("an id says which engine runs it, and one that is no built-in has no twin", () => {
  const [v1, v2] = ["builtin-workflow:general-review", "builtin-workflow-v2:general-review"];
  assert.deepEqual([v2TwinOf(v1), v1TwinOf(v2), v2TwinOf(v2), v1TwinOf(v1), v2TwinOf("w-1"), v1TwinOf("w-1")], [v2, v1, null, null, null, null]);
});

test("lists show the V2 built-ins only while the flag is on, or where one is chosen", () => {
  const store = createWorkflowLibraryStore();
  const listed = () => offeredWorkflows(store.listWorkflows()).filter((row) => row.engine === "v2").map((row) => row.id);
  const all = BUILTIN_WORKFLOWS_V2.map(({ definition }) => definition.id).sort();
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled: true });
  assert.deepEqual(listed().sort(), all);
  // The two have the same names, and V1's comes first.
  assert.deepEqual(store.listWorkflows().filter((row) => row.name === "General Review").map((row) => row.engine ?? "v1"), ["v1", "v2"]);
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled: false });
  assert.deepEqual(listed(), []);
  patchWorkflowPolicy({ kindWorkflowDefaults: { ship: "builtin-workflow-v2:general-review" } });
  assert.deepEqual(listed(), ["builtin-workflow-v2:general-review"]);
  patchWorkflowPolicy({ kindWorkflowDefaults: {} });
  // Whatever a list shows, a binding or a run can always name one.
  assert.equal(store.getWorkflowVersionById("builtin-workflow-v2:general-review@1")?.version, 1);
});

test("a round limit you set on a V1 built-in counts for V2's until you set one there", () => {
  const [v1, v2] = ["builtin-workflow:bug-fix-review", "builtin-workflow-v2:bug-fix-review"];
  const store = createWorkflowLibraryStore();
  const limits = (id: string) => {
    const { bindingDefaults, shippedMaxRepairRounds } = store.getWorkflow(id)!;
    // The version says the same, because that is what a binding reads.
    assert.deepEqual(store.getWorkflowVersionById(`${id}@1`)!.bindingDefaults.maxRepairRounds, bindingDefaults.maxRepairRounds);
    return [bindingDefaults.maxRepairRounds, bindingDefaults.judgeRepairPolicy?.maxRounds, shippedMaxRepairRounds];
  };
  const set = (id: string, rounds: number | null, judge?: number | null) => {
    const result = store.setBuiltinRoundLimit(id, rounds, 1, judge === undefined ? undefined : judge === null ? null : { maxRounds: judge, exhaustion: "skip" });
    assert.ok(result.ok);
  };
  assert.deepEqual([limits(v1), limits(v2)], [[15, 5, undefined], [15, 5, undefined]]);
  set(v1, 8, 2);
  assert.deepEqual([limits(v1), limits(v2)], [[8, 2, 15], [8, 2, undefined]], "V2 follows, and has nothing of its own to reset");
  // Saving V2's limits as they are is no choice of yours.
  set(v2, 8, 2);
  set(v1, 9);
  assert.deepEqual(limits(v2), [9, 2, undefined]);
  set(v2, 4);
  assert.deepEqual([limits(v1), limits(v2)], [[9, 2, 15], [4, 2, 9]]);
  // It stays yours when V1's happens to pass through the same number.
  set(v1, 4);
  set(v2, 4);
  set(v1, 6);
  assert.deepEqual(limits(v2), [4, 2, 6]);
  set(v2, null);
  assert.deepEqual(limits(v2), [6, 2, undefined], "reset follows V1 again");
  set(v1, null, null);
  assert.deepEqual([limits(v1), limits(v2)], [[15, 5, undefined], [15, 5, undefined]]);
});

/** What this session's repository has no use for, or left behind, as its run says it. */
const NOTES: Record<string, { result: string; notes: string[] }> = {
  "No-Mistakes Review (High Rigor)": { result: "passed_with_notes", notes: [
    "CodeRabbit was skipped. Neither root .coderabbit.yaml nor .coderabbit.config.ts exists.",
    "Local Inspector was skipped. Its preview is off.",
  ] },
  "Local Plan Validation": { result: "passed", notes: ["app: some files aren't committed."] },
};

for (const { definition, versions } of BUILTIN_WORKFLOWS_V2) {
  test(`${definition.name} publishes and runs to its end`, async () => {
    const f = await stepsV2([["Ann"]], { bind: { workflowVersionId: versions.at(-1)!.id } });
    for (const slot of ["typecheck", "test", "lint", "documentation"] as const) f.setCommand(slot, ["true"]);
    assert.equal(f.workflows.validateDraft(definition).valid, true);
    const copy = f.workflows.insertWorkflow({
      ...definition, id: `copy-${definition.id}`, name: `My ${definition.name}`, normalizedName: `my ${definition.normalizedName}`, createdAt: 1, updatedAt: 1,
    });
    assert.ok(copy.ok);
    assert.ok(f.workflows.publishWorkflow(copy.workflow.id, 1, `version-${definition.id}`, 1).ok, "its draft can be published");

    await f.submit();
    const asked: string[][] = [];
    for (let turns = 0; f.run().state !== "finished" && turns < 12; turns += 1) {
      await f.commandsDone();
      const open = [...f.judges.open];
      if (open.length > 0) {
        asked.push(open);
        f.judges.pass(...open);
      }
      await f.pass(11_000);
      if (f.run().state === "step") await f.turn(() => {
        if (git(f.repo, "status", "--porcelain")) git(f.repo, "commit", "-qam", "work");
        f.github.put(f.repo);
      });
    }
    const { result, notes } = NOTES[definition.name] ?? { result: "passed", notes: [] };
    assert.deepEqual([f.run().state, f.run().result, f.run().notes], ["finished", result, notes]);
    const judges = told(versions.at(-1)!).map((stage) => stage.flatMap((member) => (member as { judge?: { name: string } }).judge?.name ?? [])).filter((stage) => stage.length > 0);
    assert.deepEqual(asked, judges, "every group of judges was asked, in order");
    assert.equal(f.registry.pendingReviews(f.session().id).length, 0, "nobody is asked anything");
  });
}
