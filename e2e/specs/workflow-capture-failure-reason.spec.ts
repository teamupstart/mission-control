import { recoveryChoicesFor } from "../../src/shared/workflow-recovery-moves.ts";
import { requestInputReview } from "../../src/shared/request-input.ts";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, unlinkSync, realpathSync, writeFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

/**
 * The refusal is EARNED rather than written behind the daemon: the seeded row names a real file
 * in the session's checkout and records the digest of DIFFERENT bytes, so
 * `inspectReservedSource` refuses it through the ordinary `image_changed` path. Seeding the
 * blocked run directly would assert the page against a state nothing proved reachable.
 */

const EVIDENCE = artifactsDir("workflow-capture-failure-reason");

/** A 1x1 PNG. Valid enough to pass the format authority, which runs before the digest check. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const INTACT_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgcPn/HwADzgJD91KKAQAAAABJRU5ErkJggg==",
  "base64",
);
/** The bytes the session REGISTERED, before the later run overwrote the file with `PNG`. */
const STALE_BYTES = Buffer.from("the screenshot as it was when it was staged", "utf8");

const ITEM_NAME = "steering-context.png";
const ITEM_CLIENT_ID = "phase2-steering-disclosure";

async function api<T>(
  daemon: DaemonHandle,
  path: string,
  body?: unknown,
  method?: "PUT",
): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

async function shoot(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-capture-failure-reason/${name}.png`);
}

// The fixture stops its daemon on return. Let the artifact owner finish the
// recovered review's releases, including any detached removal still in flight.
async function expectSnapshotCleanup(daemon: DaemonHandle): Promise<void> {
  await expect.poll(() => withDaemonDb(daemon, db => db.prepare(`
    SELECT (SELECT count(*) FROM workflow_repository_artifacts)
         + (SELECT count(*) FROM workflow_repository_digest_removals) AS outstanding
  `).get()?.outstanding)).toBe(0);
}

/** Dispatch one agent and wait for IDLE - capture aborts if the transcript moves under it. */
async function dispatch(page: Page, daemon: DaemonHandle): Promise<string> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(
    "hold a session for the capture-failure spec",
  );
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const live = sessions.find((session) => session.state !== "exited");
    sessionId = live?.id ?? "";
    return live?.state ?? "";
  }, {
    message: "the dispatched session should settle to idle before evidence capture",
    timeout: 40_000,
  }).toBe("idle");
  return sessionId;
}

async function publishWorkflow(daemon: DaemonHandle, automatic = false, repositoryAccess: "none" | "read" = "none", guidance = "E2E_PASS_VERDICT"): Promise<string> {
  // The reviewer enables image reservations and can finish the preview after capture recovers.
  const persona = await api<{ id: string }>(daemon, "/api/personas", {
    name: "E2E capture failure reviewer",
    guidanceMarkdown: `# E2E capture failure reviewer\n\n${guidance}`,
    runner: "claude",
    repositoryAccess,
    model: null,
  });
  const created = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "E2E capture failure reason",
    resumptionPolicy: automatic ? "auto" : "manual",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 80 } },
        { id: "reviewer", kind: "persona", personaId: persona.id, position: { x: 220, y: 80 } },
        { id: "end", kind: "end", outcome: "Complete", position: { x: 440, y: 80 } },
      ],
      edges: [
        {
          id: "submit-reviewer",
          source: "session",
          sourcePort: "submitted",
          target: "reviewer",
          targetPort: "activate",
        },
        {
          id: "reviewer-pass",
          source: "reviewer",
          sourcePort: "pass",
          target: "end",
          targetPort: "terminal",
        },
        {
          id: "reviewer-fail",
          source: "reviewer",
          sourcePort: "fail",
          target: "session",
          targetPort: "return_for_changes",
        },
      ],
    },
  });
  const published = await api<{ version: { id: string } }>(
    daemon,
    `/api/workflows/${created.workflow.id}/publish`,
    { expectedDraftRevision: 1 },
  );
  return published.version.id;
}

/** Stage images the way `submit_workflow_evidence` does, so the daemon stays the only writer. */
async function registerEvidence(
  daemon: DaemonHandle,
  sessionId: string,
  cwd: string,
  images: ReadonlyArray<{ clientItemId: string; replacesClientItemId?: string; path: string; caption: string }>,
): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/mcp/workflow-evidence`, {
    method: "POST", headers: { "content-type": "application/json",
      "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
    body: JSON.stringify({ env: {}, sessionId, cwd,
      images: images.map(image => ({ kind: "agent", repositoryScope: "all", ...image })) }),
  });
  expect(response.ok, await response.text()).toBe(true);
}

/** Two registered screenshots: the first intact, the second recorded against stale bytes. */
function seedEvidence(daemon: DaemonHandle, noteKey: string, cwd: string, registered = STALE_BYTES): void {
  const now = Date.now();
  writeFileSync(join(cwd, "intact-evidence.png"), INTACT_PNG);
  writeFileSync(join(cwd, "steering-context.png"), PNG);
  withDaemonDb(daemon, (db) => {
    // Both registrations below apply to "all". Match the generation recorded
    // by stageWorkflowEvidence so the parent can attest to both original ids.
    db.prepare(
      `INSERT OR IGNORE INTO workflow_evidence_owners (note_key, generation, all_generation, updated_at)
       VALUES (?, 1, 1, ?)`,
    ).run(noteKey, now);
    const insert = db.prepare(
      `INSERT INTO workflow_evidence_staging (
         id, note_key, client_item_id, source_kind, evidence_kind, source_root,
         source_locator, inline_content, command_exit_code, episode_key, display_name, caption,
         repository_scope, mime_type, bytes, sha256, generation, state,
         reserved_group_key, created_at, updated_at
       ) VALUES (?, ?, ?, 'agent', 'image', ?, ?, NULL, NULL, 'intent:1:1', ?, ?,
         'all', 'image/png', ?, ?, 1, 'staged', NULL, ?, ?)`,
    );
    insert.run(
      "e2e-capture-intact",
      noteKey,
      "phase1-intact-capture",
      cwd,
      "intact-evidence.png",
      "intact-evidence.png",
      "The screenshot that is still exactly what was registered",
      INTACT_PNG.byteLength,
      createHash("sha256").update(INTACT_PNG).digest("hex"),
      now,
      now,
    );
    insert.run(
      "e2e-capture-stale",
      noteKey,
      ITEM_CLIENT_ID,
      cwd,
      ITEM_NAME,
      ITEM_NAME,
      "The screenshot a later run overwrote",
      registered.byteLength,
      createHash("sha256").update(registered).digest("hex"),
      now,
      now,
    );
  });
}

for (const automatic of [false, true]) {
test(`capture refusal explains ${automatic ? "automatic same-round recovery" : "manual recovery"}`, async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(120_000);
  // The reported run was a live No-Mistakes Review, and live delivery is refused outright
  // without both of these. Granted the way an operator grants it, so the run under test is in
  // the posture the incident happened in rather than a preview stand-in for it.
  await api(daemon, "/api/workflows/config", {
    liveEnabled: true,
    repoAllowlist: [daemon.repo],
  }, "PUT");
  const sessionId = await dispatch(dashboard, daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-session-recovery", enabled: true }, "PUT");
  const versionId = await publishWorkflow(daemon, automatic);
  const session = (await api<Array<{ id: string; cwd: string; agentSessionId?: string | null }>>(
    daemon,
    "/api/sessions",
  )).find((candidate) => candidate.id === sessionId);
  expect(session).toBeTruthy();
  // The REAL path. `resolveCheckoutEntry` re-resolves every component and requires the result
  // to stay inside the root it was handed, so a `/var` root against a `/private/var` realpath
  // would be refused as an escaped path - a different refusal than the one under test.
  seedEvidence(
    daemon,
    session!.agentSessionId ?? session!.id,
    realpathSync(session!.cwd),
  );

  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: versionId,
    sessionId,
    deliveryMode: "live",
  });
  const submitted = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: "e2e-capture-failure-1" },
  );
  const runId = submitted.run.id;

  await expect.poll(async () => {
    const detail = await api<{ run: { status: string; currentPhase: string } }>(
      daemon,
      `/api/workflow-runs/${runId}`,
    );
    return `${detail.run.status}/${detail.run.currentPhase}`;
  }, {
    message: "a registered image whose bytes moved should block the run in image_evidence_capture",
    timeout: 60_000,
  }).toBe("blocked/image_evidence_capture");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  const why = header.locator("p.wf-run-refused");
  await expect(why).toBeVisible({ timeout: 40_000 });

  await expect(why).toContainText("Evidence capture refused this round");
  await expect(why).toContainText("Evidence image changed after it was staged");
  await expect(why).toContainText(`${ITEM_NAME} (registered as ${ITEM_CLIENT_ID})`);
  await expect(why).not.toContainText("intact-evidence.png");
  await expect(why).toContainText("nothing was reviewed and no repair round was spent");
  const offer = recoveryChoicesFor(await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`));
  if (automatic) {
    expect(offer).toBeNull();
    await expect(why).toContainText("Automatic evidence repair");
    await expect(why).toContainText("same round");
    await expect.poll(async () => {
      const detail = await api<{ deliveries: Array<{ kind: string; state: string }> }>(daemon, `/api/workflow-runs/${runId}`);
      return detail.deliveries.some((delivery) => delivery.kind === "evidence_capture_repair" && delivery.state === "delivered");
    }).toBe(true);
    // The daemon tests exercise these durable outcomes. Seed only their clock/budget
    // disposition here to cover the operator's explanation without a real 15-minute wait.
    const originalGate = withDaemonDb(daemon, (db) =>
      (db.prepare("SELECT gate_state_json FROM workflow_runs WHERE id = ?").get(runId) as { gate_state_json: string }).gate_state_json);
    const saved = JSON.parse(originalGate) as { preparationRecovery: Record<string, unknown> };
    for (const state of ["stalled", "exhausted"]) {
      withDaemonDb(daemon, (db) => db.prepare("UPDATE workflow_runs SET gate_state_json = ? WHERE id = ?").run(
        JSON.stringify({ ...saved, preparationRecovery: { ...saved.preparationRecovery, state, ...(state === "exhausted" ? { attempts: 3 } : {}) } }), runId));
      await dashboard.reload();
      await expect(header).toContainText(state === "stalled" ? "no new evidence was registered within 15 minutes" : "stopped after 3 attempts");
    }
    for (const state of ["pending", "exhausted"]) {
      withDaemonDb(daemon, (db) => db.prepare("UPDATE workflow_runs SET current_phase = 'evidence_reconciliation_error', gate_state_json = ? WHERE id = ?").run(
        JSON.stringify({ submissionId: saved.preparationRecovery.submissionId, error: "Mapping unavailable", preparationRecovery: {
          ...saved.preparationRecovery, kind: "mapping", state, attempts: state === "pending" ? 0 : 2, limit: 2, retryAt: Date.now() + 3_600_000,
        } }), runId));
      await dashboard.reload();
      await expect(header).toContainText(state === "pending" ? "Criterion mapping will retry automatically" : "mapping recovery stopped after 2 attempts");
    }
    for (const state of ["pending", "stalled", "exhausted"]) {
      withDaemonDb(daemon, (db) => db.prepare("UPDATE workflow_runs SET current_phase = 'pull_request_draft_capture', gate_state_json = ? WHERE id = ?").run(
        JSON.stringify({
          error: "Prepare and stage the pull request draft for repo-01 before review using get_pull_request_writing and stage_pull_request_draft.",
          code: "pull_request_draft_missing",
          repoSlot: "repo-01",
          preparationRecovery: {
            ...saved.preparationRecovery,
            kind: "pr_draft",
            state,
            attempts: state === "exhausted" ? 3 : 0,
            limit: 3,
            retryAt: null,
          },
        }), runId));
      await dashboard.reload();
      await expect(header).toContainText("Your move");
      await expect(header).not.toContainText("Automatic pull request draft repair");
    }
    withDaemonDb(daemon, (db) => db.prepare("UPDATE workflow_runs SET current_phase = 'image_evidence_capture', gate_state_json = ? WHERE id = ?").run(originalGate, runId));
    await dashboard.reload();
    const cwd = realpathSync(session!.cwd);
    mkdirSync(join(cwd, ".evidence"), { recursive: true });
    writeFileSync(join(cwd, ".evidence", "replacement.png"), PNG);
    writeFileSync(join(cwd, ".gitignore"), "\n.evidence/\nintact-evidence.png\n", { flag: "a" });
    await registerEvidence(daemon, sessionId, cwd, [{
      clientItemId: "corrected-capture", replacesClientItemId: ITEM_CLIENT_ID,
      path: ".evidence/replacement.png", caption: "The final stable capture",
    }, {
      // The intact sibling still needs its own registration.
      clientItemId: "phase1-intact-capture", path: "intact-evidence.png",
      caption: "The screenshot that is still exactly what was registered",
    }]);
    await expect.poll(async () => {
      const detail = await api<{ run: { status: string }; submissions: Array<{ round: number; segment: number }> }>(daemon, `/api/workflow-runs/${runId}`);
      return detail.run.status;
    }, { timeout: 60_000 }).toBe("completed");
    await expect(header).toContainText("Complete");
    const detail = await api<{ submissions: Array<{ round: number; segment: number; refinementReason: string | null }> }>(daemon, `/api/workflow-runs/${runId}`);
    expect(detail.submissions).toHaveLength(2);
    expect(detail.submissions[1]).toMatchObject({ round: 1, segment: 1, refinementReason: "evidence_capture_repair" });
    await shoot(header, "02-corrected-evidence-completes-same-round");
    return;
  }
  const ask = offer?.ask;
  if (!ask) throw new Error("A capture refusal with manual recovery must offer a session question");
  const resubmit = "Start repair round 2 without image uploads";
  expect(ask.options.map(option => option.label)).toEqual([resubmit, "Leave blocked"]);
  const filed = await dashboard.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
    data: { ...requestInputReview(ask), env: {}, cwd: session!.cwd, sessionId, asyncCapable: true, snoozable: true },
  });
  expect(filed.status(), await filed.text()).toBe(200);
  const inbox = dashboard.getByRole("dialog", { name: "Attention inbox" });
  const toAnswer = dashboard.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toAnswer.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 30_000 });
  await expectContentClearsBorder(inbox);
  const question = inbox.getByRole("group", { name: ask.question, exact: true });
  await expect(question.getByRole("radio", { name: resubmit })).toBeVisible();
  await shoot(inbox, "03-session-recovery-question");
  await dashboard.keyboard.press("Escape");
  await expect(why).toContainText("picked up by the next round and not by a resume");
  await expect(why).toContainText("resuming replays the same frozen reservation");

  // With no disclosure opened: this explanation was already reachable as raw JSON inside a
  // collapsed `<details>`, which is the version nobody found.
  const packet = dashboard.getByRole("group", { name: "Join and gate packet" });
  if (await packet.count() > 0) await expect(packet).not.toHaveAttribute("open", "");

  // Beside the resubmit button, not instead of it. `runNoMoveReason` is withheld whenever a
  // move exists, so a blocked run with a button used to have nowhere to state its cause.
  const primary = header.locator("button.btn-primary");
  await expect(primary).toHaveCount(1);
  await expect(primary).toHaveText("Start repair round 2");
  await expect(primary).toBeEnabled();
  await expect(header.locator("p.wf-run-why")).toHaveCount(0);

  await dashboard.mouse.move(0, 0);
  await shoot(header, "01-capture-failure-names-the-item");
});

}

test.describe("repository capture capacity", () => {
  const preload = fileURLToPath(new URL("../fixtures/repository-capture-space.cjs", import.meta.url));
  test.use({ daemonEnv: { NODE_OPTIONS: `--require "${preload}"`, ANTHROPIC_API_KEY: "fixture" } });

  async function submitWithFault(dashboard: Page, daemon: DaemonHandle, initialFault: "io" | "promote-io" | "changed-image" | "churn" | "write-and-churn" | "io-and-churn") {
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "persona-repository-access", enabled: true }, "PUT");
    const sessionId = await dispatch(dashboard, daemon);
    const session = (await api<Array<{ id: string; cwd: string; agentSessionId?: string }>>(daemon, "/api/sessions"))
      .find(row => row.id === sessionId)!;
    const checkout = realpathSync(session.cwd);
    seedEvidence(daemon, session.agentSessionId ?? sessionId, checkout, PNG);
    if (initialFault === "changed-image") writeFileSync(join(checkout, ITEM_NAME), INTACT_PNG);
    // The fake repository reviewer approves this replacement line after a successful retry.
    writeFileSync(join(checkout, "submitted.txt"), "later checkout");
    const version = await publishWorkflow(daemon, false, "read", "E2E_QUERY_SNAPSHOTS");
    const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
      workflowVersionId: version, sessionId, deliveryMode: "preview",
    });
    const fault = join(daemon.home, "capture-space-fault");
    if (initialFault.endsWith("churn")) writeFileSync(fault, initialFault + ":" + checkout);
    if (initialFault === "io" || initialFault === "promote-io") writeFileSync(fault, initialFault);
    const requestId = "capture-with-registered-evidence";
    const { run, submission } = await api<Pick<WorkflowRunDetail, "run"> & { submission: { id: string } }>(
      daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId });
    const path = `/api/workflow-runs/${run.id}`;
    const detail = () => api<WorkflowRunDetail>(daemon, path);
    const pending = join(daemon.home, "workflow-repositories", "pending");
    await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
    const header = dashboard.locator("header.wf-run-head");
    return { header, detail, path, pending, submission, checkout, fault, requestId };
  }

  test("repository change retry keeps both images and completes the original round", async ({ dashboard, daemon }) => {
    const { header, detail, submission, fault } = await submitWithFault(dashboard, daemon, "churn");
    await expect(header).toContainText("Attempt 2 changed input: worktree directory change time");
    const retry = header.getByRole("button", { name: "Retry repository capture" });
    await expect(retry).toBeEnabled();
    const before = await detail();
    expect(before.run.gateState).toMatchObject({ code: "repository_capture_changed" });
    expect(before.attempts).toHaveLength(0);
    await shoot(header, "repository-change-retry");
    unlinkSync(fault);
    writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
    await retry.click();
    await expect.poll(async () => (await detail()).run.status, { timeout: 40_000 }).toBe("completed");
    const after = await detail();
    expect(after.submissions).toHaveLength(1);
    expect(after.submissions[0]).toMatchObject({ id: submission.id, round: 1, evidence: {
      images: expect.arrayContaining([PNG, INTACT_PNG].map(bytes =>
        expect.objectContaining({ sha256: createHash("sha256").update(bytes).digest("hex") }))),
    } });
    expect(after.events.filter(e => e.kind === "capture_resumed")).toHaveLength(1);
    await expectSnapshotCleanup(daemon);
  });

  test("a concurrent checkout change keeps the disk-space remedy and retry on the original submission", async ({ dashboard, daemon }) => {
    const { header, detail, submission, fault } = await submitWithFault(dashboard, daemon, "write-and-churn");
    await expect(header).toContainText("Free space on the Mission Control data volume");
    await expect(header).toContainText("worktree directory change time");
    await expect(header).not.toContainText("private write details");
    const retry = header.getByRole("button", { name: "Retry repository capture" });
    await expect(retry).toBeEnabled();
    const blocked = await detail();
    expect(blocked.run.gateState).toMatchObject({ code: "ENOSPC" });
    expect(blocked.attempts).toHaveLength(0);
    expect(recoveryChoicesFor(blocked)?.ask?.context).toContain("Free space on the Mission Control data volume");
    await shoot(header, "concurrent-space-and-checkout");
    unlinkSync(fault);
    writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
    await retry.click();
    await expect.poll(async () => (await detail()).run.status, { timeout: 40_000 }).toBe("completed");
    const after = await detail();
    expect(after.submissions).toHaveLength(1);
    expect(after.submissions[0]).toMatchObject({ id: submission.id, round: 1 });
    expect(after.events.filter(e => e.kind === "capture_resumed")).toHaveLength(1);
    await expectSnapshotCleanup(daemon);
  });

  for (const [mode, title, image] of [
    ["io", "EIO on a stable checkout identifies the snapshot write failure and refuses reserved retry", "stable-snapshot-write"],
    ["io-and-churn", "EIO with concurrent checkout churn shows both causes and refuses reserved retry", "concurrent-snapshot-write"],
    ["promote-io", "EIO during promotion identifies the snapshot write failure and refuses reserved retry", "promotion-snapshot-write"],
  ] as const) test(title, async ({ dashboard, daemon }) => {
    const { header, detail, path, submission } = await submitWithFault(dashboard, daemon, mode);
    const message = "Repository snapshot write failed. Check that Mission Control can write to its data volume before capturing again."
      + (mode === "io-and-churn" ? " Concurrent checkout change detected (worktree directory change time)." : "");
    await expect(header).toContainText(message);
    if (mode === "promote-io") await expect.poll(() => daemon.readLog()).toContain("event=repository_promote error=EIO");
    await expect(header).not.toContainText(/private I\/O details|private promotion details|promotion\.tmp/);
    await expect(header.getByRole("button", { name: "Retry repository capture" })).toHaveCount(0);
    const before = await detail();
    expect(before.run).toMatchObject({ status: "blocked", currentPhase: "capture_error" });
    expect(before.run.gateState).toEqual({ code: "repository_capture_unavailable", error: message });
    expect(before.binding.state).toBe("active");
    expect(before.submissions.at(-1)).toMatchObject({ id: submission.id, status: "failed", triggerSource: "manual", mode: "full_workflow" });

    const retry = await dashboard.request.post(daemon.baseURL + path + "/resubmit", {
      data: { requestId: "retry-after-eio", captureSubmissionId: submission.id },
    });
    expect(retry.status()).toBe(409);
    expect(await retry.json()).toMatchObject({ code: "workflow_conflict" });
    const after = await detail();
    expect(after.run).toEqual(before.run);
    expect(after.submissions).toEqual(before.submissions);
    expect(after.events.filter(event => event.kind === "capture_resumed")).toHaveLength(0);
    await shoot(header, image);
  });

  for (const legacy of [false, true]) {
    test(legacy ? "a legacy capture without a recorded confirmation can confirm its final snapshot after retry"
      : "retry honors Review it anyway on the last repair round after ENOSPC", async ({ dashboard, daemon }) => {
      await api(daemon, "/api/feature-flags", { kind: "flag", id: "persona-repository-access", enabled: true }, "PUT");
      await api(daemon, "/api/workflows/config", { liveEnabled: true, repoAllowlist: [daemon.repo] }, "PUT");
      const sessionId = await dispatch(dashboard, daemon);
      const session = (await api<Array<{ id: string; cwd: string }>>(daemon, "/api/sessions")).find(s => s.id === sessionId)!;
      writeFileSync(join(session.cwd, "submitted.txt"), "submitted working line");
      writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
      const version = await publishWorkflow(daemon, false, "read", "E2E_QUERY_SNAPSHOTS");
      const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
        workflowVersionId: version, sessionId, deliveryMode: "live", maxRepairRounds: 1,
      });
      const { run } = await api<Pick<WorkflowRunDetail, "run">>(daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: "first" });
      const path = `/api/workflow-runs/${run.id}`;
      const detail = () => api<WorkflowRunDetail>(daemon, path);
      await expect.poll(async () => (await detail()).run.currentPhase).toBe("persona_feedback");
      const refused = await dashboard.request.post(daemon.baseURL + path + "/resubmit", { data: { requestId: "unchanged" } });
      expect(await refused.json()).toMatchObject({ code: "workflow_unchanged_repository" });

      const fault = join(daemon.home, "capture-space-fault");
      writeFileSync(fault, "write");
      await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
      const header = dashboard.locator("header.wf-run-head");
      await header.getByRole("button", { name: "Review it anyway" }).click();
      const confirmation = dashboard.getByRole("dialog", { name: "Review unchanged work" });
      await dashboard.mouse.move(0, 0);
      await expect(dashboard.getByRole("tooltip")).toHaveCount(0);
      if (!legacy) await shoot(confirmation, "confirm-unchanged-review");
      await confirmation.getByRole("button", { name: "Review it anyway" }).click();
      await expect(header.getByRole("button", { name: "Retry repository capture" })).toBeVisible();
      const blocked = await detail();
      expect(blocked.run.gateState).toMatchObject({ code: "ENOSPC" });
      expect(blocked.submissions).toHaveLength(2);
      const reserved = blocked.submissions[1]!;
      expect(reserved).toMatchObject({ round: 2, status: "failed" });
      if (legacy) {
        // Older daemons reserved this round without recording the operator's choice.
        const changed = withDaemonDb(daemon, db => db.prepare(`UPDATE workflow_events
          SET payload_json = json_remove(payload_json, '$.allowUnchanged')
          WHERE run_id = ? AND event_kind = 'submission_created' AND json_extract(payload_json, '$.submissionId') = ?`)
          .run(run.id, reserved.id).changes);
        expect(changed).toBe(1);
      }

      unlinkSync(fault);
      await dashboard.reload();
      await header.getByRole("button", { name: "Retry repository capture" }).click();
      if (legacy) {
        await header.getByRole("button", { name: "Review this snapshot anyway" }).click();
        const dialog = dashboard.getByRole("dialog", { name: "Submit unchanged evidence" });
        await dashboard.mouse.move(0, 0);
        await expect(dashboard.getByRole("tooltip")).toHaveCount(0);
        await shoot(dialog, "confirm-existing-snapshot-at-limit");
        await dialog.getByRole("button", { name: "Submit unchanged" }).click();
        await expect.poll(async () => (await detail()).events.filter(e => e.kind === "resubmit_unchanged_confirmed")).toHaveLength(1);
      } else {
        await expect.poll(async () => (await detail()).events.filter(e => e.kind === "submission_captured")).toHaveLength(2);
      }
      const recovered = await detail();
      expect(recovered.submissions.map(s => s.id)).toEqual(blocked.submissions.map(s => s.id));
      expect(recovered.run.maxRepairRounds).toBe(1);
      expect(recovered.submissions[1]!.repositoryFingerprint).toBe(recovered.submissions[0]!.repositoryFingerprint);
      const expected = legacy ? "resubmit_unchanged_confirmed" : "submission_captured";
      expect(recovered.events.filter(e => e.kind === expected).at(-1)?.payload).toMatchObject({ submissionId: reserved.id });
      expect(recovered.events.some(e => e.kind === "resubmit_refused_unchanged")).toBe(legacy);
      await expect.poll(async () => (await detail()).attempts.find(a => a.submissionId === reserved.id && a.nodeId === "reviewer")?.state).toBe("completed");
      await expectSnapshotCleanup(daemon);
    });
  }

  for (const [recovery, title] of [
    ["retry", "retries the same round with its reserved images"],
    ["parked retry", "retries its original capture after an over-budget fresh request without a grant"],
    ["direct grant", "publishes one fresh snapshot after a grant"],
    ["parked grant", "publishes one readable snapshot after a grant from parked round_limit"],
  ] as const) {
    test(`session capture at the repair limit ${title}`, async ({ dashboard, daemon }) => {
      test.setTimeout(120_000);
      await api(daemon, "/api/feature-flags", { kind: "flag", id: "persona-repository-access", enabled: true }, "PUT");
      await api(daemon, "/api/workflows/config", { liveEnabled: true, repoAllowlist: [daemon.repo] }, "PUT");
      const sessionId = await dispatch(dashboard, daemon);
      const session = (await api<Array<{ id: string; cwd: string; agentSessionId?: string }>>(daemon, "/api/sessions"))
        .find(row => row.id === sessionId)!;
      const checkout = realpathSync(session.cwd);
      writeFileSync(join(checkout, "submitted.txt"), "submitted working line");
      writeFileSync(join(checkout, ".gitignore"), `\nintact-evidence.png\n${ITEM_NAME}\n`, { flag: "a" });
      const version = await publishWorkflow(daemon, true, "read", "E2E_QUERY_SNAPSHOTS");
      const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
        workflowVersionId: version, sessionId, deliveryMode: "live", maxRepairRounds: 1,
      });
      const { run } = await api<Pick<WorkflowRunDetail, "run">>(daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: "first-round" });
      const path = `/api/workflow-runs/${run.id}`;
      const detail = () => api<WorkflowRunDetail>(daemon, path);
      const captures = (result: WorkflowRunDetail) => result.events.filter(e => e.kind === "submission_captured");
      await expect.poll(async () => captures(await detail()).length).toBe(1);
      const initial = await detail();
      expect(initial.repositoryReview?.snapshot?.digest).toMatch(/^[a-f0-9]{64}$/);
      const fault = join(daemon.home, "capture-space-fault");
      writeFileSync(fault, "promote");
      // Round 1's review is running now: a direct SQLite seed would race its writes, and the
      // daemon, which waits on no lock, would strand that attempt with "database is locked".
      writeFileSync(join(checkout, "intact-evidence.png"), INTACT_PNG);
      writeFileSync(join(checkout, ITEM_NAME), PNG);
      await registerEvidence(daemon, sessionId, checkout, [
        { clientItemId: "phase1-intact-capture", path: "intact-evidence.png", caption: "The screenshot that stays intact" },
        { clientItemId: ITEM_CLIENT_ID, path: ITEM_NAME, caption: "The screenshot round 2 reserves" },
      ]);
      writeFileSync(join(checkout, "submitted.txt"), "later checkout");
      writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
      await expect.poll(async () => (await detail()).run.currentPhase, { timeout: 75_000 }).toBe("capture_error");
      const blocked = await detail();
      expect(blocked.run).toMatchObject({ status: "blocked", gateState: { code: "ENOSPC" }, maxRepairRounds: 1 });
      expect(blocked.submissions).toHaveLength(2);
      const failed = blocked.submissions[1]!;
      expect(failed).toMatchObject({ triggerSource: "session", round: 2, status: "failed" });
      expect(blocked.summary.recovery?.resubmit?.captureSubmissionId).toBe(failed.id);
      const images = (result: WorkflowRunDetail) => result.evidenceImages?.find(row => row.submissionId === failed.id)?.images;
      const reserved = images(blocked);
      expect(reserved?.map(item => item.sha256).sort()).toEqual([PNG, INTACT_PNG].map(bytes => createHash("sha256").update(bytes).digest("hex")).sort());
      expect(captures(blocked)).toEqual(captures(initial));
      unlinkSync(fault);
      let request: { requestId: string; captureSubmissionId?: string };
      const grant = recovery === "direct grant" || recovery === "parked grant";
      if (recovery === "parked grant" || recovery === "parked retry") {
        const refused = await dashboard.request.post(daemon.baseURL + path + "/resubmit", { data: { requestId: "over-budget" } });
        expect(refused.status()).toBe(409);
        expect(await refused.json()).toMatchObject({ code: "workflow_round_limit" });
        const parked = await detail();
        expect(parked.run).toMatchObject({ status: "blocked", currentPhase: "round_limit",
          gateState: { parkedPhase: "capture_error", captureFailure: { code: "ENOSPC" } } });
        expect(parked.summary.recovery?.resubmit?.captureSubmissionId).toBe(failed.id);
        expect(parked.submissions.map(s => s.id)).toEqual(blocked.submissions.map(s => s.id));
        expect(captures(parked)).toEqual(captures(blocked));
      }
      if (recovery === "parked grant") {
        await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
        const header = dashboard.locator("header.wf-run-head");
        await expect(header.locator("button.btn-primary")).toHaveText("Retry repository capture");
        const grantRounds = header.getByRole("button", { name: "Grant 2 more rounds" });
        await expect(grantRounds).toBeEnabled();
        await shoot(header, "parked-capture-retry-and-grant");
        await grantRounds.click();
        const dialog = dashboard.getByRole("dialog");
        await dialog.getByRole("button", { name: "Grant the rounds" }).click();
        const start = header.getByRole("button", { name: "Start repair round 3" });
        await expect(start).toBeEnabled();
        await expect(grantRounds).toHaveCount(0);
        await expect(header.locator("button.btn-primary")).toHaveText("Retry repository capture");
        expect((await detail()).submissions.map(s => s.id)).toEqual(blocked.submissions.map(s => s.id));
        await start.click();
        await dialog.getByLabel("Choose workflow evidence images").setInputFiles({
          name: "fresh-review.png", mimeType: "image/png", buffer: INTACT_PNG,
        });
        await dialog.getByLabel("Caption for fresh-review.png").fill("New evidence after the grant");
        const submitted = dashboard.waitForResponse(r => r.url() === daemon.baseURL + path + "/resubmit" && r.request().method() === "POST");
        await dialog.getByRole("button", { name: "Start round 3" }).click();
        const response = await submitted;
        expect(response.ok()).toBe(true);
        request = response.request().postDataJSON();
        expect(request.captureSubmissionId).toBeUndefined();
      } else if (grant) {
        request = { requestId: "fresh-after-grant" };
        await api(daemon, path + "/grant-rounds", { requestId: "grant-one-round", rounds: 1 });
        await api(daemon, path + "/resubmit", request);
      } else {
        await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
        const header = dashboard.locator("header.wf-run-head");
        const retry = header.getByRole("button", { name: "Retry repository capture" });
        await expect(retry).toBeEnabled();
        await expect(header.locator("p.wf-run-refused")).toHaveText(
          "The filesystem ran out of space while writing the repository snapshot. Free space on the Mission Control data volume, then retry capture.");
        await shoot(header, recovery === "parked retry" ? "session-ENOSPC-after-round-limit" : "session-ENOSPC-at-repair-limit");
        const response = dashboard.waitForResponse(r => r.url() === daemon.baseURL + path + "/resubmit" && r.request().method() === "POST");
        await retry.click();
        const retried = await response;
        expect(retried.ok()).toBe(true);
        request = retried.request().postDataJSON();
        expect(request).toMatchObject({ captureSubmissionId: failed.id });
      }
      // The fixture reviewer approves only after reading the replacement line through the snapshot.
      await expect.poll(async () => (await detail()).run.status).toBe("completed");
      const recovered = await detail();
      expect(recovered.repositoryReview?.snapshot?.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(recovered.repositoryReview?.snapshot?.digest).not.toBe(initial.repositoryReview?.snapshot?.digest);
      expect(recovered.run.maxRepairRounds).toBe(recovery === "parked grant" ? 3 : grant ? 2 : 1);
      expect(recovered.submissions).toHaveLength(grant ? 3 : 2);
      const latest = recovered.submissions.at(-1)!;
      if (grant) {
        expect(latest).toMatchObject({ triggerSource: "manual", round: 3 });
        expect(latest.id).not.toBe(failed.id);
        if (recovery === "parked grant") {
          expect(recovered.evidenceImages?.find(group => group.submissionId === latest.id)?.images).toContainEqual(
            expect.objectContaining({ caption: "New evidence after the grant", sha256: createHash("sha256").update(INTACT_PNG).digest("hex") }));
          expect(images(recovered)).toEqual(reserved);
        }
        const review = recovered.attempts.find(a => a.submissionId === latest.id && a.nodeId === "reviewer");
        expect(Object.values(recovered.repositoryReview?.citations ?? {})).toContainEqual(expect.objectContaining({
          attemptId: review?.id, operation: "read", path: "submitted.txt", snapshotDigest: recovered.repositoryReview?.snapshot?.digest,
        }));
      } else {
        expect(latest).toMatchObject({ id: failed.id, triggerSource: "session", round: failed.round });
        expect(images(recovered)).toEqual(reserved);
        expect(latest.evidence).toMatchObject({ images: reserved?.map(({ id, sha256 }) => expect.objectContaining({ id, sha256 })) });
      }
      expect(captures(recovered)).toHaveLength(2);
      expect(captures(recovered)[1]?.payload).toMatchObject({ submissionId: latest.id });
      const replay = await api<{ idempotent: boolean }>(daemon, path + "/resubmit", request);
      expect(replay.idempotent).toBe(true);
      const final = await detail();
      expect(final.submissions.map(s => s.id)).toEqual(recovered.submissions.map(s => s.id));
      expect(captures(final)).toEqual(captures(recovered));
      expect(readdirSync(join(daemon.home, "workflow-repositories", "pending"))).toEqual([]);
      await expectSnapshotCleanup(daemon);
    });
  }

  test("guard and partial ENOSPC explain the block and retry the original submission", async ({ dashboard, daemon }) => {
    const { header, detail, path, pending, submission, checkout, fault, requestId } = await submitWithFault(dashboard, daemon, "changed-image");
    // A fresh-round confirmation owns a draft for this binding. Dismiss it without
    // submitting, then retry the existing reservation as another client could.
    const draftName = "next-review.png";
    const draftCaption = "Keep this screenshot for the next review";
    await header.getByRole("button", { name: "Preview fresh evidence" }).click();
    const dialog = dashboard.getByRole("dialog");
    await dialog.getByLabel("Choose workflow evidence images").setInputFiles({
      name: draftName, mimeType: "image/png", buffer: PNG,
    });
    const caption = dialog.getByLabel(`Caption for ${draftName}`);
    await caption.fill(draftCaption);
    await expect(dialog.getByRole("button", { name: "Preview fresh evidence" })).toBeEnabled();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    writeFileSync(join(checkout, ITEM_NAME), PNG);
    writeFileSync(fault, "guard");
    const refused = await dashboard.request.post(daemon.baseURL + path + "/resubmit", { data: { requestId } });
    expect(await refused.text()).toContain("Free space on the Mission Control data volume");
    const retry = header.getByRole("button", { name: "Retry repository capture" });
    const reservations = () => withDaemonDb(daemon, db => db.prepare(
      `SELECT r.staging_id, s.client_item_id, s.sha256 FROM workflow_evidence_reservations r
       JOIN workflow_evidence_staging s ON s.id = r.staging_id
       WHERE r.submission_id = ? ORDER BY r.staging_id`,
    ).all(submission.id));
    const frozenImages = () => withDaemonDb(daemon, db => db.prepare(
      "SELECT staging_id, id, sha256 FROM workflow_submission_images WHERE submission_id = ? ORDER BY staging_id",
    ).all(submission.id));
    const original = reservations();
    expect(original).toEqual([
      { staging_id: "e2e-capture-intact", client_item_id: "phase1-intact-capture", sha256: createHash("sha256").update(INTACT_PNG).digest("hex") },
      { staging_id: "e2e-capture-stale", client_item_id: ITEM_CLIENT_ID, sha256: createHash("sha256").update(PNG).digest("hex") },
    ]);
    let beforeRecovery: ReturnType<typeof frozenImages> = [];
    for (const [code, explanation, failures, nextFault] of [
      ["artifact_storage_space", "would leave too little free disk space", 1, "write"],
      ["ENOSPC", "ran out of space while writing", 2, "promote"],
      ["ENOSPC", "ran out of space while writing", 3, null],
    ] as const) {
      await expect.poll(async () => (await detail()).events.filter(e => e.kind === "capture_error").length).toBe(failures);
      await expect(header).toContainText(explanation);
      await expect(header).toContainText("Free space on the Mission Control data volume");
      await expect(retry).toBeEnabled();
      const blocked = await detail();
      expect(blocked.run).toMatchObject({ status: "blocked", currentPhase: "capture_error", gateState: { code } });
      expect(blocked.events.filter(e => e.kind === "capture_error").at(-1)?.payload).toMatchObject({ code, submissionId: submission.id });
      expect(blocked.submissions).toHaveLength(1);
      expect(blocked.attempts).toHaveLength(0);
      await expect.poll(() => readdirSync(pending)).toEqual([]);
      expect(readFileSync(join(checkout, "submitted.txt"), "utf8")).toBe("later checkout");
      await dashboard.mouse.move(0, 0);
      await expect(dashboard.getByRole("tooltip")).toHaveCount(0);
      expect(reservations()).toEqual(original);
      if (nextFault === null) {
        // Images have been frozen by the time the promotion-intent write fails.
        beforeRecovery = frozenImages();
        expect(beforeRecovery.map(({ staging_id, sha256 }) => ({ staging_id, sha256 }))).toEqual(
          original.map(({ staging_id, sha256 }) => ({ staging_id, sha256 })),
        );
        expect(daemon.readLog()).toContain("event=repository_promote error=ENOSPC");
      }
      await shoot(header, nextFault === null ? "repository-promotion-ENOSPC" : `repository-${code}`);
      if (nextFault) writeFileSync(fault, nextFault);
      else unlinkSync(fault);
      await retry.click();
    }
    await expect.poll(async () => (await detail()).events.filter(e => e.kind === "submission_captured").length).toBe(1);
    await api(daemon, path + "/resubmit", { requestId });
    const recovered = await detail();
    expect(recovered.submissions).toHaveLength(1);
    expect(recovered.submissions[0]).toMatchObject({ id: submission.id, round: 1 });
    expect(reservations()).toEqual(original);
    expect(frozenImages()).toEqual(beforeRecovery);
    const images = recovered.submissions[0]?.evidence;
    expect(images).toMatchObject({ images: expect.arrayContaining(beforeRecovery.map(({ id, sha256 }) =>
      expect.objectContaining({ id, sha256 }))) });
    expect(images).toHaveProperty("images.length", 2);
    expect(recovered.events.filter(e => e.kind === "capture_resumed")).toHaveLength(4);
    writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
    await header.getByRole("button", { name: "Preview this review again" }).click();
    await expect(caption).toBeVisible();
    await expect(caption).toHaveValue(draftCaption);
    await shoot(dialog, "repository-retry-preserves-draft");
    expect(readdirSync(pending)).toEqual([]);
    await expectSnapshotCleanup(daemon);
  });
});
