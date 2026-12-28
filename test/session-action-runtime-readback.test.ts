// Foreman's idle handoff after a publication readback gap, steering, and claims racing the readback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkflowEvidenceProbe } from "../src/server/workflows/context.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import {
  home,
  processPromptedWrapup,
  WorkflowContextSnapshotSchema,
  SETTLED,
  waitFor,
  type HarnessOptions,
  harness,
  type Harness,
  runToAction,
  reachCleanInspectorOnlyRepair,
  configurePublicationForeman,
} from "./helpers/session-action-harness.ts";
import { seedGoal } from "./helpers/goal-seed.ts";

// These Foreman recovery cases start from an older completed action which retained
// an unpolled adoption. A new PR action waits for remote verification before End.
async function finishLegacyPublication(h: Harness, runId: string) {
  const writing = h.manager.pullRequestWriting;
  const reviewed = writing.reviewed;
  writing.reviewed = () => ({ kind: "legacy" });
  try {
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "publication did not complete");
  } finally {
    writing.reviewed = reviewed;
  }
}

// ---- a completed publication whose Pull Request action kept a readback gap ---------------------
//
// The Pull Request action completes on adoption and records the adoption ledger's head as it
// stood at that moment. GitHub is polled every ninety seconds, so that head is routinely absent
// (the row was adopted before its first poll) or still the previous push. The run then reaches
// End with a correct accepted tree but no usable published head, and the author's next idle is
// claimed by Foreman seconds later. These replays drive that whole transition through the real
// pieces: the action decides from the real ledger, the daemon restarts, Foreman's own
// `processPromptedWrapup` posts the claim over the daemon's HTTP routes, and the bounded readback
// goes through the real `reobserveInspectorPr` to a scripted `gh`.
const READBACK_SCENARIOS = [
  "missing head", "stale head", "missing head with a concurrent evaluation", "readback unavailable",
  "readback hangs", "readback names another head", "readback reports merged", "readback names another branch",
  "pull request owned by another session", "changed content", "human instruction",
  "ledger moves before the claim is written", "poller already observed the head",
  "poller observed the head at the action's reading", "poller observed the head before the action's reading",
  "readback names an abbreviated head", "ledger row now resolves to another repository",
  "pull request closes before the claim is written", "pull request changes owner before the claim is written",
  "pull request changes branch before the claim is written",
  "pull request is retargeted to another checkout before the claim is written",
  "new commit with the published tree", "stale head, then a new commit with the published tree",
  "reobserved head is not the captured commit",
  "observation time is cleared before the claim is written",
  "observation time moves before the action's reading before the claim is written",
  "delayed poll replaces the proving observation before the claim is written", "a newer poll of the same head lands before the claim is written",
  "checkout HEAD read fails during the readback", "repository identity read fails during the readback",
] as const;
for (const [index, scenario] of READBACK_SCENARIOS.entries()) {
  test(`Foreman idle handoff after a publication readback gap: ${scenario}`, async t => {
    const { adoptInspectorPr, getInspectorPr, openDb, retargetInspectorPrCheckout, updateInspectorPr } = await import("../src/server/db.ts");
    const { reobserveInspectorPr } = await import("../src/server/inspector/worker.ts");
    const number = 2140 + index;
    let afterProbe: (() => void) | undefined;
    const key = `owner/repo#${number}`;
    const url = `https://github.com/owner/repo/pull/${number}`;
    const stale = scenario === "stale head" || scenario === "pull request owned by another session"
      || scenario === "stale head, then a new commit with the published tree";
    // After the action the author commits again without changing any file, and pushes it.
    const recommitted = scenario.endsWith("new commit with the published tree");
    // The poller, not a claim-time read, supplies the head: GitHub answers nothing in these.
    const polled = scenario.startsWith("poller");
    // GitHub, as the scripted `gh` reports it. Absent means the read fails.
    const recordPath = join(home, `readback-record-${number}.json`);
    const callsPath = join(home, `readback-calls-${number}.log`);
    const fakeGh = join(home, `readback-gh-${number}`);
    writeFileSync(fakeGh, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(callsPath)}, "read\\n");
if (!process.argv.includes("graphql") || !process.argv.includes("number=${number}") || !fs.existsSync(${JSON.stringify(recordPath)})) process.exit(1);
process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: JSON.parse(fs.readFileSync(${JSON.stringify(recordPath)}, "utf8")) } } }));
`);
    chmodSync(fakeGh, 0o755);
    const previousGh = process.env.MISSION_GH_BIN;
    process.env.MISSION_GH_BIN = fakeGh;
    t.after(() => {
      if (previousGh === undefined) delete process.env.MISSION_GH_BIN;
      else process.env.MISSION_GH_BIN = previousGh;
    });
    const githubReads = () => {
      try { return readFileSync(callsPath, "utf8").split("\n").filter(Boolean).length; } catch { return 0; }
    };
    let readbacks = 0;
    // The observation time the readback proved, when a race later rewrites it.
    let provedObservedAt: number | null | undefined;
    const concurrent = scenario === "missing head with a concurrent evaluation";
    // Checkout HEAD reads, counted from just before Foreman evaluates: each claim's readback makes one.
    let headReads = 0;
    // Concurrent claims must share one in-flight read, so hold that read until both have arrived.
    let releaseRead: (() => void) | undefined;
    const heldRead = concurrent ? new Promise<void>(resolve => { releaseRead = resolve; }) : Promise.resolve();
    // Set after End: the row the action adopted now resolves to a different repository.
    let repositoryMoved = false;
    // Armed only once Foreman evaluates, so the action itself still reads the checkout normally.
    let localReadFails = false;
    const h: Harness = await harness(`readback-gap-${scenario.replaceAll(" ", "-")}`, {
      readRepositoryId: async root => {
        if (localReadFails && scenario === "repository identity read fails during the readback" && root === h.repository.root) {
          throw new Error("git rev-parse --git-common-dir failed");
        }
        return repositoryMoved && root === h.repository.root ? "/another-repository" : root;
      },
      onReadRepositoryHead: () => {
        headReads++;
        if (localReadFails && scenario === "checkout HEAD read fails during the readback") throw new Error("git rev-parse HEAD failed");
      },
      // The head-pinned revision read would also refuse another head. Accept any head here so
      // this scenario proves the readback itself never offers a commit other than the captured one.
      ...(scenario === "reobserved head is not the captured commit" ? {
        publicationCheckoutRevision: () => h.contentTree.oid,
      } : {}),
      // A head-pinned revision read would also refuse an abbreviated head. Accept a prefix here
      // so this scenario proves the readback's own full-object-ID check refuses it.
      ...(scenario === "readback names an abbreviated head" ? {
        publicationCheckoutRevision: (_cwd: string, _retained: readonly unknown[], _deadline?: number, expectedHead?: string) =>
          expectedHead && !h.full(h.head.sha).startsWith(expectedHead) ? null : h.contentTree.oid,
      } : {}),
      pullRequest: true, realLedger: true, probeEvidence: true, evidenceReadinessPolicy: "criterion_mapped_v1",
      afterEvidenceProbe: () => afterProbe?.(),
      // Only the hung read needs a short bound; real `gh` spawns use the daemon's own.
      ...(scenario === "readback hangs" ? { publicationReadbackTimeoutMs: 250 } : {}),
      reobservePullRequest: prKey => {
        readbacks++;
        return scenario === "readback hangs" ? new Promise(() => {})
          : heldRead.then(() => reobserveInspectorPr(h.registry, prKey));
      },
    });
    try {
      // A repository identity of its own: the ledger is shared by every test in this file.
      h.repository.root = `/repo/readback-${number}`;
      const row = (patch: Partial<Parameters<typeof adoptInspectorPr>[0]>) => adoptInspectorPr({
        key, url, owner: "owner", repo: "repo", number, repoRoot: h.repository.root, cwd: "/repo",
        sessionId: h.sessionId, source: "hook", state: "open", headSha: null, reviewPosture: null, round: 0,
        lastReviewedAt: null, lastError: null, failCount: 0, lastFailKind: null, nextAttemptAt: null,
        lastAttemptSha: null, mergedAt: null, mergeBlock: null, observedHeadSha: null, observedState: null,
        observedAt: null, headRefName: null, title: null, adoptedAt: Date.now(), updatedAt: Date.now(), ...patch,
      });
      if (stale) {
        // The pull request already exists from an earlier push, and the poller saw that push.
        const seen = Date.now() - 1_000;
        row({ observedHeadSha: h.full("previous-push"), observedState: "OPEN", observedAt: seen, headRefName: "feature",
          adoptedAt: seen, updatedAt: seen,
          sessionId: scenario === "pull request owned by another session" ? "another-session" : h.sessionId });
      }
      const runId = await runToAction(h, true);
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR action");
      h.reportPrompt(h.store.listDeliveries(runId).find(d => d.state === "delivered")!.payload);
      // The author pushes the reviewed content and opens (or updates) the pull request.
      h.head.sha = "published";
      h.runActionTurn();
      // Adopted from the hook before GitHub was ever polled: no branch, head or state yet.
      if (!stale) row({});
      await finishLegacyPublication(h, runId);

      // The completed action retained exactly the gap observed live.
      const action = h.store.listSubmissions(runId).flatMap(s => h.store.listAttempts(s.id)).find(a => a.sessionAction)!;
      const output = action.output as { expectation: { branch: string | null; expectedHeadOid: string | null;
        acceptedContentTreeOid: string; observedAt: number }; warnings: Array<{ detail: string }> };
      assert.equal(output.expectation.acceptedContentTreeOid, h.contentTree.oid);
      if (stale) {
        assert.equal(output.expectation.expectedHeadOid, h.full("previous-push"));
        assert.match(output.warnings[0]!.detail, /did not match the checked ref/);
      } else {
        assert.equal(output.expectation.branch, null);
        assert.equal(output.expectation.expectedHeadOid, null);
        assert.match(output.warnings[0]!.detail, /branch, pushed ref, pull-request state were not available/);
      }
      const accepted = h.store.listSubmissions(runId).map(s => s.id);

      // GitHub now reports the pull request as the scenario states it.
      const published = h.full("published");
      const github = {
        state: scenario === "readback reports merged" ? "MERGED" : "OPEN",
        headRefName: scenario === "readback names another branch" ? "another-branch" : "feature",
        headRefOid: recommitted ? h.full("republished")
          : scenario === "readback names another head" || scenario === "reobserved head is not the captured commit"
            ? h.full("someone-elses-push")
          : scenario === "readback names an abbreviated head" ? published.slice(0, 12) : published,
        isDraft: false,
      };
      if (scenario !== "readback unavailable" && !polled) writeFileSync(recordPath, JSON.stringify(github));
      if (polled) {
        // The poller's own sweep reached the pull request between End and the claim. The action's
        // reading is the adoption instant here, so place the observation after, at, or before it.
        const reading = output.expectation.observedAt;
        assert.equal(reading, getInspectorPr(key)?.adoptedAt);
        const observedAt = scenario === "poller already observed the head" ? reading + 1
          : scenario === "poller observed the head at the action's reading" ? reading : reading - 1;
        updateInspectorPr(key, { observedHeadSha: published, observedState: "OPEN", observedAt, headRefName: "feature" }, observedAt);
      }

      // Restart between End and Foreman's claim; the readback state is entirely durable.
      await h.restartDaemon();
      const objective = "Publish the reviewed plan";
      if (scenario === "human instruction") {
        seedGoal(h.registry, h.sessionId, {
          prompt: "Also show the alias", text: objective, objective, focus: "Also show the alias",
          relationship: "amend", rationale: "Follow-up", objectiveVersion: 1,
          promptRevision: 2, resolvedPromptRevision: 2, pendingPrompts: [], source: "heuristic",
        }, Date.now());
      }
      if (scenario === "changed content") h.contentTree.oid = h.full("edited-after-publication");
      // Same accepted tree, but a commit the workflow never saw published.
      if (recommitted) h.head.sha = "republished";
      // The checkout still reports the action's repository; only the ledger row's root moved.
      if (scenario === "ledger row now resolves to another repository") repositoryMoved = true;
      // The author settles idle after publication: the boundary Foreman claims.
      h.runActionTurn();
      const cycle = h.registry.getSession(h.sessionId)!.workCycle!;
      const { client, cfg, claims } = configurePublicationForeman(t, h);
      const session = h.registry.getSession(h.sessionId)!;
      const evaluate = () => processPromptedWrapup(client, cfg, session, [session], h.registry.getQueue(h.sessionId), new Set());
      if (scenario === "ledger moves before the claim is written") {
        // The readback proved the checkout's head; the poller then sees a later push while the
        // checkout probe is in flight. The write re-reads the row and must refuse.
        afterProbe = () => {
          afterProbe = undefined;
          const now = Date.now();
          updateInspectorPr(key, { observedHeadSha: h.full("later-push"), observedAt: now }, now);
        };
      }
      if (scenario === "pull request closes before the claim is written") {
        // The readback proved an open pull request at the checkout's head; the Inspector's sweep
        // then reads it closed, at that same head, while the checkout probe is in flight. It
        // retires the row exactly as its own closed read does. The write re-reads the row.
        afterProbe = () => {
          afterProbe = undefined;
          const now = Date.now();
          updateInspectorPr(key, { state: "closed", observedState: "CLOSED", observedAt: now }, now);
        };
      }
      // Identity races: the head and open state stay exactly as the readback proved them, and
      // only one identity field of the row moves while the checkout probe is in flight.
      const identityRace: Partial<Record<typeof scenario, () => void>> = {
        // Nothing in the daemon rewrites a row's owner after adoption today; this stands in
        // for any writer that ever does, so the write-time owner check stays meaningful.
        "pull request changes owner before the claim is written": () =>
          openDb().prepare("UPDATE inspector_prs SET session_id = ? WHERE key = ?").run("another-session", key),
        // The poller re-records the head branch on every read.
        "pull request changes branch before the claim is written": () => {
          const now = Date.now();
          updateInspectorPr(key, { headRefName: "another-branch" }, now);
        },
        // The branch poller's measured checkout correction.
        "pull request is retargeted to another checkout before the claim is written": () =>
          assert.ok(retargetInspectorPrCheckout(key, "/another-checkout", "/another-checkout", Date.now())),
        // Only adoption writes a null observation time, and it never overwrites a row; this stands
        // in for any writer that ever clears it, so the write-time freshness check stays meaningful.
        "observation time is cleared before the claim is written": () =>
          openDb().prepare("UPDATE inspector_prs SET observed_at = NULL WHERE key = ?").run(key),
        // A sweep tick stamps its observation with the tick's START, so a slow tick that began
        // before the action finishes after the readback; a wall-clock step back does the same.
        "observation time moves before the action's reading before the claim is written": () => {
          updateInspectorPr(key, { observedAt: output.expectation.observedAt - 1 }, Date.now());
        },
        // The same slow tick, but one that began after the action's reading. Its time still
        // passes the read-time floor, yet it replaces the exact observation the readback proved
        // with an earlier one, so the receipt would cite an observation the ledger no longer holds.
        "delayed poll replaces the proving observation before the claim is written": () => {
          const proved = getInspectorPr(key)!.observedAt!;
          assert.ok(proved - 1 >= output.expectation.observedAt, "the delayed poll is still after the action's reading");
          updateInspectorPr(key, { observedAt: proved - 1 }, Date.now());
        },
        // A later sweep observes the same head again: a newer observation only strengthens the proof.
        "a newer poll of the same head lands before the claim is written": () => {
          provedObservedAt = getInspectorPr(key)!.observedAt;
          updateInspectorPr(key, { observedAt: provedObservedAt! + 1 }, Date.now());
        },
      };
      const race = identityRace[scenario];
      if (race) afterProbe = () => { afterProbe = undefined; race(); };
      headReads = 0;
      localReadFails = true;
      const evaluations = concurrent ? await (async () => {
        const both = Promise.all([evaluate(), evaluate()]);
        // Both claims read the checkout and reach the readback while the first GitHub read is
        // still held, so a second claim cannot pass by arriving after the first one finished.
        await waitFor(() => readbacks === 1 && headReads === 2, "both claims must reach the readback while the first read is held");
        for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setImmediate(resolve));
        assert.equal(readbacks, 1, "the second claim joined the in-flight read instead of starting its own");
        releaseRead!();
        return both;
      })() : [await evaluate()];
      assert.ok(evaluations.some(Boolean), "Foreman claimed the verified idle");
      assert.equal(h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration, cycle.generation, "the generation was spent");
      assert.equal(new Set(claims.map(claim => claim.expectedWorkCycle.generation)).size, 1);

      const binding = h.store.getRun(runId)!.bindingId;
      const runs = () => h.store.listRuns().filter(run => run.bindingId === binding);
      const reused = ["missing head", "stale head", "missing head with a concurrent evaluation",
        "poller already observed the head", "poller observed the head at the action's reading",
        "a newer poll of the same head lands before the claim is written"].includes(scenario);
      if (reused) {
        assert.deepEqual(runs().map(run => run.id), [runId], `${scenario}: unchanged accepted work started no new review`);
        assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), accepted, "and captured nothing new");
        assert.equal(h.store.publicationHandoffTree(runId, cycle.generation), null, "the accepted handoff was spent");
        if (polled) {
          assert.equal(readbacks, 0, "a qualifying ledger observation needs no GitHub read");
          assert.equal(githubReads(), 0);
        } else assert.equal(githubReads(), 1, "one bounded GitHub readback, shared by concurrent evaluations");
        assert.equal(getInspectorPr(key)?.observedHeadSha, published);
        const receipt = h.store.listEvents(runId).findLast(event => event.kind === "workflow_completion_claimed")!;
        assert.deepEqual((receipt.payload as { publicationReadback?: unknown }).publicationReadback,
          { prKey: key, headSha: published, observedAt: provedObservedAt ?? getInspectorPr(key)!.observedAt });
        // Re-evaluating the spent generation changes nothing and reads GitHub no more.
        assert.equal(await evaluate(), false);
        assert.deepEqual(runs().map(run => run.id), [runId]);
        assert.equal(githubReads(), polled ? 0 : 1);
        // An explicit Run again still starts a fresh review of the same content.
        const again = h.manager.enqueueSubmit(binding, { requestId: `run-again-${number}` });
        assert.ok(again.ok);
        assert.notEqual(again.value.run.id, runId);
        assert.equal(again.value.run.triggerSource, "manual");
        return;
      }
      const latest = h.store.latestRunForBinding(binding)!;
      assert.notEqual(latest.id, runId, `${scenario} must earn a fresh review`);
      assert.equal(runs().length, 2);
      assert.equal(latest.triggerSource, "foreman");
      await waitFor(() => h.store.latestSubmission(latest.id)?.status === "waiting_for_evidence_readiness",
        "the fresh review must pass evidence readiness");
      assert.notEqual(h.store.publicationHandoffTree(runId, cycle.generation), null, "the accepted handoff stays unspent");
      assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), accepted);
      if (scenario === "human instruction") {
        assert.equal(readbacks, 0, "new intent is never offered the accepted publication");
      } else if (scenario === "pull request owned by another session") {
        assert.equal(readbacks, 0, "a readback cannot transfer ownership, so none is spent");
        assert.equal(getInspectorPr(key)?.observedHeadSha, h.full("previous-push"));
      } else if (scenario === "checkout HEAD read fails during the readback") {
        // An unreadable checkout proves nothing, so no GitHub read is spent on it.
        assert.ok(headReads >= 1, "the readback attempted the checkout HEAD read");
        assert.equal(readbacks, 0);
        assert.equal(githubReads(), 0);
      } else if (scenario === "repository identity read fails during the readback") {
        // GitHub answered with the right head, but the row's repository could not be identified.
        assert.equal(readbacks, 1);
        assert.equal(getInspectorPr(key)?.observedHeadSha, published, "the head was recorded but not accepted");
      } else if (scenario === "readback hangs") {
        assert.equal(readbacks, 1, "the readback was attempted once and abandoned at its deadline");
      } else if (scenario === "pull request closes before the claim is written") {
        assert.equal(readbacks, 1);
        const closed = getInspectorPr(key);
        assert.equal(closed?.observedHeadSha, published, "only the open state changed after the readback");
        assert.equal(closed?.state, "closed");
        assert.equal(closed?.observedState, "CLOSED");
      } else if (identityRace[scenario]) {
        assert.equal(readbacks, 1);
        const moved = getInspectorPr(key)!;
        assert.equal(moved.observedHeadSha, published, "the head is still the one the readback proved");
        assert.equal(moved.state, "open");
        assert.equal(moved.observedState, "OPEN");
        assert.deepEqual([moved.sessionId, moved.headRefName, moved.repoRoot, moved.observedAt],
          scenario === "pull request changes owner before the claim is written" ? ["another-session", "feature", h.repository.root, moved.observedAt]
            : scenario === "pull request changes branch before the claim is written" ? [h.sessionId, "another-branch", h.repository.root, moved.observedAt]
              : scenario === "observation time is cleared before the claim is written" ? [h.sessionId, "feature", h.repository.root, null]
                : scenario === "observation time moves before the action's reading before the claim is written"
                  ? [h.sessionId, "feature", h.repository.root, output.expectation.observedAt - 1]
                  : scenario === "delayed poll replaces the proving observation before the claim is written"
                    // Still after the action's reading, so only the proving-observation rule refuses it.
                    ? [h.sessionId, "feature", h.repository.root, moved.observedAt]
                    : [h.sessionId, "feature", "/another-checkout", moved.observedAt]);
        if (scenario === "delayed poll replaces the proving observation before the claim is written") {
          assert.ok(moved.observedAt! >= output.expectation.observedAt, "the delayed poll passes the read-time floor");
        }
      } else if (recommitted) {
        assert.equal(h.contentTree.oid, output.expectation.acceptedContentTreeOid, "the tree is still the accepted one");
        assert.equal(readbacks, 0, "a commit after publication is never offered a readback");
        assert.equal(githubReads(), 0);
        assert.equal(getInspectorPr(key)?.observedHeadSha, stale ? h.full("previous-push") : null);
      } else if (scenario === "reobserved head is not the captured commit") {
        assert.equal(readbacks, 1);
        assert.equal(getInspectorPr(key)?.observedHeadSha, h.full("someone-elses-push"), "GitHub's other head was recorded, not offered");
      } else if (scenario === "readback names an abbreviated head") {
        assert.equal(readbacks, 1);
        assert.equal(getInspectorPr(key)?.observedHeadSha, published.slice(0, 12), "GitHub's abbreviated answer was recorded, not accepted");
      } else if (scenario === "ledger row now resolves to another repository") {
        assert.equal(readbacks, 1);
        assert.equal(getInspectorPr(key)?.observedHeadSha, published, "the row names the right head but not the action's repository");
      } else if (scenario === "poller observed the head before the action's reading") {
        // The row names the checkout's head, but older than what the action read: it is not
        // accepted, the one GitHub read finds nothing, and the head stays unproven.
        assert.equal(readbacks, 1, "an observation older than the action's reading is not proof");
        assert.equal(githubReads(), 1);
        assert.equal(getInspectorPr(key)?.observedAt, h.store.listSubmissions(runId).flatMap(s => h.store.listAttempts(s.id))
          .map(a => (a.output as { expectation?: { observedAt: number } } | null)?.expectation?.observedAt)
          .find((at): at is number => typeof at === "number")! - 1, "the earlier observation was left as it was");
      } else {
        assert.equal(readbacks, 1, "exactly one bounded readback");
        assert.equal(githubReads(), 1);
      }
    } finally { await h.stop(); }
  });
}

// Human instructions the Goal pipeline resolved while the review was in flight, or after its
// publication and before the author's idle. Steering never changes acceptance criteria, so the
// accepted publication still owns that idle; an amendment, even one followed by steering, does not.
const STEERING_SCENARIOS = [
  "no later instruction", "steering before the PR action", "steering after End", "amendment before the PR action",
  "amendment followed by steering",
] as const;
for (const [index, scenario] of STEERING_SCENARIOS.entries()) {
  test(`Foreman idle handoff after a publication with ${scenario}`, async t => {
    const { adoptInspectorPr, readSessionGoalSteering, updateInspectorPr } = await import("../src/server/db.ts");
    const number = 2290 + index;
    const key = `owner/repo#${number}`;
    const objective = "Publish the reviewed plan";
    const h: Harness = await harness(`steering-publication-${index}`, {
      pullRequest: true, realLedger: true, probeEvidence: true, evidenceReadinessPolicy: "criterion_mapped_v1",
    });
    // The refiner's own write: a steer records its durable note, anything else records none.
    const resolve = (instruction: string, relationship: "steer" | "amend") => {
      const revision = h.registry.getGoal(h.sessionId)!.promptRevision + 1;
      h.registry.resolveGoal(h.sessionId, {
        prompt: instruction, text: objective, objective, focus: instruction, relationship,
        rationale: relationship === "steer" ? "Sequence only" : "Adds a criterion", objectiveVersion: 1,
        promptRevision: revision, resolvedPromptRevision: revision, pendingPrompts: [], source: "model",
      }, instruction);
    };
    const steeringRevisions = (noteKey: string) =>
      readSessionGoalSteering(noteKey, Number.MAX_SAFE_INTEGER).map(note => note.revision);
    try {
      h.repository.root = `/repo/steering-${number}`;
      const runId = await runToAction(h, true);
      const noteKey = h.store.getBinding(h.store.getRun(runId)!.bindingId)!.noteKey;
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR action");
      if (scenario === "steering before the PR action") resolve("Okay, I bypassed what was blocking you", "steer");
      if (scenario.startsWith("amendment")) resolve("Also show the alias", "amend");
      if (scenario === "amendment followed by steering") resolve("Carry on with the workflow", "steer");
      const revisionBefore = h.registry.getGoal(h.sessionId)!.promptRevision;
      const notesBefore = steeringRevisions(noteKey);
      // The PR action's own echo is the daemon's words: it is neither a revision nor steering.
      h.reportPrompt(h.store.listDeliveries(runId).find(d => d.state === "delivered")!.payload);
      assert.equal(h.registry.getGoal(h.sessionId)!.promptRevision, revisionBefore, "the PR packet echo moved the Goal");
      assert.deepEqual(steeringRevisions(noteKey), notesBefore, "the PR packet echo was recorded as steering");
      h.head.sha = "published";
      h.runActionTurn();
      adoptInspectorPr({
        key, url: `https://github.com/owner/repo/pull/${number}`, owner: "owner", repo: "repo", number,
        repoRoot: h.repository.root, cwd: "/repo", sessionId: h.sessionId, source: "hook", state: "open",
        headSha: null, reviewPosture: null, round: 0, lastReviewedAt: null, lastError: null, failCount: 0,
        lastFailKind: null, nextAttemptAt: null, lastAttemptSha: null, mergedAt: null, mergeBlock: null,
        observedHeadSha: null, observedState: null, observedAt: null, headRefName: null, title: null,
        adoptedAt: Date.now(), updatedAt: Date.now(),
      });
      await finishLegacyPublication(h, runId);
      assert.equal(h.store.getRun(runId)?.intent?.intentSource?.promptRevision, 1, "the run froze the opening revision");
      const accepted = h.store.listSubmissions(runId).map(s => s.id);
      const reading = Date.now();
      updateInspectorPr(key, { observedHeadSha: h.full("published"), observedState: "OPEN", observedAt: reading + 1,
        headRefName: "feature" }, reading + 1);

      await h.restartDaemon();
      if (scenario === "steering after End") resolve("Resubmit a bug report if that is a real issue", "steer");
      h.runActionTurn();
      const cycle = h.registry.getSession(h.sessionId)!.workCycle!;
      const { client, cfg, claims } = configurePublicationForeman(t, h);
      const session = h.registry.getSession(h.sessionId)!;
      assert.ok(await processPromptedWrapup(client, cfg, session, [session], h.registry.getQueue(h.sessionId), new Set()));
      assert.equal(h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration, cycle.generation);
      const control = scenario === "no later instruction";
      assert.ok(claims.length > 0 && claims.every(claim => (claim.expectedIntent.promptRevision > 1) !== control),
        control ? "the control claim kept the frozen revision" : "the claim carried the later revision");
      const binding = h.store.getRun(runId)!.bindingId;
      const runs = h.store.listRuns().filter(run => run.bindingId === binding);
      if (control || scenario.startsWith("steering")) {
        assert.deepEqual(runs.map(run => run.id), [runId], `${scenario}: unchanged accepted work started no new review`);
        assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), accepted, "and captured nothing new");
        assert.equal(h.store.publicationHandoffTree(runId, cycle.generation), null, "the accepted handoff was spent");
        return;
      }
      assert.equal(runs.length, 2, `${scenario} must earn a fresh review`);
      const latest = h.store.latestRunForBinding(binding)!;
      assert.notEqual(latest.id, runId);
      assert.equal(latest.triggerSource, "foreman");
      assert.notEqual(h.store.publicationHandoffTree(runId, cycle.generation), null, "the accepted handoff stays unspent");
    } finally { await h.stop(); }
  });
}

// The readback awaits Git and GitHub before the claim reaches the store. A claim whose
// publication offers no comparison probe used to reach the store with what it read before that
// await: a repository that became a target meanwhile was never reviewed, and a blocker or a
// declared wait raised meanwhile still spent the generation.
for (const [index, change] of (["a repository target changes", "a blocker is reported", "the session declares a wait"] as const).entries()) {
test(`${change} during the publication readback: the claim fails closed`, async () => {
  const { adoptInspectorPr } = await import("../src/server/db.ts");
  const sibling = `/readback-sibling-checkout-${index}`;
  let duringHeadRead: (() => void) | undefined;
  const options: HarnessOptions = {
    pullRequest: true, realLedger: true, probeEvidence: true,
    onReadRepositoryHead: () => { const change = duringHeadRead; duringHeadRead = undefined; change?.(); },
  };
  const h = await harness(`readback-claim-race-${index}`, options);
  try {
    h.repository.root = `/repo/readback-claim-race-${index}`;
    const base = h.full("base");
    const task = mkTask({
      id: h.sessionId, sessionId: h.sessionId, status: "running", worktreePath: "/repo",
      branch: "feature", baseSha: base, provider: "git",
      extraRepos: [{ repoRoot: sibling, worktreePath: sibling, branch: "feature", provider: "git",
        worktreeLeaseId: null, baseSha: base, prUrl: null, prState: null, mergedAt: null }],
    });
    h.registry.upsertTask(task);
    h.registry.bindTaskToWorkEpisode(task.id, h.sessionId);
    // Only the primary changed, so the sibling is not a target yet.
    h.registry.recordWorktreeHeads(new Map([["/repo", h.full("primary")], [sibling, base]]));
    const runId = await runToAction(h, true);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR action");
    h.head.sha = "published";
    // The continuation records no content tree, so the completed publication offers the later
    // claim no comparison probe while its handoff, built from the reviewed parent, stays due.
    options.omitContentTree = true;
    h.runActionTurn();
    const now = Date.now();
    adoptInspectorPr({
      key: `owner/repo#${2190 + index}`, url: `https://github.com/owner/repo/pull/${2190 + index}`, owner: "owner", repo: "repo",
      number: 2190 + index, repoRoot: h.repository.root, cwd: "/repo", sessionId: h.sessionId, source: "hook",
      state: "open", headSha: null, reviewPosture: null, round: 0, lastReviewedAt: null, lastError: null,
      failCount: 0, lastFailKind: null, nextAttemptAt: null, lastAttemptSha: null, mergedAt: null,
      mergeBlock: null, observedHeadSha: null, observedState: null, observedAt: null, headRefName: null,
      title: null, adoptedAt: now, updatedAt: now,
    });
    await finishLegacyPublication(h, runId);
    assert.ok(h.store.publicationHandoffTree(runId, h.registry.getSession(h.sessionId)!.workCycle!.generation + 1)
      ?? h.store.publicationHandoffTree(runId, h.registry.getSession(h.sessionId)!.workCycle!.generation), "the handoff is due");
    h.runActionTurn();
    const { logicalKey, generation } = h.registry.getSession(h.sessionId)!.workCycle!;
    const claim = {
      completionKind: "prompted" as const, marker: "d".repeat(64), summary: "Author finished follow-through",
      evidenceFingerprint: "later-transcript", expectedWorkCycle: { logicalKey, generation },
      expectedIntent: { objective: "Publish the reviewed plan", objectiveVersion: 1, promptRevision: 1, episodeKey: "intent:1:1" },
    };
    let headReads = 0;
    // While the readback reads the checkout's HEAD, the session or its targets change.
    duringHeadRead = () => {
      headReads++;
      if (change === "a repository target changes") {
        // The sibling's worktree changes, which makes it a repository this conversation must review.
        h.registry.recordWorktreeHeads(new Map([[sibling, h.full("sibling-changed")]]));
      } else if (change === "a blocker is reported") {
        assert.ok(h.registry.reportBlocker(h.sessionId, { kind: "dependency", reason: "Release signoff still pending",
          waitingOn: "Release owner", resumeWhen: "Approved", referenceUrl: null, details: null }).ok);
      } else {
        assert.ok(h.registry.reportAwaiting(h.sessionId, { what: "Waiting for CI checks", wakeSource: "command",
          expectedBy: Date.now() + 60_000, referenceUrl: null, details: null }).ok);
      }
    };
    const runsBefore = h.store.listRuns().length;
    await assert.rejects(h.manager.claimCompletion(h.sessionId, claim),
      change === "a repository target changes" ? /repository ownership changed/ : /session is no longer idle for handoff/);
    assert.equal(headReads, 1, "the readback awaited the checkout HEAD read");
    assert.equal(h.store.listRuns().length, runsBefore, "no run was created against the stale targets");
    assert.notEqual(h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration, generation, "the generation stays armed for a fresh claim");
    assert.notEqual(h.store.publicationHandoffTree(runId, generation), null, "the handoff stays unspent");
  } finally { await h.stop(); }
});
}

// ---- the same handoff across a full daemon restart, claimed by the real Foreman worker -----------
//
// Above, a test builds the claim and calls `claimCompletion`. Here nothing about the claim is
// stated by the test: the whole daemon composition restarts over the same state home, the
// author's next idle arrives as hooks on the restarted Registry, and Foreman's own
// `processPromptedWrapup` reconstructs the candidate generation and the intent guard from the
// daemon's HTTP routes, verifies, and posts its claim to `/api/sessions/:id/workflow-completion`.
// Only the verifier's model result is scripted; the git reads keep the harness's stated facts.
for (const [index, next] of (["unchanged", "edited after repair", "human instruction"] as const).entries()) {
  test(`after a daemon restart, Foreman's next idle claim after a clean Inspector-only repair: ${next}`, async (t) => {
    const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
    const { enabled } = getInspectorConfig();
    setInspectorConfig({ enabled: true });
    t.after(() => setInspectorConfig({ enabled }));
    const h = await harness(`foreman-restart-repair-${next.replaceAll(" ", "-")}`, {
      pullRequest: true, probeEvidence: true, inspector: true, inspectorFindingsPolicy: "inspector_only",
      resumptionPolicy: "auto", evidenceReadinessPolicy: "criterion_mapped_v1",
    });
    try {
      const { runId, reviewed, retained, terminal } = await reachCleanInspectorOnlyRepair(h, 1950 + index);
      const before = h.registry.getSession(h.sessionId)!.workCycle!;
      const objective = "Publish the reviewed plan";

      await h.restartDaemon();
      assert.notEqual(h.registry.getSession(h.sessionId), undefined, "discovery found the pane again after restart");
      assert.equal(h.registry.getSession(h.sessionId)!.workCycle?.generation, before.generation,
        "the restarted daemon recovered the durable work cycle");
      if (next === "human instruction") {
        seedGoal(h.registry, h.sessionId, {
          prompt: "Also show the alias", text: objective, objective, focus: "Also show the alias",
          relationship: "amend", rationale: "Follow-up", objectiveVersion: 1,
          promptRevision: 2, resolvedPromptRevision: 2, pendingPrompts: [], source: "heuristic",
        }, Date.now());
      }
      if (next === "edited after repair") h.contentTree.oid = h.full("edited-after-repair");
      // The author finishes the publication follow-through and settles idle.
      h.runActionTurn();
      const cycle = h.registry.getSession(h.sessionId)!.workCycle!;
      assert.equal(cycle.generation, before.generation + 1);

      const { client, cfg, claims, verifications } = configurePublicationForeman(t, h);
      const session = h.registry.getSession(h.sessionId)!;
      const advanced = await processPromptedWrapup(client, cfg, session, [session], h.registry.getQueue(h.sessionId), new Set());
      assert.equal(advanced, true, "Foreman claimed the verified idle");
      assert.equal(verifications(), 1);
      assert.equal(claims.length, 1, "exactly one claim reached the restarted daemon");
      assert.equal(claims[0]!.expectedWorkCycle.generation, cycle.generation, "the claim names the observed generation");
      assert.equal(claims[0]!.expectedIntent.promptRevision, next === "human instruction" ? 2 : 1);
      assert.equal(h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration, cycle.generation,
        "the generation was spent once");

      const noteKey = h.store.getBinding(h.store.getRun(runId)!.bindingId)!.noteKey;
      const runs = h.store.listRuns().filter(run => h.store.getBinding(run.bindingId)?.noteKey === noteKey);
      if (next === "unchanged") {
        assert.deepEqual(runs.map(run => run.id), [runId], "unchanged follow-through creates no new root");
        assert.equal(h.store.latestSubmission(runId)?.id, terminal.id, "and no new evidence capture");
        assert.equal(h.store.listSubmissions(runId).length, 3);
        assert.deepEqual(h.store.listSubmissionTextArtifacts(reviewed.id), retained);
        assert.equal(h.store.publicationHandoffTree(runId, cycle.generation), null, "the follow-through was spent");
        return;
      }
      assert.equal(runs.length, 2, `${next} earns an ordinary review`);
      const fresh = runs.find(run => run.id !== runId)!;
      assert.equal(h.store.latestSubmission(fresh.id)?.round, 1);
      await waitFor(() => h.store.latestSubmission(fresh.id)?.status === "waiting_for_evidence_readiness",
        "the new review must pass evidence readiness");
      assert.notEqual(h.store.publicationHandoffTree(runId, cycle.generation), null, "the completed run's pin stays unspent");
    } finally { await h.stop(); }
  });
}

for (const timing of ["during the sibling probe", "immediately before the claim", "during the sibling reservation", "budget expires", "slow async probe"] as const) {
  const budgetCase = timing === "budget expires";
  const slowProbe = timing === "slow async probe";
  const name = slowProbe ? "a slow asynchronous probe preserves the remaining synchronous budget for unchanged publications"
    : budgetCase ? "a shared checkout verification budget expires into fresh reviews" : `a checkout edited ${timing} earns a fresh review`;
  test(name, async t => {
    const sibling = "/second-probed-publication";
    let releaseSibling!: () => void;
    const held = new Promise<void>(resolve => { releaseSibling = resolve; });
    const probes: string[] = [];
    let primaryEdited = false;
    let editDuringClaim = false;
    let simulatedTime: number | null = null;
    const deadlines: number[] = [];
    const h = await harness(`two-published-checkouts-${timing.replaceAll(" ", "-")}`, {
      publicationCheckoutRevision: (cwd, _retained, deadline) => {
        if (simulatedTime !== null) {
          assert.ok(deadline !== undefined && deadline > simulatedTime);
          deadlines.push(deadline);
          simulatedTime = Math.min(simulatedTime + (slowProbe ? 20 : 110), deadline);
          if (simulatedTime === deadline) return null;
        }
        if (editDuringClaim && cwd === sibling) primaryEdited = true;
        return cwd === "/repo" && primaryEdited ? "edited" : "published";
      },
      pullRequest: true, readEvidenceProbe: async (_registry, binding) => {
        const cwd = binding.sessionCwd!;
        probes.push(cwd);
        if (cwd === sibling) await held;
        return { headSha: h.head.sha, workingTreeStatus: [], diffFingerprint: `diff-${h.head.sha}`,
          contentTreeOid: cwd === "/repo" && primaryEdited ? h.full("late-edit") : h.contentTree.oid };
      },
    });
    try {
      const base = h.full("base");
      const task = mkTask({
        id: h.sessionId, sessionId: h.sessionId, status: "running", worktreePath: "/repo",
        branch: "feature", baseSha: base, provider: "git",
        extraRepos: [{ repoRoot: sibling, worktreePath: sibling, branch: "feature", provider: "git",
          worktreeLeaseId: null, baseSha: base, prUrl: null, prState: null, mergedAt: null }],
      });
      h.registry.upsertTask(task);
      h.registry.bindTaskToWorkEpisode(task.id, h.sessionId);
      h.registry.recordWorktreeHeads(new Map([["/repo", h.full("one")], [sibling, h.full("two")]]));
      const primaryId = await runToAction(h, true);
      const note = h.store.getBinding(h.store.getRun(primaryId)!.bindingId)!.noteKey;
      const siblingBinding = h.store.activeBindingForNoteRepo(note, sibling)!;
      const siblingId = h.store.latestRunForBinding(siblingBinding.id)!.id;
      for (const [id, root] of [[primaryId, "/repo"], [siblingId, sibling]] as const) {
        h.repository.root = root;
        await waitFor(() => h.store.listDeliveries(id).some(d => d.state === "delivered"), "no publication packet for " + root);
        h.adoptPr({ repositoryRoot: root, key: root === sibling ? "owner/second#8" : "owner/repo#7",
          number: root === sibling ? 8 : 7, url: root === sibling ? "https://github.com/owner/second/pull/8" : "https://github.com/owner/repo/pull/7" });
        h.runActionTurn();
        await h.manager.sweepSessionActions(SETTLED());
        await waitFor(() => h.store.getRun(id)?.status === "completed", "publication did not complete for " + root);
      }
      const { logicalKey, generation } = h.registry.getSession(h.sessionId)!.workCycle!;
      if (budgetCase || slowProbe) {
        simulatedTime = 0;
        t.mock.method(performance, "now", () => simulatedTime!);
      }
      if (timing === "immediately before the claim") {
        const reserve = h.store.claimForemanCompletions.bind(h.store);
        t.mock.method(h.store, "claimForemanCompletions", (inputs: Parameters<typeof reserve>[0]) => {
          primaryEdited = true;
          return reserve(inputs);
        });
      }
      const claim = () => h.manager.claimCompletion(h.sessionId, {
        completionKind: "prompted", marker: "b".repeat(64), summary: "Finished publication",
        expectedWorkCycle: { logicalKey, generation }, evidenceFingerprint: "final-idle",
        expectedIntent: { objective: "Publish the reviewed plan", objectiveVersion: 1, promptRevision: 1, episodeKey: "intent:1:1" },
      });
      const consumedBefore = h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration;
      const result = claim();
      await waitFor(() => probes.includes(sibling) && probes.includes("/repo"), "both checkouts must be probed");
      if (slowProbe) simulatedTime! += 4_000;
      if (timing === "during the sibling probe") primaryEdited = true;
      editDuringClaim = timing === "during the sibling reservation";
      releaseSibling();
      if (editDuringClaim) {
        await assert.rejects(result, /checkout changed during shared completion claim/);
        assert.equal(h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration, consumedBefore);
        assert.ok(h.store.publicationHandoffTree(primaryId, generation));
        assert.ok(h.store.publicationHandoffTree(siblingId, generation));
      }
      const claimed = editDuringClaim ? await claim() : await result;
      assert.ok(claimed.claimed);
      if (slowProbe) {
        assert.equal(claimed.runId, primaryId);
        assert.equal(h.store.publicationHandoffTree(primaryId, generation), null);
        assert.deepEqual(deadlines, [500, 500, 4500, 4500, 4500, 4500]);
      } else assert.notEqual(claimed.runId, primaryId);
      if (budgetCase) {
        assert.deepEqual(deadlines, [500, 500, 500, 500, 500], "each synchronous read shares the remaining budget");
        assert.notEqual(h.store.latestRunForBinding(siblingBinding.id)?.id, siblingId);
      } else {
        assert.equal(h.store.latestRunForBinding(siblingBinding.id)?.id, siblingId);
        assert.equal(h.store.publicationHandoffTree(siblingId, generation), null, "the unchanged sibling pin was spent");
      }
      assert.equal(h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration, generation);
    } finally { releaseSibling(); await h.stop(); }
  });
}

for (const change of ["session awaits CI", "repository binding becomes manual", "newer run is active", "newer run is cancelled",
  "sibling rerun supersedes matching checkout", "sibling rerun supersedes changed checkout",
  "unprobed binding gains its first run", "sibling worktree is reassigned"] as const) {
  test(`pending publication probe refuses the idle handoff when the ${change}`, async () => {
    let finishProbe: ((probe: WorkflowEvidenceProbe) => void) | undefined;
    const h = await harness(`pending-probe-${change.replaceAll(" ", "-")}`, {
      pullRequest: true,
      readEvidenceProbe: () => new Promise(resolve => { finishProbe = resolve; }),
    });
    try {
      const sibling = "/second-publication-checkout";
      const unprobedRace = change === "unprobed binding gains its first run";
      const moved = change === "sibling worktree is reassigned";
      const siblingRace = change.startsWith("sibling rerun") || unprobedRace || moved;
      if (siblingRace) {
        // Publish the sibling first. A later primary edit makes the primary the lead
        // in the pending claim, so a non-atomic fan-out would spend its generation.
        const base = h.full("base");
        const task = mkTask({
          id: h.sessionId, sessionId: h.sessionId, status: "running", worktreePath: "/repo",
          branch: "feature", baseSha: base, provider: "git",
          extraRepos: [{ repoRoot: sibling, worktreePath: sibling, branch: "feature", provider: "git",
            worktreeLeaseId: null, baseSha: base, prUrl: null, prState: null, mergedAt: null }],
        });
        h.registry.upsertTask(task);
        h.registry.bindTaskToWorkEpisode(task.id, h.sessionId);
        h.registry.recordWorktreeHeads(new Map([["/repo", base], [sibling, h.full("changed")]]));
        h.repository.root = sibling;
      }
      const runId = await runToAction(h, true);
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR action");
      h.adoptPr({ repositoryRoot: h.repository.root });
      h.runActionTurn();
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => h.store.getRun(runId)?.status === "completed", "publication did not complete");

      const bindingId = h.store.getRun(runId)!.bindingId;
      const published = h.store.latestSubmission(runId)!;
      const { headSha, contentTreeOid, workingTreeStatus, diffFingerprint } =
        WorkflowContextSnapshotSchema.parse(published.context).evidence;
      assert.ok(contentTreeOid);
      h.runActionTurn();
      const { logicalKey, generation } = h.registry.getSession(h.sessionId)!.workCycle!;
      const lead = h.store.activeBindingForNote(logicalKey)!;
      if (siblingRace) {
        assert.equal(h.store.getBinding(bindingId)?.repoRoot, sibling);
        h.registry.recordWorktreeHeads(new Map([["/repo", h.full("primary-edit")]]));
        assert.equal(h.store.latestRunForBinding(lead.id), null);
      }
      const consumedBefore = h.registry.getQueue(h.sessionId)!.promptedConsumedGeneration;
      assert.ok(consumedBefore !== null && consumedBefore < generation);
      const pending = h.manager.claimCompletion(h.sessionId, {
        completionKind: "prompted", marker: "b".repeat(64), summary: "Author finished publication",
        evidenceFingerprint: "final-idle", expectedWorkCycle: { logicalKey, generation },
        expectedIntent: { objective: "Publish the reviewed plan", objectiveVersion: 1, promptRevision: 1, episodeKey: "intent:1:1" },
      });
      await waitFor(() => Boolean(finishProbe), "claim never entered the publication probe");
      let refusal = /Workflow publication changed during completion comparison/;
      const expectedRunIds = [runId];
      let verifyNewerRun: (() => void) | undefined;
      if (change === "session awaits CI") {
        refusal = /session is no longer idle for handoff/;
        assert.ok(h.registry.reportAwaiting(h.sessionId, {
          what: "Waiting for CI checks", wakeSource: "command", expectedBy: Date.now() + 60_000,
          referenceUrl: null, details: null,
        }).ok);
      } else if (change === "repository binding becomes manual") {
        refusal = /repository ownership changed during publication comparison/;
        assert.equal(h.store.updateBinding(bindingId, { triggerMode: "manual" })?.triggerMode, "manual");
      } else if (moved) {
        const task = h.registry.getTask(h.sessionId)!;
        h.registry.upsertTask({ ...task, extraRepos: task.extraRepos.map(repo => ({ ...repo, worktreePath: sibling + "-new" })) });
        refusal = /repository ownership changed.*rebind the workflow/;
      } else if (unprobedRace) {
        const { FIXTURE_RUN_INTENT } = await import("./helpers/workflow-run-intent.ts");
        const manual = { triggerSource: "manual" as const, triggerKey: "unprobed-rerun", now: Date.now() };
        h.store.createInitialSubmission(
          { ...manual, id: "newer-unprobed-run", binding: lead, intent: FIXTURE_RUN_INTENT },
          { ...manual, id: "newer-unprobed-submission", context: {}, evidence: {} },
        );
      } else {
        const newer = await h.manager.submit(bindingId, { requestId: "run-again-during-probe" });
        assert.ok(newer.ok);
        const newerId = newer.value.run.id;
        assert.notEqual(newerId, runId);
        await waitFor(() => h.store.listDeliveries(newerId).some(d => d.state === "delivered"), "no newer PR action");
        if (change === "newer run is cancelled") assert.ok(h.manager.cancel(newerId, "cancel-rerun").ok);
        await h.settle();
        assert.equal(h.store.latestRunForBinding(bindingId)?.id, newerId);
        expectedRunIds.push(newerId);
        const snapshot = () => ({
          run: h.store.getRun(newerId), submissions: h.store.listSubmissions(newerId), events: h.store.listEvents(newerId),
        });
        const before = snapshot();
        verifyNewerRun = () => assert.deepEqual(snapshot(), before);
      }
      const persisted = () => [lead.id, bindingId].map(id => ({
        binding: h.store.getBinding(id),
        runs: h.store.listRuns().filter(run => run.bindingId === id).map(run => ({
          run, submissions: h.store.listSubmissions(run.id), deliveries: h.store.listDeliveries(run.id), events: h.store.listEvents(run.id),
        })),
      }));
      const beforeRefusal = persisted();
      finishProbe!({
        headSha, workingTreeStatus, diffFingerprint,
        contentTreeOid: change === "sibling rerun supersedes changed checkout" ? h.full("other-tree") : contentTreeOid,
      });
      await assert.rejects(pending, refusal);
      assert.deepEqual(persisted(), beforeRefusal);
      if (unprobedRace) assert.equal(h.store.latestRunForBinding(lead.id)?.id, "newer-unprobed-run");
      else if (siblingRace) assert.equal(h.store.latestRunForBinding(lead.id), null, "lead reservation rolled back");
      assert.equal(h.registry.getQueue(h.sessionId)!.promptedConsumedGeneration, consumedBefore);
      assert.ok(h.store.publicationHandoffTree(runId, generation), "the refused claim must leave the handoff available");
      const actualRunIds = h.store.listRuns().filter(run => run.bindingId === bindingId).map(run => run.id);
      assert.deepEqual(actualRunIds.sort(), expectedRunIds.sort());
      verifyNewerRun?.();
      assert.equal(h.store.latestSubmission(runId)?.id, published.id);
    } finally { await h.stop(); }
  });
}
