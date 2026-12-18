import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { ForemanConfig } from "../src/shared/protocol.ts";
import type { SessionDiff } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

// A drained queue's completion reads the diff before any Ship it card or Workflow claim, so an
// artifact-only change is retired. A ship task's wording no longer retires it, so this read is
// the only thing that can, and it has to run even when the session has no resolved Goal.

// Isolate state before the worker's imports can resolve a home.
const home = tempDir("mission-foreman-drain-evidence-");
process.env.HARNESS_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { bindingPendingFor, drainCompletionEvidence } = await import("../src/server/foreman/worker.ts");
const { mkTaskSummary } = await import("./helpers/session-fixture.ts");

const CFG: Pick<ForemanConfig, "skipScoutWrapup" | "skipReviewArtifactWrapup"> = {
  skipScoutWrapup: true,
  skipReviewArtifactWrapup: true,
};

function diffOf(patch: string, truncated = false): SessionDiff {
  return {
    ok: true, error: null, base: "main", baseSha: "base", headSha: "head", repoRoot: "/repo",
    branch: "feature", filesChanged: 1, insertions: 1, deletions: 0, patch, truncated,
  } as SessionDiff;
}

function client(diff: SessionDiff | null) {
  const reads: string[] = [];
  return {
    reads,
    diff: async (id: string) => {
      reads.push(`diff:${id}`);
      if (!diff) throw new Error("diff unavailable");
      return diff;
    },
    transcriptSize: async (id: string) => {
      reads.push(`transcript:${id}`);
      return 42;
    },
  };
}

const PNG_MOCKUP = "diff --git a/docs/mockups/idle-rail.png b/docs/mockups/idle-rail.png\nnew file mode 100644\nBinary files /dev/null and b/docs/mockups/idle-rail.png differ\n";
const SOURCE = "diff --git a/src/web/idle-rail.tsx b/src/web/idle-rail.tsx\n--- a/src/web/idle-rail.tsx\n+++ b/src/web/idle-rail.tsx\n@@ -1 +1 @@\n-a\n+b\n";

test("a drain with no Goal still retires a ship task's artifact-only diff", async () => {
  for (const kind of ["ship", "bugfix"] as const) {
    const session = { id: "s1", task: mkTaskSummary({ kind }) };
    const c = client(diffOf(PNG_MOCKUP));
    const evidence = await drainCompletionEvidence(c, CFG, session, null, false);
    assert.deepEqual(c.reads, ["diff:s1", "transcript:s1"], "the diff is read without a Goal");
    assert.equal(evidence.block?.kind, "review_artifact", kind);
    assert.equal(evidence.block?.reason, "the completed diff contains only review artifacts");
  }
});

test("a drain keeps source changes, unreadable and truncated diffs eligible", async () => {
  const session = { id: "s1", task: mkTaskSummary({ kind: "ship" }) };
  for (const [name, diff] of [
    ["source change", diffOf(SOURCE)],
    ["mockup plus source", diffOf(PNG_MOCKUP + SOURCE)],
    ["truncated artifact diff", diffOf(PNG_MOCKUP, true)],
    ["unreadable diff", null],
  ] as const) {
    const evidence = await drainCompletionEvidence(client(diff), CFG, session, null, false);
    assert.equal(evidence.block, null, name);
  }
  // The safeguard's off switch still governs the drain.
  const off = await drainCompletionEvidence(
    client(diffOf(PNG_MOCKUP)), { ...CFG, skipReviewArtifactWrapup: false }, session, null, false,
  );
  assert.equal(off.block, null);
});

test("a drain with a Goal applies the same kind policy to its objective", async () => {
  const objective = "Review rounds on large changes stop on a persona failure.";
  const ship = await drainCompletionEvidence(
    client(diffOf(SOURCE)), CFG, { id: "s1", task: mkTaskSummary({ kind: "ship" }) }, objective, false,
  );
  assert.equal(ship.block, null, "a ship task's wording never retires it");
  const kindless = await drainCompletionEvidence(client(diffOf(SOURCE)), CFG, { id: "s1", task: null }, objective, false);
  assert.equal(kindless.block?.kind, "review_artifact", "a session with no task is still read by its wording");
});

test("an artifact-only retire records bindingPending only for a Foreman Complete binding", async () => {
  // The retire is the right verdict, but a bound Foreman Complete workflow still waits on it: the
  // flag is what lets the unstarted-workflow net show that run as not started.
  type Context = Awaited<ReturnType<Parameters<typeof bindingPendingFor>[0]["planPublicationContext"]>>;
  const reading = (context: Partial<NonNullable<Context>> | null | "throws") => ({
    planPublicationContext: async () => {
      if (context === "throws") throw new Error("daemon unavailable");
      return context as Context;
    },
  });
  const session = { id: "s1" };
  assert.equal(await bindingPendingFor(reading({ owner: "workflow", triggerMode: "foreman_complete" }), session), true);
  assert.equal(await bindingPendingFor(reading({ owner: "workflow", triggerMode: "manual" }), session), false);
  assert.equal(await bindingPendingFor(reading({ owner: "skill" } as Partial<NonNullable<Context>>), session), false);
  assert.equal(await bindingPendingFor(reading(null), session), null, "an unreadable binding must hold, not retire");
  assert.equal(await bindingPendingFor(reading("throws"), session), null);
});
