/**
 * What is at stake: a SessionAction is the first graph node that WRITES to the operator's
 * session, and the first one whose completion produces new evidence instead of a verdict.
 * Three ways to get it wrong are all silent:
 *
 *  - completing on the session's pre-delivery idle, which is the normal state at the instant
 *    the packet is typed, so the action would "finish" before anybody read it;
 *  - reusing the parent submission, which would make upstream and downstream attempts claim
 *    they reviewed the same evidence when the action turn changed it;
 *  - opening a repair round instead of a segment, which restarts the graph at Session and
 *    spends budget an action never earned.
 *
 * Every test here drives the real Registry, store, engine and manager. There is no raw SQL and
 * no hand-written row: a test that has to fabricate state is a test proving the state is
 * unreachable in production.
 */
import { replaceFixtureAddress, shareWorkflowUnit } from "./helpers/workflow-ownership.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE } from "../src/shared/workflow-lifecycle.ts";
import { resolveCapturedCommit } from "../src/server/workflows/commit-id.ts";
import { prCreationFixture } from "./helpers/pr-creation-fixture.ts";
import {
  home,
  sessionMessages,
  WorkflowStore,
  buildApp,
  QueueManager,
  ReviewManager,
  TaskManager,
  getForemanConfig,
  WorkflowContextSnapshotSchema,
  SETTLED,
  discovered,
  waitFor,
  type HarnessOptions,
  harness,
  type Harness,
  runToAction,
  waitingAttempt,
} from "./helpers/session-action-harness.ts";

test("only PR actions with CI tracking enabled receive the runtime policy", async () => {
  for (const pullRequest of [false, true]) {
    for (const trackCiFailures of [false, true]) {
      const h = await harness(`ci-policy-${pullRequest}-${trackCiFailures}`, {
        pullRequest,
        trackCiFailures: () => trackCiFailures,
        deliveryMode: "preview",
      });
      try {
        const runId = await runToAction(h);
        await waitFor(() => h.store.listDeliveries(runId).length === 1, "no action packet was prepared");
        const delivery = h.store.listDeliveries(runId)[0]!;
        assert.equal(delivery.payload.includes("## Workflow pull request CI follow-through"), pullRequest && trackCiFailures);
        assert.equal(delivery.payload.includes("## Pull request creation policy"), pullRequest);
        assert.equal(h.injected.length, 0);
      } finally {
        await h.stop();
      }
    }
  }
});

test("a legacy Pull Request skill action with session-turn completion reads current standalone writing guidance", async () => {
  const h = await harness("pr-skill-turn-policy", {
    actions: [{ id: "act", prompt: "Inspect the pull request description.", skillId: "pull-request" }],
    pullRequest: false,
    deliveryMode: "live",
  });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the Pull Request skill packet never reached the pane",
    );
    const attempt = waitingAttempt(h, runId)!;
    assert.equal(attempt.sessionAction?.completion.kind, "session_turn");
    assert.equal(attempt.sessionAction?.requiredSkillId, "pull-request");
    const delivery = h.store.listDeliveries(runId).find((item) => item.kind === "session_action")!;
    assert.deepEqual(h.injected, [delivery.payload]);
    assert.match(h.injected[0]!, /^\/mission-pull-request\n/);
    assert.match(h.injected[0]!, /Read the current standalone writing instructions with get_pull_request_writing using version 1, operation draft and repoSlot repo-01/);
    assert.ok(h.injected[0]!.endsWith("Inspect the pull request description."));
    assert.doesNotMatch(h.injected[0]!, /Pull request creation policy|get_pull_request_policy|-F draft=true|Only the human may promote it/);
  } finally {
    await h.stop();
  }
});

// Allow the real MCP startup and all eight CLI subprocesses to finish under full-suite load.
test("scripted skill and workflow sessions create PRs from the live draft policy", { timeout: 90_000 }, async (t) => {
  const h = await harness("draft-pr-creation", {
    actions: [{ id: "act", prompt: "# Create a pull request\n", skillId: "pull-request" }],
    pullRequest: true,
    deliveryMode: "live",
  });
  let fixture: Awaited<ReturnType<typeof prCreationFixture>> | null = null;
  try {
    fixture = await prCreationFixture(h.registry, home);
    await fixture.setPolicy(false);
    const runId = await runToAction(h);
    await waitFor(() => h.injected.length === 1, "the PR workflow packet was not delivered");
    assert.equal(waitingAttempt(h, runId)!.sessionAction?.completion.kind, "pull_request");
    const skill = readFileSync(new URL("../skills/pull-request/PUBLICATION.md", import.meta.url), "utf8");
    const paths = [
      { name: "pull-request skill", instructions: skill },
      { name: "workflow PR phase", instructions: h.injected[0]! },
    ];
    t.diagnostic("Boundary: real settings HTTP, real MCP subprocess, real workflow delivery; scripted agent and stateful GitHub CLI fixture. No live GitHub writes or model calls.");
    for (const path of paths) {
      assert.match(path.instructions, /get_pull_request_policy/);
      assert.match(path.instructions, /-F draft=true/);
      assert.match(path.instructions, /Only the human may promote it/);
      // The script models an agent following the delivered instructions. It is not a
      // claim that a probabilistic model will obey them. GitHub's fixture is independent:
      // its persisted isDraft is derived only from creation argv, never from settings.
      for (const enabled of [false, true]) {
        await fixture.setPolicy(enabled); // After packet delivery: no frozen preference.
        const readsBeforeCreation: number = fixture.reads.length;
        const policy = await fixture.readPolicy();
        assert.equal(fixture.reads.length, readsBeforeCreation + 1, "each creation must read the live policy");
        assert.deepEqual(fixture.reads.at(-1), { alwaysDraftPr: enabled });
        const args = ["api", "repos/fixture/repo/pulls", "-f", "head=feature", "-f", "base=main",
          "-f", `title=${path.name}`, "-f", "body=Isolated policy integration", "--jq", ".html_url"];
        if (policy.alwaysDraftPr) args.push("-F", "draft=true");
        const url = await fixture.gh(args);
        const created = JSON.parse(await fixture.gh(["pr", "view", url, "--json", "number,url,isDraft,state"]));
        assert.equal(created.isDraft, enabled, `${path.name}: saved PR state must match the setting`);
        assert.equal(created.state, "OPEN");
        t.diagnostic(JSON.stringify({ path: path.name, settingRead: fixture.reads.at(-1),
          creationCommand: ["gh", ...args], createdPr: created, promotion: "human only; no promotion command issued" }));
      }
    }
    assert.equal(fixture.commands.filter((args) => args[0] === "api").length, 4);
    assert.ok(fixture.commands.every((args) => args[0] === "api" || args[1] === "view"));
  } finally {
    try {
      await fixture?.setPolicy(false);
    } finally {
      try {
        await fixture?.close();
      } finally {
        await h.stop();
      }
    }
  }
});

// Publication is performed by the instructed session, not a daemon GitHub writer. As in
// the draft-policy integration above, exercise that session with a deterministic script.
for (const mode of ["create", "update"] as const) {
  test(`scripted Pull Request action ${mode} reads back published content and comment notes`, { timeout: 90_000 }, async (t) => {
    const title = "fix: review drafts before publication";
    const body = "Validate draft content before the Pull Request action.";
    const note = "Deviation: publication proof is checked by the Pull Request action.";
    const h = await harness(`publication-readback-${mode}`, {
      actions: [{ id: "act", prompt: `# Pull Request\n\nTitle: ${title}\nBody: ${body}\nRequired note: ${note}\n`, skillId: "pull-request" }],
      pullRequest: true,
      deliveryMode: "live",
    });
    let fixture: Awaited<ReturnType<typeof prCreationFixture>> | null = null;
    try {
      fixture = await prCreationFixture(h.registry, home);
      const existingUrl = mode === "update"
        ? await fixture.gh(["pr", "create", "--title", "Old title", "--body", "Old body", "--draft"])
        : null;
      const runId = await runToAction(h);
      await waitFor(() => h.injected.length === 1, "the publication action packet was not delivered");
      const packet = h.injected[0]!;
      assert.match(packet, /After creating or updating the PR, read back its URL, published title and body from GitHub/);
      assert.match(packet, /Verify required notes posted in a comment by reading back that comment/);
      assert.match(packet, /For authorized writes, repair mismatches and verify again before reporting completion/);
      assert.equal(waitingAttempt(h, runId)!.sessionAction?.completion.kind, "pull_request");
      h.reportWorking();
      t.diagnostic("Boundary: real workflow delivery, settings/MCP and CLI subprocesses; scripted session and stateful fake GitHub. No model calls or live GitHub writes. Checks below execute the instructed session's read-back procedure, not a daemon-enforced title/notes gate.");

      let url: string;
      if (existingUrl) {
        await fixture.gh(["pr", "edit", existingUrl, "--title", title, "--body", body]);
        url = existingUrl;
      } else {
        const policy = await fixture.readPolicy();
        url = await fixture.gh(["pr", "create", "--title", title, "--body", body,
          ...(policy.alwaysDraftPr ? ["--draft"] : [])]);
      }
      type Published = { number: number; url: string; title: string; body: string;
        isDraft: boolean; comments: Array<{ url: string; body: string }> };
      const readBack = async (): Promise<Published> => JSON.parse(await fixture!.gh([
        "pr", "view", url, "--json", "number,url,title,body,isDraft,comments",
      ]));
      const check = (published: Published) => ({
        url: published.url === url,
        title: published.title === title,
        body: published.body === body,
        requiredNote: published.comments.some(comment => comment.body === note && comment.url.startsWith(`${url}#`)),
      });
      // The fake CLI persists only command arguments, independently of the expected content.
      // A successful create/edit is insufficient: the first read must detect the absent note.
      const before = await readBack();
      assert.deepEqual(check(before), { url: true, title: true, body: true, requiredNote: false });
      t.diagnostic(JSON.stringify({ mode, readBack: before, checks: check(before), outcome: "required comment note missing; repair before completing" }));
      assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
      await fixture.gh(["pr", "comment", url, "--body", note]);
      const published = await readBack();
      assert.deepEqual(check(published), { url: true, title: true, body: true, requiredNote: true });
      if (existingUrl) assert.equal(published.isDraft, true, "editing and commenting must preserve draft status");
      assert.equal(fixture.commands.filter(args => args[1] === "create").length, 1,
        "updating an existing PR must not create a duplicate");
      t.diagnostic(JSON.stringify({ mode, commands: fixture.commands, readBack: published,
        checks: check(published), verifiedPrUrl: published.url }));
      h.adoptPr({ number: published.number, key: `fixture/repo#${published.number}`, url: published.url });
      h.reportIdle();
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => h.store.getRun(runId)?.status === "completed", "verified publication did not finish the action");
      assert.equal(h.store.listSubmissions(runId).length, 2, "action completion captures its continuation");
      t.diagnostic(`${mode}: publication checks passed; Pull Request action and workflow completed`);
    } finally {
      try { await fixture?.close(); } finally { await h.stop(); }
    }
  });
}

test("an unstored Foreman CI preference reaches PR packets as default-on", async () => {
  const h = await harness("ci-policy-default", {
    pullRequest: true,
    trackCiFailures: () => getForemanConfig().trackCiFailures,
    deliveryMode: "preview",
  });
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).length === 1, "no action packet was prepared");
    assert.match(h.store.listDeliveries(runId)[0]!.payload, /Workflow pull request CI follow-through/);
  } finally {
    await h.stop();
  }
});

test("a prepared PR packet keeps its CI policy across setting changes and restart", async () => {
  let tracking = true;
  let reads = 0;
  const h = await harness("ci-policy-durable", {
    pullRequest: true,
    trackCiFailures: () => { reads++; return tracking; },
    deliveryMode: "preview",
  });
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).length === 1, "no action packet was prepared");
    const original = h.store.listDeliveries(runId)[0]!;
    assert.match(original.payload, /Workflow pull request CI follow-through/);
    tracking = false;
    await h.manager.stop();
    h.manager.start();
    await h.manager.sweepSessionActions(SETTLED());
    const recovered = h.store.listDeliveries(runId);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]!.payload, original.payload);
    assert.equal(recovered[0]!.payloadSha256, original.payloadSha256);
    assert.equal(reads, 1, "restart re-read policy for an already prepared packet");
    assert.equal(h.injected.length, 0, "restart sent a preview packet");
  } finally {
    await h.stop();
  }
});

test("retrying a refused PR delivery uses its recorded CI instructions", async () => {
  let tracking = true;
  let reads = 0;
  const options: HarnessOptions = {
    pullRequest: true,
    trackCiFailures: () => { reads++; return tracking; },
    refuseInject: true,
  };
  const h = await harness("ci-policy-retry", options);
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((item) => item.state === "refused"), "no refused packet");
    const original = h.store.listDeliveries(runId)[0]!;
    assert.match(original.payload, /Workflow pull request CI follow-through/);
    tracking = false;
    options.refuseInject = false;
    const binding = h.store.getBinding(h.store.getRun(runId)!.bindingId)!;
    const retried = await h.manager.retryDelivery(original.id, {
      requestId: "retry-ci-policy",
      expectedSessionId: binding.sessionId!,
      expectedNoteKey: binding.noteKey,
    });
    assert.equal(retried.ok, true);
    if (!retried.ok) return;
    assert.equal(retried.value.state, "delivered");
    assert.equal(retried.value.payloadSha256, original.payloadSha256);
    assert.deepEqual(h.injected, [original.payload]);
    assert.equal(reads, 1, "retry must not re-read the preference");
  } finally {
    await h.stop();
  }
});

test("an action activates as one waiting attempt, with no evaluator work and no receipt", async () => {
  const h = await harness("activation");
  try {
    const runId = await runToAction(h);
    const submission = h.store.latestSubmission(runId)!;
    const attempt = h.store.listAttempts(submission.id).find((item) => item.nodeId === "act");
    assert.ok(attempt, "the action node produced no attempt");
    assert.equal(attempt.state, "waiting");
    // Not a Persona: no snapshot, no runner, no model, no verdict, ever.
    assert.equal(attempt.persona, null);
    assert.equal(attempt.runner, null);
    assert.equal(attempt.model, null);
    assert.equal(attempt.verdict, null);
    // The frozen snapshot is on the attempt, so history and recovery never re-resolve the
    // live library entity.
    assert.equal(attempt.sessionAction?.promptMarkdown, "# Tidy\n\nRun the tidy pass.\n");
    assert.equal(attempt.sessionAction?.completion.kind, "session_turn");
    // Nothing downstream is authorized until the action turn finishes.
    assert.deepEqual(
      h.store.listReceipts(submission.id).filter((receipt) => receipt.edgeId === "e-act"),
      [],
    );
    // A waiting attempt occupies no model execution slot.
    assert.deepEqual(h.store.listRunnableAttempts(Date.now()), []);
  } finally {
    await h.stop();
  }
});

for (const boundary of ["queued behind a pause", "while a Check is draining", "at the write guard"] as const) {
  test(`a late decision retires a Persona-dependent action ${boundary}`, async (t) => {
    let beforeWrite = () => {};
    const upstreamJoin = boundary !== "at the write guard";
    const h = await harness(`stale-action-${boundary.replaceAll(" ", "-")}`, {
      upstreamJoin, beforeInjectWrite: () => beforeWrite(),
    });
    t.after(() => h.stop());
    h.reportPrompt("Verify the hand-back recovery policy before proceeding.");
    const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: h.sessionId });
    assert.ok(bound.ok);
    const answer = "Accept manual recovery for a pre-upgrade non-empty remnant and keep automatic recovery for new leases.";
    const record = () => {
      const run = h.store.activeRunForBinding(bound.value.id);
      assert.ok(run?.intent);
      const submission = h.store.latestSubmission(run.id)!;
      assert.equal(h.store.latestAttemptForNode(submission.id, "upstream")?.state, "completed");
      assert.ok(h.store.listReceipts(submission.id).some(receipt => receipt.edgeId === "e-upstream"));
      if (upstreamJoin) {
        assert.equal(h.store.latestAttemptForNode(submission.id, "independent-check")?.state, "completed");
        assert.ok(h.store.listReceipts(submission.id).some(receipt => receipt.edgeId === "e-approval"));
      }
      assert.equal(h.store.latestAttemptForNode(submission.id, "act")?.state, "waiting");
      assert.ok(h.manager.recordOperatorDecision(run.id, {
        requestId: "a2345678-1234-4234-8234-123456789abc", decision: answer,
      }).ok);
    };
    if (upstreamJoin) {
      h.registry.setSessionPause(h.sessionId, {
        reason: "operator", phase: "frozen", since: Date.now(), interrupted: null, stopped: true,
      });
    } else {
      beforeWrite = () => {
        beforeWrite = () => {};
        record();
      };
    }
    const initial = await h.manager.submit(bound.value.id, { requestId: "initial-action" });
    assert.ok(initial.ok);
    const { run, submission } = initial.value;
    await waitFor(() => h.store.listDeliveries(run.id).some(delivery => delivery.kind === "session_action"),
      "the passing Persona did not prepare a downstream action");
    const [packet] = h.store.listDeliveries(run.id);
    if (upstreamJoin) {
      assert.equal(packet!.state, "prepared");
      record();
      const checkId = `${submission.id}-parallel-check`;
      if (boundary === "while a Check is draining") {
        h.store.insertAttempt({ id: checkId, submissionId: submission.id, nodeId: "independent-check", attempt: 2,
          state: "running", persona: null, inputFingerprint: "parallel-check", now: Date.now() });
      }
      h.registry.setSessionPause(h.sessionId, null);
      if (boundary === "while a Check is draining") {
        await waitFor(() => h.store.getDelivery(packet!.id)?.state === "cancelled", "stale action was not retired");
        assert.equal(h.store.getRun(run.id)?.status, "running");
        const error = h.store.operatorDecisionRefreshReason(run.id, submission.id);
        assert.ok(error);
        h.store.finishAttempt(checkId, { state: "completed" }, Date.now());
        assert.equal(h.store.holdSubmissionForOperatorDecisions(run.id, submission.id, error, Date.now()), "parked");
      }
    }
    await waitFor(() => h.store.getRun(run.id)?.currentPhase === WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE
      || h.injected.length > 0, "the stale action did not settle");
    assert.equal(h.injected.length, 0, "the action must never send on a stale Persona pass");
    assert.equal(h.store.getRun(run.id)?.status, "waiting_for_session");
    assert.equal(h.store.getDelivery(packet!.id)?.state, "cancelled");
    assert.equal(h.store.getAttempt(packet!.nodeAttemptId!)?.state, "cancelled");
    assert.deepEqual(h.store.getSubmission(submission.id)?.context, submission.context);
    assert.equal([...h.store.runEventsOfKind(run.id, "submission_operator_decisions_stale")].length, 1);

    const fresh = await h.manager.resubmit(run.id, { requestId: "refresh-action-review" });
    assert.ok(fresh.ok, !fresh.ok ? fresh.message : undefined);
    assert.deepEqual(WorkflowContextSnapshotSchema.parse(fresh.value.submission.context).operatorAnswers?.map(row => row.answer), [answer]);
    await waitFor(() => h.store.listDeliveries(run.id).some(delivery =>
      delivery.submissionId === fresh.value.submission.id && delivery.state === "delivered"), "the freshly reviewed action did not send");
    assert.partialDeepStrictEqual(h.store.latestAttemptForNode(fresh.value.submission.id, "upstream"), {
      state: "completed", runner: "claude",
    });
    assert.equal(h.injected.length, 1);
    assert.equal(h.store.getDelivery(packet!.id)?.state, "cancelled");
  });
}

test("Live delivers the exact snapshot prompt once and parks in waiting_for_action", async () => {
  const h = await harness("live-delivery");
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    const delivery = h.store.listDeliveries(runId).find((item) => item.kind === "session_action");
    assert.ok(delivery, "no session_action delivery was written");
    const attempt = waitingAttempt(h, runId)!;
    // Durably linked to the attempt that owns it, which is what keeps two action nodes in one
    // submission from being deduplicated into a single packet.
    assert.equal(delivery.nodeAttemptId, attempt.id);
    assert.equal(h.injected.length, 1);
    // The exact authored Markdown, verbatim, after a small envelope.
    assert.match(h.injected[0]!, /Mission Control session action: act-live-delivery/);
    assert.ok(h.injected[0]!.endsWith("# Tidy\n\nRun the tidy pass.\n"));
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    assert.equal(h.store.getRun(runId)?.currentPhase, "session_action");
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pickup");
  } finally {
    await h.stop();
  }
});

test("Preview prepares the packet and never types it, and never completes on its own", async () => {
  const h = await harness("preview", { deliveryMode: "preview" });
  try {
    const runId = await runToAction(h);
    const delivery = h.store.listDeliveries(runId).find((item) => item.kind === "session_action");
    assert.ok(delivery, "Preview must still prepare the packet so the operator can read it");
    assert.equal(delivery.state, "prepared");
    assert.deepEqual(h.injected, [], "Preview typed into the pane");
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_send");

    // A settled, idle session is the ordinary state of a Preview target. Sweeping repeatedly
    // must not invent a completion from activity nobody attributed to this packet.
    h.reportIdle();
    for (let tick = 0; tick < 3; tick += 1) await h.manager.sweepSessionActions(SETTLED());
    assert.equal(waitingAttempt(h, runId)?.state, "waiting");
    assert.equal(h.store.listSubmissions(runId).length, 1);
    assert.deepEqual(h.injected, []);
  } finally {
    await h.stop();
  }
});

test("a settled idle BEFORE pickup never completes the action", async () => {
  const h = await harness("stale-idle");
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    // The session goes idle with NO activity after the send anchor - which is exactly what a
    // stale idle event, a resubscribed observer, or a restart looks like.
    h.reportIdle();
    const session = h.registry.getSession(h.sessionId)!;
    assert.ok(session.state === "idle", "the fixture must present an idle session");

    // `SETTLED()` is far past the settle window, so the ONLY thing standing between this and
    // a completion is the missing pickup proof.
    for (let tick = 0; tick < 3; tick += 1) await h.manager.sweepSessionActions(SETTLED());
    assert.equal(waitingAttempt(h, runId)?.state, "waiting");
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pickup");
    assert.equal(h.store.listSubmissions(runId).length, 1, "a segment was captured with no pickup");
  } finally {
    await h.stop();
  }
});

test("pickup then settled idle captures a child segment and activates only downstream", async () => {
  const h = await harness("continuation", { downstream: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    const parent = h.store.latestSubmission(runId)!;
    const attempt = waitingAttempt(h, runId)!;
    assert.equal(parent.segment, 0);

    // The session works, then settles: activity strictly after the send anchor is the pickup
    // proof, and only then does a settled idle mean the turn finished.
    h.head.sha = "head-2";
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.listSubmissions(runId).length === 2,
      "the completed action never captured a continuation segment",
    );

    const submissions = h.store.listSubmissions(runId);
    const child = submissions[1]!;
    // A SEGMENT, not a repair round: the budget is untouched.
    assert.equal(child.round, parent.round);
    assert.equal(child.segment, 1);
    assert.equal(child.parentSubmissionId, parent.id);
    assert.equal(child.continuationNodeId, "act");
    assert.equal(child.continuationNodeAttemptId, attempt.id);
    assert.equal(h.store.runSummary(runId)?.round, parent.round);
    assert.equal(h.store.runSummary(runId)?.segment, 1);

    // The action attempt completed exactly once, in the PARENT submission.
    const finished = h.store.getAttempt(attempt.id)!;
    assert.equal(finished.state, "completed");
    assert.equal(finished.submissionId, parent.id);

    // Only the action's own `complete` route is seeded into the child, and the child does NOT
    // re-submit from Session - the upstream reviewer must not run again on this evidence.
    const seeded = h.store.listReceipts(child.id).find((receipt) => receipt.edgeId === "e-act");
    assert.ok(seeded, "the action's complete route was never seeded into the child");
    assert.equal(seeded.sourceAttemptId, attempt.id, "cross-submission provenance is lost");
    // Session's own `submitted` route is NOT re-seeded: a continuation resumes the action's
    // downstream path, it does not restart the graph.
    assert.equal(
      h.store.listReceipts(child.id).some((receipt) => receipt.edgeId === "e-start"),
      false,
    );
    await waitFor(
      () => h.store.listAttempts(child.id).some((item) => item.nodeId === "downstream"),
      "the downstream reviewer never activated on the child evidence",
    );
    assert.deepEqual(
      h.store.listAttempts(child.id).map((item) => item.nodeId).sort(),
      ["downstream", "end"],
    );
    // The upstream reviewer stays tied to the PARENT evidence and is never re-run.
    assert.equal(
      h.store.listAttempts(parent.id).filter((item) => item.nodeId === "upstream").length,
      1,
    );
    // Fresh evidence: the child captured the head the action turn produced.
    assert.match(JSON.stringify(child.evidence), /head-2/);
  } finally {
    await h.stop();
  }
});

test("an unchanged checkout is a legitimate action outcome, not the repair loop's refusal", async () => {
  const h = await harness("unchanged", { downstream: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    // `head.sha` is deliberately NOT moved: an action may change only remote or conversation
    // state, so an unchanged checkout must not produce the unchanged-evidence nudge a
    // repair round would.
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.listSubmissions(runId).length === 2,
      "an unchanged checkout blocked the continuation",
    );
    const events = h.store.listEvents(runId).map((event) => event.kind);
    assert.equal(events.includes("resubmit_refused_unchanged"), false);
    assert.equal(
      h.store.listDeliveries(runId).some((item) => item.kind === "unchanged_evidence_nudge"),
      false,
    );
  } finally {
    await h.stop();
  }
});

test("two actions run in order in one repair round and spend no repair budget", async () => {
  const h = await harness("two-actions", {
    actions: [
      { id: "first", prompt: "# First\n\nDo the first thing.\n" },
      { id: "second", prompt: "# Second\n\nDo the second thing.\n" },
    ],
  });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the first action packet never reached the pane",
    );
    // Exactly ONE packet is live: the bound session has one turn.
    assert.equal(h.injected.length, 1);
    assert.match(h.injected[0]!, /Do the first thing/);

    h.head.sha = "head-2";
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.injected.length === 2, "the second action never ran");
    assert.match(h.injected[1]!, /Do the second thing/);

    h.head.sha = "head-3";
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.listSubmissions(runId).length === 3,
      "the second action never captured its own segment",
    );
    const submissions = h.store.listSubmissions(runId);
    assert.deepEqual(submissions.map((item) => [item.round, item.segment]), [[1, 0], [1, 1], [1, 2]]);
    // The repair budget saw none of it.
    assert.equal(h.store.runSummary(runId)?.round, 1);
    assert.equal(
      h.store.listEvents(runId).some((event) => event.kind === "resumption_started"),
      false,
    );
  } finally {
    await h.stop();
  }
});

test("a downstream failure after a continuation starts round two at segment zero", async () => {
  const h = await harness("repair-after", { downstream: true, verdict: () => "pass" });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    // The downstream reviewer fails on the CHILD evidence.
    h.setVerdict(() => "fail");
    h.head.sha = "head-2";
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.getRun(runId)?.status === "waiting_for_session",
      "the downstream failure never parked the run",
    );
    const child = h.store.listSubmissions(runId).at(-1)!;
    assert.equal(child.segment, 1);

    // Repair is round + 1 at segment ZERO, and it restarts from Session.
    h.head.sha = "head-3";
    const resubmitted = await h.manager.resubmit(runId, { requestId: "repair", resubmitUnchanged: false });
    assert.equal(resubmitted.ok, true, `resubmit was refused: ${JSON.stringify(resubmitted)}`);
    const repair = h.store.listSubmissions(runId).at(-1)!;
    assert.equal(repair.round, child.round + 1);
    assert.equal(repair.segment, 0);
    assert.equal(repair.parentSubmissionId, null);
    assert.equal(repair.continuationNodeAttemptId, null);
    await waitFor(
      () => h.store.listAttempts(repair.id).some((item) => item.nodeId === "upstream"),
      "the repair round did not restart the graph at Session",
    );
  } finally {
    await h.stop();
  }
});

test("cancelling a run closes the waiting attempt and its live packet", async () => {
  const h = await harness("cancel");
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    const attempt = waitingAttempt(h, runId)!;
    const cancelled = h.manager.cancel(runId, "cancel-request");
    assert.equal(cancelled.ok, true);
    assert.equal(h.store.getAttempt(attempt.id)?.state, "cancelled");

    // A cancelled run leaves nothing an observer would pick back up.
    h.reportIdle();
    for (let tick = 0; tick < 3; tick += 1) await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.listSubmissions(runId).length, 1);
    assert.equal(h.injected.length, 1);
  } finally {
    await h.stop();
  }
});

test("an unavailable required skill blocks the action instead of typing anything", async () => {
  const h = await harness("skill-missing", {
    actions: [{ id: "act", prompt: "# Needs a skill\n", skillId: "pull-request" }],
    requireSkill: () => ({ ok: false, message: "Enable Skills and the pull-request skill first." }),
  });
  try {
    const bound = h.manager.createBinding({
      workflowVersionId: h.versionId,
      sessionId: h.sessionId,
    });
    assert.equal(bound.ok, true);
    const bindingId = bound.ok ? bound.value.id : "";
    const submitted = await h.manager.submit(bindingId, { requestId: "skill-missing" });
    assert.equal(submitted.ok, true);
    const runId = submitted.ok ? submitted.value.run.id : "";
    await waitFor(
      () => h.store.getRun(runId)?.currentPhase === "session_action_blocked",
      "an unavailable required skill did not block the action",
    );
    assert.equal(h.store.getRun(runId)?.status, "blocked");
    assert.deepEqual(h.injected, [], "a packet was typed despite the missing skill");
    // A block is a RUN state and never a graph outcome: no repair packet, no round spent.
    assert.equal(h.store.runSummary(runId)?.round, 1);
    assert.equal(
      h.store.listDeliveries(runId).some((item) => item.kind === "persona_feedback"),
      false,
    );
  } finally {
    await h.stop();
  }
});

test("a session that exits before its turn is observed blocks rather than completing", async () => {
  const h = await harness("session-lost");
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.registry.applyDiscovery([]);
    await waitFor(
      () => h.registry.getSession(h.sessionId)?.state === "exited"
        || h.registry.getSession(h.sessionId) === undefined,
      "the session never left the fleet",
    );
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.listSubmissions(runId).length, 1, "a lost session completed an action");
  } finally {
    await h.stop();
  }
});

/**
 * Issue #1733: a restart or an update leaves the bound session `exited` for a while and then
 * brings it back. Blocking the action on the first such sample turned a healthy run into one
 * only `cancel` could end once its repair rounds were spent.
 */
test("a session that is away only briefly after delivery does not block the action", async () => {
  const h = await harness("session-brief", { sessionActionSessionGraceMs: 60_000 });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.reportWorking();
    const attempt = waitingAttempt(h, runId)!;
    h.registry.applyDiscovery([]);
    assert.equal(h.registry.getSession(h.sessionId)?.state, "exited");
    const away = Date.now();
    await h.manager.sweepSessionActions(away);
    await h.manager.sweepSessionActions(away + 59_000);
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action", "a short absence blocked the action");
    assert.equal(h.store.sessionActionState(h.store.getAttempt(attempt.id)!)?.sessionMissingSince, away);

    // The session comes back, finishes its turn, and the action completes as if nothing happened.
    h.registry.applyDiscovery([discovered(h.sessionId)]);
    assert.notEqual(h.registry.getSession(h.sessionId)?.state, "exited");
    h.head.sha = "head-2";
    h.reportIdle();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.getAttempt(attempt.id)?.state === "completed",
      "the action never completed after its session returned",
    );
    assert.equal(h.store.runSummary(runId)?.round, 1, "a returning session spent a repair round");
  } finally {
    await h.stop();
  }
});

test("a session away past the grace window blocks, then is re-checked when it returns", async () => {
  const h = await harness("session-lost-recheck", { sessionActionSessionGraceMs: 1_000 });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.reportWorking();
    const attempt = waitingAttempt(h, runId)!;
    h.registry.applyDiscovery([]);
    const away = Date.now();
    await h.manager.sweepSessionActions(away);
    await h.manager.sweepSessionActions(away + 2_000);
    const blocked = h.store.getRun(runId)!;
    assert.equal(`${blocked.status}/${blocked.currentPhase}`, "blocked/session_action_blocked");
    assert.equal((blocked.gateState as { code?: string }).code, "session_lost");
    assert.match(String((blocked.gateState as { detail?: string }).detail), /checked again automatically/);
    // A recovery that spends no round is offered, whatever the budget says.
    const recovery = h.store.runSummary(runId)?.recovery;
    assert.ok(recovery?.operations.includes("retry"), JSON.stringify(recovery));
    assert.equal(recovery?.primary, "retry");
    // A retry while the session is still away is refused with a reason, not swallowed.
    const early = h.manager.retry(runId, { requestId: "recheck-early" });
    assert.equal(early.ok, false);
    assert.equal(early.ok ? null : early.reason, "session_unavailable");

    // The session returning is enough: the action is observed again without anyone asking.
    h.registry.applyDiscovery([discovered(h.sessionId)]);
    await waitFor(
      () => h.store.getRun(runId)?.status === "waiting_for_action",
      "the returning session did not re-check the blocked action",
    );
    assert.equal(h.store.getAttempt(attempt.id)?.state, "waiting");
    assert.ok(h.store.listEvents(runId).some((event) => event.kind === "session_action_rechecked"));
    h.head.sha = "head-2";
    h.reportIdle();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.getAttempt(attempt.id)?.state === "completed",
      "the re-checked action never completed",
    );
    assert.equal(h.injected.length, 1, "the re-check typed the instruction a second time");
    assert.equal(h.store.runSummary(runId)?.round, 1, "the re-check spent a repair round");
  } finally {
    await h.stop();
  }
});

test("retry re-checks a lost-session action in place, once per request", async () => {
  const h = await harness("session-lost-retry", { sessionActionSessionGraceMs: 1_000 });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.reportWorking();
    const attempt = waitingAttempt(h, runId)!;
    h.registry.applyDiscovery([]);
    const away = Date.now();
    await h.manager.sweepSessionActions(away);
    await h.manager.sweepSessionActions(away + 2_000);
    assert.equal(h.store.getRun(runId)?.currentPhase, "session_action_blocked");
    const recovery = h.store.runSummary(runId)?.recovery;
    assert.equal(recovery?.primary, "retry", JSON.stringify(recovery));

    // The session returns while nothing is listening, as it would before a daemon's discovery
    // subscribed, so only the operator's retry can re-check it.
    await h.manager.stop();
    h.registry.applyDiscovery([discovered(h.sessionId)]);
    const retried = h.manager.retry(runId, { requestId: "recheck-manual" });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    assert.equal(h.store.getAttempt(attempt.id)?.state, "waiting");
    const again = h.manager.retry(runId, { requestId: "recheck-manual" });
    assert.equal(again.ok && again.idempotent, true, "a repeated request re-checked twice");
    assert.equal(h.store.runSummary(runId)?.round, 1);
  } finally {
    await h.stop();
  }
});

test("the grace window ends exactly at its deadline, and a return starts a fresh one", async () => {
  const GRACE = 10_000;
  const h = await harness("session-grace-deadline", { sessionActionSessionGraceMs: GRACE });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.reportWorking();
    const attempt = waitingAttempt(h, runId)!;
    const missingSince = () => h.store.sessionActionState(h.store.getAttempt(attempt.id)!)?.sessionMissingSince ?? null;

    // First absence: the clock starts at the first sample that finds the session away.
    h.registry.applyDiscovery([]);
    const firstAway = Date.now();
    await h.manager.sweepSessionActions(firstAway);
    assert.equal(missingSince(), firstAway);
    await h.manager.sweepSessionActions(firstAway + GRACE - 1);
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action", "blocked before the deadline");

    // The session returns one millisecond before the deadline. The next live sample clears the
    // clock, and nothing about the first absence is carried into the second.
    h.registry.applyDiscovery([discovered(h.sessionId)]);
    h.reportWorking();
    await h.manager.sweepSessionActions(Date.now());
    assert.equal(missingSince(), null, "a live sample did not clear the absence clock");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");

    // Second absence, starting well past where the first one's deadline was: a fresh full window.
    h.registry.applyDiscovery([]);
    const secondAway = firstAway + 5 * GRACE;
    await h.manager.sweepSessionActions(secondAway);
    assert.equal(missingSince(), secondAway, "the second absence reused the first one's clock");
    await h.manager.sweepSessionActions(secondAway + GRACE - 1);
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action", "the second window was shorter than the grace");
    assert.equal(h.store.getAttempt(attempt.id)?.state, "waiting");

    // At the deadline itself the action blocks.
    await h.manager.sweepSessionActions(secondAway + GRACE);
    const blocked = h.store.getRun(runId)!;
    assert.equal(`${blocked.status}/${blocked.currentPhase}`, "blocked/session_action_blocked");
    assert.equal((blocked.gateState as { code?: string }).code, "session_lost");
    assert.equal(h.store.runSummary(runId)?.round, 1, "a block spent a repair round");
  } finally {
    await h.stop();
  }
});

test("brief misses between observer samples do not add up to the grace window", async () => {
  const GRACE = 10_000;
  const h = await harness("session-miss-between-sweeps", { sessionActionSessionGraceMs: GRACE });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.reportWorking();
    const attempt = waitingAttempt(h, runId)!;
    const missingSince = () => h.store.sessionActionState(h.store.getAttempt(attempt.id)!)?.sessionMissingSince ?? null;

    // A miss the observer happens to sample starts the clock.
    h.registry.applyDiscovery([]);
    const firstAway = Date.now();
    await h.manager.sweepSessionActions(firstAway);
    assert.equal(missingSince(), firstAway);

    // The session is found again and missed again with NO observer sample in between. Its
    // return is what ends the first miss.
    h.registry.applyDiscovery([discovered(h.sessionId)]);
    assert.equal(missingSince(), null, "the session's return did not end the absence clock");
    h.registry.applyDiscovery([]);

    // The next sample lands exactly where the first miss's deadline was. It starts a new clock
    // rather than blocking on time the session spent back.
    await h.manager.sweepSessionActions(firstAway + GRACE);
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action", "separate misses were added together");
    assert.equal(missingSince(), firstAway + GRACE);
    assert.equal(h.store.getAttempt(attempt.id)?.state, "waiting");
  } finally {
    await h.stop();
  }
});

test("startup re-checks an action left blocked as session_lost once its session is back", async () => {
  const h = await harness("session-lost-startup", { sessionActionSessionGraceMs: 1_000 });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.reportWorking();
    const attempt = waitingAttempt(h, runId)!;
    h.registry.applyDiscovery([]);
    const away = Date.now();
    await h.manager.sweepSessionActions(away);
    await h.manager.sweepSessionActions(away + 2_000);
    assert.equal(h.store.getRun(runId)?.currentPhase, "session_action_blocked");
    const deliveriesBefore = h.store.listDeliveriesForAttempt(attempt.id).length;

    // The daemon goes down with the block persisted, and the session is restored while nothing
    // is listening - so no session_upsert can be what re-checks it. Only startup can.
    await h.manager.stop();
    h.registry.applyDiscovery([discovered(h.sessionId)]);
    assert.notEqual(h.registry.getSession(h.sessionId)?.state, "exited");
    assert.equal(h.store.getRun(runId)?.status, "blocked", "the block was lifted before startup");
    await h.restartWorkflowManager();
    await h.settle();

    const reopened = h.store.getRun(runId)!;
    assert.equal(`${reopened.status}/${reopened.currentPhase}`, "waiting_for_action/session_action");
    assert.equal(h.store.getAttempt(attempt.id)?.state, "waiting", "startup did not reopen the same attempt");
    assert.equal(waitingAttempt(h, runId)?.id, attempt.id, "startup created a new attempt instead of reopening");
    const rechecked = h.store.listEvents(runId).filter((event) => event.kind === "session_action_rechecked");
    assert.equal(rechecked.length, 1);
    assert.equal((rechecked[0]!.payload as { source?: string }).source, "session_returned");
    assert.equal(h.store.listDeliveriesForAttempt(attempt.id).length, deliveriesBefore, "startup prepared another packet");
    assert.equal(h.injected.length, 1, "startup typed the instruction a second time");
    assert.equal(h.store.runSummary(runId)?.round, 1, "startup spent a repair round");
  } finally {
    await h.stop();
  }
});

test("the update that brings a blocked session back also records its pickup", async () => {
  const h = await harness("session-lost-return-pickup", { sessionActionSessionGraceMs: 1_000 });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    const attempt = waitingAttempt(h, runId)!;
    // Away BEFORE any pickup was recorded, long enough to block.
    h.registry.applyDiscovery([]);
    const away = Date.now();
    await h.manager.sweepSessionActions(away);
    await h.manager.sweepSessionActions(away + 2_000);
    assert.equal(h.store.getRun(runId)?.currentPhase, "session_action_blocked");
    assert.equal(h.store.sessionActionState(h.store.getAttempt(attempt.id)!)?.pickedUpAt ?? null, null);

    // One hook brings the session back AND is the first proof it is working on the packet. This
    // harness reports no transcript, so if that update is missed no later sample can prove pickup.
    h.reportWorking();
    assert.equal(h.store.getAttempt(attempt.id)?.state, "waiting", "the returning session did not re-check");
    assert.notEqual(
      h.store.sessionActionState(h.store.getAttempt(attempt.id)!)?.pickedUpAt ?? null, null,
      "pickup carried by the returning update was dropped",
    );
    h.head.sha = "head-2";
    h.reportIdle();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.getAttempt(attempt.id)?.state === "completed",
      "the re-checked action never completed",
    );
    assert.equal(h.injected.length, 1);
  } finally {
    await h.stop();
  }
});

test("a binding moved to another session without a transfer is not offered the re-check", async () => {
  const h = await harness("session-lost-moved-binding", { sessionActionSessionGraceMs: 1_000 });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.reportWorking();
    h.registry.applyDiscovery([]);
    const away = Date.now();
    await h.manager.sweepSessionActions(away);
    await h.manager.sweepSessionActions(away + 2_000);
    const run = h.store.getRun(runId)!;
    assert.equal(run.currentPhase, "session_action_blocked");
    assert.ok(h.store.recoverableLostSessionAction(run), "the block should be recoverable before the move");

    // Same conversation, different session, and no committed runtime transfer: the delivered
    // packet's anchor no longer reaches the binding's session.
    const binding = h.store.getBinding(run.bindingId)!;
    replaceFixtureAddress(h.store, binding.id, {
      noteKey: binding.noteKey, sessionId: "some-other-session", sessionAgent: binding.sessionAgent,
      sessionName: binding.sessionName, sessionCwd: binding.sessionCwd, sessionRepoRoot: binding.sessionRepoRoot,
    });
    assert.equal(h.store.recoverableLostSessionAction(h.store.getRun(runId)!), null);
    assert.ok(!h.store.runSummary(runId)?.recovery?.operations.includes("retry"), "retry was offered for a stale anchor");
    const retried = h.manager.retry(runId, { requestId: "stale-anchor" });
    assert.equal(retried.ok, false, "retry reopened an attempt the observer must block again");
    assert.equal(h.store.getRun(runId)?.status, "blocked");
  } finally {
    await h.stop();
  }
});

test("a lost-session block's stored detail stays true after the binding is orphaned", async () => {
  const h = await harness("session-lost-orphaned-detail", { sessionActionSessionGraceMs: 1_000 });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.reportWorking();
    const attempt = waitingAttempt(h, runId)!;
    h.registry.applyDiscovery([]);
    const away = Date.now();
    await h.manager.sweepSessionActions(away);
    await h.manager.sweepSessionActions(away + 2_000);
    assert.ok(h.store.runSummary(runId)?.recovery?.operations.includes("retry"));

    // The binding is orphaned after the block was written. Recovery withdraws Retry; the stored
    // detail cannot be withdrawn, so it must not promise recovery unconditionally.
    h.store.orphanBinding(h.store.getRun(runId)!.bindingId, "session_disappeared");
    await h.manager.sweepSessionActions(away + 4_000);
    assert.equal(h.store.getRun(runId)?.currentPhase, "session_disappeared");
    assert.deepEqual(h.store.runSummary(runId)?.recovery?.operations, ["cancel"]);
    const stored = [
      h.store.sessionActionState(h.store.getAttempt(attempt.id)!)?.blocked?.detail
        ?? (h.store.getAttempt(attempt.id)!.output as { blocked?: { detail?: string } }).blocked?.detail,
      h.store.getAttempt(attempt.id)!.error,
      ...h.store.listEvents(runId)
        .filter((event) => event.kind === "session_action_blocked")
        .map((event) => (event.payload as { detail?: string }).detail),
    ];
    for (const text of stored) {
      assert.ok(text, "a stored detail is missing");
      assert.match(text!, /While the workflow is still bound to this session, the action is checked again automatically/);
      assert.match(text!, /If the workflow has been detached from the session, reattach it for the same unfinished task or work unit and submit a fresh review, or cancel the run\./);
      assert.doesNotMatch(text!, /When the session is running again this action is checked again automatically/);
    }
  } finally {
    await h.stop();
  }
});

test("a blocked action's session returning in another conversation is never offered Retry", async () => {
  const h = await harness("session-lost-other-conversation", { sessionActionSessionGraceMs: 1_000 });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.reportWorking();
    const attempt = waitingAttempt(h, runId)!;
    h.registry.applyDiscovery([]);
    const away = Date.now();
    await h.manager.sweepSessionActions(away);
    await h.manager.sweepSessionActions(away + 2_000);
    assert.ok(h.store.runSummary(runId)?.recovery?.operations.includes("retry"));

    // The bound session comes back running a DIFFERENT conversation. The same update that
    // revives it pauses the binding, so no reader ever sees an active binding on a mismatched
    // conversation: Retry is withdrawn, not refused with advice to resume the session.
    h.registry.applyHook({
      agent: "claude", event: "PreToolUse", sessionId: "agent-another-conversation", cwd: "/repo",
      transcriptPath: null, env: { tmuxPane: `%${h.sessionId.length}` }, prCreated: false,
    });
    assert.notEqual(h.registry.getSession(h.sessionId)?.state, "exited");
    const run = h.store.getRun(runId)!;
    assert.equal(h.store.getBinding(run.bindingId)?.state, "paused");
    assert.equal(run.currentPhase, "conversation_changed");
    assert.equal(h.store.recoverableLostSessionAction(run), null);
    assert.deepEqual(h.store.runSummary(runId)?.recovery?.operations, ["cancel"]);
    const retried = h.manager.retry(runId, { requestId: "other-conversation" });
    assert.equal(retried.ok, false);
    assert.notEqual(retried.ok ? null : retried.reason, "session_unavailable", "Retry was offered and then refused");
    assert.equal(h.store.getAttempt(attempt.id)?.state, "error", "the attempt was reopened into another conversation");
  } finally {
    await h.stop();
  }
});

test("a restart mid-flight never sends, completes, or captures twice", async () => {
  const h = await harness("restart", { downstream: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    assert.equal(h.injected.length, 1);
    const attempt = waitingAttempt(h, runId)!;

    // Restart with the packet SENT and the turn not yet observed: recovery must not prepare
    // a second packet or type the same instruction again.
    await h.manager.stop();
    h.manager.start();
    // Recovery schedules its work as tasks, so drain the loop before asserting that it
    // scheduled nothing - otherwise the assertion would pass on timing rather than on rule.
    for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(h.injected.length, 1, "recovery re-typed a packet the session already had");
    assert.equal(h.store.listDeliveriesForAttempt(attempt.id).length, 1);
    assert.equal(waitingAttempt(h, runId)?.id, attempt.id);

    // Now the turn happens, and the continuation is captured.
    h.head.sha = "head-2";
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.listSubmissions(runId).length === 2,
      "the completed action never captured a continuation segment",
    );

    // Restart AFTER the child segment exists: no second segment, no second receipt, and the
    // attempt stays completed exactly once.
    await h.manager.stop();
    h.manager.start();
    for (let tick = 0; tick < 3; tick += 1) await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.listSubmissions(runId).length, 2);
    assert.equal(h.store.getAttempt(attempt.id)?.state, "completed");
    const child = h.store.listSubmissions(runId)[1]!;
    assert.equal(
      h.store.listReceipts(child.id).filter((receipt) => receipt.edgeId === "e-act").length,
      1,
    );
    assert.equal(h.injected.length, 1);
  } finally {
    await h.stop();
  }
});

test("an uncertain write parks the action and is never automatically resent", async () => {
  const h = await harness("uncertain");
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    const delivery = h.store.listDeliveries(runId)
      .find((item) => item.kind === "session_action")!;
    // A daemon that stopped with the row in `sending` cannot know whether the paste landed,
    // so the packet becomes uncertain - the state a human resolves.
    h.store.setDeliveryState(delivery.id, "uncertain", "daemon_restart_after_send_claim");

    await h.manager.stop();
    h.manager.start();
    for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.injected.length, 1, "an uncertain packet was retyped automatically");
    assert.equal(h.store.getDelivery(delivery.id)?.state, "uncertain");

    // The action BLOCKS rather than waiting forever behind a generic delivery diagnostic.
    // An action's contract is that its exact instruction ran once, so the runtime refuses to
    // guess in either direction about a write it cannot confirm.
    const attempt = h.store.listSubmissions(runId)
      .flatMap((submission) => h.store.listAttempts(submission.id))
      .find((item) => item.nodeId === "act")!;
    assert.equal(attempt.state, "error");
    assert.match(attempt.error ?? "", /delivery_uncertain/);
    assert.equal(h.store.getRun(runId)?.currentPhase, "session_action_blocked");
    // And no turn is credited to it either: a completed turn afterwards cannot complete an
    // action whose instruction may never have arrived.
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.listSubmissions(runId).length, 1);
    assert.equal(h.injected.length, 1);
  } finally {
    await h.stop();
  }
});

test("marking an uncertain Pull Request packet delivered after reattachment only settles its receipt", async () => {
  const h = await harness("uncertain-reattached", { pullRequest: true });
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(item => item.state === "delivered"), "no action packet");
    const delivery = h.store.listDeliveries(runId).find(item => item.kind === "session_action")!;
    h.store.setDeliveryState(delivery.id, "uncertain", "daemon_restart_after_send_claim");
    await h.manager.sweepSessionActions(SETTLED());
    const blocked = h.store.getAttempt(delivery.nodeAttemptId!)!;
    assert.equal(blocked.state, "error");
    assert.match(blocked.error ?? "", /delivery_uncertain/);
    assert.ok(h.manager.reattach(h.store.getRun(runId)!.bindingId, h.sessionId).ok);
    const waiting = h.store.getRun(runId)!;
    assert.equal(waiting.currentPhase, "reattached_resubmit_required");
    const result = await h.manager.resolveDelivery(delivery.id, { resolution: "mark_delivered", requestId: "late-resolution" });
    assert.ok(result.ok);
    assert.equal(h.store.getDelivery(delivery.id)?.state, "delivered");
    assert.deepEqual(h.store.getAttempt(blocked.id), blocked);
    assert.deepEqual(h.store.getRun(runId), waiting);
    assert.ok(!h.store.listEvents(runId).some(event => event.kind === "session_action_reopened"));
  } finally {
    await h.stop();
  }
});

test("marking an uncertain packet delivered reopens the action and lets it finish", async () => {
  const h = await harness("uncertain-resolved", { downstream: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    const delivery = h.store.listDeliveries(runId)
      .find((item) => item.kind === "session_action")!;
    h.store.setDeliveryState(delivery.id, "uncertain", "daemon_restart_after_send_claim");
    await h.manager.sweepSessionActions(SETTLED());
    const attemptId = h.store.listSubmissions(runId)
      .flatMap((submission) => h.store.listAttempts(submission.id))
      .find((item) => item.nodeId === "act")!.id;
    assert.equal(h.store.getAttempt(attemptId)?.state, "error");

    // The operator answers the one question the runtime would not guess at. Without this the
    // block would be terminal, and "it landed" would be an answer nothing could act on.
    const resolved = await h.manager.resolveDelivery(delivery.id, {
      resolution: "mark_delivered",
      requestId: "resolve-1",
    });
    assert.equal(resolved.ok, true, `resolve was refused: ${JSON.stringify(resolved)}`);
    assert.equal(h.store.getAttempt(attemptId)?.state, "waiting");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    // Anchored at the resolution, with no transcript offset claimed - none was ever measured.
    const state = h.store.sessionActionState(h.store.getAttempt(attemptId)!)!;
    assert.equal(state.anchor?.transcriptBytes, null);
    assert.equal(state.blocked, null);

    // And the action now completes on the ordinary turn boundary.
    h.head.sha = "head-2";
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.listSubmissions(runId).length === 2,
      "the reopened action never captured its continuation segment",
    );
    assert.equal(h.store.getAttempt(attemptId)?.state, "completed");
    assert.equal(h.injected.length, 1, "reopening retyped the packet");
  } finally {
    await h.stop();
  }
});

test("receipt cleanup failure preserves refusal, prevents binding and retries after restart", async () => {
  const { openDb } = await import("../src/server/db.ts");
  const { workflowDeliveryLedger } = await import("../src/server/delivery-ledgers.ts");
  const { forgetDeliveryBindingState } = await import("../src/server/delivery-binding.ts");
  const db = openDb();
  const h = await harness("refused-receipt-cleanup", { refuseInject: true });
  db.exec(`CREATE TEMP TRIGGER hold_workflow_receipt BEFORE DELETE ON workflow_delivery_turns
    WHEN OLD.discarded_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'cleanup temporarily unavailable'); END`);
  try {
    const id = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(id).some(row => row.state === "refused"), "no persisted refusal");
    const delivery = h.store.listDeliveries(id)[0]!;
    const read = () => db.prepare("SELECT discarded_at FROM workflow_delivery_turns WHERE delivery_id = ?").get(delivery.id);
    forgetDeliveryBindingState();
    assert.ok(read()?.discarded_at);
    assert.ok(!workflowDeliveryLedger.rows(delivery.noteKey).some(row => row.deliveryId === delivery.id));
    assert.ok(read()?.discarded_at, "cleanup intent survives the failed deletion");
    db.exec("DROP TRIGGER hold_workflow_receipt");
    workflowDeliveryLedger.rows(delivery.noteKey);
    assert.equal(read(), undefined);
    assert.equal(h.store.getDelivery(delivery.id)?.state, "refused");
  } finally { db.exec("DROP TRIGGER IF EXISTS hold_workflow_receipt"); await h.stop(); }
});

test("a refused packet blocks the action, and no restart quietly prepares another", async () => {
  // A GENUINE refusal: the write is attempted and the pane positively rejects it, so nothing
  // landed. That is the state the observer used to sit behind forever.
  const h = await harness("refused", { refuseInject: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((item) => item.state === "refused"),
      "the rejecting pane did not refuse the packet",
    );
    const delivery = h.store.listDeliveries(runId)
      .find((item) => item.kind === "session_action")!;
    assert.equal(delivery.state, "refused");
    assert.deepEqual(h.injected, [], "a refused packet must never reach the pane");

    await h.manager.sweepSessionActions(SETTLED());
    const attempt = h.store.listSubmissions(runId)
      .flatMap((submission) => h.store.listAttempts(submission.id))
      .find((item) => item.nodeId === "act")!;
    // Blocked with the action's OWN code, not left waiting behind a generic delivery state.
    assert.equal(attempt.state, "error");
    assert.match(attempt.error ?? "", /delivery_refused/);
    assert.equal(h.store.getRun(runId)?.status, "blocked");
    assert.equal(h.store.getRun(runId)?.currentPhase, "session_action_blocked");

    // A restart must not prepare a replacement: that would retry, on every daemon start, a
    // write the operator never re-authorized.
    await h.manager.stop();
    h.manager.start();
    for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(h.store.listDeliveriesForAttempt(attempt.id).length, 1);
    assert.deepEqual(h.injected, []);
  } finally {
    await h.stop();
  }
});

/** Hold the first write open, as a driver being torn down holds a send it never accepts; `release`
 * answers it with `answer`, and every later write lands normally. */
function shutdownMidSend(answer: { ok: false; error: string; pasted: boolean; submitVerified: false; paneBlocked?: boolean } | null) {
  let release: () => void = () => {};
  let held = false;
  return {
    get held() { return held; },
    release: () => release(),
    interceptInject: async () => {
      if (held) return null;
      held = true;
      await new Promise<void>((resolve) => { release = resolve; });
      return answer;
    },
  };
}

const DRIVER_STOPPED = { ok: false as const, error: "no live driver for session shutdown", pasted: false, submitVerified: false as const };

for (const outcome of ["delivered", "refused", "uncertain", "restart", "disconnect"] as const) {
  test(`reattachment survives a delayed Pull Request send outcome: ${outcome}`, async () => {
    const send = shutdownMidSend(outcome === "delivered" ? null : { ...DRIVER_STOPPED, pasted: outcome === "uncertain" });
    const h = await harness(`late-pr-${outcome}`, { pullRequest: true, interceptInject: send.interceptInject });
    try {
      const runId = await runToAction(h);
      await waitFor(() => send.held, "the action never reached the driver");
      const attempt = waitingAttempt(h, runId)!;
      const packet = h.store.listDeliveriesForAttempt(attempt.id)[0]!;
      assert.equal(packet.state, "sending");
      assert.ok(h.manager.reattach(h.store.getRun(runId)!.bindingId, h.sessionId).ok);
      assert.equal(h.store.getAttempt(attempt.id)?.state, "cancelled");
      const waiting = h.store.getRun(runId)!;
      assert.equal(waiting.currentPhase, "reattached_resubmit_required");
      if (outcome === "restart") h.store.recoverSendingDeliveries();
      if (outcome === "disconnect") h.store.markSendingUncertainForSession(h.sessionId, "session_disappeared");
      send.release();
      const receipt = outcome === "restart" || outcome === "disconnect" ? "uncertain" : outcome;
      await waitFor(() => h.store.getDelivery(packet.id)?.state === receipt,
        "the original delivery must keep its receipt");
      assert.deepEqual(h.store.getRun(runId), waiting);
      if (receipt === "uncertain") {
        assert.equal(h.store.resolveUncertainDelivery(packet.id, "mark_delivered", "inspected")?.delivery.state, "delivered");
        assert.deepEqual(h.store.getRun(runId), waiting);
      }
      await h.manager.sweepSessionActions(SETTLED());
      assert.equal(h.store.runSummary(runId)?.recovery?.primary, "resubmit");
      assert.equal(h.store.listDeliveries(runId).length, 1);
    } finally {
      send.release();
      await h.stop();
    }
  });
}

test("a daemon stopping mid-send leaves the action's packet for the restart, which sends it exactly once", async () => {
  const send = shutdownMidSend(DRIVER_STOPPED);
  const h = await harness("shutdown-mid-send", { interceptInject: send.interceptInject });
  try {
    const runId = await runToAction(h);
    await waitFor(() => send.held && h.store.listDeliveries(runId).some((item) => item.state === "sending"),
      "the packet never reached the write");
    // Shutdown begins while the write is in flight, and only then does the driver refuse it.
    const restarted = h.restartDaemon();
    send.release();
    await restarted;
    await waitFor(() => h.store.listDeliveries(runId).some((item) => item.state === "delivered"),
      "the restart did not send the interrupted packet");
    await h.manager.sweepSessionActions(SETTLED());

    const deliveries = h.store.listDeliveries(runId).filter((item) => item.kind === "session_action");
    assert.equal(deliveries.length, 1, "one packet, re-offered rather than replaced");
    assert.equal(h.injected.length, 1, "the instruction reached the session exactly once");
    assert.equal(h.injected[0], deliveries[0]!.payload);
    const events = h.store.listEvents(runId).map((event) => event.kind);
    assert.ok(events.includes("delivery_interrupted"), events.join(","));
    assert.ok(!events.includes("delivery_refused"), "an interruption is not a refusal");
    assert.ok(!events.includes("session_action_blocked"), events.join(","));
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    assert.equal(waitingAttempt(h, runId)?.id, deliveries[0]!.nodeAttemptId);
  } finally {
    await h.stop();
  }
});

test("no packet starts a write once the workflow runtime is stopping", async () => {
  const options: HarnessOptions = { refuseInject: true };
  const h = await harness("stopping-gate", options);
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((item) => item.state === "refused"), "no refusal");
    const delivery = h.store.listDeliveries(runId)[0]!;
    const binding = h.store.getBinding(h.store.getRun(runId)!.bindingId)!;
    // The session would take the write now; only the stop may hold it back.
    options.refuseInject = false;
    const stopping = h.manager.stop();
    const retried = await h.manager.retryDelivery(delivery.id, {
      requestId: "retry-while-stopping", expectedSessionId: binding.sessionId!, expectedNoteKey: binding.noteKey,
    });
    await stopping;
    // Refused before anything is recorded, so the same request is still answerable after a restart.
    assert.equal(retried.ok, false);
    assert.equal(!retried.ok && retried.reason, "session_unavailable");
    assert.ok(!h.store.listEvents(runId).some((event) => event.kind === "delivery_retry_completed"));
    assert.equal(h.store.getDelivery(delivery.id)?.state, "refused", "the write was never claimed");
    assert.deepEqual(h.injected, []);
  } finally {
    await h.stop();
  }
});

test("a stop that begins before the first write holds that write for the restart", async () => {
  let release: () => void = () => {};
  let held = false;
  const h = await harness("shutdown-before-write", {
    holdBeforeWrite: async () => {
      if (held) return;
      held = true;
      await new Promise<void>((resolve) => { release = resolve; });
    },
  });
  try {
    const runId = await runToAction(h);
    await waitFor(() => held, "the packet never reached its first write");
    const restarted = h.restartDaemon();
    release();
    await restarted;
    await waitFor(() => h.store.listDeliveries(runId).some((item) => item.state === "delivered"), "never redelivered");
    const interrupted = h.store.listEvents(runId).find((event) => event.kind === "delivery_interrupted");
    assert.equal((interrupted?.payload as { reason?: string } | undefined)?.reason, "workflow_runtime_stopping");
    assert.equal(h.injected.length, 1, "nothing was written while stopping, and the restart wrote it once");
  } finally {
    await h.stop();
  }
});

test("a pane that refuses the write while the daemon stops keeps the refusal", async () => {
  const send = shutdownMidSend({ ok: false, error: "pane_blocked", pasted: false, paneBlocked: true, submitVerified: false });
  const h = await harness("shutdown-pane-refusal", { interceptInject: send.interceptInject });
  try {
    const runId = await runToAction(h);
    await waitFor(() => send.held, "the packet never reached the write");
    const restarted = h.restartDaemon();
    send.release();
    await restarted;
    await h.manager.sweepSessionActions(SETTLED());
    const delivery = h.store.listDeliveries(runId).find((item) => item.kind === "session_action")!;
    assert.equal(delivery.state, "refused", "a pane refusal is not the shutdown's doing");
    assert.ok(!h.store.listEvents(runId).some((event) => event.kind === "delivery_interrupted"));
    assert.deepEqual(h.injected, []);
    // Still one click from being sent, on the operator's word.
    assert.equal(h.store.runSummary(runId)?.recovery?.redeliversSessionAction, true);
  } finally {
    await h.stop();
  }
});

test("an uncertain write at shutdown stays uncertain: never resent, never offered as a retry", async () => {
  const send = shutdownMidSend({ ok: false, error: "the driver closed mid-turn", pasted: true, submitVerified: false });
  const h = await harness("shutdown-uncertain", { interceptInject: send.interceptInject });
  try {
    const runId = await runToAction(h);
    await waitFor(() => send.held, "the packet never reached the write");
    const restarted = h.restartDaemon();
    send.release();
    await restarted;
    await h.manager.sweepSessionActions(SETTLED());
    const delivery = h.store.listDeliveries(runId).find((item) => item.kind === "session_action")!;
    assert.equal(delivery.state, "uncertain");
    assert.deepEqual(h.injected, [], "a write that may have landed is never typed again");
    const run = h.store.getRun(runId)!;
    assert.equal(run.status, "blocked");
    assert.ok(!h.store.runSummary(runId)?.recovery?.operations.includes("retry"));
    const retried = h.manager.retry(runId, { requestId: "retry-uncertain" });
    assert.equal(retried.ok, false);
    assert.equal(h.store.listDeliveries(runId).filter((item) => item.kind === "session_action").length, 1);
  } finally {
    await h.stop();
  }
});

async function verifySessionActionRetryAnswer(t: TestContext, h: Harness, runId: string,
  phase: "delivery_refused" | "session_action_blocked") {
  const { WORKFLOW_DECISION_RECORDING_FLAG, WORKFLOW_SESSION_RECOVERY_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const { applyFeatureFlagIntent, featureEnabled } = await import("../src/server/feature-flags/index.ts");
  const { recoveryChoicesFor, sessionActionRedeliveryOffered } = await import("../src/shared/workflow-recovery-moves.ts");
  const { requestInputReview } = await import("../src/shared/request-input.ts");
  const { formatResponse, decisionLead } = await import("../src/shared/review-item.ts");
  const { loadReview } = await import("../src/server/db.ts");
  const enabled = featureEnabled(WORKFLOW_DECISION_RECORDING_FLAG);
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_DECISION_RECORDING_FLAG, enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_DECISION_RECORDING_FLAG, enabled }));
  assert.ok(featureEnabled(WORKFLOW_SESSION_RECOVERY_FLAG_ID));
  const found = h.manager.run(runId);
  assert.equal(found.kind, "found");
  assert.equal(found.detail.run.currentPhase, phase);
  assert.equal(sessionActionRedeliveryOffered(found.detail), phase === "delivery_refused");
  const offer = recoveryChoicesFor(found.detail);
  assert.ok(offer?.ask);
  const retry = offer.choices[0]!;
  assert.equal(retry.mode, "session");
  assert.equal(retry.kind, "retry");
  assert.equal(retry.label, phase === "delivery_refused" ? "Send the action again" : "Check the action again");
  const reviews = new ReviewManager(h.registry);
  const app = buildApp({ registry: h.registry, reviews, tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager, authorizeWorkflowDecision: async () => true });
  const form = requestInputReview(offer.ask);
  const review = reviews.create(h.sessionId, "input", form.title, form.body, form.decisions!,
    { workflowDecisionEligible: true, snoozable: true });
  const decision = form.decisions![0]!;
  const option = decision.options.find(item => item.label === retry.label)!;
  const selections = [{ decisionId: decision.id, selected: [option.id], other: null }];
  const response = formatResponse(form.decisions!, selections, decisionLead("input"));
  const resolved = await app.request(`/api/reviews/${review.id}/resolve`, {
    method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ action: "answer", by: "human", selections, response,
      workflowDecisionRequestId: "f2345678-1234-4234-8234-123456789abc" }),
  });
  assert.equal(resolved.status, 200);
  const saved = loadReview(review.id)!;
  assert.equal(saved.response, response);
  assert.equal(saved.workflowDecisionVerified, true);
  assert.equal(saved.workflowDecisionEligible, true);
  assert.equal(h.store.getRun(runId)?.currentPhase, phase);
  return retry.request.parameters.requestId;
}

test("an exact verified Send the action again answer stays decision-eligible on a refused session action", async t => {
  const h = await harness("refused-retry-answer", { refuseInject: true });
  t.after(() => h.stop());
  // Before the action sweep, only the redelivery offer distinguishes this
  // exact retry from an operational answer. The phase guard cannot help.
  t.mock.method(h.manager, "sweepSessionActions", async () => {});
  const runId = await runToAction(h);
  await waitFor(() => h.store.listDeliveries(runId).some(item => item.state === "refused"), "no refusal");
  await verifySessionActionRetryAnswer(t, h, runId, "delivery_refused");
  assert.deepEqual(h.injected, []);
});

test("an exact verified Check the action again answer stays decision-eligible at session_action_blocked without redelivery", async t => {
  const h = await harness("lost-retry-answer", { sessionActionSessionGraceMs: 1_000 });
  t.after(() => h.stop());
  const runId = await runToAction(h);
  await waitFor(() => h.store.listDeliveries(runId).some(item => item.state === "delivered"), "no action packet");
  h.reportWorking();
  h.registry.applyDiscovery([]);
  const away = Date.now();
  await h.manager.sweepSessionActions(away);
  await h.manager.sweepSessionActions(away + 2_000);
  // Restore the session before the discovery listener can automatically recheck it.
  await h.manager.stop();
  h.registry.applyDiscovery([discovered(h.sessionId)]);
  const requestId = await verifySessionActionRetryAnswer(t, h, runId, "session_action_blocked");
  assert.ok(h.manager.retry(runId, { requestId }).ok);
  assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
  assert.equal(h.injected.length, 1);
});

test("Retry re-arms an action blocked on a refused packet and sends it once, without a round", async () => {
  const options: HarnessOptions = { refuseInject: true };
  const h = await harness("refused-retry", options);
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((item) => item.state === "refused"), "no refusal");
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.getRun(runId)?.currentPhase, "session_action_blocked");
    const recovery = h.store.runSummary(runId)?.recovery;
    assert.ok(recovery?.operations.includes("retry"), JSON.stringify(recovery));
    assert.equal(recovery?.primary, "retry");

    options.refuseInject = false;
    const retried = h.manager.retry(runId, { requestId: "redeliver-refused" });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    await waitFor(() => h.store.listDeliveries(runId).some((item) => item.state === "delivered"), "never redelivered");
    assert.equal(h.injected.length, 1);
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    assert.equal(h.store.latestSubmission(runId)?.round, 1, "re-sending a refused packet spends no round");
    assert.equal(h.store.listDeliveries(runId).filter((item) => item.kind === "session_action").length, 1);

    const replay = h.manager.retry(runId, { requestId: "redeliver-refused" });
    assert.equal(replay.ok && replay.idempotent, true);
    const again = h.manager.retry(runId, { requestId: "redeliver-refused-twice" });
    assert.equal(again.ok, false, "a delivered packet is never sent a second time");
    await h.settle();
    assert.equal(h.injected.length, 1);
  } finally {
    await h.stop();
  }
});

test("retrying a refused action packet from Deliveries re-arms its blocked action instead of parking the run", async () => {
  const options: HarnessOptions = { refuseInject: true };
  const h = await harness("refused-delivery-retry", options);
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((item) => item.state === "refused"), "no refusal");
    await h.manager.sweepSessionActions(SETTLED());
    const delivery = h.store.listDeliveries(runId)[0]!;
    const binding = h.store.getBinding(h.store.getRun(runId)!.bindingId)!;
    options.refuseInject = false;
    const retried = await h.manager.retryDelivery(delivery.id, {
      requestId: "deliveries-tab-retry", expectedSessionId: binding.sessionId!, expectedNoteKey: binding.noteKey,
    });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.ok && retried.value.state, "delivered");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    assert.notEqual(h.store.getRun(runId)?.currentPhase, "delivery_blocked");
    assert.equal(h.injected.length, 1);
  } finally {
    await h.stop();
  }
});

/** An action blocked on its refused packet, with the session now willing to take a write. */
async function blockedOnRefusal(name: string, extra: HarnessOptions = {}, beforeBlock?: (h: Harness, deliveryId: string) => Promise<void>) {
  const options: HarnessOptions = { refuseInject: true, ...extra };
  const h = await harness(name, options);
  const runId = await runToAction(h);
  await waitFor(() => h.store.listDeliveries(runId).some((item) => item.state === "refused"), "no refusal");
  await beforeBlock?.(h, h.store.listDeliveries(runId)[0]!.id);
  await h.manager.sweepSessionActions(SETTLED());
  assert.equal(h.store.getRun(runId)?.currentPhase, "session_action_blocked");
  options.refuseInject = false;
  const delivery = h.store.listDeliveries(runId)[0]!;
  const binding = h.store.getBinding(h.store.getRun(runId)!.bindingId)!;
  return { h, runId, delivery, binding, attemptId: delivery.nodeAttemptId! };
}

/** Every way back refuses: nothing offered, Retry and the re-arm answer no, and nothing is typed. */
async function assertNotRedeliverable(h: Harness, runId: string, deliveryId: string, label: string) {
  assert.equal(h.store.recoverableRefusedSessionAction(h.store.getRun(runId)!), null, label);
  assert.notEqual(h.store.runSummary(runId)?.recovery?.redeliversSessionAction, true, label);
  assert.equal(h.manager.retry(runId, { requestId: "retry-" + label }).ok, false, label);
  assert.equal(h.store.rearmRefusedSessionAction({ runId, deliveryId, requestId: null, now: Date.now() }), null, label);
  await h.settle();
  assert.equal(h.store.getDelivery(deliveryId)?.state, "refused", label);
  assert.deepEqual(h.injected, [], label);
  assert.ok(!h.store.listEvents(runId).some((event) => event.kind === "session_action_redelivery_armed"), label);
}

test("a refused packet whose skill invocation went stale is never offered for redelivery", async () => {
  let command = "/mission-pull-request";
  const { h, runId, delivery, binding } = await blockedOnRefusal("refused-stale-skill", {
    actions: [{ id: "act", prompt: "# Create a pull request\n", skillId: "pull-request" }],
    requireSkill: () => ({ ok: true, command }),
  }, async (h, deliveryId) => {
    // The skill was re-linked before a retry: these exact bytes can never send again.
    command = "/renamed-pull-request";
    await (h.manager as unknown as { deliverPrepared(id: string, retry: boolean): Promise<void> })
      .deliverPrepared(deliveryId, true);
  });
  try {
    assert.equal(h.store.getDelivery(delivery.id)?.error, "required_skill_invocation_stale");
    await assertNotRedeliverable(h, runId, delivery.id, "stale-skill");
    const fromDeliveries = await h.manager.retryDelivery(delivery.id, {
      requestId: "deliveries-retry-stale", expectedSessionId: binding.sessionId!, expectedNoteKey: binding.noteKey,
    });
    assert.equal(fromDeliveries.ok, false);
    assert.equal(!fromDeliveries.ok && fromDeliveries.reason, "invalid_delivery_state");
    assert.match(!fromDeliveries.ok ? fromDeliveries.message : "", /Resubmit/);
    assert.equal(h.store.getDelivery(delivery.id)?.state, "refused");
    assert.deepEqual(h.injected, []);
  } finally {
    await h.stop();
  }
});

test("a Preview binding is never offered Send the action again", async () => {
  const h = await harness("refused-preview", { deliveryMode: "preview" });
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).length === 1, "no packet was prepared");
    const delivery = h.store.listDeliveries(runId)[0]!;
    // What a reattach does to a prepared packet: it waits, refused, for its target to be confirmed.
    assert.ok(h.store.requireDeliveryRetryConfirmation(delivery.id));
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.getRun(runId)?.currentPhase, "session_action_blocked");
    await assertNotRedeliverable(h, runId, delivery.id, "preview");
  } finally {
    await h.stop();
  }
});

test("a refused packet addressed to another session or conversation is not re-armed", async () => {
  const { h, runId, delivery, binding } = await blockedOnRefusal("refused-moved-binding");
  try {
    // The binding now names another session, and the packet's target was never confirmed for it.
    replaceFixtureAddress(h.store, binding.id, {
      noteKey: "moved-conversation", sessionId: "moved-session", sessionAgent: binding.sessionAgent,
      sessionName: binding.sessionName, sessionCwd: binding.sessionCwd, sessionRepoRoot: binding.sessionRepoRoot,
    });
    assert.equal(h.store.getRun(runId)?.status, "blocked");
    await assertNotRedeliverable(h, runId, delivery.id, "moved-binding");
  } finally {
    await h.stop();
  }
});

test("a refused packet whose binding is no longer active is not re-armed", async () => {
  const { h, runId, delivery, binding } = await blockedOnRefusal("refused-paused-binding");
  try {
    const block = h.store.getRun(runId)!.gateState;
    assert.ok(h.store.pauseBinding(binding.id, "conversation_changed"));
    // Keep the action's own block in place, so only the inactive binding can refuse.
    h.store.setRunState(runId, "blocked", "session_action_blocked", block, Date.now());
    assert.equal(h.store.getAttempt(delivery.nodeAttemptId!)?.state, "error");
    await assertNotRedeliverable(h, runId, delivery.id, "paused-binding");
    const fromDeliveries = await h.manager.retryDelivery(delivery.id, {
      requestId: "deliveries-retry-paused", expectedSessionId: binding.sessionId!, expectedNoteKey: binding.noteKey,
    });
    assert.equal(fromDeliveries.ok, false);
    assert.deepEqual(h.injected, []);
  } finally {
    await h.stop();
  }
});

test("a refused packet is not re-armed while another packet for its attempt is live", async () => {
  const { h, runId, delivery, attemptId } = await blockedOnRefusal("refused-sibling-live");
  try {
    // A second packet for the same attempt already exists, so re-arming would deliver twice.
    h.store.prepareDelivery({
      id: "refused-sibling-live-second", runId, submissionId: delivery.submissionId, kind: "session_action",
      nodeAttemptId: attemptId, sessionId: delivery.sessionId, noteKey: delivery.noteKey,
      payload: delivery.payload + "\n", payloadSha256: "refused-sibling-live-second-sha",
    });
    await assertNotRedeliverable(h, runId, delivery.id, "sibling-live");
  } finally {
    await h.stop();
  }
});

test("Retry naming another attempt, or losing the re-arm race, leaves a refused packet unsent", async () => {
  const { h, runId, delivery } = await blockedOnRefusal("refused-retry-mismatch");
  try {
    const elsewhere = h.manager.retry(runId, { requestId: "retry-other-attempt", nodeAttemptId: "another-attempt" });
    assert.equal(elsewhere.ok, false);
    assert.equal(h.store.getDelivery(delivery.id)?.state, "refused");

    // Offered, then gone by the time the re-arm transaction runs.
    const rearm = h.store.rearmRefusedSessionAction;
    h.store.rearmRefusedSessionAction = () => null;
    try {
      const raced = h.manager.retry(runId, { requestId: "retry-raced" });
      assert.equal(raced.ok, false);
      assert.equal(!raced.ok && raced.reason, "not_infrastructure_failure");
      assert.match(!raced.ok ? raced.message : "", /no longer waiting to be sent again/);
    } finally {
      h.store.rearmRefusedSessionAction = rearm;
    }
    await h.settle();
    assert.equal(h.store.getDelivery(delivery.id)?.state, "refused");
    assert.deepEqual(h.injected, []);
  } finally {
    await h.stop();
  }
});

test("a run an older build parked at delivery_blocked after retrying a refused action is offered Retry", async () => {
  const options: HarnessOptions = { refuseInject: true };
  const h = await harness("legacy-delivery-blocked", options);
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((item) => item.state === "refused"), "no refusal");
    await h.manager.sweepSessionActions(SETTLED());
    // What the previous build's Deliveries retry did: send the packet alone, which the blocked
    // attempt refuses as `session_action_not_waiting` and which parks the run at `delivery_blocked`.
    const delivery = h.store.listDeliveries(runId)[0]!;
    await (h.manager as unknown as { deliverPrepared(id: string, retry: boolean): Promise<void> })
      .deliverPrepared(delivery.id, true);
    assert.equal(h.store.getDelivery(delivery.id)?.error, "session_action_not_waiting");
    assert.equal(h.store.getRun(runId)?.currentPhase, "delivery_blocked");
    const recovery = h.store.runSummary(runId)?.recovery;
    assert.equal(recovery?.primary, "retry", JSON.stringify(recovery));
    assert.equal(recovery?.redeliversSessionAction, true);

    options.refuseInject = false;
    assert.equal(h.manager.retry(runId, { requestId: "retry-legacy-block" }).ok, true);
    await waitFor(() => h.store.getDelivery(delivery.id)?.state === "delivered", "never redelivered");
    assert.equal(h.injected.length, 1);
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
  } finally {
    await h.stop();
  }
});

async function staleReviewRoutes(t: TestContext, h: Harness, runId: string) {
  const app = buildApp({ registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager });
  const { ensureToken } = await import("../src/server/auth.ts");
  const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
  const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
  const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
  t.after(maintainScoutSessionCredentials(h.registry));
  h.registry.renameSession(h.sessionId, "Stale approval");
  const credential = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(h.sessionId)}`), "utf8").trim();
  const headers = { host: "localhost", "content-type": "application/json" };
  const mcp = (path: string, body: unknown) => app.request(`/mcp/workflows/${path}`, {
    method: "POST", headers: { ...headers, "x-harness-token": ensureToken(), "x-mission-scout-credential": credential },
    body: JSON.stringify(body),
  });
  return {
    read: async () => {
      const response = await mcp("read", { runId });
      assert.equal(response.status, 200);
      return await response.json() as {
        summary: import("../src/shared/workflow.ts").WorkflowRunSummary;
        recoveryChoices: import("../src/shared/workflow-recovery-moves.ts").RecoveryChoices;
        attentionMoves: import("../src/shared/workflow-recovery-moves.ts").WorkflowAttentionMove[];
      };
    },
    retry: () => mcp("act", { request: { action: "retry", runId, parameters: { requestId: `recovery-${runId}:old-retry` } } }),
    dashboardRetry: () => app.request(`/api/workflow-runs/${runId}/retry`, {
      method: "POST", headers, body: JSON.stringify({ requestId: "stale-dashboard" }),
    }),
  };
}

for (const changed of ["head", "tree"] as const) {
  test(`a changed ${changed} blocks PR delivery, refuses dashboard and MCP Retry, and offers Resubmit until rounds run out`, async t => {
    const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
    const { WORKFLOW_INBOX_CARDS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
    overrideFeatureFlag(t, WORKFLOW_INBOX_CARDS_FLAG_ID, true);
    const h = await harness(`publication-moved-${changed}`, {
      pullRequest: true, maxRepairRounds: 1,
      readPublishedCheckout: async () => ({
        headOid: h.full(changed === "head" ? "unexpected" : "head-1"),
        treeOid: h.full(changed === "tree" ? "unexpected" : "reviewed-tree"),
        publicationTreeOid: h.full("reviewed-tree"), unpublishedPaths: [],
      }),
    });
    t.after(() => h.stop());
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "refused"), "stale action was not refused");
    assert.match(JSON.stringify(h.store.listEvents(runId).find(e => e.kind === "delivery_refused")), /checkout changed after review/);
    const delivery = h.store.listDeliveries(runId)[0]!;
    const reason = "The checkout changed after review. Resubmit for a fresh review.";
    assert.equal(h.store.runSummary(runId)?.recovery?.primary, "resubmit", "even before the action sweep");
    await h.manager.sweepSessionActions(SETTLED());
    const recovery = h.store.runSummary(runId)!.recovery!;
    assert.deepEqual(recovery.operations, ["cancel", "resubmit"]);
    assert.equal(recovery.primary, "resubmit");
    assert.equal(recovery.triage, "resubmit");
    assert.equal(recovery.redeliversSessionAction, undefined);
    const routes = await staleReviewRoutes(t, h, runId);
    const { recoveryChoices, attentionMoves, summary } = await routes.read();
    const choice = recoveryChoices.choices[0]!;
    assert.equal(choice.kind, "resubmit");
    assert.equal(choice.explanation, reason);
    assert.equal(attentionMoves[0]?.request?.action, "resubmit");
    assert.equal(summary.attention?.cause, reason);

    for (const response of [await routes.dashboardRetry(), await routes.retry()]) {
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error, reason);
    }
    const direct = await h.manager.retryDelivery(delivery.id, {
      requestId: "stale-packet", expectedSessionId: delivery.sessionId, expectedNoteKey: delivery.noteKey,
    });
    assert.equal(direct.ok, false);
    assert.equal(direct.message, reason);
    assert.equal(h.store.rearmRefusedSessionAction({ runId, deliveryId: delivery.id, requestId: null, now: Date.now() }), null);
    assert.deepEqual(h.store.getDelivery(delivery.id), delivery);
    const events = h.store.listEvents(runId);
    assert.equal(events.filter(e => e.kind === "delivery_retry_refused").length, 3);
    assert.ok(!events.some(e => e.kind === "session_action_redelivery_armed"));
    assert.equal(events.filter(e => e.kind === "delivery_refused").length, 1);
    assert.deepEqual(h.injected, []);

    // The next review is legal. A second mismatch on that last round has no Retry or Resubmit.
    assert.equal(choice.mode, "session");
    const fresh = await h.manager.resubmit(runId, choice.request.parameters);
    assert.equal(fresh.ok, true);
    await waitFor(() => h.store.listDeliveries(runId).filter(d => d.state === "refused").length === 2, "no second block");
    await h.manager.sweepSessionActions(SETTLED());
    const spent = h.store.runSummary(runId)!.recovery!;
    assert.deepEqual(spent.operations, ["cancel"]);
    assert.equal(spent.primary, null);
    assert.equal(spent.triage, null);
    assert.match(spent.resubmit!.refusal!, /used every repair round/);
    const { recoveryChoices: explanation } = await routes.read();
    assert.deepEqual(explanation.choices, []);
    assert.equal(explanation.ask, null);
    assert.match(explanation.instructions, /Resubmit is unavailable.*used every repair round/);
    const retry = h.manager.retry(runId, { requestId: "spent" });
    assert.equal(retry.ok, false);
    assert.match(retry.message, /used every repair round/);
    assert.deepEqual(h.injected, []);
  });
}

for (const probe of ["checkout", "legacy commit", "legacy tree"]) test(`a temporary ${probe} read failure can retry the same PR action without a round`, async t => {
  let readable = false;
  const h = await harness(`publication-read-error-${probe}`, {
    pullRequest: true,
    omitContentTree: probe === "legacy tree",
    resolveCommit: async (_root, sha) => {
      if (!readable && probe === "legacy commit") throw new Error("temporary commit lookup failure");
      return h.full(sha);
    },
    resolveCommitTree: async () => {
      if (!readable && probe === "legacy tree") throw new Error("temporary tree lookup failure");
      return h.full("reviewed-tree");
    },
    readPublishedCheckout: async () => {
      if (!readable && probe === "checkout") throw new Error("temporary read error");
      return { headOid: h.full("head-1"), treeOid: h.full("reviewed-tree"),
        publicationTreeOid: h.full("reviewed-tree"), unpublishedPaths: [] };
    },
  });
  t.after(() => h.stop());
  const runId = await runToAction(h);
  await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "refused"), "no refusal");
  await h.manager.sweepSessionActions(SETTLED());
  assert.deepEqual(h.injected, []);
  assert.match(h.store.listDeliveries(runId)[0]!.error!, /could not be read/);
  assert.equal(h.store.runSummary(runId)?.recovery?.primary, "retry");
  assert.equal(h.store.runSummary(runId)?.recovery?.triage, "retry");
  readable = true;
  assert.equal(h.manager.retry(runId, { requestId: "retry-read" }).ok, true);
  await waitFor(() => h.store.listDeliveries(runId)[0]?.state === "delivered", "not delivered");
  assert.equal(h.store.currentRound(runId), 1);
  assert.equal(h.injected.length, 1);
});

test("an invalid legacy commit still requires review even when the checkout is readable", async t => {
  const h = await harness("invalid-legacy-commit", { pullRequest: true, resolveCommit: resolveCapturedCommit });
  t.after(() => h.stop());
  h.head.sha = "not-a-commit";
  const runId = await runToAction(h);
  await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "refused"), "no refusal");
  assert.match(h.store.listDeliveries(runId)[0]!.error!, /could not be verified/);
  assert.equal(h.store.runSummary(runId)?.recovery?.primary, "resubmit");
  assert.deepEqual(h.injected, []);
});

test("a changed head still requires review when the legacy tree lookup fails", async t => {
  const h = await harness("changed-head-tree-error", {
    pullRequest: true, omitContentTree: true,
    resolveCommitTree: async () => { throw new Error("temporary tree lookup failure"); },
    readPublishedCheckout: async () => ({
      headOid: h.full("unexpected"), treeOid: h.contentTree.oid,
      publicationTreeOid: h.contentTree.oid, unpublishedPaths: [],
    }),
  });
  t.after(() => h.stop());
  const runId = await runToAction(h);
  await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "refused"), "no refusal");
  assert.match(h.store.listDeliveries(runId)[0]!.error!, /checkout changed after review/);
  assert.equal(h.store.runSummary(runId)?.recovery?.primary, "resubmit");
  assert.deepEqual(h.injected, []);
});

test("a run whose session closed names reattach as its way out, and reattaching resumes it", async () => {
  const options: HarnessOptions = { refuseInject: true, pullRequest: true };
  const h = await harness("closed-session", options);
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((item) => item.state === "refused"), "no refusal");
    await h.manager.sweepSessionActions(SETTLED());
    // The operator closes the session. Its `session_remove` lands after an 8 s linger, so the
    // orphan it writes is applied directly; `workflow-blocked-resubmit.spec.ts` drives the route.
    h.registry.applyDiscovery([]);
    h.store.orphanBinding(h.store.getRun(runId)!.bindingId, "session_disappeared");
    assert.equal(h.store.getRun(runId)?.currentPhase, "session_disappeared");
    const gone = h.store.runSummary(runId)?.recovery;
    assert.deepEqual(gone?.operations, ["cancel"], "nothing argument-free revives a run with no session");
    assert.match(gone?.resubmit?.refusal ?? "", /same unfinished task or work unit.*fresh review/);

    options.refuseInject = false;
    const bindingId = h.store.getRun(runId)!.bindingId;
    h.registry.applyDiscovery([discovered("closed-session-successor")]);
    const refused = h.manager.reattach(bindingId, "closed-session-successor");
    assert.ok(!refused.ok && refused.reason === "incompatible_session");
    assert.deepEqual(h.injected, []);
    shareWorkflowUnit(h.store, bindingId, "closed-session-successor");
    const reattached = h.manager.reattach(bindingId, "closed-session-successor");
    assert.equal(reattached.ok, true, JSON.stringify(reattached));
    assert.equal(h.store.getRun(runId)?.currentPhase, "reattached_resubmit_required");
    assert.equal(h.store.runSummary(runId)?.recovery?.primary, "resubmit");
    // The work moved on while the session was gone, as it does when a step is done by hand.
    h.head.sha = "head-after-close";
    await h.manager.sweepResumptions(SETTLED());
    await h.manager.sweepSessionActions(SETTLED());
    assert.deepEqual(h.injected, [], "the original Pull Request instruction cannot reach a replacement");
    const resumed = await h.manager.resubmit(runId, { requestId: "resume-after-close" });
    assert.equal(resumed.ok, true, resumed.ok ? "" : resumed.message);
    await waitFor(() => h.store.listDeliveries(runId).some((item) => item.kind === "session_action"
      && item.state === "delivered" && item.sessionId === "closed-session-successor"), "the action never reached the successor");
    assert.equal(h.injected.length, 1, "the refused packet never landed, and its successor landed once");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
  } finally {
    await h.stop();
  }
});

test("two actions ready at once are refused, never silently deferred", async () => {
  // A branching graph, which a linear pipeline cannot author but the raw draft API can. The
  // dangerous behaviour is running one and holding the other: the continuation seeds the
  // child with only the completed action's routes, so the held sibling's activating receipt
  // stays behind in the parent and it is never delivered at all.
  const h = await harness("parallel", { parallelActions: true });
  try {
    const bound = h.manager.createBinding({
      workflowVersionId: h.versionId,
      sessionId: h.sessionId,
    });
    assert.equal(bound.ok, true);
    const bindingId = bound.ok ? bound.value.id : "";
    const submitted = await h.manager.submit(bindingId, { requestId: "parallel" });
    assert.equal(submitted.ok, true);
    const runId = submitted.ok ? submitted.value.run.id : "";
    await waitFor(
      () => h.store.getRun(runId)?.currentPhase === "session_action_parallel_unsupported",
      "two concurrently ready actions were not refused",
    );
    assert.equal(h.store.getRun(runId)?.status, "failed");
    // Nothing was typed, and neither action was half-started.
    assert.deepEqual(h.injected, []);
    const submission = h.store.latestSubmission(runId)!;
    assert.deepEqual(
      h.store.listAttempts(submission.id).filter((item) => item.state === "waiting"),
      [],
    );
    // The diagnostic names both nodes, so a human can see which pair to chain.
    const failure = h.store.listEvents(runId).find((event) => event.kind === "workflow_failed")!;
    const payload = failure.payload as { error?: string };
    assert.match(payload.error ?? "", /first/);
    assert.match(payload.error ?? "", /second/);
  } finally {
    await h.stop();
  }
});

test("a child captured but interrupted before its receipt is sealed, not re-captured", async () => {
  const h = await harness("seal", { downstream: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    const attempt = waitingAttempt(h, runId)!;

    // Reserve and capture the child WITHOUT sealing it - the exact window where a daemon
    // stopped between "the evidence is durable" and "the receipt is written". Re-capturing
    // is impossible from here: the capture guard wants the run and submission both
    // `capturing`, and neither is any more.
    const reserved = h.store.reserveSessionActionContinuation({
      attemptId: attempt.id,
      submissionId: "sealed-child",
      triggerKey: `session_action:${attempt.id}:interrupted`,
      now: Date.now(),
    });
    assert.equal(reserved.ok, true);
    const parent = h.store.getSubmission(attempt.submissionId)!;
    h.store.updateSubmissionCapture("sealed-child", {
      context: parent.context,
      evidence: parent.evidence,
      fingerprint: "sealed-fingerprint",
      status: "running",
    }, Date.now());
    // And the engine's own recovery blocks the run, exactly as it would on restart.
    h.store.setRunState(runId, "blocked", "capture_interrupted", { error: "interrupted" });

    await h.manager.stop();
    h.manager.start();
    await waitFor(
      () => h.store.getAttempt(attempt.id)?.state === "completed",
      "the captured child was never sealed, so the run stayed stuck on a waiting attempt",
    );

    // Sealed through the recovery path specifically, not re-captured through the ordinary
    // one - which the capture guard would have refused anyway, leaving the run stuck.
    assert.equal(
      h.store.listEvents(runId).some((event) => event.kind === "session_action_continuation_resealed"),
      true,
    );
    // No SECOND child, one receipt, and the graph moved on from the reserved segment.
    assert.equal(h.store.listSubmissions(runId).length, 2);
    assert.equal(
      h.store.listReceipts("sealed-child").filter((receipt) => receipt.edgeId === "e-act").length,
      1,
    );
    await waitFor(
      () => h.store.listAttempts("sealed-child").some((item) => item.nodeId === "downstream"),
      "the downstream reviewer never activated on the resealed child",
    );
    assert.equal(h.injected.length, 1, "the packet was retyped while resealing");
  } finally {
    await h.stop();
  }
});

test("a native receipt in a newly created transcript survives restart and preserves human copies in another file", async () => {
  const { readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
  const { forgetInjections } = await import("../src/server/injections.ts");
  const path = join(home, "transcript-created-during-publication.jsonl");
  const turn = (uuid: string, content: string) => JSON.stringify({
    type: "user", uuid, timestamp: new Date().toISOString(), message: { role: "user", content },
  }) + "\n";
  const h = await harness("publication-transcript-first-seen", {
    pullRequest: true,
    clientMessageIds: true,
    onInject: (payload, id) => {
      assert.ok(id);
      writeFileSync(path, turn("original-ask", "Publish this change") + turn(id, payload));
      h.reportIdle(path);
    },
  });
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR packet");
    const binding = h.store.getBinding(h.store.getRun(runId)!.bindingId)!;
    const packet = h.store.listDeliveries(runId)[0]!.payload;
    const throughDelivery = readFileSync(path, "utf8");
    await h.restartWorkflowManager();
    const anchors = new WorkflowStore().listDeliveredTranscriptAnchors(h.sessionId, binding.noteKey);
    const receiptId = anchors[0]?.clientMessageId;
    assert.ok(receiptId);
    forgetInjections(h.sessionId);
    writeFileSync(path, throughDelivery + turn("human-repeat", packet));
    for (const deliveries of [anchors, anchors.map(anchor => ({ ...anchor, receiptId: "unusable-prior-receipt" }))]) {
      const intent = readWorkflowIntentSnapshot(h.registry, binding, deliveries)!;
      assert.deepEqual(intent.decisions.filter(d => d.source.kind === "transcript").map(d => d.source.id),
        ["original-ask", "human-repeat"]);
    }
    const otherPath = join(home, "replacement-publication-transcript.jsonl");
    const other = turn("original-ask", "Publish this change") + turn(receiptId, packet);
    assert.equal(Buffer.byteLength(other), Buffer.byteLength(throughDelivery));
    writeFileSync(otherPath, other);
    h.reportIdle(otherPath);
    assert.deepEqual(readWorkflowIntentSnapshot(h.registry, binding, anchors)!.decisions
      .filter(d => d.source.kind === "transcript").map(d => d.source.id), ["original-ask", receiptId]);
    assert.deepEqual(anchors, [{ payload: packet, transcriptAnchor: Buffer.byteLength(throughDelivery), transcriptPath: path,
      clientMessageId: receiptId }]);
  } finally { await h.stop(); }
});

for (const original of ["known", "unknown", "delivered"] as const) {
  test(`a pre-existing replacement transcript keeps a human copy when the original transcript is ${original}`, async () => {
    const { readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
    const { forgetInjections } = await import("../src/server/injections.ts");
    const replacement = join(home, `pre-existing-replacement-${original}.jsonl`);
    const path = join(home, `prior-workflow-transcript-${original}.jsonl`);
    const turn = (uuid: string, content: string) => JSON.stringify({
      type: "user", uuid, timestamp: new Date().toISOString(), message: { role: "user", content },
    }) + "\n";
    writeFileSync(replacement, "");
    const h = await harness(`replace-${original}-transcript`, {
      pullRequest: true,
      clientMessageIds: true,
      beforeInjectWrite: packet => writeFileSync(replacement, turn("matching-human", packet)),
      onInject: (packet, id) => {
        assert.ok(id);
        if (original === "delivered") writeFileSync(path, turn(id, packet));
        h.reportIdle(replacement);
      },
    });
    try {
      if (original !== "unknown") {
        writeFileSync(path, "");
        h.reportIdle(path);
      }
      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR packet");
      const binding = h.store.getBinding(h.store.getRun(runId)!.bindingId)!;
      await h.restartWorkflowManager();
      const { forgetDeliveryBindingState } = await import("../src/server/delivery-binding.ts");
      forgetDeliveryBindingState();
      const anchors = new WorkflowStore().listDeliveredTranscriptAnchors(h.sessionId, binding.noteKey);
      assert.ok(anchors[0]?.clientMessageId);
      assert.equal(anchors[0].transcriptPath, original === "unknown" ? replacement : path);
      forgetInjections(h.sessionId);
      assert.deepEqual(readWorkflowIntentSnapshot(h.registry, binding, anchors)!.decisions
        .filter(d => d.source.kind === "transcript").map(d => d.source.id), ["matching-human"]);
      if (original === "delivered") {
        writeFileSync(path, readFileSync(path, "utf8") + turn("later-human", anchors[0]!.payload));
        h.reportIdle(path);
        assert.deepEqual(readWorkflowIntentSnapshot(h.registry, binding, anchors)!.decisions
          .filter(d => d.source.kind === "transcript").map(d => d.source.id), ["later-human"]);
      }
    } finally { await h.stop(); }
  });
}

test("a delivered PR packet binds across an intervening human turn and preserves a later human repeat after restart", async () => {
  const { readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
  const path = join(home, "delayed-publication-packet.jsonl");
  const turn = (uuid: string, content: string, ts: number) => JSON.stringify({
    type: "user", uuid, timestamp: new Date(ts).toISOString(), message: { role: "user", content },
  }) + "\n";
  const start = Date.now();
  const original = turn("initial-ask", "Publish my work", start);
  const h = await harness("publication-packet-attribution", {
    pullRequest: true,
    clientMessageIds: true,
    beforeInjectWrite: packet => writeFileSync(path, original + turn("human-before-write", packet, start)),
  });
  try {
    writeFileSync(path, original);
    h.reportIdle(path);
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR packet");
    const binding = h.store.getBinding(h.store.getRun(runId)!.bindingId)!;
    const anchors = new WorkflowStore().listDeliveredTranscriptAnchors(h.sessionId, binding.noteKey);
    const packet = h.store.listDeliveries(runId)[0]!.payload;
    const receiptId = anchors[0]?.clientMessageId;
    assert.ok(receiptId);
    const beforeWrite = readFileSync(path, "utf8");
    assert.deepEqual(anchors, [{ payload: packet, transcriptAnchor: Buffer.byteLength(beforeWrite), beforeSend: true, transcriptPath: path, clientMessageId: receiptId }]);
    const { forgetDeliveryBindingState } = await import("../src/server/delivery-binding.ts");
    const { workflowDeliveryLedger } = await import("../src/server/delivery-ledgers.ts");
    const { forgetInjections } = await import("../src/server/injections.ts");
    forgetInjections(h.sessionId);
    forgetDeliveryBindingState();
    const decisions = () => readWorkflowIntentSnapshot(h.registry, binding,
      new WorkflowStore().listDeliveredTranscriptAnchors(h.sessionId, binding.noteKey))!.decisions
      .filter(d => d.source.kind === "transcript").map(d => d.source.id);
    const beforeEcho = beforeWrite + turn("intervening-human", packet, start + 1);
    writeFileSync(path, beforeEcho);
    assert.deepEqual(decisions(), ["initial-ask", "human-before-write", "intervening-human"]);
    writeFileSync(path, beforeEcho + turn(receiptId, packet, start + 2) + turn("human-repeat", packet, start + 3));
    const otherPath = join(home, "other-publication-transcript.jsonl");
    writeFileSync(otherPath, original + turn("other-human", packet, start + 1));
    h.reportIdle(otherPath);
    const { reserveDelegatedTurn, releaseDelegatedTurn } = await import("../src/server/delegated-turns.ts");
    const { delegatedLedger } = await import("../src/server/delivery-ledgers.ts");
    const other = { key: binding.noteKey, transcript: sessionMessages(h.registry.getSession(h.sessionId)!)! };
    const delegated = reserveDelegatedTurn(other, packet, { id: "controller", name: "Controller" });
    assert.equal(delegatedLedger.rows(binding.noteKey).find(row => row.id === delegated)?.contested, false);
    assert.equal(workflowDeliveryLedger.rows(binding.noteKey).find(row => row.id === receiptId)?.contested, false);
    assert.deepEqual(decisions(), ["initial-ask", "other-human"], "the receipt belongs to the sampled transcript");
    releaseDelegatedTurn(binding.noteKey, delegated);
    h.reportIdle(path);
    assert.deepEqual(decisions(), ["initial-ask", "human-before-write", "intervening-human", "human-repeat"]);
    forgetDeliveryBindingState();
    assert.equal(workflowDeliveryLedger.rows(binding.noteKey).find(row => row.id === receiptId)?.messageId, receiptId);
    assert.deepEqual(decisions(), ["initial-ask", "human-before-write", "intervening-human", "human-repeat"]);
    writeFileSync(otherPath, original + turn(receiptId, packet, start + 2));
    h.reportIdle(otherPath);
    assert.deepEqual(decisions(), ["initial-ask", receiptId], "even the same native ID is scoped to the receipt's file");
  } finally { await h.stop(); }
});

for (const submitVerified of [false, true]) test(`a paste without a native receipt keeps a human copy before the echo, verified=${submitVerified}`, async () => {
  const { readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
  const path = join(home, `publication-without-native-id-${submitVerified}.jsonl`);
  const turn = (uuid: string, text: string) => JSON.stringify({
    type: "user", uuid, timestamp: new Date().toISOString(), message: { role: "user", content: text },
  }) + "\n";
  const h = await harness(`no-native-id-${submitVerified}`, {
    pullRequest: true, submitVerified,
    onInject: packet => writeFileSync(path, turn("intervening-human", packet)),
  });
  try {
    writeFileSync(path, "");
    h.reportIdle(path);
    const run = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(run).some(d => d.state === "delivered"), "no PR packet");
    await h.restartWorkflowManager();
    const binding = h.store.getBinding(h.store.getRun(run)!.bindingId)!;
    const anchors = h.store.listDeliveredTranscriptAnchors(h.sessionId, binding.noteKey);
    assert.deepEqual(anchors, []);
    assert.deepEqual(readWorkflowIntentSnapshot(h.registry, binding, anchors)!.decisions
      .filter(d => d.source.kind === "transcript").map(d => d.source.id), ["intervening-human"]);
  } finally { await h.stop(); }
});

for (const mode of ["packet echo", "skill echo", "hook before append", "human copy", "competing human send", "two matching turns"] as const) {
  test(`verified terminal submission freezes only a corroborated native turn after restart: ${mode}`, async () => {
    const { bindSession } = await import("../src/server/terminal/registry.ts");
    const { stubRun } = await import("../src/server/util/exec.ts");
    const { readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
    const { forgetInjections } = await import("../src/server/injections.ts");
    const { noteOtherSend } = await import("../src/server/delivery-ledgers.ts");
    const sessionId = "terminal-submit-" + mode.replaceAll(" ", "-");
    const path = join(home, sessionId + ".jsonl");
    const append = (uuid: string, text: string) => appendFileSync(path, JSON.stringify({
      type: "user", uuid, timestamp: new Date().toISOString(), message: { role: "user", content: text },
    }) + "\n");
    let packet = "";
    let entered = false;
    const h = await harness(sessionId, {
      pullRequest: true,
      actions: mode === "skill echo" ? [{ id: "publish", skillId: "pull-request", prompt: "Publish." }] : undefined,
      terminal: {
        pane: session => bindSession(session, async (_bin, args, opts) => {
          if (args.includes("load-buffer") && opts?.input) packet = opts.input;
          if (args.includes("send-keys") && args.at(-1) === "Enter") {
            entered = true;
            if (mode === "competing human send") {
              const live = h.registry.getSession(sessionId)!;
              noteOtherSend({ key: live.agentSessionId!, transcript: sessionMessages(live) }, packet);
            }
            if (mode === "skill echo") {
              append("packet", packet.replace("/mission-pull-request\n\n",
                "<command-name>/mission-pull-request</command-name>\n        <command-args>") + "</command-args>");
            } else if (mode !== "hook before append") {
              append(mode === "human copy" || mode === "competing human send" ? "human" : "packet", packet);
            }
            if (mode !== "human copy") {
              h.registry.applyHook({ agent: "claude", event: "UserPromptSubmit", sessionId: `agent-${sessionId}`,
                cwd: "/repo", transcriptPath: path, env: { tmuxPane: `%${sessionId.length}` }, prompt: packet, ts: Date.now() });
            }
            if (mode === "hook before append") append("packet", packet);
            if (mode === "two matching turns") append("other-copy", packet);
          }
          return stubRun({ stdout: "", stderr: "", code: 0 });
        }),
        capture: async () => entered ? "❯\n⏵⏵ auto mode on" : "❯ [Pasted text #1 +3 lines]",
        sleep: async () => { append("human-before-enter", packet); },
      },
    });
    try {
      writeFileSync(path, "");
      h.reportIdle(path);
      const run = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(run).some(d => d.state === "delivered"), "terminal action was not delivered");
      assert.equal(packet, h.store.listDeliveries(run)[0]!.payload);
      const event = h.store.listEvents(run).find(e => e.kind === "delivery_delivered")!;
      assert.equal((event.payload as { submitVerified: boolean }).submitVerified, true);
      append("later-human-repeat", packet);
      await h.restartWorkflowManager();
      forgetInjections(h.sessionId);
      const binding = h.store.getBinding(h.store.getRun(run)!.bindingId)!;
      const anchors = h.store.listDeliveredTranscriptAnchors(h.sessionId, binding.noteKey);
      const observed = mode === "packet echo" || mode === "skill echo" || mode === "hook before append";
      assert.equal(anchors[0]?.turn?.id, observed ? "packet" : undefined);
      const ids = readWorkflowIntentSnapshot(h.registry, binding, anchors)!.decisions
        .filter(d => d.source.kind === "transcript").map(d => d.source.id);
      const duringSubmit = observed ? [] : mode === "two matching turns" ? ["packet", "other-copy"] : ["human"];
      assert.deepEqual(ids, ["human-before-enter", ...duringSubmit, "later-human-repeat"]);
      if (observed) {
        renameSync(path, path + ".original");
        writeFileSync(path, readFileSync(path + ".original"));
        const replacement = readWorkflowIntentSnapshot(h.registry, binding, anchors)!;
        assert.ok(replacement.decisions.some(d => d.source.id === "packet"), "a replacement file cannot spend the old receipt");
      }
    } finally { await h.stop(); }
  });
}

test("a Code Quality Judge repair must pass before the verified pull request action can complete locally", async () => {
  const h = await harness("quality-judge-repair", { pullRequest: true, verdict: () => "fail" });
  try {
    const bound = h.manager.createBinding({
      workflowVersionId: h.versionId,
      sessionId: h.sessionId,
    });
    assert.equal(bound.ok, true, "the binding was refused");
    const bindingId = bound.ok ? bound.value.id : "";
    const submitted = await h.manager.submit(bindingId, { requestId: "quality-judge-fail" });
    assert.equal(submitted.ok, true, "the first submission failed");
    const runId = submitted.ok ? submitted.value.run.id : "";

    await waitFor(
      () => h.store.getRun(runId)?.status === "waiting_for_session",
      "the Code Quality Judge failure never returned to the session",
    );
    // The run reaches waiting_for_session while its repair packet is still `sending`, so wait
    // for the write to settle before asserting what was typed.
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) =>
        delivery.kind === "persona_feedback" && delivery.state === "delivered"),
      "the Code Quality Judge repair packet was never delivered",
    );
    assert.equal(
      h.store.listSubmissions(runId)
        .flatMap((submission) => h.store.listAttempts(submission.id))
        .some((attempt) => attempt.sessionAction !== null),
      false,
      "the pull request action activated before the judge passed",
    );
    assert.equal(
      h.store.listDeliveries(runId).some((delivery) => delivery.kind === "session_action"),
      false,
      "the pull request action prepared a packet before the judge passed",
    );
    assert.equal(h.injected.length, 1, "the failed judge should type only its repair packet");
    assert.match(h.injected[0]!, /Workflow review failed/);

    h.setVerdict(() => "pass");
    h.head.sha = "head-2";
    const repaired = await h.manager.resubmit(runId, {
      requestId: "quality-judge-pass",
      resubmitUnchanged: false,
    });
    assert.equal(repaired.ok, true, `the repaired submission was refused: ${JSON.stringify(repaired)}`);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) =>
        delivery.kind === "session_action" && delivery.state === "delivered"),
      "the verified pull request action never followed the passing judge",
    );

    h.runActionTurn();
    h.adoptPr({ atHead: "head-2" });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "the verified action continuation never reached End",
    );

    const finalSubmission = h.store.listSubmissions(runId).at(-1)!;
    assert.equal(
      h.store.listAttempts(finalSubmission.id).some((attempt) =>
        attempt.nodeId === "end" && attempt.state === "completed"),
      true,
    );
    assert.equal(h.store.getRun(runId)?.currentPhase, "complete");
    assert.equal(
      h.store.listDeliveries(runId).some((delivery) => delivery.kind === "inspector_feedback"),
      false,
      "a local completion unexpectedly waited for GitHub Inspector",
    );
  } finally {
    await h.stop();
  }
});
