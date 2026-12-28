import { shareWorkflowUnit } from "./helpers/workflow-ownership.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { WorkflowManagerOptions } from "../src/server/workflows/manager.ts";
import type { WorkflowDefinition, WorkflowVersion, WorkflowVersionMetadata } from "../src/shared/workflow.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-builtin-round-limit-");
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { WorkflowStore, clearWorkflowTables } = await import("../src/server/workflows/store.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { freezeWorkflowRunIntent } = await import("../src/server/workflows/intent-fingerprint.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { BUILTIN_WORKFLOWS } = await import("../src/server/workflows/builtin-workflows.ts");
const {
  BUG_FIX_REVIEW_WORKFLOW_ID,
  builtinWorkflowId,
  DOCUMENTATION_REVIEW_WORKFLOW_ID,
  GENERAL_REVIEW_WORKFLOW_SLUG,
  LOCAL_PLAN_VALIDATION_WORKFLOW_ID,
  NO_MISTAKES_REVIEW_WORKFLOW_ID,
  PLAN_VALIDATION_WORKFLOW_ID,
} = await import("../src/shared/builtin-workflow.ts");
const { WORKFLOW_LIMITS } = await import("../src/shared/workflow.ts");

const db = openDb();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const shipped = BUILTIN_WORKFLOWS.find((builtin) => builtin.definition.id === NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
const SHIPPED_ROUNDS = shipped.definition.bindingDefaults.maxRepairRounds;
const shippedVersions = shipped.versions.map((version) => ({
  ...version,
  bindingDefaults: {
    ...version.bindingDefaults,
    maxRepairRounds: SHIPPED_ROUNDS,
    judgeRepairPolicy: shipped.definition.bindingDefaults.judgeRepairPolicy,
  },
}));

function fixture(options?: WorkflowManagerOptions) {
  clearWorkflowTables(db);
  const registry = new Registry();
  const store = new WorkflowStore(db);
  const personas = new PersonaManager(registry, store);
  const workflows = new WorkflowManager(registry, store, options);
  const app = buildApp({
    registry,
    reviews: null as never,
    tasks: null as never,
    queues: null as never,
    personas,
    workflows,
  });
  const request = (path: string, init?: RequestInit) => app.request(path, {
    ...init,
    headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...init?.headers },
  });
  const putRounds = (id: string, body: unknown) => request(`/api/workflows/${id}/round-limit`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
  return { request, putRounds, registry, store, workflows };
}

/** Everything about a built-in except the round budget, which is the one field allowed to move. */
function withoutRounds<T extends { bindingDefaults: { maxRepairRounds: number } }>(item: T) {
  const { maxRepairRounds: _rounds, ...bindingDefaults } = item.bindingDefaults;
  const { updatedAt: _updatedAt, shippedMaxRepairRounds: _shipped, ...rest } = item as T & {
    updatedAt?: number;
    shippedMaxRepairRounds?: number;
  };
  return { ...rest, bindingDefaults };
}

test("an unchanged built-in reads exactly as shipped", () => {
  const { store } = fixture();
  assert.deepEqual(store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID), shipped.definition);
  assert.equal(store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)?.shippedMaxRepairRounds, undefined);
  assert.deepEqual(
    store.listWorkflowVersions(NO_MISTAKES_REVIEW_WORKFLOW_ID),
    [...shippedVersions].reverse(),
  );
});

test("a built-in's round limit reaches its definition and every version, and nothing else moves", () => {
  const { store } = fixture();
  const result = store.setBuiltinRoundLimit(NO_MISTAKES_REVIEW_WORKFLOW_ID, 9, 1_000);
  assert.equal(result.ok, true);

  const definition = store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  assert.equal(definition.bindingDefaults.maxRepairRounds, 9);
  assert.equal(definition.shippedMaxRepairRounds, SHIPPED_ROUNDS);
  assert.equal(definition.updatedAt, 1_000);
  assert.deepEqual(withoutRounds(definition), withoutRounds(shipped.definition));
  assert.equal(
    store.listWorkflows().find((workflow) => workflow.id === NO_MISTAKES_REVIEW_WORKFLOW_ID)
      ?.bindingDefaults.maxRepairRounds,
    9,
  );

  for (const version of shippedVersions) {
    for (const read of [
      store.getWorkflowVersionById(version.id),
      store.getWorkflowVersion(NO_MISTAKES_REVIEW_WORKFLOW_ID, version.version),
      store.listWorkflowVersions(NO_MISTAKES_REVIEW_WORKFLOW_ID).find((item) => item.id === version.id),
    ]) {
      assert.ok(read, `version ${version.version} still resolves`);
      assert.equal(read.bindingDefaults.maxRepairRounds, 9);
      // Graph, completion, resumption, evidence policy, trigger and delivery are as shipped.
      assert.deepEqual(withoutRounds(read), withoutRounds(version));
    }
  }

  // Other built-ins keep their own shipped value.
  for (const other of BUILTIN_WORKFLOWS.filter((builtin) => builtin !== shipped)) {
    assert.deepEqual(store.getWorkflow(other.definition.id), other.definition);
  }
});

test("null or the shipped value restores the shipped built-in, and every later read is dated by the reset", () => {
  const { store } = fixture();
  store.setBuiltinRoundLimit(NO_MISTAKES_REVIEW_WORKFLOW_ID, 12, 1_000);
  const reset = store.setBuiltinRoundLimit(NO_MISTAKES_REVIEW_WORKFLOW_ID, null, 2_000);
  assert.equal(reset.ok, true);
  assert.equal(reset.ok && reset.workflow.updatedAt, 2_000, "a reset dates the change it made");
  // A refetch after the reset must not fall back to the shipped `updatedAt`, or an editor that
  // compares definition timestamps would keep the rounds it held before the reset.
  const reread = store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  assert.equal(reread.updatedAt, 2_000);
  assert.equal(
    store.listWorkflows().find((workflow) => workflow.id === NO_MISTAKES_REVIEW_WORKFLOW_ID)?.updatedAt,
    2_000,
  );
  assert.equal(store.summary(reread).updatedAt, 2_000);
  assert.deepEqual({ ...reread, updatedAt: shipped.definition.updatedAt }, shipped.definition);
  assert.deepEqual(
    store.listWorkflowVersions(NO_MISTAKES_REVIEW_WORKFLOW_ID),
    [...shippedVersions].reverse(),
    "the versions are exactly as shipped again",
  );

  store.setBuiltinRoundLimit(NO_MISTAKES_REVIEW_WORKFLOW_ID, 12, 3_000);
  store.setBuiltinRoundLimit(NO_MISTAKES_REVIEW_WORKFLOW_ID, SHIPPED_ROUNDS, 4_000);
  const shippedAgain = store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  assert.equal(shippedAgain.updatedAt, 4_000);
  assert.deepEqual({ ...shippedAgain, updatedAt: shipped.definition.updatedAt }, shipped.definition);
  assert.equal(
    db.prepare(`SELECT max_repair_rounds AS n FROM workflow_builtin_round_limits WHERE workflow_id = ?`)
      .get(NO_MISTAKES_REVIEW_WORKFLOW_ID)?.n,
    null,
    "the shipped value is stored as no count, so a later build's default is followed",
  );
});

test("unreadable built-in repair overrides fall back without losing the valid limit", () => {
  const { store } = fixture();
  db.prepare(
    `INSERT INTO workflow_builtin_round_limits (workflow_id, max_repair_rounds, updated_at) VALUES (?, 99, 1)`,
  ).run(NO_MISTAKES_REVIEW_WORKFLOW_ID);
  assert.deepEqual(store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID), shipped.definition);

  const savedRounds = 8;
  db.prepare(`UPDATE workflow_builtin_round_limits
    SET max_repair_rounds = ?, judge_repair_policy_json = ?, updated_at = 2
    WHERE workflow_id = ?`).run(savedRounds, '{"maxRounds":', NO_MISTAKES_REVIEW_WORKFLOW_ID);
  const defaults = store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)?.bindingDefaults;
  assert.equal(defaults?.maxRepairRounds, savedRounds);
  assert.deepEqual(defaults?.judgeRepairPolicy, { maxRounds: 5, exhaustion: "skip" });
});

test("the round-limit route saves a built-in's rounds and refuses everything else", async () => {
  const { request, putRounds } = fixture();

  const saved = await putRounds(NO_MISTAKES_REVIEW_WORKFLOW_ID, { maxRepairRounds: 8 });
  assert.equal(saved.status, 200);
  const body = await saved.json() as { workflow: WorkflowDefinition; summary: { id: string } };
  assert.equal(body.workflow.bindingDefaults.maxRepairRounds, 8);
  assert.equal(body.workflow.shippedMaxRepairRounds, SHIPPED_ROUNDS);
  assert.equal(body.summary.id, NO_MISTAKES_REVIEW_WORKFLOW_ID);

  const detail = await (await request(`/api/workflows/${NO_MISTAKES_REVIEW_WORKFLOW_ID}`)).json() as {
    workflow: WorkflowDefinition;
    versions: WorkflowVersionMetadata[];
  };
  assert.equal(detail.workflow.bindingDefaults.maxRepairRounds, 8);
  assert.ok(detail.versions.every((version) => version.bindingDefaults.maxRepairRounds === 8));

  // The schema is the whole of what may change: any other field is refused, not ignored.
  for (const bad of [
    { maxRepairRounds: 8, triggerMode: "manual" },
    { maxRepairRounds: 8, bindingDefaults: { deliveryMode: "preview" } },
    { maxRepairRounds: 0 },
    { maxRepairRounds: WORKFLOW_LIMITS.repairRoundsMax + 1 },
    { maxRepairRounds: 2.5 },
    {},
  ]) {
    assert.equal((await putRounds(NO_MISTAKES_REVIEW_WORKFLOW_ID, bad)).status, 400, JSON.stringify(bad));
  }

  // The draft route still refuses a built-in, rounds included.
  const patched = await request(`/api/workflows/${NO_MISTAKES_REVIEW_WORKFLOW_ID}`, {
    method: "PATCH",
    body: JSON.stringify({
      expectedDraftRevision: detail.workflow.draftRevision,
      bindingDefaults: { ...detail.workflow.bindingDefaults, maxRepairRounds: 3 },
    }),
  });
  assert.equal(patched.status, 409);
  assert.equal((await patched.json() as { code: string }).code, "workflow_builtin");

  const reset = await putRounds(NO_MISTAKES_REVIEW_WORKFLOW_ID, { maxRepairRounds: null });
  assert.equal(reset.status, 200);
  const resetBody = await reset.json() as { workflow: WorkflowDefinition };
  assert.equal(resetBody.workflow.bindingDefaults.maxRepairRounds, SHIPPED_ROUNDS);
  assert.equal(resetBody.workflow.shippedMaxRepairRounds, undefined);
});

test("the round-limit route is for built-ins only", async () => {
  const { request, putRounds } = fixture();
  const created = await (await request("/api/workflows", {
    method: "POST",
    body: JSON.stringify({ name: "Mine" }),
  })).json() as { workflow: { id: string } };
  const mine = await putRounds(created.workflow.id, { maxRepairRounds: 8 });
  assert.equal(mine.status, 409);
  const body = await mine.json() as { code: string; error: string };
  assert.equal(body.code, "workflow_not_builtin");
  assert.match(body.error, /edit this workflow's draft/);
  assert.equal((await putRounds("no-such-workflow", { maxRepairRounds: 8 })).status, 404);
});

test("a new binding of a built-in starts from the saved rounds; an existing one keeps its own", () => {
  const { registry, workflows } = fixture();
  const session = (id: string): DiscoveredSession => ({
    syntheticId: id, agent: "claude", name: id, nameSource: "process",
    cwd: `/repo-${id}`, gitBranch: "feature", gitRoot: `/repo-${id}`, repoRoot: `/repo-${id}`,
    pid: 1, tty: `tty-${id}`, terminals: [], startedAt: 1,
  } as DiscoveredSession);
  registry.applyDiscovery([session("before"), session("after")]);
  const versionId = shipped.definition.currentVersionId!;
  const bind = (sessionId: string) => workflows.createBinding({
    workflowVersionId: versionId,
    sessionId,
    triggerMode: "manual",
    deliveryMode: "preview",
  });

  const before = bind("before");
  assert.equal(before.ok, true);
  assert.equal(before.ok && before.value.maxRepairRounds, SHIPPED_ROUNDS);
  assert.deepEqual(before.ok && before.value.judgeRepairPolicy, { maxRounds: 5, exhaustion: "skip" });

  const saved = workflows.setBuiltinRoundLimit(NO_MISTAKES_REVIEW_WORKFLOW_ID, 11);
  assert.equal(saved.ok, true);
  const version: WorkflowVersion | null = workflows.store.getWorkflowVersionById(versionId);
  assert.equal(version?.bindingDefaults.maxRepairRounds, 11);

  const later = bind("after");
  assert.equal(later.ok, true);
  assert.equal(later.ok && later.value.maxRepairRounds, 11);
  assert.equal(
    before.ok && workflows.store.getBinding(before.value.id)?.maxRepairRounds,
    SHIPPED_ROUNDS,
    "a binding copies its budget when it is created",
  );
});

test("every shipped built-in saves and reads back its own rounds, at both accepted endpoints", async () => {
  const { putRounds, request } = fixture();
  assert.ok(BUILTIN_WORKFLOWS.length > 1, "the catalog ships more than one built-in");
  for (const builtin of BUILTIN_WORKFLOWS) {
    const id = builtin.definition.id;
    const shippedRounds = builtin.definition.bindingDefaults.maxRepairRounds;
    for (const rounds of [WORKFLOW_LIMITS.repairRoundsMin, WORKFLOW_LIMITS.repairRoundsMax]) {
      const saved = await putRounds(id, { maxRepairRounds: rounds });
      assert.equal(saved.status, 200, `${builtin.definition.name} accepts ${rounds}`);
      const detail = await (await request(`/api/workflows/${encodeURIComponent(id)}`)).json() as {
        workflow: WorkflowDefinition;
        versions: WorkflowVersionMetadata[];
      };
      assert.equal(detail.workflow.bindingDefaults.maxRepairRounds, rounds, `${builtin.definition.name} reads back ${rounds}`);
      assert.equal(detail.workflow.shippedMaxRepairRounds, rounds === shippedRounds ? undefined : shippedRounds);
      assert.ok(
        detail.versions.every((version) => version.bindingDefaults.maxRepairRounds === rounds),
        `every version of ${builtin.definition.name} carries ${rounds}`,
      );
      assert.equal(
        db.prepare(`SELECT max_repair_rounds AS n FROM workflow_builtin_round_limits WHERE workflow_id = ?`)
          .get(id)?.n ?? shippedRounds,
        rounds,
        `${builtin.definition.name} persisted ${rounds}`,
      );
    }
  }
  // Each built-in kept its own value: the last save for every one of them was the maximum.
  for (const builtin of BUILTIN_WORKFLOWS) {
    const detail = await (await request(`/api/workflows/${encodeURIComponent(builtin.definition.id)}`)).json() as {
      workflow: WorkflowDefinition;
    };
    assert.equal(detail.workflow.bindingDefaults.maxRepairRounds, WORKFLOW_LIMITS.repairRoundsMax);
  }
});

test("all six built-in workflows ship their per-workflow round and per-judge limits immediately for new bindings", () => {
  const { registry, workflows } = fixture();
  const expected = new Map<string, { maxRepairRounds: number; judgeRepairPolicy: { maxRounds: number; exhaustion: "skip" } }>([
    [NO_MISTAKES_REVIEW_WORKFLOW_ID, { maxRepairRounds: 15, judgeRepairPolicy: { maxRounds: 5, exhaustion: "skip" } }],
    [builtinWorkflowId(GENERAL_REVIEW_WORKFLOW_SLUG), { maxRepairRounds: 15, judgeRepairPolicy: { maxRounds: 5, exhaustion: "skip" } }],
    [BUG_FIX_REVIEW_WORKFLOW_ID, { maxRepairRounds: 15, judgeRepairPolicy: { maxRounds: 5, exhaustion: "skip" } }],
    [PLAN_VALIDATION_WORKFLOW_ID, { maxRepairRounds: 10, judgeRepairPolicy: { maxRounds: 3, exhaustion: "skip" } }],
    [LOCAL_PLAN_VALIDATION_WORKFLOW_ID, { maxRepairRounds: 10, judgeRepairPolicy: { maxRounds: 3, exhaustion: "skip" } }],
    [DOCUMENTATION_REVIEW_WORKFLOW_ID, { maxRepairRounds: 10, judgeRepairPolicy: { maxRounds: 3, exhaustion: "skip" } }],
  ]);
  assert.equal(BUILTIN_WORKFLOWS.length, expected.size);
  for (const builtin of BUILTIN_WORKFLOWS) {
    const id = builtin.definition.id;
    const limits = expected.get(id);
    assert.ok(limits, id);
    const definition = workflows.store.getWorkflow(id)!;
    assert.equal(definition.bindingDefaults.maxRepairRounds, limits.maxRepairRounds, id);
    assert.deepEqual(definition.bindingDefaults.judgeRepairPolicy, limits.judgeRepairPolicy, id);
    for (const version of workflows.store.listWorkflowVersions(id)) {
      assert.equal(version.bindingDefaults.maxRepairRounds, limits.maxRepairRounds, version.id);
      assert.deepEqual(version.bindingDefaults.judgeRepairPolicy, limits.judgeRepairPolicy, version.id);
    }
    const sessionId = `session-${id}`;
    registry.applyDiscovery([{
      syntheticId: sessionId, agent: "claude", name: sessionId, nameSource: "process",
      cwd: `/repo-${sessionId}`, gitBranch: "feature", gitRoot: `/repo-${sessionId}`, repoRoot: `/repo-${sessionId}`,
      pid: 1, tty: `tty-${sessionId}`, terminals: [], startedAt: 1,
    } as DiscoveredSession]);
    const bound = workflows.createBinding({
      workflowVersionId: definition.currentVersionId!,
      sessionId,
      triggerMode: "manual",
      deliveryMode: "preview",
    });
    assert.equal(bound.ok, true, id);
    assert.equal(bound.ok && bound.value.maxRepairRounds, limits.maxRepairRounds, id);
    assert.deepEqual(bound.ok && bound.value.judgeRepairPolicy, limits.judgeRepairPolicy, id);
  }
});

test("built-in judge overrides validate, coexist with the legacy round limit, and snapshot on binding", async () => {
  const { store, putRounds, request } = fixture();
  const workflowId = NO_MISTAKES_REVIEW_WORKFLOW_ID;
  const versionId = shipped.definition.currentVersionId!;
  const policy = { maxRounds: 40, exhaustion: "pause" } as const;
  const readDefaults = async () => {
    const response = await request(`/api/workflows/${workflowId}`);
    assert.equal(response.status, 200);
    return ((await response.json()) as { workflow: WorkflowDefinition }).workflow.bindingDefaults;
  };
  const bind = (id: string, judgeRepairPolicy?: null) => store.insertBinding({
    id, workflowVersionId: versionId, noteKey: id, sessionId: id, sessionName: id,
    sessionAgent: "claude", sessionCwd: null, sessionRepoRoot: null,
    triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 15,
    ...(judgeRepairPolicy !== undefined ? { judgeRepairPolicy } : {}),
    now: 1,
  });
  const legacyBinding = bind("legacy-binding", null);
  assert.equal(legacyBinding.judgeRepairPolicy, undefined);

  const beforeEdit = bind("before-edit");
  assert.deepEqual(beforeEdit.judgeRepairPolicy, { maxRounds: 5, exhaustion: "skip" });
  assert.equal((await putRounds(workflowId, { maxRepairRounds: 18, judgeRepairPolicy: policy })).status, 200);
  const saved = await readDefaults();
  assert.equal(saved.maxRepairRounds, 18);
  assert.deepEqual(saved.judgeRepairPolicy, policy);
  for (const judgeRepairPolicy of [
    { ...policy, maxRounds: 0 },
    { ...policy, maxRounds: 41 },
    { ...policy, maxRounds: 39.5 },
    { ...policy, exhaustion: "fail" },
  ]) {
    assert.equal((await putRounds(workflowId, { maxRepairRounds: 15, judgeRepairPolicy })).status, 400);
    assert.deepEqual(await readDefaults(), saved);
  }

  assert.equal((await putRounds(workflowId, { maxRepairRounds: 19 })).status, 200);
  assert.deepEqual(store.getWorkflow(workflowId)?.bindingDefaults.judgeRepairPolicy, policy);
  assert.ok(store.listWorkflowVersions(workflowId).every(({ bindingDefaults }) =>
    bindingDefaults.maxRepairRounds === 19 && bindingDefaults.judgeRepairPolicy?.maxRounds === 40
      && bindingDefaults.judgeRepairPolicy.exhaustion === "pause"));
  const afterEdit = bind("after-edit");
  assert.deepEqual(afterEdit.judgeRepairPolicy, policy);
  assert.deepEqual(store.getBinding(beforeEdit.id)?.judgeRepairPolicy, beforeEdit.judgeRepairPolicy);
  assert.equal(store.getBinding(legacyBinding.id)?.judgeRepairPolicy, undefined);

  assert.equal((await putRounds(workflowId, { maxRepairRounds: null, judgeRepairPolicy: null })).status, 200);
  assert.deepEqual(store.getWorkflow(workflowId)?.bindingDefaults, shipped.definition.bindingDefaults);
  assert.deepEqual(store.getBinding(afterEdit.id)?.judgeRepairPolicy, policy);
});

for (const legacy of [false, true]) {
  test(`reattachment and repository fan-out preserve ${legacy ? "a legacy anchor with no judge policy" : "the anchor's saved judge policy"}`, async () => {
    const { registry, store, workflows } = fixture({
      readIntentSnapshot: () => freezeWorkflowRunIntent(FIXTURE_RUN_INTENT),
      readContextRaw: async () => { throw new Error("This binding test ends before evidence capture"); },
    });
    const workflowId = NO_MISTAKES_REVIEW_WORKFLOW_ID;
    const versionId = shipped.definition.currentVersionId!;
    const originalPolicy = { maxRounds: 3, exhaustion: "pause" } as const;
    const laterPolicy = { maxRounds: 9, exhaustion: "skip" } as const;
    const expectedPolicy = legacy ? undefined : originalPolicy;
    const name = legacy ? "legacy-anchor" : "configured-anchor";
    const primary = join(home, name, "primary");
    const secondary = join(home, name, "secondary");
    const originalId = `${name}-original`;
    const replacementId = `${name}-replacement`;
    const discover = (id: string, pid: number): DiscoveredSession => ({
      syntheticId: id, agent: "claude", name: id, nameSource: "process",
      cwd: primary, gitBranch: "feature", gitRoot: primary, repoRoot: primary,
      pid, tty: `tty-${id}`, terminals: [], startedAt: 1,
    } as DiscoveredSession);
    const baseline = "a".repeat(40);

    try {
      registry.applyDiscovery([discover(originalId, 1), discover(replacementId, 2)]);
      let anchorBindingId: string;
      if (legacy) {
        const inserted = store.insertBinding({
          id: `${name}-binding`, workflowVersionId: versionId, noteKey: `note:${name}`,
          sessionId: originalId, sessionAgent: "claude", sessionName: originalId,
          sessionCwd: primary, sessionRepoRoot: primary,
          triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 15,
          judgeRepairPolicy: null, now: 1,
        });
        assert.deepEqual(inserted.judgeRepairPolicy, undefined);
        anchorBindingId = inserted.id;
      } else {
        assert.ok(workflows.setBuiltinRoundLimit(workflowId, 15, undefined, originalPolicy).ok);
        const anchor = workflows.createBinding({
          workflowVersionId: versionId, sessionId: originalId, triggerMode: "manual", deliveryMode: "preview",
        });
        assert.ok(anchor.ok);
        assert.deepEqual(anchor.value.judgeRepairPolicy, expectedPolicy);
        anchorBindingId = anchor.value.id;
      }

      assert.ok(workflows.setBuiltinRoundLimit(workflowId, 15, undefined, laterPolicy).ok);
      assert.deepEqual(store.getWorkflowVersionById(versionId)?.bindingDefaults.judgeRepairPolicy, laterPolicy);
      shareWorkflowUnit(store, anchorBindingId, replacementId);
      const reattached = workflows.reattach(anchorBindingId, replacementId);
      assert.ok(reattached.ok);
      assert.equal(reattached.value.sessionId, replacementId);
      assert.deepEqual(store.getBinding(reattached.value.id)?.judgeRepairPolicy, expectedPolicy);

      registry.upsertTask(mkTask({
        id: name, status: "running", sessionId: replacementId, repoRoot: primary, worktreePath: primary,
        branch: "feature", baseSha: baseline,
        extraRepos: [{
          repoRoot: secondary, worktreePath: secondary, branch: "feature", provider: "git",
          worktreeLeaseId: null, baseSha: baseline, prUrl: null, prState: null, mergedAt: null,
        }],
      }));
      registry.recordWorktreeHeads(new Map([[primary, baseline], [secondary, "b".repeat(40)]]));
      assert.equal(store.activeBindingForNoteRepo(reattached.value.noteKey, secondary), null);

      const submitted = workflows.enqueueSubmit(reattached.value.id, { requestId: "review-secondary" });
      assert.ok(submitted.ok);
      const sibling = store.getBinding(submitted.value.run.bindingId);
      assert.ok(sibling);
      assert.notEqual(sibling.id, anchorBindingId);
      assert.equal(sibling.repoRoot, secondary);
      assert.equal(sibling.sessionId, replacementId);
      assert.equal(sibling.workflowVersionId, versionId);
      assert.deepEqual(sibling.judgeRepairPolicy, expectedPolicy);
    } finally {
      await workflows.stop();
    }
  });
}
