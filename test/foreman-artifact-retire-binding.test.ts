import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import { seedGoal } from "./helpers/goal-seed.ts";

// Foreman's real prompted tick, against the real daemon routes, on a ship session whose finished
// diff holds only a review artifact. The retire is the right verdict, but a bound Foreman Complete
// workflow still waits on it, so the decision must say so (`bindingPending`), and an unreadable
// binding must hold the generation rather than retire it without the mark: the decision is
// written once, and a retire without it would hide the unstarted workflow for good.

const home = tempDir("mission-foreman-artifact-retire-binding-");
process.env.MISSION_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { processPromptedWrapup } = await import("../src/server/foreman/worker.ts");
const { ForemanClient } = await import("../src/server/foreman/client.ts");
const { ForemanConfigSchema } = await import("../src/shared/protocol.ts");
type ReviewManager = import("../src/server/reviews.ts").ReviewManager;

openDb();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const PNG_MOCKUP = "diff --git a/docs/mockups/idle-rail.png b/docs/mockups/idle-rail.png\n"
  + "new file mode 100644\nBinary files /dev/null and b/docs/mockups/idle-rail.png differ\n";
const SOURCE = "diff --git a/src/web/idle-rail.tsx b/src/web/idle-rail.tsx\n"
  + "--- a/src/web/idle-rail.tsx\n+++ b/src/web/idle-rail.tsx\n@@ -1 +1 @@\n-a\n+b\n";
const PROMPT = "Redesign the idle rail.";

let n = 0;

/**
 * One idle ship session that finished a work cycle, behind the real routes. The daemon reads
 * that would shell out to git or read a transcript file are answered here: the diff (artifact-
 * only unless `patch` says otherwise), the transcript anchor, the registered evidence (none),
 * and the binding ownership read,
 * which each scenario chooses. Returns the tick and the ownership reads it made.
 */
function shipRun(
  t: TestContext,
  ownership: "fails" | "foreman_complete" | "none",
  patch = PNG_MOCKUP,
) {
  const registry = new Registry();
  const queues = new QueueManager(registry);
  const app = buildApp({ registry, reviews: {} as ReviewManager, tasks: new TaskManager(registry), queues });
  const id = ++n;
  const sessionId = `sdk:artifact-retire-${id}`;
  const noteKey = `${sessionId}-thread`;
  registry.registerSdkSession({
    id: sessionId, agent: "claude", name: `artifact retire ${id}`, cwd: "/repo",
    gitBranch: "feat/idle-rail", gitRoot: "/repo", repoRoot: "/repo",
  });
  registry.bindLaunchedAgentSession(sessionId, "claude", noteKey);
  registry.upsertTask(mkTask({
    id: `artifact-retire-task-${id}`, kind: "ship", status: "running", sessionId, repoRoot: "/repo", workflowId: null,
  }));
  const hook = (event: "UserPromptSubmit" | "PreToolUse" | "Stop", ts: number) => registry.applyHook({
    agent: "claude", event, sessionId: noteKey, cwd: "/repo", transcriptPath: null, env: {},
    ...(event === "UserPromptSubmit" ? { prompt: PROMPT } : {}),
    ...(event === "PreToolUse" ? { toolName: "Write" } : {}), ts,
  });
  const at = Date.now() - 60_000;
  hook("UserPromptSubmit", at);
  hook("PreToolUse", at + 1);
  hook("Stop", at + 2);
  seedGoal(registry, sessionId, {
    prompt: PROMPT, text: PROMPT, objective: PROMPT, focus: PROMPT,
    relationship: "initial", rationale: "Initial objective", objectiveVersion: 1,
    promptRevision: 1, resolvedPromptRevision: 1, pendingPrompts: [], source: "model",
  });

  const ownershipReads: string[] = [];
  t.mock.method(globalThis, "fetch", async (...[input, init]: Parameters<typeof fetch>) => {
    const request = new Request(input, init);
    const path = decodeURIComponent(new URL(request.url).pathname);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (path === `/api/sessions/${sessionId}/diff`) {
      return json({
        ok: true, error: null, base: "main", baseSha: "base", headSha: "head", repoRoot: "/repo",
        branch: "feat/idle-rail", filesChanged: 1, insertions: 1, deletions: 0, patch, truncated: false,
      });
    }
    if (path === `/api/sessions/${sessionId}/transcript/size`) return json({ size: 42 });
    // A ship completion reads its registered evidence; this session registered none.
    if (path === `/api/sessions/${sessionId}/workflow-evidence`) {
      return json({ generation: 0, images: [], artifacts: [], coverage: [], registrationEligible: false });
    }
    if (path === `/api/sessions/${sessionId}/plan-publication`) {
      ownershipReads.push(path);
      if (ownership === "fails") return json({ error: "injected ownership failure" }, 500);
      if (ownership === "none") return json({ owner: "skill" });
      return json({ owner: "workflow", bindingId: "binding-1", workflowVersionId: "wfv-1", triggerMode: "foreman_complete" });
    }
    request.headers.set("host", "127.0.0.1:7317");
    return app.request(request);
  });
  const cfg = ForemanConfigSchema.parse({
    enabled: true, mode: "live", repoAllowlist: ["/repo"],
    wrapup: "pr", wrapupTriggers: ["prompted"], skipReviewArtifactWrapup: true,
  });
  const client = new ForemanClient();
  const tick = () => {
    const session = registry.getSession(sessionId)!;
    return processPromptedWrapup(client, cfg, session, [session], registry.getQueue(sessionId), new Set());
  };
  const decision = () => registry.getQueue(sessionId)?.promptedDecision ?? null;
  const consumed = () => registry.getQueue(sessionId)?.promptedConsumedGeneration ?? null;
  return { registry, sessionId, tick, decision, consumed, ownershipReads };
}

test("an unreadable binding holds an artifact-only retire: nothing is consumed and the tick reports no progress", async (t) => {
  const f = shipRun(t, "fails");
  assert.equal(f.registry.getSession(f.sessionId)?.state, "idle", "fixture must actually be idle");
  assert.equal(await f.tick(), false, "the tick claimed progress on a held generation");
  assert.equal(f.ownershipReads.length, 1, "the hold must come from the binding ownership read");
  assert.equal(f.decision(), null, "a retire was written without knowing whether a binding waits");
  assert.equal(f.consumed() ?? 0, 0, "the generation was consumed, so the next tick cannot retry it");
});

test("an artifact-only retire under a Foreman Complete binding records bindingPending", async (t) => {
  const f = shipRun(t, "foreman_complete");
  assert.equal(await f.tick(), true);
  assert.equal(f.ownershipReads.length, 1);
  const decision = f.decision();
  assert.equal(decision?.outcome, "retired");
  assert.equal(decision?.bindingPending, true, "the retire hid the waiting workflow");
  assert.equal(f.consumed(), decision?.generation);
});

test("an artifact-only retire with no Foreman Complete binding records no mark", async (t) => {
  const f = shipRun(t, "none");
  assert.equal(await f.tick(), true);
  assert.equal(f.decision()?.outcome, "retired");
  assert.equal(f.decision()?.bindingPending, undefined);
});

test("a diff that is not artifact-only never reads the binding for the mark", async (t) => {
  // A source change goes on to the transcript and the verifier; the tick holds there in this
  // fixture, which has no transcript. What matters is that the ownership read never ran.
  const f = shipRun(t, "fails", SOURCE);
  await f.tick();
  assert.deepEqual(f.ownershipReads, [], "a non-artifact completion read the binding for the retire mark");
  assert.notEqual(f.decision()?.outcome, "retired");
});
