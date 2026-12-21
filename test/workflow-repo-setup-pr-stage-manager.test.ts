import assert from "node:assert/strict";
import { test } from "node:test";
import { mkTask } from "./helpers/session-fixture.ts";
import { harness, runToAction, SETTLED, waitFor, waitingAttempt } from "./helpers/session-action-harness.ts";

// An agent setup task's Pull Request stage through the real workflow manager. Whether an
// unchanged outcome passes is decided by content (`repoSetupReachedDefault`), never by whether
// the head moved: a head fast-forwarded or rebased past the task's provisioned base onto newer
// upstream commits, with no setup files changed on the default branch, completes like a head at
// the base. A task that is not a setup task is unaffected. Every git read is the harness's fake.

const { openDb } = await import("../src/server/db.ts");
const { REPO_SETUP_DRAFT_READ_WINDOW_MS, REPO_SETUP_STAGE_PUSH_UNRECORDED, REPO_SETUP_STAGE_BRANCH_MOVED, REPO_SETUP_STAGE_DEFAULT_BRANCH, REPO_SETUP_STAGE_DEFAULT_UNCONFIRMED, REPO_SETUP_STAGE_NO_GITHUB } = await import("../src/server/repo-setup/guards.ts");

const HEAD = "1".repeat(40);

for (const scenario of ["moved", "at-base", "not-setup"] as const) {
  test(`a setup task's unchanged Pull Request stage: ${scenario}`, async () => {
    const h = await harness(`repo-setup-stage-${scenario}`, { pullRequest: true, unchangedRepository: true, repositoryHeadOid: HEAD });
    const reachedAsked: string[] = [];
    try {
      // The harness's checkout is not a git repository, so the pre-push check (its own tests are
      // in workflow-repo-setup-pr-stage.test.ts) is answered by the manager's seam.
      const prePush: string[] = [];
      (h.manager as unknown as { options: Record<string, unknown> }).options.repoSetupPrePush =
        async (input: { branch: string | null }) => { prePush.push(String(input.branch)); return null; };
      // A clean default branch here; the reached check's own cases are below and in the guard tests.
      (h.manager as unknown as { options: Record<string, unknown> }).options.repoSetupReachedDefault =
        async (input: { checkout: string }) => { reachedAsked.push(input.checkout); return "clear"; };
      h.repository.branch = null;
      const taskId = `repo-setup-stage-task-${scenario}`;
      if (scenario !== "not-setup") {
        openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
      }
      h.registry.upsertTask(mkTask({
        id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo",
        baseSha: scenario === "at-base" ? HEAD : "2".repeat(40),
      }));
      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "action not sent");
      const attempt = waitingAttempt(h, runId)!;
      const payload = h.store.listDeliveries(runId).map((d) => h.store.getDelivery(d.id)?.payload ?? "").join("\n");
      assert.equal(payload.includes("## Agent setup pull request"), scenario !== "not-setup", "only a setup task's packet asks for a draft");
      assert.equal(prePush.length, scenario === "not-setup" ? 0 : 1, "only a setup task's action is checked before any push");
      h.runActionTurn();
      await h.manager.sweepSessionActions(SETTLED());
      await h.settle();
      const settled = h.store.getAttempt(attempt.id);
      assert.equal(reachedAsked.length, scenario === "not-setup" ? 0 : 1, "a setup task's unchanged outcome is decided by the content check");
      // A moved head with a clean default branch is not setup work outside a pull request.
      assert.equal(settled?.state, "completed", scenario);
      assert.ok(!h.store.listEvents(runId).some((e) => JSON.stringify(e).includes(REPO_SETUP_STAGE_DEFAULT_BRANCH)), scenario);
    } finally { await h.stop(); }
  });
}

for (const isDraft of [true, false] as const) {
  test(`a setup task's Pull Request stage after publication: ${isDraft ? "a draft completes it" : "a ready pull request fails it"}`, async () => {
    const h = await harness(`repo-setup-draft-${isDraft}`, { pullRequest: true });
    try {
      const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
      options.repoSetupPrePush = async () => null;
      const asked: string[] = [];
      options.repoSetupPrIsDraft = async (url: string) => { asked.push(url); return isDraft; };
      options.repoSetupReachedDefault = async () => "clear";
      const taskId = `repo-setup-draft-task-${isDraft}`;
      openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
      h.registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo" }));
      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "action not sent");
      h.runActionTurn();
      h.adoptPr();
      await h.manager.sweepSessionActions(SETTLED());
      await h.settle();
      assert.equal(asked.length > 0, true, "the stage read whether the pull request is a draft");
      if (isDraft) {
        await waitFor(() => h.store.getRun(runId)?.status === "completed", "a draft did not complete the stage");
      } else {
        assert.notEqual(h.store.getRun(runId)?.status, "completed");
        assert.ok(h.store.listEvents(runId).some((e) => JSON.stringify(e).includes("Agent setup pull request must be a draft")));
      }
    } finally { await h.stop(); }
  });
}

test("a setup task's draft read that GitHub never answers waits, then fails once the window passes", async () => {
  const h = await harness("repo-setup-draft-unknown", { pullRequest: true });
  try {
    const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
    options.repoSetupPrePush = async () => null;
    options.repoSetupPrIsDraft = async () => null;
    options.repoSetupReachedDefault = async () => "clear";
    const taskId = "repo-setup-draft-task-unknown";
    openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
    h.registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo" }));
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "action not sent");
    h.runActionTurn();
    h.adoptPr();
    const first = SETTLED();
    await h.manager.sweepSessionActions(first);
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request", "an unanswered read waits");
    await h.manager.sweepSessionActions(first + REPO_SETUP_DRAFT_READ_WINDOW_MS - 1);
    assert.notEqual(h.store.getRun(runId)?.status, "blocked");
    await h.manager.sweepSessionActions(first + REPO_SETUP_DRAFT_READ_WINDOW_MS);
    await h.settle();
    assert.ok(h.store.listEvents(runId).some((e) => JSON.stringify(e).includes("GitHub did not say whether")));
    assert.notEqual(h.store.getRun(runId)?.status, "completed");
  } finally { await h.stop(); }
});

for (const reason of [REPO_SETUP_STAGE_DEFAULT_BRANCH, REPO_SETUP_STAGE_NO_GITHUB, REPO_SETUP_STAGE_DEFAULT_UNCONFIRMED]) {
  test(`a setup task's pre-push refusal blocks the stage before the action is delivered: ${reason}`, async () => {
    const h = await harness(`repo-setup-prepush-${reason.length}`, { pullRequest: true });
    try {
      const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
      options.repoSetupPrePush = async () => reason;
      const taskId = `repo-setup-prepush-task-${reason.length}`;
      openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
      h.registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo" }));
      const runId = await runToAction(h);
      await waitFor(() => h.store.listEvents(runId).some((e) => JSON.stringify(e).includes(reason)), "the refusal was not recorded");
      const actionPackets = h.store.listDeliveries(runId).filter((d) => d.kind === "session_action");
      assert.deepEqual(actionPackets, [], "no Pull Request action was prepared or delivered");
      assert.equal(h.injected.length, 0, "nothing was typed into the session");
      assert.notEqual(h.store.getRun(runId)?.status, "completed");
    } finally { await h.stop(); }
  });
}

test("a setup task whose commits already sit on the default branch fails the stage even beside a draft pull request", async () => {
  const h = await harness("repo-setup-reached-default", { pullRequest: true });
  try {
    const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
    options.repoSetupPrePush = async () => null;
    options.repoSetupPrIsDraft = async () => true;
    const asked: string[] = [];
    options.repoSetupReachedDefault = async (input: { checkout: string }) => { asked.push(input.checkout); return "reached"; };
    const taskId = "repo-setup-reached-default-task";
    openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
    h.registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo", baseSha: "3".repeat(40) }));
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "action not sent");
    h.runActionTurn();
    h.adoptPr();
    await h.manager.sweepSessionActions(SETTLED());
    await h.settle();
    assert.ok(asked.length > 0, "the stage asked whether the task's commits reached the default branch");
    assert.notEqual(h.store.getRun(runId)?.status, "completed");
    assert.ok(h.store.listEvents(runId).some((e) => JSON.stringify(e).includes("setup files changed on the default branch outside")));
  } finally { await h.stop(); }
});

test("a confirmed draft whose default-branch check never answers waits, then fails with that reason once the window passes", async () => {
  const h = await harness("repo-setup-reached-unknown", { pullRequest: true });
  try {
    const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
    options.repoSetupPrePush = async () => null;
    options.repoSetupPrIsDraft = async () => true;
    let asked = 0;
    options.repoSetupReachedDefault = async () => { asked++; return "unknown"; };
    const taskId = "repo-setup-reached-unknown-task";
    openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
    h.registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo", baseSha: "4".repeat(40) }));
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "action not sent");
    h.runActionTurn();
    h.adoptPr();
    const first = SETTLED();
    await h.manager.sweepSessionActions(first);
    assert.ok(asked > 0, "the default-branch check was asked");
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request", "an unanswered check waits, never passes");
    assert.notEqual(h.store.getRun(runId)?.status, "completed");
    await h.manager.sweepSessionActions(first + REPO_SETUP_DRAFT_READ_WINDOW_MS - 1);
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request", "still waiting at the instant before the window ends");
    assert.notEqual(h.store.getRun(runId)?.status, "completed");
    await h.manager.sweepSessionActions(first + REPO_SETUP_DRAFT_READ_WINDOW_MS);
    await h.settle();
    const events = h.store.listEvents(runId).map((e) => JSON.stringify(e));
    assert.ok(events.some((e) => e.includes("whether setup files changed on the default branch could not be read")), "fails with the default-branch reason");
    assert.ok(!events.some((e) => e.includes("GitHub did not say whether")), "not the draft read's reason");
    assert.notEqual(h.store.getRun(runId)?.status, "completed");
  } finally { await h.stop(); }
});

test("a setup task reset back to its base after a direct push to the default branch fails the unchanged stage", async () => {
  const h = await harness("repo-setup-reset-to-base", { pullRequest: true, unchangedRepository: true, repositoryHeadOid: HEAD });
  try {
    const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
    options.repoSetupPrePush = async () => null;
    const asked: string[] = [];
    options.repoSetupReachedDefault = async (input: { checkout: string }) => { asked.push(input.checkout); return "reached"; };
    h.repository.branch = null;
    const taskId = "repo-setup-reset-to-base-task";
    openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
    h.registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo", baseSha: HEAD }));
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "action not sent");
    const attempt = waitingAttempt(h, runId)!;
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await h.settle();
    assert.equal(asked.length, 1, "the unchanged outcome asks the default-branch check too");
    assert.notEqual(h.store.getAttempt(attempt.id)?.state, "completed");
    assert.ok(h.store.listEvents(runId).some((e) => JSON.stringify(e).includes("setup files changed on the default branch outside this task's pull requests")));
  } finally { await h.stop(); }
});

for (const sendTime of ["origin moved off GitHub", "still on GitHub"] as const) {
  test(`a setup Pull Request packet sent later checks the push again at send time: ${sendTime}`, async () => {
    // Preview delivery prepares the packet and leaves it unsent, as a pause or a restart would.
    const h = await harness(`repo-setup-send-time-${sendTime.length}`, { pullRequest: true, deliveryMode: "preview" });
    try {
      const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
      const asked: string[] = [];
      options.repoSetupPrePush = async () => {
        asked.push(asked.length === 0 ? "prepare" : "send");
        return asked.length === 1 || sendTime === "still on GitHub" ? null : REPO_SETUP_STAGE_NO_GITHUB;
      };
      const taskId = `repo-setup-send-time-task-${sendTime.length}`;
      openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
      h.registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo" }));
      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some((d) => d.kind === "session_action" && d.state === "prepared"), "the packet was not prepared");
      const packet = h.store.listDeliveries(runId).find((d) => d.kind === "session_action")!;
      assert.deepEqual(asked, ["prepare"]);
      assert.equal(h.injected.length, 0, "a preview packet is not typed");
      await (h.manager as unknown as { deliverPrepared(id: string, retry: boolean): Promise<void> }).deliverPrepared(packet.id, false);
      assert.deepEqual(asked, ["prepare", "send"], "the later send asks again");
      if (sendTime === "origin moved off GitHub") {
        assert.notEqual(h.store.getDelivery(packet.id)?.state, "delivered");
        assert.equal(h.injected.filter((payload) => payload.includes("## Agent setup pull request")).length, 0, "no push was asked for");
        assert.ok(h.store.listEvents(runId).some((e) => JSON.stringify(e).includes(REPO_SETUP_STAGE_NO_GITHUB)));
      } else {
        assert.equal(h.store.getDelivery(packet.id)?.state, "delivered");
      }
    } finally { await h.stop(); }
  });
}

test("a setup draft read's window opens at its first unanswered read, not at an older wait for the pull request", async () => {
  const h = await harness("repo-setup-fresh-window", { pullRequest: true });
  try {
    const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
    options.repoSetupPrePush = async () => null;
    options.repoSetupPrIsDraft = async () => null;
    options.repoSetupReachedDefault = async () => "clear";
    const taskId = "repo-setup-fresh-window-task";
    openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
    h.registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo" }));
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "action not sent");
    h.runActionTurn();
    // The ordinary wait for the pull request runs long before the pull request appears.
    const first = SETTLED();
    await h.manager.sweepSessionActions(first);
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
    h.adoptPr();
    const later = first + 3 * REPO_SETUP_DRAFT_READ_WINDOW_MS;
    await h.manager.sweepSessionActions(later);
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request", "the first unanswered read waits for a full window");
    assert.ok(!h.store.listEvents(runId).some((e) => JSON.stringify(e).includes("GitHub did not say whether")), "not failed at once");
    await h.manager.sweepSessionActions(later + REPO_SETUP_DRAFT_READ_WINDOW_MS);
    await h.settle();
    assert.ok(h.store.listEvents(runId).some((e) => JSON.stringify(e).includes("GitHub did not say whether")), "fails once its own window passes");
  } finally { await h.stop(); }
});

test("a setup Pull Request packet whose immediate send a pause deferred checks the push again when the pause lifts", async () => {
  const h = await harness("repo-setup-paused-send", { pullRequest: true });
  try {
    const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
    const asked: string[] = [];
    let originOnGitHub = true;
    options.repoSetupPrePush = async () => { asked.push("check"); return originOnGitHub ? null : REPO_SETUP_STAGE_NO_GITHUB; };
    const taskId = "repo-setup-paused-send-task";
    openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
    h.registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo" }));
    // Paused before the packet is prepared: its immediate send is deferred, the packet stays prepared.
    h.registry.setSessionPause(h.sessionId, { reason: "operator", phase: "frozen", since: 1, stopped: true, interrupted: null });
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.kind === "session_action" && d.state === "prepared"), "the packet was not prepared");
    const packet = h.store.listDeliveries(runId).find((d) => d.kind === "session_action")!;
    assert.deepEqual(asked, ["check"], "checked once, at preparation");
    assert.equal(h.injected.filter((payload) => payload.includes("## Agent setup pull request")).length, 0, "nothing typed while paused");
    // Origin moves off GitHub during the pause; then the pause lifts and the packet is offered again.
    originOnGitHub = false;
    h.registry.setSessionPause(h.sessionId, null);
    await (h.manager as unknown as { deliverPrepared(id: string, retry: boolean): Promise<void> }).deliverPrepared(packet.id, false);
    await waitFor(() => asked.length >= 2, "the resumed send did not check the push again");
    assert.notEqual(h.store.getDelivery(packet.id)?.state, "delivered");
    assert.equal(h.injected.filter((payload) => payload.includes("## Agent setup pull request")).length, 0, "no push was asked for");
    assert.ok(h.store.listEvents(runId).some((e) => JSON.stringify(e).includes(REPO_SETUP_STAGE_NO_GITHUB)));
  } finally { await h.stop(); }
});

for (const change of ["the checkout moved to another branch", "the branch it names became origin's default"] as const) {
  test(`a held setup packet is checked against the branch it names, not the checkout's: ${change}`, async () => {
    const h = await harness(`repo-setup-named-branch-${change.length}`, { pullRequest: true, deliveryMode: "preview" });
    try {
      const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
      const named = "harness/set-up-agent-context-in-repo-aaaaaa";
      let defaultBranch = "main";
      const checked: Array<string | null> = [];
      options.repoSetupPrePush = async (input: { branch: string | null }) => {
        checked.push(input.branch);
        return input.branch === defaultBranch ? REPO_SETUP_STAGE_DEFAULT_BRANCH : null;
      };
      h.repository.branch = named;
      const taskId = `repo-setup-named-branch-task-${change.length}`;
      openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
      h.registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo" }));
      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some((d) => d.kind === "session_action" && d.state === "prepared"), "the packet was not prepared");
      const packet = h.store.listDeliveries(runId).find((d) => d.kind === "session_action")!;
      assert.ok(h.store.getDelivery(packet.id)!.payload.includes(`Push only this task's branch \`${named}\``));
      // The push is recorded as data on the prepared action, beside the words rendered from it.
      const attemptId = packet.nodeAttemptId!;
      assert.deepEqual(h.store.sessionActionState(h.store.getAttempt(attemptId)!)?.setupPush, { branch: named });
      assert.deepEqual(checked, [named], "checked at preparation against the branch it names");
      if (change === "the checkout moved to another branch") h.repository.branch = "harness/set-up-agent-context-in-repo-bbbbbb";
      else defaultBranch = named;
      await (h.manager as unknown as { deliverPrepared(id: string, retry: boolean): Promise<void> }).deliverPrepared(packet.id, false);
      assert.notEqual(h.store.getDelivery(packet.id)?.state, "delivered", "the stale packet is not sent");
      assert.equal(h.injected.filter((payload) => payload.includes("## Agent setup pull request")).length, 0, "no push was asked for");
      if (change === "the checkout moved to another branch") {
        assert.deepEqual(checked, [named], "a moved checkout refuses before validating any other branch");
        assert.ok(h.store.listEvents(runId).some((e) => JSON.stringify(e).includes(REPO_SETUP_STAGE_BRANCH_MOVED)));
      } else {
        assert.deepEqual(checked, [named, named], "the send-time check validates the packet's own branch");
        assert.ok(h.store.listEvents(runId).some((e) => JSON.stringify(e).includes(REPO_SETUP_STAGE_DEFAULT_BRANCH)));
      }
    } finally { await h.stop(); }
  });
}

test("a held setup packet prepared by an earlier build, with no recorded push, is refused at send time rather than sent unchecked", async () => {
  const h = await harness("repo-setup-legacy-packet", { pullRequest: true, deliveryMode: "preview" });
  try {
    const options = (h.manager as unknown as { options: Record<string, unknown> }).options;
    const checked: Array<string | null> = [];
    options.repoSetupPrePush = async (input: { branch: string | null }) => { checked.push(input.branch); return null; };
    h.repository.branch = "harness/set-up-agent-context-in-repo-legacy";
    const taskId = "repo-setup-legacy-packet-task";
    openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(taskId, "/repo", 1);
    h.registry.upsertTask(mkTask({ id: taskId, kind: "ship", status: "running", sessionId: h.sessionId, repoRoot: "/repo" }));
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.kind === "session_action" && d.state === "prepared"), "the packet was not prepared");
    const packet = h.store.listDeliveries(runId).find((d) => d.kind === "session_action")!;
    assert.ok(h.store.getDelivery(packet.id)!.payload.includes("## Agent setup pull request"));
    // The row as the earlier build wrote it: the setup instruction in the packet, no recorded push.
    const attemptId = packet.nodeAttemptId!;
    const state = h.store.sessionActionState(h.store.getAttempt(attemptId)!)!;
    const { setupPush: _recorded, ...legacy } = state;
    assert.ok(h.store.updateSessionActionState(attemptId, legacy));
    assert.equal(h.store.sessionActionState(h.store.getAttempt(attemptId)!)?.setupPush, undefined);
    const before = checked.length;
    await (h.manager as unknown as { deliverPrepared(id: string, retry: boolean): Promise<void> }).deliverPrepared(packet.id, false);
    assert.notEqual(h.store.getDelivery(packet.id)?.state, "delivered", "the unchecked packet is not sent");
    assert.equal(h.injected.filter((payload) => payload.includes("## Agent setup pull request")).length, 0, "no push was asked for");
    assert.equal(checked.length, before, "no branch is guessed for it");
    assert.ok(h.store.listEvents(runId).some((e) => JSON.stringify(e).includes(REPO_SETUP_STAGE_PUSH_UNRECORDED)));
  } finally { await h.stop(); }
});
