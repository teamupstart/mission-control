import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { PublishedWorkflowGraph } from "../src/shared/workflow.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { deferred } from "./helpers/deferred.ts";
import { seedGoal } from "./helpers/goal-seed.ts";
import { PNG_IMAGE } from "./helpers/llm-image-fixtures.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

/**
 * Agent evidence belongs to the BINDING, not to a task's dispatch-time intent.
 *
 * A workflow reaches a conversation two ways: `tasks.workflow_id` selected before dispatch,
 * or an operator attaching one to a session that is already running. Only the first writes
 * that column, and the Persona repair prompt names `submit_workflow_evidence` for both - so
 * gating the agent's intake on the column refused every manually attached conversation with
 * `workflow_unbound`, which is a Persona asking for proof the daemon then would not accept.
 */

const home = tempDir("mission-workflow-agent-evidence-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { captureSubmissionTextArtifacts } = await import("../src/server/workflows/images.ts");
const {
  buildApp,
  WORKFLOW_EVIDENCE_COVERAGE_BODY_MAX_BYTES,
} = await import("../src/server/routes.ts");

const PERSONA_GRAPH: PublishedWorkflowGraph = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    {
      id: "persona",
      kind: "persona",
      persona: {
        sourcePersonaId: "persona-evidence",
        sourceRevision: 1,
        name: "Evidence reviewer",
        description: "",
        guidanceMarkdown: "Review the evidence.",
        runner: "claude",
        model: "fake",
      },
      position: { x: 100, y: 0 },
    },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
  ],
  edges: [
    { id: "s-p", source: "session", sourcePort: "submitted", target: "persona", targetPort: "activate" },
    { id: "p-pass", source: "persona", sourcePort: "pass", target: "end", targetPort: "terminal" },
    { id: "p-fail", source: "persona", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
};

function seedPersonaVersion(id: string): string {
  const db = openDb();
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 3 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, '', '{"nodes":[],"edges":[]}', '{"kind":"none"}', ?, 1, ?, NULL, 1, 1)`,
  ).run(`w-${id}`, `W ${id}`, `w-${id}`, defaults, `v-${id}`);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(`v-${id}`, `w-${id}`, JSON.stringify(PERSONA_GRAPH), defaults);
  return `v-${id}`;
}

function discovered(cwd: string, id: string, over: Partial<DiscoveredSession> = {}): DiscoveredSession {
  return {
    syntheticId: id,
    agent: "claude",
    name: "synthesis scout",
    nameSource: "process",
    cwd,
    gitBranch: "feature",
    gitRoot: cwd,
    repoRoot: cwd,
    pid: 1,
    tty: `ttys-${id}`,
    terminals: [],
    startedAt: 1,
    ...over,
  } as DiscoveredSession;
}

/**
 * One live scout session inside a real checkout, with a workflow attached BY HAND.
 *
 * The task deliberately keeps `workflowId: null` - that is what a manual attach leaves
 * behind, and reproducing the report means never writing that column.
 *
 * `task: false` builds the OTHER shape a binding admits: a bound conversation with no task of
 * its own, which resolves its single slot from the session's own checkout instead.
 */
function harness(repo: string, id: string, opts: { task?: boolean; extraRepo?: string } = {}) {
  const versionId = seedPersonaVersion(`agent-evidence-${id}`);
  const registry = new Registry();
  registry.applyDiscovery([discovered(repo, id)]);
  const session = registry.getSession(id);
  assert.ok(session);
  if (opts.task !== false) {
    registry.upsertTask(mkTask({
      id: `scout-${id}`,
      kind: "scout",
      title: "Synthesis: Platform reliability investment review",
      status: "running",
      sessionId: session.id,
      repoRoot: repo,
      worktreePath: repo,
      extraRepos: opts.extraRepo ? [{
        repoRoot: opts.extraRepo, worktreePath: opts.extraRepo, branch: null, provider: null,
        worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null,
      }] : [],
      workflowId: null,
    }));
  }
  const personas = new PersonaManager(registry);
  const workflows = new WorkflowManager(registry, personas.store);
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    personas,
    workflows,
  });
  return { app, registry, session, workflows, versionId };
}

async function evidenceRequest(
  app: ReturnType<typeof buildApp>,
  body: unknown,
): Promise<Response> {
  return await app.request("/mcp/workflow-evidence", {
    method: "POST",
    headers: {
      host: "127.0.0.1:7317",
      "content-type": "application/json",
      "x-harness-token": ensureToken(),
    },
    body: JSON.stringify(body),
  });
}

test("a manually attached workflow accepts agent evidence from a scout session", async () => {
  const repo = realpathSync(tempDir("mission-agent-evidence-repo-"));
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, ".gitignore"), "evidence/\n");
    const { app, session, workflows, versionId } = harness(repo, "bound-scout-session");

    const bound = workflows.createBinding({ workflowVersionId: versionId, sessionId: session.id });
    assert.equal(bound.ok, true, bound.ok ? "" : bound.message);

    const response = await evidenceRequest(app, {
      env: { cwd: repo },
      cwd: repo,
      commandOutputs: [{
        kind: "command",
        clientItemId: "focused-regression",
        command: "npx playwright test e2e/specs/files-toolbar.spec.ts",
        exitCode: 0,
        output: "1 passed",
        caption: "Focused Playwright regression for the narrow files toolbar",
        repositoryScope: "repo-01",
      }],
      coverage: [{
        clientCriterionId: "focused-files-toolbar",
        criterion: "The narrow files toolbar remains usable",
        proofClass: "focused_execution",
        repositoryScope: "repo-01",
        links: [{ clientItemId: "focused-regression", role: "execution" }],
      }],
    });

    const body = await response.text();
    assert.equal(response.status, 200, body);
    const staged = JSON.parse(body) as {
      generation: number;
      artifacts: Array<{ clientItemId: string; sourceKind: string }>;
      coverage: Array<{ clientCriterionId: string; criterion: string }>;
    };
    assert.equal(staged.generation, 1);
    assert.deepEqual(
      staged.artifacts.map((entry) => [entry.clientItemId, entry.sourceKind]),
      [["focused-regression", "command"]],
    );
    assert.deepEqual(
      staged.coverage.map((entry) => entry.clientCriterionId),
      ["focused-files-toolbar"],
    );
    assert.equal(
      workflows.store.listWorkflowEvidence(noteKeyFor(session)).artifacts?.length,
      1,
    );
    const update = await app.request(
      `/api/workflow-bindings/${bound.ok ? bound.value.id : "missing"}/evidence/coverage`,
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:7317",
          "content-type": "application/json",
          "x-harness-token": ensureToken(),
        },
        body: JSON.stringify({
          clientCriterionId: "focused-files-toolbar",
          criterion: "The narrow files toolbar remains usable after a focused run",
          proofClass: "focused_execution",
          repositoryScope: "repo-01",
          links: [{ clientItemId: "focused-regression", role: "execution" }],
        }),
      },
    );
    const updateBody = await update.text();
    assert.equal(update.status, 200, updateBody);
    const updated = JSON.parse(updateBody) as typeof staged;
    assert.equal(updated.coverage.length, 1);
    assert.match(updated.coverage[0]?.criterion ?? "", /after a focused run/);
    const removed = await app.request(
      `/api/workflow-bindings/${bound.ok ? bound.value.id : "missing"}/evidence/coverage/focused-files-toolbar`,
      {
        method: "DELETE",
        headers: { host: "127.0.0.1:7317", "x-harness-token": ensureToken() },
      },
    );
    const removedBody = await removed.text();
    assert.equal(removed.status, 200, removedBody);
    assert.deepEqual((JSON.parse(removedBody) as typeof staged).coverage, []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a full text tray can be repaired atomically after supersession and an episode change", async () => {
  const repo = realpathSync(tempDir("mission-agent-plan-revisions-"));
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, ".gitignore"), "evidence/\n");
  mkdirSync(join(repo, "evidence"));
  const { app, session, workflows, versionId, registry } = harness(repo, "plan-revisions");
  seedGoal(registry, session.id, {
    objective: "Review the plan", objectiveVersion: 1, relationship: "initial",
    promptRevision: 1, resolvedPromptRevision: 1,
  });
  const bound = workflows.createBinding({ workflowVersionId: versionId, sessionId: session.id });
  assert.ok(bound.ok);
  const submit = (input: object) => evidenceRequest(app, { env: { cwd: repo }, cwd: repo, ...input });
  const part = (id: string, kb = 64) => {
    const path = `evidence/${id}.txt`;
    writeFileSync(join(repo, path), "é".repeat(kb * 512));
    return { kind: "text", clientItemId: id, path, caption: "Plan text", repositoryScope: "repo-01" };
  };
  const revision = (n: number) => {
    const artifacts = [part(`a-${n}`, n > 3 ? 40 : 64), part(`b-${n}`, n > 3 ? 61 : 64)];
    return { artifacts, coverage: [{
      clientCriterionId: `plan-${n}`, criterion: "Plan is current", proofClass: "rendered_artifact",
      repositoryScope: "repo-01", supersedes: n > 1 ? [`plan-${n - 1}`] : [],
      links: artifacts.map(({ clientItemId }) => ({ clientItemId, role: "deliverable" })),
    }] };
  };
  for (let n = 1; n <= 3; n++) {
    const response = await submit(revision(n));
    assert.equal(response.status, 200, await response.text());
  }
  registry.upsertGoal(session.id, { promptRevision: 2, resolvedPromptRevision: 2, relationship: "steer" });
  const current = revision(4);
  const refused = await submit(current);
  assert.equal(refused.status, 409);
  const failure = await refused.json() as { code: string; error: string };
  assert.equal(failure.code, "artifact_aggregate");
  assert.match(failure.error, /393216 bytes used/);
  assert.match(failure.error, /limit 393216 bytes/);
  assert.match(failure.error, /a-1/);
  const completion = () => workflows.completionEvidence(session.id);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
  assert.equal(workflows.store.textRegistrationBlocked({ ...bound.value, id: "other" }, "intent:1:2"), false);
  assert.equal(workflows.store.textRegistrationBlocked(
    { ...bound.value, workflowVersionId: "different-version" }, "intent:1:2",
  ), false, "the same binding and episode cannot carry a refusal to another workflow version");
  registry.upsertGoal(session.id, { promptRevision: 3, resolvedPromptRevision: 3 });
  assert.ok(!(await completion())?.artifactAggregateBlocked, "a refusal cannot excuse a later episode");
  const tooLarge = await submit({ artifacts: Array.from({ length: 7 }, (_, i) => part(`huge-${i}`)) });
  assert.equal(tooLarge.status, 409);
  assert.match(await tooLarge.text(), /393216 bytes used.*empty tray/);
  assert.ok(!(await completion())?.artifactAggregateBlocked, "a request too large on its own is correctable");
  const linked = await submit({ withdrawClientItemIds: ["a-1", "a-3"] });
  assert.equal(linked.status, 409);
  assert.match(await linked.text(), /plan-3.*a-3/);
  const overflow = await submit({ ...current, withdrawClientItemIds: ["a-1"] });
  assert.equal(overflow.status, 409);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
  assert.equal((await completion())?.artifacts.length, 6, "failed swaps roll back all removals");
  assert.equal((await completion())?.generation, 3);
  const retry = await submit({ ...current, withdrawClientItemIds: ["a-1", "b-1", "a-2", "b-2", "a-3", "b-3"] });
  assert.equal(retry.status, 200, await retry.text());
  const repaired = await completion();
  assert.equal(repaired?.generation, 4);
  assert.deepEqual(repaired?.artifacts.map(item => item.clientItemId).sort(), ["a-4", "b-4"]);
  assert.deepEqual(repaired?.artifacts.map(item => item.episodeKey), ["intent:1:3", "intent:1:3"]);
  assert.deepEqual(repaired?.coverage?.map(claim => claim.clientCriterionId), ["plan-4"]);
  assert.ok(!repaired?.artifactAggregateBlocked);
  const { submission } = workflows.store.createInitialSubmission(
    { id: "plan-run", binding: bound.value, intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual", triggerKey: "last-plan", now: Date.now() },
    { id: "plan-submission", triggerSource: "manual", triggerKey: "last-plan",
      context: {}, evidence: {}, now: Date.now() },
  );
  const frozen = await captureSubmissionTextArtifacts(workflows.store, submission.id, Date.now());
  assert.deepEqual(frozen.map(item => item.bytes).sort((a, b) => a - b), [40 * 1024, 61 * 1024]);
  assert.deepEqual(workflows.store.listSubmissionCoverage(submission.id).map(c => c.clientCriterionId), ["plan-4"]);
  // An explicit withdrawal-only retry is idempotent and cannot touch the frozen bundle.
  assert.equal((await submit(revision(5))).status, 200);
  const withdraw = { withdrawClientCriterionIds: ["plan-5"], withdrawClientItemIds: ["a-5", "b-5"] };
  for (let i = 0; i < 2; i++) {
    assert.equal((await submit(withdraw)).status, 200);
    assert.equal((await completion())?.generation, 6);
    assert.deepEqual(workflows.stagedEvidence(bound.value.id)?.artifacts, []);
    assert.deepEqual(await captureSubmissionTextArtifacts(workflows.store, submission.id, Date.now()), frozen);
  }
});

test("text withdrawal rejects a staged image without changing the tray or generation", async () => {
  const repo = realpathSync(tempDir("mission-agent-image-withdrawal-"));
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, ".gitignore"), "screen.png\nplan.txt\n");
  writeFileSync(join(repo, "screen.png"), PNG_IMAGE);
  writeFileSync(join(repo, "plan.txt"), "Plan revision");
  const { app, session, workflows, versionId } = harness(repo, "image-withdrawal");
  const bound = workflows.createBinding({ workflowVersionId: versionId, sessionId: session.id });
  assert.ok(bound.ok);
  const submit = (input: object) => evidenceRequest(app, { env: { cwd: repo }, cwd: repo, ...input });
  const seed = await submit({
    images: [{ kind: "agent", clientItemId: "screen", path: "screen.png", caption: "Preview", repositoryScope: "repo-01" }],
    artifacts: [{ kind: "text", clientItemId: "plan", path: "plan.txt", caption: "Plan", repositoryScope: "repo-01" }],
  });
  assert.equal(seed.status, 200, await seed.text());
  const before = workflows.stagedEvidence(bound.value.id);
  assert.ok(before);
  assert.equal(before.generation, 1);
  assert.deepEqual(before.images.map(item => item.clientItemId), ["screen"]);
  assert.deepEqual(before.artifacts.map(item => item.clientItemId), ["plan"]);

  // A valid text withdrawal listed first must also roll back.
  const refused = await submit({ withdrawClientItemIds: ["plan", "screen"] });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { code: string }).code, "invalid_text_withdrawal");
  assert.deepEqual(workflows.stagedEvidence(bound.value.id), before);
});

test("a successful command retry clears a command-origin aggregate refusal in completion evidence", async () => {
  const repo = realpathSync(tempDir("mission-agent-command-retry-"));
  execFileSync("git", ["init", "-q", repo]);
  const { app, session, workflows, versionId, registry } = harness(repo, "command-retry");
  seedGoal(registry, session.id, {
    objective: "Verify the plan", objectiveVersion: 1, relationship: "initial",
    promptRevision: 1, resolvedPromptRevision: 1,
  });
  assert.ok(workflows.createBinding({ workflowVersionId: versionId, sessionId: session.id }).ok);
  const command = (clientItemId: string, output: string) => ({
    kind: "command", clientItemId, command: "git status", exitCode: 0, output,
    caption: "Checkout status", repositoryScope: "repo-01",
  });
  const submit = (...commandOutputs: ReturnType<typeof command>[]) =>
    evidenceRequest(app, { env: { cwd: repo }, cwd: repo, commandOutputs });
  const completion = () => workflows.completionEvidence(session.id);
  const seed = await submit(...Array.from({ length: 6 }, (_, i) => command(`prior-${i}`, "x".repeat(60 * 1024))));
  assert.equal(seed.status, 200, await seed.text());
  assert.ok(!(await completion())?.artifactAggregateBlocked);
  const refused = await submit(command("status", "x".repeat(24 * 1024)));
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { code: string }).code, "artifact_aggregate");
  assert.equal((await completion())?.artifactAggregateBlocked, true);
  assert.equal((await submit(command("unrelated", "clean"))).status, 200);
  assert.equal((await completion())?.artifactAggregateBlocked, true, "another command did not retry status");
  assert.equal((await submit(command("unrelated", "clean"))).status, 200);
  assert.equal((await completion())?.artifactAggregateBlocked, true, "a replay is not a retry either");
  const retry = await submit(command("status", "clean"));
  assert.equal(retry.status, 200, await retry.text());
  const recovered = await completion();
  assert.ok(recovered);
  assert.ok(recovered.artifacts.some(item => item.clientItemId === "status"));
  assert.ok(!recovered.artifactAggregateBlocked);
});

async function stageRefusedPlanPart(id: string, planScope: "repo-01" | "repo-02" = "repo-01") {
  const repo = realpathSync(tempDir("mission-agent-plan-refusal-"));
  execFileSync("git", ["init", "-q", repo]);
  const extraRepo = planScope === "repo-02" ? realpathSync(tempDir("mission-agent-plan-sibling-")) : undefined;
  if (extraRepo) {
    execFileSync("git", ["init", "-q", extraRepo]);
    writeFileSync(join(extraRepo, ".gitignore"), "*.txt\n");
  }
  writeFileSync(join(repo, ".gitignore"), "*.txt\nscreen.png\n");
  writeFileSync(join(extraRepo ?? repo, "part.txt"), "x".repeat(60 * 1024));
  const { app, session, workflows, versionId, registry } = harness(repo, id, { extraRepo });
  seedGoal(registry, session.id, {
    objective: "Review the plan", objectiveVersion: 1, relationship: "initial",
    promptRevision: 1, resolvedPromptRevision: 1,
  });
  const bound = workflows.createBinding({ workflowVersionId: versionId, sessionId: session.id });
  assert.ok(bound.ok);
  const submit = (input: object) => evidenceRequest(app, { env: { cwd: repo }, cwd: repo, ...input });
  const part = (clientItemId: string) => ({
    kind: "text", clientItemId, path: "part.txt", caption: "Plan", repositoryScope: planScope,
  });
  assert.equal((await submit({ artifacts: Array.from({ length: 6 }, (_, i) => part(String(i))) })).status, 200);
  const refused = await submit({ artifacts: [part("latest")] });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { code: string }).code, "artifact_aggregate");
  const completion = () => workflows.completionEvidence(session.id);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
  const command = (output: string) => submit({ commandOutputs: [{
    kind: "command", clientItemId: "check", command: "git status", exitCode: 0,
    output, caption: "Status", repositoryScope: "repo-01",
  }] });
  return { repo, workflows, binding: bound.value, completion, submit, part, command, registry, session };
}

async function stageImageDuringTextRefusal(id: string, planScope: "repo-01" | "repo-02") {
  const { repo, workflows, binding, completion, submit } = await stageRefusedPlanPart(id, planScope);
  writeFileSync(join(repo, "screen.png"), PNG_IMAGE);
  const staged = await submit({ images: [{
    kind: "agent", clientItemId: "screen", path: "screen.png", caption: "Preview", repositoryScope: "repo-01",
  }] });
  assert.equal(staged.status, 200, await staged.text());
  const before = workflows.stagedEvidence(binding.id);
  assert.ok(before);
  assert.deepEqual(before.images.map(item => item.clientItemId), ["screen"]);
  assert.equal(before.artifacts.length, 6);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
  return { workflows, binding, completion, before };
}

test("removing only a staged image preserves the active text refusal in completion evidence", async () => {
  const { workflows, binding, completion, before } = await stageImageDuringTextRefusal("image-removal", "repo-01");
  const remaining = workflows.removeStagedEvidence(binding.id, "screen");
  assert.deepEqual(remaining?.images, []);
  assert.deepEqual(remaining?.artifacts, before.artifacts);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
});

test("reserving only a staged image preserves the active text refusal in completion evidence", async () => {
  // The primary checkout reserves just its image. The sibling's text still fills the shared tray.
  const { workflows, binding, completion, before } = await stageImageDuringTextRefusal("image-reservation", "repo-02");
  const { submission } = workflows.store.createInitialSubmission(
    { id: "image-run", binding, intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual", triggerKey: "reserve-image", now: Date.now() },
    { id: "image-submission", triggerSource: "manual", triggerKey: "reserve-image",
      context: {}, evidence: {}, now: Date.now() },
  );
  const reserved = workflows.store.listReservedWorkflowEvidence(submission.id);
  assert.deepEqual(reserved.map(item => [item.evidenceKind, item.clientItemId]), [["image", "screen"]]);
  const remaining = workflows.stagedEvidence(binding.id);
  assert.deepEqual(remaining?.images, []);
  assert.deepEqual(remaining?.artifacts, before.artifacts);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
});

test("unchanged text preserves the file refusal and the staged generation", async () => {
  const { completion, submit, part } = await stageRefusedPlanPart("plan-replay");
  const before = await completion();
  assert.equal((await submit({ artifacts: [part("0")] })).status, 200);
  assert.deepEqual(await completion(), before);
});

test("unrelated text preserves the file refusal until the refused plan itself succeeds", async () => {
  const { repo, completion, submit, part } = await stageRefusedPlanPart("plan-unrelated");
  writeFileSync(join(repo, "note.txt"), "n".repeat(1024));
  assert.equal((await submit({ artifacts: [{ ...part("note"), path: "note.txt" }] })).status, 200);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
  assert.equal((await submit({ artifacts: [part("latest")] })).status, 409);
  writeFileSync(join(repo, "latest.txt"), "p".repeat(20 * 1024));
  assert.equal((await submit({ artifacts: [{ ...part("latest"), path: "latest.txt" }] })).status, 200);
  const recovered = await completion();
  assert.ok(recovered);
  assert.ok(recovered.artifacts.some(item => item.clientItemId === "latest" && item.bytes === 20 * 1024));
  assert.ok(!recovered.artifactAggregateBlocked);
});

test("a file refusal survives insufficient withdrawal and clears at the exact retry capacity", async () => {
  const { repo, completion, submit, part, command } = await stageRefusedPlanPart("plan-retry-capacity");
  assert.equal((await command("clean")).status, 200);
  assert.equal((await submit({ withdrawClientItemIds: ["check"] })).status, 200);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
  const resize = (bytes: number) => {
    writeFileSync(join(repo, "smaller.txt"), "x".repeat(bytes));
    return submit({ artifacts: [{ ...part("0"), path: "smaller.txt" }] });
  };
  assert.equal((await resize(24 * 1024 + 1)).status, 200);
  assert.equal((await completion())?.artifactAggregateBlocked, true, "the retry is still one byte over");
  assert.equal((await resize(24 * 1024)).status, 200);
  const ready = await completion();
  assert.ok(ready?.registrationEligible);
  assert.ok(!ready.artifactAggregateBlocked);
  assert.equal((await submit({ artifacts: [part("latest")] })).status, 200);
});

test("a partial retry leaves the other refused items blocked and counts same-ID replacements only once", async () => {
  const { repo, completion, submit, part } = await stageRefusedPlanPart("plan-partial-retry");
  const batch = { artifacts: [part("latest"), part("other"), part("0")] };
  assert.equal((await submit(batch)).status, 409);
  writeFileSync(join(repo, "short.txt"), "p".repeat(20 * 1024));
  assert.equal((await submit({ artifacts: [{ ...part("latest"), path: "short.txt" }] })).status, 200);
  assert.equal((await completion())?.artifactAggregateBlocked, true, "the other 60 KiB file still cannot fit");
  assert.equal((await submit({ withdrawClientItemIds: ["1"] })).status, 200);
  // 320 KiB staged + 60 KiB for the remaining file. Item 0 is already in the tray.
  const ready = await completion();
  assert.ok(ready?.registrationEligible);
  assert.ok(!ready.artifactAggregateBlocked);
  assert.equal((await submit({ artifacts: [part("other"), part("0")] })).status, 200);
});

test("retry capacity includes the refused swap's withdrawals", async () => {
  const { completion, submit, part } = await stageRefusedPlanPart("plan-swap-retry");
  const swap = { artifacts: [part("latest"), part("other")], withdrawClientItemIds: ["0"] };
  assert.equal((await submit(swap)).status, 409);
  assert.equal((await submit({ withdrawClientItemIds: ["1"] })).status, 200);
  const ready = await completion();
  assert.ok(ready?.registrationEligible);
  assert.ok(!ready.artifactAggregateBlocked, "300 KiB minus 60 KiB plus 120 KiB fits");
  assert.equal((await submit(swap)).status, 200);
});

test("replaying, recaptioning or removing the old bytes leaves a refused replacement blocked", async () => {
  const { repo, workflows, binding, submit, completion, part } = await stageRefusedPlanPart("plan-replace");
  writeFileSync(join(repo, "summary.txt"), "summary");
  const summary = { ...part("latest"), path: "summary.txt" };
  assert.equal((await submit({ artifacts: [summary] })).status, 200);
  assert.ok(!(await completion())?.artifactAggregateBlocked);
  assert.equal((await submit({ artifacts: [part("latest")] })).status, 409);
  const refused = await completion();
  assert.equal(refused?.artifactAggregateBlocked, true);
  assert.equal((await submit({ artifacts: [summary] })).status, 200);
  assert.deepEqual(await completion(), refused, "replaying the same ID and bytes leaves the larger plan refused");
  assert.equal((await submit({ artifacts: [{ ...summary, caption: "Rechecked" }] })).status, 200);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
  assert.equal(workflows.removeStagedEvidence(binding.id, "latest")?.artifacts.length, 6);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
});

test("a different source or scope under the refused ID and a small reservation leave the file blocked", async () => {
  const { repo, workflows, binding, submit, completion, part } = await stageRefusedPlanPart("plan-small-reservation", "repo-02");
  assert.equal((await submit({ commandOutputs: [{
    kind: "command", clientItemId: "latest", command: "git status", exitCode: 0,
    output: "clean", caption: "Status", repositoryScope: "repo-02",
  }] })).status, 200);
  assert.equal((await completion())?.artifactAggregateBlocked, true, "a command cannot satisfy the file refusal");
  writeFileSync(join(repo, "other.txt"), "other checkout");
  assert.equal((await submit({ artifacts: [
    { ...part("latest"), repositoryScope: "repo-01", path: "other.txt" },
  ] })).status, 200);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
  const { submission } = workflows.store.createInitialSubmission(
    { id: "small-run", binding, intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual", triggerKey: "reserve-check", now: Date.now() },
    { id: "small-submission", triggerSource: "manual", triggerKey: "reserve-check",
      context: {}, evidence: {}, now: Date.now() },
  );
  assert.deepEqual(workflows.store.listReservedWorkflowEvidence(submission.id).map(item => item.clientItemId), ["latest"]);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
});

test("removing staged text clears the aggregate refusal in completion evidence", async () => {
  const { workflows, binding, completion } = await stageRefusedPlanPart("plan-removal");
  const remaining = workflows.removeStagedEvidence(binding.id, "0");
  assert.deepEqual(remaining?.artifacts.map(item => item.clientItemId).sort(), ["1", "2", "3", "4", "5"]);
  const recovered = await completion();
  assert.ok(recovered?.registrationEligible);
  assert.ok(!recovered.artifactAggregateBlocked);
});

test("reserving staged text for submission clears the aggregate refusal in completion evidence", async () => {
  const { workflows, binding, completion } = await stageRefusedPlanPart("plan-reservation");
  const { submission } = workflows.store.createInitialSubmission(
    { id: "reservation-run", binding, intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual", triggerKey: "reserve-plan", now: Date.now() },
    { id: "reservation-submission", triggerSource: "manual", triggerKey: "reserve-plan",
      context: {}, evidence: {}, now: Date.now() },
  );
  assert.deepEqual(workflows.stagedEvidence(binding.id)?.artifacts, []);
  const reserved = workflows.store.listReservedWorkflowEvidence(submission.id);
  assert.deepEqual(reserved.map(item => item.clientItemId).sort(), ["0", "1", "2", "3", "4", "5"]);
  const recovered = await completion();
  assert.ok(recovered?.registrationEligible);
  assert.ok(!recovered.artifactAggregateBlocked);
});

test("a failed command and its successful retry preserve a file refusal until text is freed", async () => {
  const { completion, submit, part, command } = await stageRefusedPlanPart("plan-command-retry");
  const refused = await command("x".repeat(30 * 1024));
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { code: string }).code, "artifact_aggregate");
  assert.equal((await completion())?.artifactAggregateBlocked, true);

  const retry = await command("clean");
  assert.equal(retry.status, 200, await retry.text());
  const evidence = await completion();
  assert.ok(evidence);
  assert.deepEqual(evidence.artifacts.map(item => item.clientItemId).sort(), ["0", "1", "2", "3", "4", "5", "check"]);
  assert.equal(evidence.artifactAggregateBlocked, true, "the 60 KiB plan still cannot fit");

  assert.equal((await submit({ withdrawClientItemIds: ["0"] })).status, 200);
  const cleared = await completion();
  assert.ok(cleared?.registrationEligible);
  assert.ok(!cleared.artifactAggregateBlocked);
  assert.equal((await submit({ artifacts: [part("latest")] })).status, 200);
});

test("a prior episode's file refusal does not mask a new command refusal or its recovery", async () => {
  const { completion, command, registry, session } = await stageRefusedPlanPart("plan-command-new-episode");
  registry.upsertGoal(session.id, { promptRevision: 2, resolvedPromptRevision: 2, relationship: "steer" });
  assert.ok(!(await completion())?.artifactAggregateBlocked);
  const refused = await command("x".repeat(30 * 1024));
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { code: string }).code, "artifact_aggregate");
  assert.equal((await completion())?.artifactAggregateBlocked, true);
  assert.equal((await command("clean")).status, 200);
  const recovered = await completion();
  assert.ok(recovered?.registrationEligible);
  assert.ok(!recovered.artifactAggregateBlocked);
});

async function finishFileRegistrationLast(
  t: TestContext,
  path: string,
  register: () => Promise<Response>,
  whilePending: () => Promise<void>,
): Promise<Response> {
  const inspecting = deferred();
  const resume = deferred();
  const lstat = fs.lstat;
  const inspection = t.mock.method(fs, "lstat", async (...args: Parameters<typeof lstat>) => {
    if (args[0] === path) {
      inspecting.resolve();
      await resume.promise;
    }
    return lstat(...args);
  });
  syncBuiltinESMExports();
  try {
    const pending = register();
    assert.equal(await Promise.race([inspecting.promise, pending]), undefined, "file inspection must be pending");
    await whilePending();
    return pending;
  } finally {
    inspection.mock.restore();
    syncBuiltinESMExports();
    resume.resolve();
  }
}

for (const change of ["episode", "binding"] as const) {
  test(`a stale withdrawal cannot delete a command replaced by the new ${change}`, async t => {
    const { repo, workflows, binding, session, registry, submit, part, command, completion } =
      await stageRefusedPlanPart(`plan-stale-withdrawal-${change}`);
    assert.equal((await command("old result")).status, 200);
    writeFileSync(join(repo, "swap.txt"), "old plan");
    const swap = () => submit({
      withdrawClientItemIds: ["check"],
      artifacts: [{ ...part("swap"), path: "swap.txt" }],
    });
    let current: Awaited<ReturnType<typeof completion>> = null;
    const late = await finishFileRegistrationLast(t, join(repo, "swap.txt"), swap, async () => {
      if (change === "episode") {
        registry.upsertGoal(session.id, { promptRevision: 2, resolvedPromptRevision: 2, relationship: "steer" });
      } else {
        assert.ok(workflows.archiveBinding(binding.id).ok);
        assert.ok(workflows.createBinding({ workflowVersionId: binding.workflowVersionId, sessionId: session.id }).ok);
      }
      assert.equal((await command("new result")).status, 200);
      current = await completion();
      assert.ok(current?.artifacts.some(item => item.clientItemId === "check"));
    });
    assert.equal(late.status, 409);
    assert.equal((await late.json() as { code: string }).code, "stale_evidence_withdrawal");
    assert.deepEqual(await completion(), current, "the entire stale swap must leave the new tray and generation intact");
    assert.equal((await submit({ withdrawClientItemIds: ["check"] })).status, 200);
    const afterWithdrawal = await completion();
    assert.ok(afterWithdrawal);
    assert.ok(!afterWithdrawal.artifacts.some(item => item.clientItemId === "check"));
  });

  test(`a late file refusal cannot overwrite the current ${change}'s command refusal`, async t => {
    const { repo, workflows, binding, session, registry, submit, part, command, completion } =
      await stageRefusedPlanPart(`plan-late-${change}`);
    const register = () => submit({ artifacts: [part("latest")] });
    const late = await finishFileRegistrationLast(t, join(repo, "part.txt"), register, async () => {
      if (change === "episode") {
        registry.upsertGoal(session.id, { promptRevision: 2, resolvedPromptRevision: 2, relationship: "steer" });
      } else {
        assert.ok(workflows.archiveBinding(binding.id).ok);
        assert.ok(workflows.createBinding({ workflowVersionId: binding.workflowVersionId, sessionId: session.id }).ok);
      }
      assert.ok(!(await completion())?.artifactAggregateBlocked);
      const current = await command("x".repeat(30 * 1024));
      assert.equal(current.status, 409);
      assert.equal((await current.json() as { code: string }).code, "artifact_aggregate");
      assert.equal((await completion())?.artifactAggregateBlocked, true);
    });
    assert.equal(late.status, 409);
    assert.equal((await late.json() as { code: string }).code, "artifact_aggregate");
    assert.equal((await completion())?.artifactAggregateBlocked, true, "the current command is still blocked");
    assert.equal((await command("clean")).status, 200);
    assert.ok(!(await completion())?.artifactAggregateBlocked, "the late file does not belong to the new work");
  });
}

test("a late successful file registration cannot resolve the new binding's same-ID refusal", async t => {
  const { repo, workflows, binding, session, submit, part, completion } =
    await stageRefusedPlanPart("plan-late-success");
  const plan = part("latest");
  const register = (path: string) => submit({ artifacts: [{ ...plan, path }] });
  writeFileSync(join(repo, "old.txt"), "a".repeat(20 * 1024));
  assert.equal((await completion())?.artifacts.reduce((sum, item) => sum + item.bytes, 0), 360 * 1024);
  const late = await finishFileRegistrationLast(t, join(repo, "old.txt"), () => register("old.txt"), async () => {
    assert.ok(workflows.archiveBinding(binding.id).ok);
    assert.ok(workflows.createBinding({ workflowVersionId: binding.workflowVersionId, sessionId: session.id }).ok);
    assert.ok(!(await completion())?.artifactAggregateBlocked);
    const current = await register(plan.path);
    assert.equal(current.status, 409);
    assert.equal((await current.json() as { code: string }).code, "artifact_aggregate");
    assert.equal((await completion())?.artifactAggregateBlocked, true);
  });
  assert.equal(late.status, 200, await late.text());
  const blocked = await completion();
  assert.ok(blocked);
  assert.ok(blocked.artifacts.some(item => item.clientItemId === plan.clientItemId && item.bytes === 20 * 1024));
  assert.equal(blocked.artifactAggregateBlocked, true, "the new binding's 60 KiB plan still cannot fit");

  writeFileSync(join(repo, "revised.txt"), "b".repeat(22 * 1024));
  const retry = await register("revised.txt");
  assert.equal(retry.status, 200, await retry.text());
  const recovered = await completion();
  assert.ok(recovered);
  assert.ok(recovered.artifacts.some(item => item.clientItemId === plan.clientItemId && item.bytes === 22 * 1024));
  assert.ok(!recovered.artifactAggregateBlocked);
});

test("a small command output keeps a refused file visible to Foreman until text is freed", async () => {
  const { completion, submit, part, command } = await stageRefusedPlanPart("plan-small-output");
  assert.equal((await command("clean")).status, 200);
  assert.equal((await completion())?.artifactAggregateBlocked, true);
  assert.equal((await submit({ withdrawClientItemIds: ["check", "0"] })).status, 200);
  assert.ok(!(await completion())?.artifactAggregateBlocked);
  assert.equal((await submit({ artifacts: [part("latest")] })).status, 200);
});

test("coverage routes reject oversized bodies before JSON parsing", async () => {
  const repo = realpathSync(tempDir("mission-coverage-body-limit-"));
  try {
    execFileSync("git", ["init", "-q", repo]);
    const { app, session, workflows, versionId } = harness(repo, "coverage-body-limit-session");
    const bound = workflows.createBinding({ workflowVersionId: versionId, sessionId: session.id });
    assert.equal(bound.ok, true, bound.ok ? "" : bound.message);
    const paths = [
      `/api/workflow-bindings/${bound.ok ? bound.value.id : "missing"}/evidence/coverage`,
      `/api/sessions/${session.id}/workflow-evidence/coverage`,
    ];
    for (const path of paths) {
      const response = await app.request(path, {
        method: "POST",
        headers: {
          host: "127.0.0.1:7317",
          "content-type": "application/json",
          "x-harness-token": ensureToken(),
        },
        body: "x".repeat(WORKFLOW_EVIDENCE_COVERAGE_BODY_MAX_BYTES + 1),
      });
      assert.equal(response.status, 413, path);
      assert.match(await response.text(), /too large/);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

/**
 * The other shape the binding admits, and the branch that has no task to read.
 *
 * A bound conversation is not always a task's - an operator can attach a workflow to a session
 * they started themselves, and a task's repair rounds outlive its settled row. Both land on the
 * fallback slot list built from the session's own checkout, so this drives that construction
 * through the route rather than trusting it: a path-backed artifact only resolves if the
 * fallback names the session's checkout, `repo-02` only exists if the fallback issued more than
 * one slot, and a path outside the checkout only lands if containment is not being applied.
 */
test("a bound session with no task registers against its own single checkout", async () => {
  const repo = realpathSync(tempDir("mission-agent-evidence-taskless-"));
  const outside = realpathSync(tempDir("mission-agent-evidence-outside-"));
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, ".gitignore"), "evidence/\n");
    mkdirSync(join(repo, "evidence"));
    writeFileSync(join(repo, "evidence", "focused.tap"), "TAP version 13\nok 1 - taskless\n");
    writeFileSync(join(outside, "stolen.tap"), "not this agent's checkout\n");
    const { app, registry, session, workflows, versionId } = harness(
      repo,
      "taskless-bound-session",
      { task: false },
    );
    assert.equal(
      registry.taskForSession(session.id, session.cwd),
      undefined,
      "the fixture must reach the fallback, so it may not have a task",
    );

    const bound = workflows.createBinding({ workflowVersionId: versionId, sessionId: session.id });
    assert.equal(bound.ok, true, bound.ok ? "" : bound.message);
    assert.equal(workflows.resumeNeedsEvidence(session), true, "taskless bindings require resume tools");

    const artifact = (
      clientItemId: string,
      path: string,
      repositoryScope: string,
    ) => ({
      artifacts: [{
        kind: "text",
        clientItemId,
        path,
        caption: "Focused output from a conversation that has no task of its own",
        repositoryScope,
      }],
    });

    const accepted = await evidenceRequest(
      app,
      { env: { cwd: repo }, cwd: repo, ...artifact("taskless", "evidence/focused.tap", "repo-01") },
    );
    const body = await accepted.text();
    assert.equal(accepted.status, 200, body);
    assert.deepEqual(
      (JSON.parse(body) as { artifacts: Array<{ clientItemId: string }> })
        .artifacts.map((entry) => entry.clientItemId),
      ["taskless"],
      "the single slot resolved to the session's own checkout",
    );

    // Exactly ONE slot is issued, so the second repository of a multi-repo task cannot be
    // addressed by a conversation that has no task to have attached one.
    const extraSlot = await evidenceRequest(
      app,
      { env: { cwd: repo }, cwd: repo, ...artifact("second-repo", "evidence/focused.tap", "repo-02") },
    );
    assert.equal(extraSlot.status, 403);
    assert.equal((await extraSlot.json() as { code: string }).code, "repository_scope");

    // Containment still applies to the fallback root, so the session's checkout is a boundary
    // rather than merely a starting point.
    const escape = await evidenceRequest(
      app,
      {
        env: { cwd: repo },
        cwd: repo,
        ...artifact("outside", `${outside}/stolen.tap`, "repo-01"),
      },
    );
    // `artifact_path` carries the resolver's default 409 rather than the 403 the scope
    // refusals use. Asserted as it is rather than as it might read: what matters is that the
    // path never resolved, and pinning the status keeps a later widening honest.
    assert.equal(escape.status, 409);
    assert.equal((await escape.json() as { code: string }).code, "artifact_path");
    const withdrawal = await evidenceRequest(app, { env: { cwd: repo }, cwd: repo, withdrawClientItemIds: ["taskless"] });
    assert.equal(withdrawal.status, 200, "a binding without an intent episode can still withdraw its own evidence");
    assert.deepEqual(workflows.stagedEvidence(bound.value.id)?.artifacts, []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("an unbound session still cannot register agent evidence", async () => {
  const repo = realpathSync(tempDir("mission-agent-evidence-unbound-"));
  try {
    execFileSync("git", ["init", "-q", repo]);
    const { app, workflows, session } = harness(repo, "unbound-scout-session");

    const response = await evidenceRequest(app, {
      env: { cwd: repo },
      cwd: repo,
      commandOutputs: [{
        kind: "command",
        clientItemId: "focused-regression",
        command: "npm test",
        exitCode: 0,
        output: "ok",
        caption: "Evidence with no workflow to consume it",
        repositoryScope: "repo-01",
      }],
    });

    assert.equal(response.status, 403);
    assert.equal((await response.json() as { code: string }).code, "workflow_unbound");
    assert.equal(workflows.store.listWorkflowEvidence(noteKeyFor(session)).artifacts.length, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("session evidence eligibility follows the active immutable Persona binding", async () => {
  const repo = realpathSync(tempDir("mission-evidence-eligibility-"));
  try {
    execFileSync("git", ["init", "-q", repo]);
    const { app, session, workflows, versionId } = harness(repo, "eligibility-session");
    const eligible = async () => {
      const response = await app.request(`/api/sessions/${session.id}/workflow-evidence`, {
        headers: { host: "127.0.0.1:7317" },
      });
      assert.equal(response.status, 200);
      return (await response.json() as { registrationEligible: boolean }).registrationEligible;
    };
    assert.equal(await eligible(), false, "an empty tray is not an eligible workflow");
    assert.equal(workflows.resumeNeedsEvidence(session), false);
    const bound = workflows.createBinding({ workflowVersionId: versionId, sessionId: session.id });
    assert.ok(bound.ok);
    assert.equal(await eligible(), true, "manual attachment does not change task.workflowId");
    assert.equal(workflows.resumeNeedsEvidence(session), true, "late manual attachment is a resume obligation");

    // Publishing a graph without Personas must not change an already pinned binding.
    const noPersonaVersion = `${versionId}-without-personas`;
    const noPersonaGraph: PublishedWorkflowGraph = {
      nodes: [PERSONA_GRAPH.nodes[0]!, PERSONA_GRAPH.nodes[2]!],
      edges: [{ id: "s-e", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }],
    };
    openDb().prepare(`INSERT INTO workflow_versions (
      id, workflow_id, version, source_draft_revision, graph_json,
      completion_policy_json, binding_defaults_json, published_at
    ) SELECT ?, workflow_id, 2, 2, ?, completion_policy_json, binding_defaults_json, 2
      FROM workflow_versions WHERE id = ?`)
      .run(noPersonaVersion, JSON.stringify(noPersonaGraph), versionId);
    openDb().prepare("UPDATE workflow_definitions SET current_version_id = ? WHERE current_version_id = ?")
      .run(noPersonaVersion, versionId);
    assert.equal(await eligible(), true, "eligibility reads the bound version");
    assert.equal(workflows.resumeNeedsEvidence(session), true, "resumes read the pinned version, not the newer publication");
    assert.ok(workflows.archiveBinding(bound.value.id).ok);
    assert.equal(await eligible(), false, "removing the binding retires the obligation");
    const noPersona = workflows.createBinding({ workflowVersionId: noPersonaVersion, sessionId: session.id });
    assert.ok(noPersona.ok);
    assert.equal(await eligible(), false, "a binding without a Persona accepts no agent evidence");
    assert.equal(workflows.resumeNeedsEvidence(session), false);
    const sibling = workflows.store.insertBinding({
      id: "secondary-resume-binding", workflowVersionId: versionId, noteKey: noteKeyFor(session),
      sessionId: session.id, sessionAgent: session.agent, sessionName: session.name,
      sessionCwd: repo, sessionRepoRoot: repo, repoRoot: `${repo}-secondary`,
      triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 3, now: Date.now(),
    });
    const exited = { ...session, state: "exited" as const };
    assert.equal(workflows.resumeNeedsEvidence(exited), true,
      "a secondary Persona binding still requires tools after the SDK exits");
    assert.ok(workflows.archiveBinding(sibling.id).ok);
    await assert.rejects(workflows.stageAgentEvidence(session.id, { images: [] }),
      (error: { code?: string }) => error.code === "workflow_unbound");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("Foreman's registered view retains captured evidence without refilling the staging tray", async () => {
  const repo = realpathSync(tempDir("mission-evidence-captured-"));
  try {
    execFileSync("git", ["init", "-q", repo]);
    const { app, session, workflows, versionId } = harness(repo, "captured-session");
    const bound = workflows.createBinding({ workflowVersionId: versionId, sessionId: session.id });
    assert.ok(bound.ok);
    const staged = await workflows.stageAgentEvidence(session.id, {
      images: [],
      commandOutputs: [{ kind: "command", clientItemId: "captured-check", command: "npm run typecheck",
        exitCode: 0, output: "passed", caption: "Typecheck passed", repositoryScope: "repo-01" }],
    });
    assert.ok(staged);
    const first = workflows.store.createInitialSubmission(
      { id: "captured-run", binding: bound.value, intent: FIXTURE_RUN_INTENT,
        triggerSource: "manual", triggerKey: "captured-trigger", now: 3 },
      { id: "captured-submission", triggerSource: "manual", triggerKey: "captured-trigger",
        context: {}, evidence: {}, now: 3 },
    );
    const read = async (query = "") => {
      const response = await app.request(`/api/sessions/${session.id}/workflow-evidence${query}`, {
        headers: { host: "127.0.0.1:7317" },
      });
      assert.equal(response.status, 200);
      return await response.json() as typeof staged;
    };
    assert.deepEqual((await read()).artifacts, [], "the composer still lists only staged evidence");
    assert.deepEqual((await read("?view=registered")).artifacts.map(item => item.id),
      staged.artifacts.map(item => item.id), "capture must not erase registration for Foreman");
    assert.equal(workflows.store.listReservedWorkflowEvidence(first.submission.id).length, 1);
    assert.deepEqual(workflows.store.listWorkflowEvidence(noteKeyFor(session)).artifacts, [],
      "the read must not restage or mutate reservations");
    const other = harness(repo, "other-evidence-session");
    assert.deepEqual(other.workflows.stagedEvidenceForSession(other.session.id, "registered")?.artifacts, [],
      "another conversation cannot inherit registration");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
