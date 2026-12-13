import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { Task, TaskRepoEntry } from "../src/shared/types.ts";
import type { WorkflowBinding, WorkflowContextSnapshot, WorkflowInspectorGateState, WorkflowRunSummary } from "../src/shared/workflow.ts";
import { WorkflowInspectorGateStateSchema } from "../src/shared/protocol.ts";
import { mkTask, mkMuxHandle } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import { PNG_IMAGE } from "./helpers/llm-image-fixtures.ts";

// One workflow run is one repository.
//
// What is at stake, in both directions. Too few runs and a repository's changes ship with no
// review at all - the failure this phase exists to prevent, and the one that is invisible
// until somebody reads the merged diff. Too many and a repository that was never touched
// holds a pull request behind a review of nothing, or worse, pins a SIBLING repository's pull
// request and vetoes a merge adopted decision 4 says must be independent.
//
// The concurrency lives entirely at the binding and run layer. Every run below is an ordinary
// single-repository run: same adapter proofs, same `(round, segment)` evidence identity, same
// gate vocabulary. That is the design constraint, and the last test in this file is the one
// that says so - a single-repo session must come out of every rule here unchanged.

const home = tempDir("mission-per-repo-runs-");
process.env.MISSION_HOME = home;
process.env.HARNESS_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb, adoptInspectorPr } = await import("../src/server/db.ts");
const { saveImageUpload } = await import("../src/server/uploads.ts");
const { Registry } = await import("../src/server/registry.ts");
const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { WorkflowStore, clearWorkflowTables, workflowJson } =
  await import("../src/server/workflows/store.ts");
const { workflowCheckoutPath } = await import("../src/server/workflows/context.ts");

const db = openDb();

const PRIMARY_ROOT = "/repo";
const SECOND_ROOT = "/second";
const PRIMARY_BASE = "a".repeat(40);
const SECOND_BASE = "b".repeat(40);
const MOVED = "c".repeat(40);

let serial = 0;

function entry(over: Partial<TaskRepoEntry> = {}): TaskRepoEntry {
  return {
    repoRoot: SECOND_ROOT,
    worktreePath: null,
    branch: "feat/work",
    provider: "git",
    worktreeLeaseId: null,
    baseSha: SECOND_BASE,
    prUrl: null,
    prState: null,
    mergedAt: null,
    ...over,
  };
}

function snapshot(cwd: string, headSha: string): WorkflowContextSnapshot {
  return {
    primaryGoal: { rawPrompt: "Rename the shared field", refined: null, sourceNoteKey: "note" },
    humanDecisions: [],
    constraints: [],
    acceptanceCriteria: [],
    priorPersonaFeedback: [],
    session: { agent: "claude", name: "work", cwd, branch: "feat/work" },
    evidence: {
      headSha,
      diffFingerprint: `diff-${cwd}`,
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
}

interface SeedOptions {
  acceptsImages?: boolean;
  /** Attached repos on the task. Empty means a single-repo task. */
  extras?: TaskRepoEntry[];
  /**
   * Attached repos named by root, each given a worktree of its own under this seed's slot.
   * The ergonomic form for a case that needs more than one, since the worktree paths are
   * derived from a serial the caller cannot know before seeding.
   */
  extraRoots?: string[];
  /** Observed worktree heads, keyed by worktree path. Absent means "nothing has looked". */
  heads?: Record<string, string>;
  /** Whether the task exists at all - a bound conversation with no task is the manual case. */
  withTask?: boolean;
  triggerMode?: "manual" | "foreman_complete";
  deliveryMode?: "preview" | "live";
  /** Called at the start of each capture, so a test can hold one open and watch the rest. */
  holdCapture?: (binding: WorkflowBinding) => Promise<void>;
}

/**
 * A dispatched session with a workflow armed on its own checkout, and a task attaching
 * however many repositories the case needs.
 *
 * Deliberately close to what dispatch produces: one session whose cwd is the primary
 * worktree, one active binding on the conversation, and per-repo worktrees recorded on the
 * task. Everything a per-repo run needs to exist is derived from those - nothing here creates
 * a secondary binding, because the whole point is that the trigger does.
 */
function seed(over: SeedOptions = {}) {
  clearWorkflowTables(db);
  serial += 1;
  const suffix = String(serial);
  const sessionId = `session-${suffix}`;
  const agentSessionId = `agent-${suffix}`;
  const taskId = `task-${suffix}`;
  const primaryCwd = `/wt/${suffix}-0`;
  const secondCwd = `/wt/${suffix}-1`;
  const versionId = `v-${suffix}`;
  const workflowId = `w-${suffix}`;

  const graph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      ...(over.acceptsImages ? [{ id: "review", kind: "persona", position: { x: 100, y: 0 },
        persona: { sourcePersonaId: "review", sourceRevision: 1, name: "Review", description: "",
          guidanceMarkdown: "Review the evidence.", runner: "claude", model: "fake" },
      }] : []),
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [],
  };
  const completionPolicy = {
    kind: "inspector" as const,
    onFindings: "restart_workflow" as const,
    missingPrAction: "wait" as const,
  };
  const defaults = {
    triggerMode: over.triggerMode ?? ("manual" as const),
    deliveryMode: over.deliveryMode ?? ("preview" as const),
    maxRepairRounds: 3,
  };
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       resumption_policy, binding_defaults_json, draft_revision, current_version_id,
       archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, '', ?, ?, 'auto', ?, 1, ?, NULL, 1, 1)`,
  ).run(
    workflowId,
    `Workflow ${suffix}`,
    `workflow ${suffix}`,
    JSON.stringify(graph),
    JSON.stringify(completionPolicy),
    JSON.stringify(defaults),
    versionId,
  );
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, resumption_policy, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, ?, 'auto', ?, 1)`,
  ).run(
    versionId,
    workflowId,
    JSON.stringify(graph),
    JSON.stringify(completionPolicy),
    JSON.stringify(defaults),
  );

  setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: [PRIMARY_ROOT, SECOND_ROOT] });

  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: sessionId,
    agent: "claude",
    name: "work",
    nameSource: "process",
    cwd: primaryCwd,
    gitBranch: "feat/work",
    gitRoot: PRIMARY_ROOT,
    repoRoot: PRIMARY_ROOT,
    pid: 1000 + serial,
    tty: `ttys${serial}`,
    terminals: [mkMuxHandle({ paneId: `%${serial}` })],
    startedAt: 1,
  } as DiscoveredSession]);
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: agentSessionId,
    cwd: primaryCwd,
    transcriptPath: null,
    env: { tmuxPane: `%${serial}` },
  });

  const extras = over.extraRoots
    ? over.extraRoots.map((repoRoot, index) =>
        entry({ repoRoot, worktreePath: `/wt/${suffix}-${index + 1}` }))
    : (over.extras ?? [entry({ worktreePath: secondCwd })]);
  if (over.withTask !== false) {
    registry.upsertTask(mkTask({
      id: taskId,
      title: "Rename the shared field",
      status: "running",
      sessionId,
      repoRoot: PRIMARY_ROOT,
      worktreePath: primaryCwd,
      branch: "feat/work",
      provider: "git",
      baseSha: PRIMARY_BASE,
      extraRepos: extras,
    }) as Task);
    registry.bindTaskToWorkEpisode(taskId, sessionId);
  }
  if (over.heads) {
    registry.recordWorktreeHeads(new Map(Object.entries(over.heads)));
  }

  const store = new WorkflowStore(db);
  const anchor = store.insertBinding({
    id: `b-${suffix}`,
    workflowVersionId: versionId,
    noteKey: agentSessionId,
    sessionId,
    sessionAgent: "claude",
    sessionName: "work",
    sessionCwd: primaryCwd,
    sessionRepoRoot: PRIMARY_ROOT,
    triggerMode: over.triggerMode ?? "manual",
    deliveryMode: over.deliveryMode ?? "preview",
    maxRepairRounds: 3,
    now: Date.now() - 1_000,
  });

  const captures: WorkflowBinding[] = [];
  const manager = new WorkflowManager(registry, store, {
    // The one seam that matters here: capture must read the RUN'S checkout. Recording the
    // binding is how the per-repo evidence test proves it without a real worktree.
    readContextRaw: async (_registry, binding) => {
      captures.push(binding);
      if (over.holdCapture) await over.holdCapture(binding);
      const session = registry.getSession(binding.sessionId!)!;
      const cwd = workflowCheckoutPath(binding, session) ?? "/unknown";
      const context = snapshot(cwd, over.heads?.[cwd] ?? PRIMARY_BASE);
      return {
        raw: {
          primaryGoal: context.primaryGoal,
          humanDecisions: [],
          priorPersonaFeedback: [],
          session: context.session,
          evidence: context.evidence,
        },
        context,
        boundary: {
          noteKey: agentSessionId,
          sessionId,
          headSha: context.evidence.headSha,
          transcriptPath: null,
          transcriptSize: null,
          repositoryFingerprint: `fp-${cwd}`,
        },
      };
    },
    boundaryChanged: async () => false,
    compactContext: async (raw) => snapshot(raw.session.cwd ?? "/unknown", raw.evidence.headSha ?? ""),
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    recordInjection: () => {},
    resumptionSettleMs: 0,
  });

  return {
    registry,
    store,
    manager,
    anchor,
    sessionId,
    agentSessionId,
    taskId,
    primaryCwd,
    secondCwd,
    /** The worktree of the nth attached repo, in attach order. */
    extraCwd: (index: number) => `/wt/${suffix}-${index + 1}`,
    versionId,
    captures,
  };
}

/**
 * The repositories that got a run, sorted by repository.
 *
 * Sorted rather than left in creation order because sibling runs are created inside one
 * millisecond and `startedAt` cannot separate them - an order assertion here would be a
 * uuid-comparison assertion wearing a meaning. Which run LEADS is asserted where it matters,
 * off the value the trigger hands back.
 */
function reviewedRepos(f: ReturnType<typeof seed>): string[] {
  return f.store.listRuns()
    .map((run) => f.store.getBinding(run.bindingId)!.sessionRepoRoot ?? "")
    .sort();
}

// ---- binding uniqueness -----------------------------------------------------------------

test("a conversation owns one active binding PER REPOSITORY, and still only one per repo", () => {
  clearWorkflowTables(db);
  const insert = db.prepare(
    `INSERT INTO workflow_bindings (
       id, workflow_version_id, note_key, session_id, repo_root, trigger_mode, delivery_mode,
       state, max_repair_rounds, created_at, updated_at
     ) VALUES (?, 'v1', 'note', 'session', ?, 'manual', 'preview', ?, 5, 1, 1)`,
  );
  // The conversation's own checkout, and one attached repository. Both active at once - which
  // is the entire widening, and what one run per changed repo is built on.
  insert.run("own", "", "active");
  insert.run("second", SECOND_ROOT, "active");
  // The invariant that was NOT removed: a second active binding on the same repository of the
  // same conversation is still refused by the database rather than by whoever checked first.
  assert.throws(() => insert.run("duplicate-own", "", "active"));
  assert.throws(() => insert.run("duplicate-second", SECOND_ROOT, "active"));
  // History coexists exactly as it did.
  insert.run("archived", "", "archived");
});

test("the conversation's own binding is what every existing lookup still resolves", () => {
  const f = seed();
  const store = f.store;
  const sibling = store.insertBinding({
    id: `sibling-${serial}`,
    workflowVersionId: f.versionId,
    noteKey: f.agentSessionId,
    sessionId: f.sessionId,
    sessionAgent: "claude",
    sessionName: "work",
    sessionCwd: f.secondCwd,
    sessionRepoRoot: SECOND_ROOT,
    repoRoot: SECOND_ROOT,
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 3,
    now: Date.now(),
  });
  // `activeBindingForNote` is read by the create conflict check, the dispatch arming, the
  // Foreman claim and reattach. Every one of them means the conversation's own binding, and a
  // sibling repository's must never be handed back in its place.
  assert.equal(store.activeBindingForNote(f.agentSessionId)?.id, f.anchor.id);
  assert.equal(store.activeBindingForNoteRepo(f.agentSessionId, SECOND_ROOT)?.id, sibling.id);
  assert.deepEqual(
    store.activeBindingsForNote(f.agentSessionId).map((b) => b.repoRoot),
    ["", SECOND_ROOT],
    "the conversation's own binding sorts first, so surfaces list the session's repo first",
  );
});

// ---- run creation -----------------------------------------------------------------------

test("one run per CHANGED repo, and none for a repo the task never touched", async () => {
  const f = seed({ heads: { [`/wt/${serial + 1}-0`]: MOVED } });
  // Both worktrees exist; only the primary's head moved off its baseline.
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, MOVED],
    [f.secondCwd, SECOND_BASE],
  ]));
  const submitted = f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
  assert.equal(submitted.ok, true);
  await f.manager.stop();
  assert.deepEqual(reviewedRepos(f), [PRIMARY_ROOT]);
});

test("a changed ATTACHED repo gets its own run, on its own binding and worktree", async () => {
  const f = seed();
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, MOVED],
    [f.secondCwd, MOVED],
  ]));
  const submitted = f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
  assert.equal(submitted.ok, true);
  await f.manager.stop();
  assert.deepEqual(reviewedRepos(f), [PRIMARY_ROOT, SECOND_ROOT]);
  // The run this submission answers with is the conversation's own repository, because the
  // attach order puts the primary first and it changed.
  assert.equal(
    submitted.ok === true ? submitted.value.run.bindingId : "",
    f.anchor.id,
  );

  const sibling = f.store.activeBindingForNoteRepo(f.agentSessionId, SECOND_ROOT);
  assert.ok(sibling, "the attached repo's review got a binding of its own");
  // Everything but the repository is the conversation's own binding's, and each clone is
  // load-bearing: the same published version, the same delivery consent, and its OWN copy of
  // the repair budget so a finding here restarts only this repository's graph.
  assert.equal(sibling.workflowVersionId, f.anchor.workflowVersionId);
  assert.equal(sibling.deliveryMode, f.anchor.deliveryMode);
  assert.equal(sibling.maxRepairRounds, f.anchor.maxRepairRounds);
  assert.equal(sibling.sessionCwd, f.secondCwd, "evidence comes from the attached worktree");
  assert.equal(sibling.sessionRepoRoot, SECOND_ROOT);
});

test("a task whose PRIMARY is untouched gets no primary run - and the attached repo still does", async () => {
  const f = seed();
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, PRIMARY_BASE],
    [f.secondCwd, MOVED],
  ]));
  const submitted = f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
  assert.equal(submitted.ok, true);
  await f.manager.stop();
  // The run this submission answers with is the one that exists, not the primary's absent one.
  assert.deepEqual(reviewedRepos(f), [SECOND_ROOT]);
  assert.equal(f.store.activeRunForBinding(f.anchor.id), null);
});

test("a changed repo with no checkout left is reported, not swapped for the primary", async () => {
  // `repoChangeVerdict` reads an open pull request as changed BEFORE it looks at the
  // worktree, and a worktree can be reclaimed while its pull request is still open. That
  // repository is changed and unreviewable at once - there is no checkout to read evidence
  // from - and the two facts must not collapse into "nothing changed".
  //
  // What that collapse did was worse than useless: with the primary untouched, the fallback
  // reviewed the PRIMARY's unchanged checkout - a review of a repository that did not change,
  // standing in for the one that did.
  const f = seed({ extras: [entry({ worktreePath: null })] });
  f.registry.recordWorktreeHeads(new Map([[f.primaryCwd, PRIMARY_BASE]]));
  db.prepare(
    `INSERT INTO work_episode_prs (
       episode_id, repo_root, session_id, task_id, pr_url, pr_state, pr_head_sha,
       merged_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'open', NULL, NULL, 1)`,
  ).run(
    f.registry.workEpisodeForSession(f.sessionId)!.episodeId,
    SECOND_ROOT,
    f.sessionId,
    f.taskId,
    "https://github.com/owner/second/pull/2",
  );

  const reported: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => { reported.push(args.join(" ")); };
  try {
    f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
    await f.manager.stop();
  } finally {
    console.error = realError;
  }

  // The repository that cannot be reviewed is NAMED, rather than disappearing into a
  // fallback that reads as "this task changed nothing".
  assert.equal(
    reported.some((line) => line.includes(SECOND_ROOT) && line.includes("no worktree")),
    true,
    `the unreviewable repo should be reported; got ${JSON.stringify(reported)}`,
  );
  // No binding and no run were invented for a repository with nothing to read.
  assert.equal(f.store.activeBindingForNoteRepo(f.agentSessionId, SECOND_ROOT), null);
  // The conversation still keeps one review, so the completion boundary has an owner.
  assert.deepEqual(reviewedRepos(f), [PRIMARY_ROOT]);
});

test("a repo whose head nobody has read yet is REVIEWED, never silently skipped", async () => {
  // The shared predicate's third verdict. Completion holds on it, because completing early
  // ships work unmerged; run creation reviews on it, because skipping ships work unreviewed.
  // Same predicate, opposite conservative arm, and this is the arm that belongs here.
  const f = seed();
  f.registry.recordWorktreeHeads(new Map([[f.primaryCwd, PRIMARY_BASE]]));
  const submitted = f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
  assert.equal(submitted.ok, true);
  await f.manager.stop();
  assert.deepEqual(reviewedRepos(f), [SECOND_ROOT]);
});

test("a multi-repo turn that changed nothing anyone can see still gets one review", async () => {
  const f = seed();
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, PRIMARY_BASE],
    [f.secondCwd, SECOND_BASE],
  ]));
  const submitted = f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
  assert.equal(submitted.ok, true);
  await f.manager.stop();
  // The completion boundary keeps an owner. Zero runs would be a session that finished with
  // no review anywhere, which is worse than a review that finds nothing to say.
  assert.deepEqual(reviewedRepos(f), [PRIMARY_ROOT]);
});

test("a repo with a pull request is changed even when its head never moved", async () => {
  const f = seed();
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, PRIMARY_BASE],
    [f.secondCwd, SECOND_BASE],
  ]));
  db.prepare(
    `INSERT INTO work_episode_prs (
       episode_id, repo_root, session_id, task_id, pr_url, pr_state, pr_head_sha,
       merged_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'open', NULL, NULL, 1)`,
  ).run(
    f.registry.workEpisodeForSession(f.sessionId)!.episodeId,
    SECOND_ROOT,
    f.sessionId,
    f.taskId,
    "https://github.com/owner/second/pull/2",
  );
  const submitted = f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
  assert.equal(submitted.ok, true);
  await f.manager.stop();
  assert.deepEqual(reviewedRepos(f), [SECOND_ROOT]);
});

test("submitting to an attached repo's own binding reviews that repo and nothing else", async () => {
  // The repo discriminator on a submission IS the binding id, now that a binding is per
  // repository. Only the conversation's own binding fans out.
  const f = seed();
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, MOVED],
    [f.secondCwd, MOVED],
  ]));
  const sibling = f.store.insertBinding({
    id: `direct-${serial}`,
    workflowVersionId: f.versionId,
    noteKey: f.agentSessionId,
    sessionId: f.sessionId,
    sessionAgent: "claude",
    sessionName: "work",
    sessionCwd: f.secondCwd,
    sessionRepoRoot: SECOND_ROOT,
    repoRoot: SECOND_ROOT,
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 3,
    now: Date.now(),
  });
  const submitted = f.manager.enqueueSubmit(sibling.id, { requestId: "r1" });
  assert.equal(submitted.ok, true);
  await f.manager.stop();
  assert.deepEqual(reviewedRepos(f), [SECOND_ROOT]);
});

test("an expired manual request cannot recreate its review and can still review a newly changed sibling", async () => {
  const second = tempDir("second-checkout-");
  const third = tempDir("third-checkout-");
  const f = seed({ acceptsImages: true, extras: [entry({ worktreePath: second }), entry({ repoRoot: "/third", worktreePath: third })] });
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, PRIMARY_BASE], [second, MOVED], [third, SECOND_BASE],
  ]));
  const request = { requestId: "expired-retry" };
  const first = await f.manager.submit(f.anchor.id, request);
  assert.ok(first.ok);
  const run = first.value.run;
  const now = Date.now();
  f.store.setRunState(run.id, "completed", "complete", null, now);
  assert.deepEqual(f.store.runRetention({
    mode: "age-only", completedRunsBefore: now, rawEvidenceBefore: 0, maxCompletedRuns: 1000, now,
  }).deletedRunIds, [run.id]);

  const reopened = new WorkflowManager(f.registry, new WorkflowStore(db));
  const { uploadId } = saveImageUpload(PNG_IMAGE, "sibling-proof.png");
  const image = { kind: "upload" as const, repositoryScope: "repo-03" as const, clientItemId: "proof", caption: "Third checkout", uploadId };
  const withUpload = { ...request, evidence: [image] };
  try {
    const before = reopened.stagedEvidence(f.anchor.id);
    for (const bindingId of [run.bindingId, f.anchor.id]) {
      const retry = reopened.enqueueSubmit(bindingId, withUpload);
      assert.ok(!retry.ok);
      assert.equal(retry.reason, "conflict");
      assert.match(retry.message, /history has expired/);
      assert.deepEqual(reopened.stagedEvidence(f.anchor.id), before);
    }
    assert.deepEqual(reviewedRepos(f), []);
  } finally { await reopened.stop(); }
  f.registry.recordWorktreeHeads(new Map([[third, MOVED]]));
  const accepted = await f.manager.submit(f.anchor.id, withUpload);
  assert.ok(accepted.ok);
  assert.equal(f.store.listSubmissionImages(accepted.value.submission.id).length, 1);
  assert.deepEqual(reviewedRepos(f), ["/third"]);
  const tray = f.manager.stagedEvidence(f.anchor.id);
  const busy = f.manager.enqueueSubmit(f.anchor.id, { ...request, evidence: [{ ...image, clientItemId: "unused" }] });
  assert.ok(!busy.ok);
  assert.equal(busy.reason, "run_active");
  assert.deepEqual(f.manager.stagedEvidence(f.anchor.id), tray);
  assert.ok((await f.manager.submit(run.bindingId, { requestId: "new-review" })).ok);
  await f.manager.stop();
  assert.deepEqual(reviewedRepos(f), [SECOND_ROOT, "/third"]);
});

test("manual fan-out reserves the original repositories before publishing even if a subscriber throws", async t => {
  const f = seed({ extraRoots: [SECOND_ROOT, "/third"] });
  t.after(() => f.manager.stop());
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, MOVED], [f.secondCwd, MOVED], [f.extraCwd(1), SECOND_BASE],
  ]));
  let reservedAtPublication: string[] = [];
  const publish = t.mock.method(f.registry, "upsertWorkflowRun");
  publish.mock.mockImplementationOnce(() => {
    reservedAtPublication = reviewedRepos(f);
    throw new Error("subscriber disconnected");
  });
  const request = { requestId: "interrupted-fan-out" };
  const first = await f.manager.submit(f.anchor.id, request);
  assert.ok(first.ok);
  await f.manager.settleBackgroundWork();
  assert.deepEqual(reservedAtPublication, [PRIMARY_ROOT, SECOND_ROOT]);
  f.registry.recordWorktreeHeads(new Map([[f.extraCwd(1), MOVED]]));
  const retry = f.manager.enqueueSubmit(f.anchor.id, request);
  assert.ok(retry.ok && retry.idempotent);
  assert.deepEqual(reviewedRepos(f), [PRIMARY_ROOT, SECOND_ROOT]);
  for (const run of f.store.listRuns()) assert.notEqual(run.status, "capturing");
});

for (const leadSource of ["primary", "sibling", "detached sibling"] as const) {
  test(`replaying an expired ${leadSource} review resumes retained sibling captures in their original submissions`, async () => {
    const primaryChanged = leadSource === "primary";
    const f = seed({ extraRoots: [SECOND_ROOT, "/third"] });
    f.registry.recordWorktreeHeads(new Map([
      [f.primaryCwd, primaryChanged ? MOVED : PRIMARY_BASE], [f.secondCwd, MOVED], [f.extraCwd(1), MOVED],
    ]));
    const request = { requestId: "retry-interrupted-siblings" };
    const first = await f.manager.submit(f.anchor.id, request);
    assert.ok(first.ok);
    await f.manager.stop();
    const lead = first.value.run;
    assert.equal(lead.bindingId === f.anchor.id, primaryChanged);
    const now = Date.now();
    const siblings = f.store.listRuns().filter(run => run.id !== lead.id)
      .map(run => f.store.latestSubmission(run.id)!);
    assert.equal(siblings.length, primaryChanged ? 2 : 1);
    for (const sibling of siblings) {
      db.prepare("UPDATE workflow_submissions SET status = 'failed' WHERE id = ?").run(sibling.id);
      f.store.setRunState(sibling.runId, "blocked", "capture_interrupted", { error: "interrupted" }, now);
    }
    f.store.setRunState(lead.id, "completed", "complete", null, now);
    assert.deepEqual(f.store.runRetention({
      mode: "age-only", completedRunsBefore: now, rawEvidenceBefore: 0, maxCompletedRuns: 1000, now,
    }).deletedRunIds, [lead.id]);

    if (leadSource === "detached sibling") {
      const task = f.registry.getTask(f.taskId)!;
      f.registry.upsertTask({ ...task, extraRepos: task.extraRepos.filter(repo => repo.repoRoot !== SECOND_ROOT) });
      assert.deepEqual(f.registry.getTask(f.taskId)?.extraRepos.map(repo => repo.repoRoot), ["/third"]);
    }
    f.captures.length = 0;
    const replay = f.manager.enqueueSubmit(f.anchor.id, request);
    assert.ok(replay.ok);
    assert.ok(siblings.some(sibling => sibling.id === replay.value.submission.id));
    await f.manager.stop();
    const retainedRepos = primaryChanged ? [SECOND_ROOT, "/third"].sort() : ["/third"];
    assert.deepEqual(f.captures.map(binding => binding.repoRoot).sort(), retainedRepos);
    for (const sibling of siblings) {
      assert.deepEqual(f.store.listSubmissions(sibling.runId).map(sub => sub.id), [sibling.id]);
      assert.equal(f.store.listEvents(sibling.runId).filter(event => event.kind === "capture_resumed").length, 1);
    }
    const repeat = f.manager.enqueueSubmit(f.anchor.id, request);
    assert.ok(!repeat.ok);
    assert.equal(repeat.reason, primaryChanged ? "conflict" : "run_active");
    assert.deepEqual(reviewedRepos(f), retainedRepos);
    assert.equal(f.store.getRun(lead.id), null);
  });
}

test("a retry that finds a NEW repo changed still captures it, idempotent lead or not", async () => {
  // The lead's idempotency is the LEAD's answer and says nothing about its siblings, which are
  // only ever runs this call freshly created. Returning early on it stranded a genuinely new
  // sibling run in `capturing` for ever: durable, published, gating its repository's pull
  // request, and never captured.
  //
  // Reaching it takes three repositories, and the reason is worth stating. `prepareSubmit`
  // short-circuits at the top on the ANCHOR's trigger key, so a lead that IS the anchor never
  // gets as far as the per-target idempotency. The lead is a secondary only when the primary
  // is untouched - and only then can a replayed lead sit beside a newly changed sibling.
  const f = seed({ extraRoots: [SECOND_ROOT, "/third"] });
  const secondCwd = f.extraCwd(0);
  const thirdCwd = f.extraCwd(1);
  // First turn: the primary is untouched, so the FIRST attached repo leads.
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, PRIMARY_BASE],
    [secondCwd, MOVED],
    [thirdCwd, SECOND_BASE],
  ]));
  const first = f.manager.enqueueSubmit(f.anchor.id, { requestId: "retry-me" });
  assert.equal(first.ok, true);
  await f.manager.stop();
  assert.deepEqual(reviewedRepos(f), [SECOND_ROOT]);

  // That review finishes, so its binding has no ACTIVE run - but its submission, and so its
  // trigger key, are still there. That is what makes the retry read as a replay rather than
  // as a run already in flight.
  const leadRun = f.store.listRuns()[0]!;
  f.store.setRunState(leadRun.id, "completed", "complete", null, Date.now());

  // The third repository has changed by the time the retry lands.
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, PRIMARY_BASE],
    [secondCwd, MOVED],
    [thirdCwd, MOVED],
  ]));
  const retry = f.manager.enqueueSubmit(f.anchor.id, { requestId: "retry-me" });
  assert.equal(retry.ok, true);
  assert.equal(retry.ok === true && retry.idempotent, true, "the lead really is the replayed one");
  await f.manager.stop();

  // The newly changed repository got a run, and that run was CAPTURED rather than left behind.
  assert.deepEqual(reviewedRepos(f), [SECOND_ROOT, "/third"]);
  const third = f.store.activeBindingForNoteRepo(f.agentSessionId, "/third");
  assert.ok(third, "the newly changed repo got its binding");
  const thirdRun = f.store.activeRunForBinding(third.id);
  assert.ok(thirdRun, "the newly changed repo got its run");
  assert.notEqual(
    thirdRun.status,
    "capturing",
    "a run nobody captures never leaves `capturing`, and gates its repo's pull request for ever",
  );
});

// ---- the Foreman completion boundary ----------------------------------------------------

test("a refused lead completion leaves every sibling unclaimed", async t => {
  const f = seed({ triggerMode: "foreman_complete" });
  t.after(() => f.manager.stop());
  f.registry.recordWorktreeHeads(new Map([[f.primaryCwd, MOVED], [f.secondCwd, MOVED]]));
  const calls: string[] = [];
  t.mock.method(f.store, "claimForemanCompletion", (input: Parameters<typeof f.store.claimForemanCompletion>[0]) => {
    calls.push(input.binding.id);
    return { result: { claimed: false, reason: "no_binding" }, binding: input.binding,
      run: null, submission: null, created: false, previousFingerprint: undefined };
  });
  const result = await f.manager.claimCompletion(f.sessionId, {
    completionKind: "drain", marker: "b".repeat(64), summary: "work complete",
    expectedWorkCycle: null, evidenceFingerprint: "fp", expectedIntent: null,
  });
  assert.deepEqual(result, { claimed: false, reason: "no_binding" });
  assert.deepEqual(calls, [f.anchor.id]);
  assert.equal(f.store.listRuns().length, 0);
  assert.equal(f.captures.length, 0);
});

test("one settled turn spends ONE completion episode and starts a run per changed repo", async () => {
  const f = seed({ triggerMode: "foreman_complete" });
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, MOVED],
    [f.secondCwd, MOVED],
  ]));
  // The once-only drain guard Foreman arms: a queue with nothing left to do and no wrap-up
  // answer yet. Retiring it is what "this episode is spent" means.
  db.prepare(
    `INSERT INTO foreman_queues (
       note_key, cwd, branch, wrapup_asked_at, wrapup_answer, prompted_goal, updated_at
     ) VALUES (?, ?, 'feat/work', NULL, NULL, NULL, 10)`,
  ).run(f.agentSessionId, f.primaryCwd);
  db.prepare(
    `INSERT INTO foreman_queue_items (
       id, note_key, seq, intent, state, round, base_sha, transcript_anchor, gaps,
       send_attempts, verify_failures, escalation_reason, last_verdict, approved_at,
       proposed_payload, recovered_at, revision, created_at, updated_at, sent_at, completed_at
     ) VALUES (?, ?, 0, 'work', 'verified', 1, 'base', 1, '[]',
       1, 0, NULL, 'complete', NULL, NULL, NULL, 0, 1, 2, 1, 2)`,
  ).run(`item-${serial}`, f.agentSessionId);

  const result = await f.manager.claimCompletion(f.sessionId, {
    completionKind: "drain",
    marker: "d".repeat(64),
    expectedWorkCycle: null,
    summary: "work complete",
    evidenceFingerprint: "fp",
    expectedIntent: null,
  });
  await f.manager.stop();

  assert.equal(result.claimed, true);
  assert.deepEqual(reviewedRepos(f), [PRIMARY_ROOT, SECOND_ROOT]);
  // Spent once, however many repositories the turn touched. Retiring it a second time throws
  // - correctly - so a fan-out that claimed per repository would have failed here.
  const guard = db.prepare(
    `SELECT wrapup_asked_at, wrapup_answer FROM foreman_queues WHERE note_key = ?`,
  ).get(f.agentSessionId) as { wrapup_asked_at: number | null; wrapup_answer: string | null };
  assert.ok(guard.wrapup_asked_at !== null, "the completion episode was spent");
  assert.ok(guard.wrapup_answer?.startsWith("workflow:"));
  // The answer names the run the claim reported, which is the one it hands back.
  assert.equal(
    guard.wrapup_answer,
    `workflow:${result.claimed === true ? result.runId : ""}`,
  );
});

test("the completion boundary answers on the lead alone, never on every repo's capture", async () => {
  // `POST /api/sessions/:id/workflow-completion` is the Foreman worker's, and it fails CLOSED
  // on a lost response. A capture reads git and can include a 150-second compaction attempt,
  // so awaiting one per attached repository would stake the completion boundary - and the
  // shipping that follows it - on N of those finishing inside one HTTP timeout.
  //
  // Driven by holding the ATTACHED repo's capture open for ever: if the claim awaits it, this
  // test hangs, which is exactly what the defect did to the request.
  let releaseSibling!: () => void;
  const siblingHeld = new Promise<void>((resolve) => { releaseSibling = resolve; });
  let siblingStarted = false;
  const f = seed({
    triggerMode: "foreman_complete",
    holdCapture: async (binding) => {
      if (!binding.repoRoot) return;
      siblingStarted = true;
      await siblingHeld;
    },
  });
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, MOVED],
    [f.secondCwd, MOVED],
  ]));
  db.prepare(
    `INSERT INTO foreman_queues (
       note_key, cwd, branch, wrapup_asked_at, wrapup_answer, prompted_goal, updated_at
     ) VALUES (?, ?, 'feat/work', NULL, NULL, NULL, 10)`,
  ).run(f.agentSessionId, f.primaryCwd);
  db.prepare(
    `INSERT INTO foreman_queue_items (
       id, note_key, seq, intent, state, round, base_sha, transcript_anchor, gaps,
       send_attempts, verify_failures, escalation_reason, last_verdict, approved_at,
       proposed_payload, recovered_at, revision, created_at, updated_at, sent_at, completed_at
     ) VALUES (?, ?, 0, 'work', 'verified', 1, 'base', 1, '[]',
       1, 0, NULL, 'complete', NULL, NULL, NULL, 0, 1, 2, 1, 2)`,
  ).run(`item-${serial}`, f.agentSessionId);

  // Raced against a deadline rather than simply awaited: the defect this pins makes the claim
  // wait on a promise that is never resolved, so an unraced await would HANG the suite instead
  // of failing it. The bound is not a latency assertion - every capture here is stubbed and
  // instant, and the failure being measured is unbounded rather than slow.
  const result = await Promise.race([
    f.manager.claimCompletion(f.sessionId, {
      completionKind: "drain",
      marker: "f".repeat(64),
      expectedWorkCycle: null,
      summary: "work complete",
      evidenceFingerprint: "fp",
      expectedIntent: null,
    }),
    new Promise<never>((_resolve, reject) => {
      setTimeout(
        () => reject(new Error("claimCompletion awaited an attached repo's evidence capture")),
        5_000,
      ).unref();
    }),
  ]);
  // The claim answered while the attached repo's capture is still held open.
  assert.equal(result.claimed, true);

  // Both runs are durable already, because every claim is made before any evidence is read -
  // the reply speaks for the durable half, and that half does not wait on git.
  assert.deepEqual(reviewedRepos(f), [PRIMARY_ROOT, SECOND_ROOT]);
  releaseSibling();
  await f.manager.stop();
  assert.equal(siblingStarted, true, "the sibling's capture really was started, not skipped");
});

test("a repeated claim on the same proof starts nothing new", async () => {
  const f = seed({ triggerMode: "foreman_complete" });
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, MOVED],
    [f.secondCwd, MOVED],
  ]));
  db.prepare(
    `INSERT INTO foreman_queues (
       note_key, cwd, branch, wrapup_asked_at, wrapup_answer, prompted_goal, updated_at
     ) VALUES (?, ?, 'feat/work', NULL, NULL, NULL, 10)`,
  ).run(f.agentSessionId, f.primaryCwd);
  db.prepare(
    `INSERT INTO foreman_queue_items (
       id, note_key, seq, intent, state, round, base_sha, transcript_anchor, gaps,
       send_attempts, verify_failures, escalation_reason, last_verdict, approved_at,
       proposed_payload, recovered_at, revision, created_at, updated_at, sent_at, completed_at
     ) VALUES (?, ?, 0, 'work', 'verified', 1, 'base', 1, '[]',
       1, 0, NULL, 'complete', NULL, NULL, NULL, 0, 1, 2, 1, 2)`,
  ).run(`item-${serial}`, f.agentSessionId);
  const claim = {
    completionKind: "drain" as const,
    marker: "e".repeat(64),
    expectedWorkCycle: null,
    summary: "work complete",
    evidenceFingerprint: "fp",
    expectedIntent: null,
  };
  const first = await f.manager.claimCompletion(f.sessionId, claim);
  const again = await f.manager.claimCompletion(f.sessionId, claim);
  await f.manager.stop();
  assert.equal(first.claimed, true);
  assert.equal(again.claimed && again.state, "already_claimed");
  assert.equal(f.store.listRuns().length, 2, "still one run per repository, not four");
});

// ---- per-repo evidence ------------------------------------------------------------------

test("each run's evidence is read from ITS repository's worktree", async () => {
  const f = seed();
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, MOVED],
    [f.secondCwd, MOVED],
  ]));
  f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
  await f.manager.stop();
  const session = f.registry.getSession(f.sessionId)!;
  assert.deepEqual(
    f.captures.map((binding) => workflowCheckoutPath(binding, session)).sort(),
    [f.primaryCwd, f.secondCwd].sort(),
    "one capture per repository, each in its own checkout",
  );
});

test("the conversation's own run reads the LIVE session cwd, not the frozen copy", () => {
  // A primary run must review the checkout the agent is standing in. The frozen copy exists
  // to detect that the session moved (`reattach` compares them); reading it here would review
  // a checkout that was left behind.
  const anchor = {
    repoRoot: "",
    sessionCwd: "/stale",
  } as unknown as WorkflowBinding;
  assert.equal(workflowCheckoutPath(anchor, { cwd: "/live" }), "/live");
  const sibling = {
    repoRoot: SECOND_ROOT,
    sessionCwd: "/wt/second",
  } as unknown as WorkflowBinding;
  assert.equal(workflowCheckoutPath(sibling, { cwd: "/live" }), "/wt/second");
});

// ---- merge veto membership --------------------------------------------------------------

test("a run never vetoes a SIBLING repository's pull request", async () => {
  const f = seed();
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, MOVED],
    [f.secondCwd, MOVED],
  ]));
  f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
  await f.manager.stop();

  const now = Date.now();
  const pr = (key: string, url: string, repoRoot: string) => ({
    key,
    url,
    owner: "owner",
    repo: key.split("/")[1]!.split("#")[0]!,
    number: Number(key.split("#")[1]),
    repoRoot,
    cwd: repoRoot,
    sessionId: f.sessionId,
    source: "hook" as const,
    state: "open" as const,
    headSha: null,
    reviewPosture: null,
    round: 0,
    lastReviewedAt: null,
    lastError: null,
    failCount: 0,
    lastFailKind: null,
    nextAttemptAt: null,
    lastAttemptSha: null,
    mergedAt: null,
    mergeBlock: null,
    observedHeadSha: null,
    observedState: null,
    observedAt: null,
    headRefName: null,
    title: null,
    adoptedAt: now,
    updatedAt: now,
  });
  adoptInspectorPr(pr("owner/repo#1", "https://github.com/owner/repo/pull/1", PRIMARY_ROOT));
  adoptInspectorPr(pr("owner/second#2", "https://github.com/owner/second/pull/2", SECOND_ROOT));
  // `Session.prUrl` is the current branch's pull request, and it follows the session's OWN
  // checkout - so it can only ever name the primary's. The attached repo's run finds its own
  // through the adoption ledger instead, which is the whole reason that hint is per binding.
  f.registry.applyHook({
    agent: "claude",
    event: "PostToolUse",
    sessionId: f.agentSessionId,
    cwd: f.primaryCwd,
    transcriptPath: null,
    env: { tmuxPane: `%${serial}` },
    prUrl: "https://github.com/owner/repo/pull/1",
    prCreated: true,
  });

  // Both reviews are open, so both repositories' pull requests are held - by their OWN run.
  assert.equal(f.manager.mergeGate("owner/repo#1"), "pending");
  assert.equal(f.manager.mergeGate("owner/second#2"), "pending");

  // The attached repo's review finishes. Its pull request is released, and the primary's is
  // still held - independent per-PR merges, which is adopted decision 4.
  const sibling = f.store.activeBindingForNoteRepo(f.agentSessionId, SECOND_ROOT)!;
  const siblingRun = f.store.activeRunForBinding(sibling.id)!;
  f.store.setRunState(siblingRun.id, "completed", "complete", null, Date.now());
  assert.equal(f.manager.mergeGate("owner/second#2"), "none");
  assert.equal(f.manager.mergeGate("owner/repo#1"), "pending");
});

// ---- cross-run delivery serialization ---------------------------------------------------

/** Freeze the manager's background work, then re-open the writes these tests drive by hand;
 * a stopped manager otherwise starts no write, as during daemon shutdown. */
async function freeze(manager: InstanceType<typeof WorkflowManager>): Promise<void> {
  await manager.stop();
  (manager as unknown as { stopping: boolean }).stopping = false;
}

/** Both repositories reviewing at once, each run holding a Live repair packet of its own. */
async function twoLiveRuns() {
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [PRIMARY_ROOT] });
  const f = seed({ deliveryMode: "live" });
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, MOVED],
    [f.secondCwd, MOVED],
  ]));
  f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
  await freeze(f.manager);
  const bindings = f.store.activeBindingsForNote(f.agentSessionId);
  assert.equal(bindings.length, 2, "one binding per repository under review");
  const runs = bindings.map((binding) => {
    const run = f.store.activeRunForBinding(binding.id)!;
    const submission = f.store.latestSubmission(run.id)!;
    f.store.setRunState(run.id, "waiting_for_session", "persona_feedback", null, Date.now());
    f.store.setSubmissionState(submission.id, "waiting_for_session", Date.now());
    const delivery = f.store.prepareDelivery({
      id: `d-${binding.id}`,
      runId: run.id,
      submissionId: submission.id,
      kind: "persona_feedback",
      sessionId: f.sessionId,
      noteKey: f.agentSessionId,
      payload: `fix ${binding.sessionRepoRoot}`,
      payloadSha256: `sha-${binding.id}`,
    }).delivery;
    return { binding, run, submission, delivery };
  });
  return { f, runs };
}

test("two repositories' packets never type into one pane at once", async () => {
  const { f, runs } = await twoLiveRuns();
  const [first, second] = runs;
  assert.ok(first && second);

  // The first packet takes the turn.
  await (f.manager as unknown as {
    deliverPrepared(id: string, retry: boolean): Promise<void>;
  }).deliverPrepared(first.delivery.id, false);
  assert.equal(f.store.getDelivery(first.delivery.id)?.state, "delivered");

  // The second is HELD, not refused and not discarded: still `prepared`, so the same bytes go
  // out when the turn frees up. Refusing would block its run over a race.
  await (f.manager as unknown as {
    deliverPrepared(id: string, retry: boolean): Promise<void>;
  }).deliverPrepared(second.delivery.id, false);
  assert.equal(f.store.getDelivery(second.delivery.id)?.state, "prepared");
  assert.equal(
    f.store.listEvents(second.run.id).filter((e) => e.kind === "delivery_queued").length,
    1,
    "the hold is recorded once, naming the run that owns the turn",
  );

  // The holding run resubmits, which is the agent's repair landing. The SWEEP re-offers - not
  // a second explicit call - because that is what actually runs on a live daemon, and a queue
  // nothing dequeues is a stall wearing a nicer name.
  f.store.setRunState(first.run.id, "capturing", "capturing", null, Date.now());
  (f.manager as unknown as { scheduleQueuedDeliveries(noteKey: string): void })
    .scheduleQueuedDeliveries(f.agentSessionId);
  await f.manager.stop();
  assert.equal(f.store.getDelivery(second.delivery.id)?.state, "delivered");
});

for (const advance of ["unchanged", "observed-head", "target-head", "submission"] as const) {
  test(`queued Inspector feedback revalidates its gate: ${advance}`, async () => {
    const { f, runs } = await twoLiveRuns();
    const [first, second] = runs;
    assert.ok(first && second);
    const now = Date.now();
    const oldHead = second.submission.prHeadSha ?? PRIMARY_BASE;
    const newHead = "d".repeat(40);
    const gate = WorkflowInspectorGateStateSchema.parse({
      prKey: "owner/second#2", prUrl: "https://github.com/owner/second/pull/2",
      targetHeadSha: oldHead, failedHeadSha: oldHead,
      observedHeadSha: oldHead, enteredAt: now, lastObservedAt: now,
      reviewPosture: "live", waitReason: "findings", findingFingerprints: ["queued-finding"],
    });
    db.prepare("UPDATE workflow_versions SET completion_policy_json = json_set(completion_policy_json, '$.onFindings', 'inspector_only') WHERE id = ?")
      .run(f.versionId);
    db.prepare("UPDATE workflow_deliveries SET kind = 'inspector_feedback' WHERE id = ?")
      .run(second.delivery.id);
    f.store.setRunState(second.run.id, "waiting_for_new_head", "inspector_findings", workflowJson(gate), now);
    const manager = f.manager as unknown as {
      deliverPrepared(id: string, retry: boolean): Promise<void>;
      scheduleQueuedDeliveries(noteKey: string): void;
    };
    await manager.deliverPrepared(first.delivery.id, false);
    await manager.deliverPrepared(second.delivery.id, false);
    assert.equal(f.store.getDelivery(second.delivery.id)?.state, "prepared");
    assert.equal(f.store.listEvents(second.run.id).filter(e => e.kind === "delivery_queued").length, 1);
    if (advance === "observed-head") {
      f.store.setRunState(second.run.id, "waiting_for_new_head", "inspector_findings",
        workflowJson({ ...gate, observedHeadSha: newHead }), now + 1);
    } else if (advance !== "unchanged") {
      const next: WorkflowInspectorGateState = {
        ...gate, targetHeadSha: newHead, observedHeadSha: newHead, waitReason: "review_pending",
      };
      if (advance === "submission") {
        assert.ok(f.store.createInspectorOnlySubmission({
          id: `queued-new-submission-${serial}`, runId: second.run.id,
          triggerKey: `queued-new-submission-${serial}`, newHeadSha: newHead,
          failedHeadSha: oldHead, priorFindingFingerprints: gate.findingFingerprints,
          bypassReason: "Inspector-only fixture", expectedState: gate, state: next, now: now + 1,
        }));
      } else f.store.setRunState(second.run.id, "waiting_for_inspector", "inspector_review", workflowJson(next), now + 1);
    }
    const before = f.store.getRun(second.run.id);
    f.store.setRunState(first.run.id, "capturing", "capturing", null, now + 2);
    manager.scheduleQueuedDeliveries(f.agentSessionId);
    await f.manager.stop();
    const packet = f.store.getDelivery(second.delivery.id)!;
    assert.equal(packet.state, advance === "unchanged" ? "delivered" : "prepared");
    if (advance !== "unchanged") {
      assert.equal(packet.deliveredAt, null);
      assert.deepEqual(f.store.getRun(second.run.id), before, "stale feedback must not block the newer review");
      assert.equal(f.store.listEvents(second.run.id).filter(e => e.kind === "delivery_sending").length, 0);
    }
  });
}

test("Inspector feedback revalidates again at the terminal write boundary", async () => {
  const { f, runs } = await twoLiveRuns();
  const target = runs[1]!;
  const now = Date.now();
  const gate = WorkflowInspectorGateStateSchema.parse({
    prKey: "owner/second#2", prUrl: "https://github.com/owner/second/pull/2",
    targetHeadSha: PRIMARY_BASE, failedHeadSha: PRIMARY_BASE,
    observedHeadSha: PRIMARY_BASE, enteredAt: now, lastObservedAt: now,
    reviewPosture: "live", waitReason: "findings", findingFingerprints: ["late-finding"],
  });
  db.prepare("UPDATE workflow_deliveries SET kind = 'inspector_feedback' WHERE id = ?").run(target.delivery.id);
  f.store.setRunState(target.run.id, "waiting_for_session", "inspector_findings", workflowJson(gate), now);
  let attempts = 0;
  const manager = new WorkflowManager(f.registry, f.store, {
    inject: async (_session, _payload, _options, guard) => {
      attempts += 1;
      f.store.setRunState(target.run.id, "waiting_for_inspector", "inspector_review", workflowJson({
        ...gate, targetHeadSha: MOVED, observedHeadSha: MOVED, waitReason: "review_pending",
      }), now + 1);
      const error = guard?.();
      assert.equal(error, "inspector_feedback_superseded");
      return { ok: false, pasted: false, submitVerified: false, error };
    },
    recordInjection: () => {},
  });
  await (manager as unknown as { deliverPrepared(id: string, retry: boolean): Promise<void> })
    .deliverPrepared(target.delivery.id, false);
  await manager.stop();
  assert.equal(attempts, 1);
  assert.equal(f.store.getDelivery(target.delivery.id)?.state, "prepared");
  assert.equal(f.store.getDelivery(target.delivery.id)?.deliveredAt, null);
  assert.equal(f.store.getRun(target.run.id)?.currentPhase, "inspector_review");
});

test("a sibling evidence-readiness hold is visible until a new submission releases the queue", async () => {
  const { f, runs } = await twoLiveRuns();
  const primary = runs.find(entry => !entry.binding.repoRoot)!;
  const secondary = runs.find(entry => entry.binding.repoRoot)!;
  db.prepare("UPDATE workflow_deliveries SET kind = 'evidence_readiness' WHERE id = ?").run(secondary.delivery.id);
  f.store.setRunState(secondary.run.id, "waiting_for_evidence_readiness", "evidence_readiness", null, Date.now());
  const manager = f.manager as unknown as {
    deliverPrepared(id: string, retry: boolean): Promise<void>;
    scheduleQueuedDeliveries(noteKey: string): void;
  };
  await manager.deliverPrepared(secondary.delivery.id, false);
  await manager.deliverPrepared(primary.delivery.id, false);
  assert.equal(f.store.getDelivery(primary.delivery.id)?.state, "prepared");
  assert.deepEqual(f.store.runSummary(primary.run.id)?.deliveryHold,
    f.store.runDetail(primary.run.id)?.deliveryHold, "Fleet and run detail share live ownership");
  assert.deepEqual(f.store.runDetail(primary.run.id)?.deliveryHold, {
    runId: secondary.run.id, deliveryId: secondary.delivery.id,
    repoRoot: SECOND_ROOT, kind: "evidence_readiness", state: "delivered",
  });
  // Idle alone never acknowledges missing evidence or fabricates a delivery.
  manager.scheduleQueuedDeliveries(f.agentSessionId);
  await freeze(f.manager);
  assert.equal(f.store.getDelivery(primary.delivery.id)?.state, "prepared");
  f.store.setSubmissionState(secondary.submission.id, "waiting_for_evidence_readiness", Date.now());
  const refine = { id: "secondary-evidence-segment", runId: secondary.run.id,
    waitingSubmissionId: secondary.submission.id, triggerKey: "new-evidence", manualRetry: false, now: Date.now() };
  assert.deepEqual(f.store.reserveEvidenceReadinessRefinement(refine), { ok: false, reason: "no_change" });
  f.store.stageWorkflowEvidence(f.agentSessionId, [], Date.now(), null, [{
    id: "secondary-claim", clientCriterionId: "secondary-criterion", criterion: "Secondary proof is registered",
    proofClass: "focused_execution", repositoryScope: "repo-02", sourceRoot: secondary.binding.sessionCwd!,
    links: [],
  }]);
  // A newly captured submission answers the old readiness packet even if the new
  // submission still has gaps. It must receive its own packet through the ordinary queue.
  const refined = f.store.reserveEvidenceReadinessRefinement(refine);
  assert.equal(refined.ok, true, "the worktree-scoped generation wakes the secondary run");
  assert.equal(f.store.listSubmissionCoverage(refine.id).length, 1);
  assert.equal(f.store.getSubmission(refine.id)?.round, secondary.submission.round);
  assert.equal(f.store.runSummary(primary.run.id)?.deliveryHold, null);
  assert.equal(f.store.runDetail(primary.run.id)?.deliveryHold, null);
  manager.scheduleQueuedDeliveries(f.agentSessionId);
  await f.manager.stop();
  assert.equal(f.store.getDelivery(primary.delivery.id)?.state, "delivered");
  assert.equal(f.store.runSummary(primary.run.id)?.deliveryHold, null);
  assert.equal(f.store.runDetail(primary.run.id)?.deliveryHold, null);
});

test("Fleet marks prepared evidence readiness feedback only in Preview", async () => {
  const { f, runs } = await twoLiveRuns();
  const [target] = runs;
  assert.ok(target);
  f.store.setRunState(target.run.id, "waiting_for_evidence_readiness", "evidence_readiness");
  db.prepare("UPDATE workflow_deliveries SET kind = 'evidence_readiness', state = 'prepared' WHERE id = ?").run(target.delivery.id);
  assert.equal(f.store.runSummary(target.run.id)?.previewFeedbackPrepared, undefined);
  f.store.updateBinding(target.binding.id, { deliveryMode: "preview" });
  assert.equal(f.store.runSummary(target.run.id)?.previewFeedbackPrepared, true);
  db.prepare("UPDATE workflow_deliveries SET state = 'delivered' WHERE id = ?").run(target.delivery.id);
  assert.equal(f.store.runSummary(target.run.id)?.previewFeedbackPrepared, undefined);
});

test("malformed sibling ownership is contained in summaries and blocks delivery arbitration", async () => {
  const { f, runs } = await twoLiveRuns();
  const [waiting, owner] = runs;
  assert.ok(waiting && owner);
  db.prepare("UPDATE workflow_deliveries SET state = 'sending' WHERE id = ?").run(owner.delivery.id);
  db.prepare("UPDATE workflow_runs SET gate_state_json = 'broken' WHERE id = ?").run(owner.run.id);
  assert.equal(f.store.listRunSummaries().find(summary => summary.id === waiting.run.id)?.deliveryHold, null);
  assert.throws(() => f.store.conversationDeliveryHold(waiting.delivery));
});

test("a BLOCKED run's unresolved packet never holds its siblings hostage", async () => {
  const { f, runs } = await twoLiveRuns();
  const [first, second] = runs;
  assert.ok(first && second);
  // An uncertain write blocks its run until a person resolves it. Holding every sibling
  // behind that would turn one unanswered question into a stalled conversation.
  f.store.claimDeliverySend(first.delivery.id);
  f.store.finishDeliverySend(first.delivery.id, "uncertain", "test");
  await (f.manager as unknown as {
    deliverPrepared(id: string, retry: boolean): Promise<void>;
  }).deliverPrepared(second.delivery.id, false);
  assert.equal(f.store.getDelivery(second.delivery.id)?.state, "delivered");
});

test("a queued packet whose run ends is forgotten, not remembered for ever", async () => {
  // The id the queue remembers is a delivery id, so it has to be swept by asking that
  // DELIVERY - not by walking bindings to their runs. A run that goes terminal while one of
  // its packets waits (its binding archived, its run cancelled, while a sibling repository
  // still owns the pane) is never walked again, because `activeRunForBinding` excludes
  // terminal runs, and the id would sit in memory for the life of the process.
  const { f, runs } = await twoLiveRuns();
  const [first, second] = runs;
  assert.ok(first && second);
  const queued = f.manager as unknown as {
    deliverPrepared(id: string, retry: boolean): Promise<void>;
    scheduleQueuedDeliveries(noteKey: string): void;
    queuedDeliveries: Set<string>;
  };
  await queued.deliverPrepared(first.delivery.id, false);
  await queued.deliverPrepared(second.delivery.id, false);
  assert.equal(queued.queuedDeliveries.has(second.delivery.id), true);

  // The waiting repository's review is cancelled out from under its queued packet - the one
  // shape the binding walk cannot see, because the run it would have to reach is gone.
  f.store.archiveBindingAndCancel(second.binding.id, Date.now());
  assert.notEqual(f.store.getDelivery(second.delivery.id)?.state, "prepared");
  queued.scheduleQueuedDeliveries(f.agentSessionId);
  assert.equal(
    queued.queuedDeliveries.has(second.delivery.id),
    false,
    "the queue lets go of a packet it can never send",
  );
  await f.manager.stop();
});

test("the queue re-derives itself from persisted state after a restart", async () => {
  const { f, runs } = await twoLiveRuns();
  const [first, second] = runs;
  assert.ok(first && second);
  await (f.manager as unknown as {
    deliverPrepared(id: string, retry: boolean): Promise<void>;
  }).deliverPrepared(first.delivery.id, false);
  await (f.manager as unknown as {
    deliverPrepared(id: string, retry: boolean): Promise<void>;
  }).deliverPrepared(second.delivery.id, false);
  assert.equal(f.store.getDelivery(second.delivery.id)?.state, "prepared");

  // A fresh manager over the same rows - the daemon restarting. Nothing durable says
  // "queued"; the queue is the answer `conversationDeliveryHold` gives about persisted
  // delivery and run state, so the same packet is held again for the same reason.
  const restarted = new WorkflowManager(f.registry, f.store, {
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    recordInjection: () => {},
  });
  await (restarted as unknown as {
    deliverPrepared(id: string, retry: boolean): Promise<void>;
  }).deliverPrepared(second.delivery.id, false);
  assert.equal(f.store.getDelivery(second.delivery.id)?.state, "prepared");
  await restarted.stop();
});

test("a single-repo conversation's delivery is never queued behind anything", async () => {
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [PRIMARY_ROOT] });
  const f = seed({ extras: [], deliveryMode: "live" });
  f.registry.recordWorktreeHeads(new Map([[f.primaryCwd, MOVED]]));
  f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
  await freeze(f.manager);
  const run = f.store.activeRunForBinding(f.anchor.id)!;
  const submission = f.store.latestSubmission(run.id)!;
  f.store.setRunState(run.id, "waiting_for_session", "persona_feedback", null, Date.now());
  f.store.setSubmissionState(submission.id, "waiting_for_session", Date.now());
  const delivery = f.store.prepareDelivery({
    id: "d-solo",
    runId: run.id,
    submissionId: submission.id,
    kind: "persona_feedback",
    sessionId: f.sessionId,
    noteKey: f.agentSessionId,
    payload: "fix it",
    payloadSha256: "sha-solo",
  }).delivery;
  await (f.manager as unknown as {
    deliverPrepared(id: string, retry: boolean): Promise<void>;
  }).deliverPrepared(delivery.id, false);
  assert.equal(f.store.getDelivery(delivery.id)?.state, "delivered");
  assert.deepEqual(f.store.listEvents(run.id).filter((e) => e.kind === "delivery_queued"), []);
});

// ---- single-repo regression -------------------------------------------------------------

test("a single-repo session takes exactly the path it always took", async () => {
  for (const over of [{ extras: [] }, { withTask: false as const }]) {
    const f = seed(over);
    f.registry.recordWorktreeHeads(new Map([[f.primaryCwd, MOVED]]));
    const submitted = f.manager.enqueueSubmit(f.anchor.id, { requestId: "r1" });
    assert.equal(submitted.ok, true);
    await f.manager.stop();
    // One run, on the conversation's own binding, and NO sibling binding was ever created.
    assert.deepEqual(reviewedRepos(f), [PRIMARY_ROOT]);
    assert.deepEqual(
      f.store.activeBindingsForNote(f.agentSessionId).map((b) => b.id),
      [f.anchor.id],
    );
    // And a second submission on a binding whose run is still active is refused exactly as
    // it was, with that run attached.
    const again = f.manager.enqueueSubmit(f.anchor.id, { requestId: "r2" });
    assert.equal(again.ok, false);
    assert.equal(again.ok === false && again.reason, "run_active");
  }
});

// ---- capture lock -----------------------------------------------------------------------

// `activateSiblingRuns` starts one `captureAndActivate` per repository WITHOUT awaiting, and
// sibling bindings share a note key by construction - `ensureRepoBinding` copies the anchor's.
// So a task attached to three repositories drives three concurrent callers through
// `withCaptureLock` on one key, and that lock is the only thing between them and the
// note-keyed evidence staging tables. One holder plus one waiter serializes by luck, because
// the waiter is the only one reading the map; three is the case that says out loud what the
// lock has to guarantee.
test("three concurrent captures serialize on one note key", async () => {
  const f = seed();
  const locks = (f.manager as unknown as { captureLocks: Map<string, unknown> }).captureLocks;
  const lock = (f.manager as unknown as {
    withCaptureLock<T>(noteKey: string, fn: () => Promise<T>): Promise<T>;
  }).withCaptureLock.bind(f.manager);
  let active = 0;
  let maximum = 0;
  const order: number[] = [];
  const held = [1, 2, 3].map((id) => lock(f.agentSessionId, async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push(id);
    active -= 1;
  }));
  // The readiness sweep skips a conversation whose note key is locked, so every caller has to
  // be visible in this map from the moment it queues - not from the moment it runs.
  assert.equal(locks.has(f.agentSessionId), true);
  await Promise.all(held);
  assert.equal(maximum, 1, "the capture lock let two note-keyed captures overlap");
  assert.deepEqual(order, [1, 2, 3], "queued captures ran out of order");
  // And the key is given back, so the sweep can own the conversation again.
  assert.equal(locks.has(f.agentSessionId), false);
  await f.manager.stop();
});

// A FIFO lock makes acquisition ORDER meaningful, and `submit` is awaited by its caller. The
// Foreman completion path already creates the lead's capture before firing the fan-out, for
// the reason it states at length: a capture reads git and can include a compaction, so a lead
// queued behind its siblings puts one of those per attached repository on the request path.
// The manual paths fire the fan-out too, so they have to reserve the lead's place first.
test("the lead takes the capture lock ahead of its siblings", async () => {
  const entered: string[] = [];
  const f = seed({
    extraRoots: [SECOND_ROOT, "/third"],
    holdCapture: async (binding) => { entered.push(binding.sessionRepoRoot ?? "?"); },
  });
  f.registry.recordWorktreeHeads(new Map([
    [f.primaryCwd, MOVED],
    [f.extraCwd(0), MOVED],
    [f.extraCwd(1), MOVED],
  ]));
  const submitted = await f.manager.submit(f.anchor.id, { requestId: "lead-first" });
  assert.equal(submitted.ok, true);
  await f.manager.stop();
  assert.deepEqual(reviewedRepos(f), [PRIMARY_ROOT, SECOND_ROOT, "/third"].sort());
  assert.equal(entered[0], PRIMARY_ROOT, "a sibling entered the critical section before the lead");
  assert.equal(entered.length, 3);
});


test("publishing a queue owner refreshes sibling hold summaries over the fleet stream", async () => {
  const { f, runs } = await twoLiveRuns();
  const [owner, queued] = runs;
  assert.ok(owner && queued);
  const manager = f.manager as unknown as {
    deliverPrepared(id: string, retry: boolean): Promise<void>;
    publishRun(id: string): void;
  };
  await manager.deliverPrepared(owner.delivery.id, false);
  await manager.deliverPrepared(queued.delivery.id, false);
  const siblingUpdates: WorkflowRunSummary[] = [];
  // This is the subscription used by /events, not a read of the registry's final map.
  const unsubscribe = f.registry.subscribe(event => {
    if (event.type === "workflow_run_upsert" && event.run.id === queued.run.id) siblingUpdates.push(event.run);
  });
  try {
    manager.publishRun(queued.run.id);
    assert.equal(siblingUpdates.length, 1);
    assert.equal(siblingUpdates[0]?.deliveryHold?.runId, owner.run.id, "Fleet first receives the stale hold");
    assert.equal(f.registry.workflowRunSummaries().find(r => r.id === queued.run.id)?.deliveryHold?.runId, owner.run.id);
    f.store.setRunState(owner.run.id, "completed", "complete", null, Date.now());
    manager.publishRun(owner.run.id);
    assert.equal(siblingUpdates.length, 2, "owner release must emit the sibling's update to Fleet");
    assert.equal(siblingUpdates[1]?.deliveryHold, null, "the emitted update clears the old owner");
    assert.equal(f.registry.workflowRunSummaries().find(r => r.id === queued.run.id)?.deliveryHold, null);
  } finally {
    unsubscribe();
    await f.manager.stop();
  }
});

// ---- intent cards hold submission and completion (docs/plans/editable-intent, phase 2) ----

test("an open intent card refuses a manual submission and Foreman's claim, naming the card; with the preview off both proceed", async (t) => {
  const flags = await import("../src/server/feature-flags/index.ts");
  const { ReviewManager } = await import("../src/server/reviews.ts");
  const { fileIntentProposal } = await import("../src/server/intent/proposals.ts");
  const { IntentProposalOpenError } = await import("../src/server/workflows/manager.ts");
  const { seedGoal } = await import("./helpers/goal-seed.ts");
  const setFlag = (enabled: boolean) =>
    assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled }).ok, true);
  setFlag(true);
  t.after(() => setFlag(false));

  const f = seed({ triggerMode: "foreman_complete" });
  t.after(() => f.manager.stop());
  f.registry.recordWorktreeHeads(new Map([[f.primaryCwd, MOVED], [f.secondCwd, MOVED]]));
  seedGoal(f.registry, f.sessionId, {
    objective: "Rename the shared field", text: "Rename the shared field", source: "model", relationship: "initial",
    objectiveVersion: 1, promptRevision: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  });
  const filed = fileIntentProposal(f.registry, new ReviewManager(f.registry), {
    sessionId: f.sessionId, source: "session", proposed: "Rename the field and its column",
    instruction: "the column must follow", objectiveVersion: 1,
  });
  assert.equal(filed.kind, "filed");
  const reviewId = f.registry.openIntentProposal(f.agentSessionId)!.reviewId;

  const submitted = await f.manager.submit(f.anchor.id, { requestId: "intent-held" });
  assert.equal(submitted.ok, false);
  assert.deepEqual(!submitted.ok && { reason: submitted.reason, current: submitted.current },
    { reason: "intent_proposal_open", current: { reviewId } });

  await assert.rejects(
    f.manager.claimCompletion(f.sessionId, {
      completionKind: "drain", marker: "c".repeat(64), summary: "work complete",
      expectedWorkCycle: null, evidenceFingerprint: "fp", expectedIntent: null,
    }),
    (error: unknown) => error instanceof IntentProposalOpenError && error.code === "intent_proposal_open" && error.reviewId === reviewId,
  );
  assert.equal(f.store.listRuns().length, 0);

  // The preview off: the card is inactive and holds nothing.
  setFlag(false);
  const after = await f.manager.submit(f.anchor.id, { requestId: "intent-released" });
  assert.equal(after.ok, true);
});
