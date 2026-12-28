import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { WORKFLOW_DECISION_RECORDING_FLAG } from "../../src/shared/feature-flag-registry.ts";
import { WORKFLOW_DECISION_CHANNEL_UNAVAILABLE } from "../../src/shared/session-control-authorization.ts";
import { _electron as electron } from "playwright";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { storedDecisionVerified } from "../fixtures/desktop-decision-bridge.ts";

test("a trusted desktop click records the exact workflow decision once", async ({ daemon }) => {
  test.skip(process.platform !== "darwin", "the sandboxed desktop fixture requires the macOS GUI");
  await daemon.crash();
  const authorizationModule = join(daemon.home, "workflow-decision-authorization.cjs");
  buildSync({
    stdin: {
      contents: 'export * from "./src/main/session-control-authorization.ts"; export * from "./src/main/dashboard-click-ipc.ts";',
      resolveDir: process.cwd(), loader: "ts",
    },
    outfile: authorizationModule, bundle: true, platform: "node", format: "cjs",
  });
  const app = await electron.launch({
    args: [fileURLToPath(new URL("../fixtures/desktop-session-control.cjs", import.meta.url)), authorizationModule],
  });
  try {
    const page = await app.firstWindow();
    const daemonPid = await app.evaluate(async (_electron, config) =>
      (globalThis as unknown as { startControlDaemon(config: unknown): Promise<number> }).startControlDaemon(config),
    daemon.desktopLaunchConfig());
    await expect.poll(async () => {
      const response = await fetch(`${daemon.baseURL}/api/health`).catch(() => null);
      return response?.ok ? (await response.json()).pid : null;
    }).toBe(daemonPid);
    // A daemon the app started has the private channel, so it says so and the dashboard does not
    // warn that an answer goes to the session only.
    expect((await (await fetch(`${daemon.baseURL}/api/health`)).json()).workflowDecisionChannel).toBe(true);
    const session = await dispatch(daemon, "Hand-back verification");
    const reviewer = await api(daemon, "/api/personas", {
      name: "Hand-back reviewer", guidanceMarkdown: "# Review\n\nE2E_FAIL_VERDICT",
    });
    const { workflow } = await api(daemon, "/api/workflows", {
      name: "Hand-back review",
      draft: {
        nodes: [
          { id: "session", kind: "session", position: { x: 0, y: 0 } },
          { id: "judge", kind: "persona", personaId: reviewer.id, position: { x: 220, y: 0 } },
          { id: "end", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
        ],
        edges: [
          { id: "submit", source: "session", sourcePort: "submitted", target: "judge", targetPort: "activate" },
          { id: "accept", source: "judge", sourcePort: "pass", target: "end", targetPort: "terminal" },
          { id: "repair", source: "judge", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        ],
      },
    });
    const { version } = await api(daemon, `/api/workflows/${workflow.id}/publish`, { expectedDraftRevision: 1 });
    const binding = await api(daemon, "/api/workflow-bindings", {
      workflowVersionId: version.id, sessionId: session.id, deliveryMode: "preview",
    });
    const { run } = await api(daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: "hand-back-initial" });
    const runPath = `/api/workflow-runs/${run.id}`;
    await expect.poll(async () => (await api(daemon, runPath)).run.status).toBe("waiting_for_session");
    const decision = "Recover the pre-upgrade non-empty remnant manually. Keep automatic recovery for new leases.";
    const endpoint = `${daemon.baseURL}${runPath}/record-decision`;
    const direct = (body: unknown) => fetch(endpoint, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const entries = async () => (await api(daemon, runPath)).events.filter((event: { kind: string }) =>
      event.kind === "operator_decision_recorded");
    // On by default: start from an operator's explicit off, then switch it on.
    await api(daemon, "/api/feature-flags", { kind: "flag", id: WORKFLOW_DECISION_RECORDING_FLAG, enabled: false }, "PUT");
    await page.goto(`${daemon.baseURL}/#/runs/${run.id}`);
    await page.getByRole("tab", { name: /^Intent/ }).click();
    const decisionBox = page.getByRole("textbox", { name: "Decision for this run" });
    await expect(decisionBox).toHaveCount(0);
    const previewOff = await direct({ requestId: crypto.randomUUID(), decision });
    expect(previewOff.status).toBe(403);
    expect(await previewOff.json()).toMatchObject({ error: "Workflow decision recording is turned off in Settings > Feature flags" });
    expect(await entries()).toHaveLength(0);

    await api(daemon, "/api/feature-flags", { kind: "flag", id: WORKFLOW_DECISION_RECORDING_FLAG, enabled: true }, "PUT");
    await page.reload();
    await page.getByRole("tab", { name: /^Intent/ }).click();
    await decisionBox.fill(decision);
    const record = page.getByRole("button", { name: "Record decision", exact: true });
    await record.evaluate((button: HTMLButtonElement) => button.click());
    await expect(page.getByRole("alert").filter({ hasText: "Record this decision from" })).toBeVisible();
    expect(await entries()).toHaveLength(0);

    await page.route(endpoint, route => route.continue({
      postData: { ...route.request().postDataJSON(), decision: "Change the decision text" },
    }), { times: 1 });
    const tamperedResponse = page.waitForResponse(response => response.url() === endpoint);
    await record.click();
    expect((await tamperedResponse).status()).toBe(403);
    await expect(page.getByRole("alert").filter({ hasText: "Record this decision from" })).toBeVisible();
    expect(await entries()).toHaveLength(0);

    const posted = page.waitForRequest(request => request.url() === endpoint && request.method() === "POST");
    await record.click();
    await expect(page.getByRole("status").filter({ hasText: "Decision recorded." })).toBeVisible();
    const request = (await posted).postDataJSON();
    expect((await direct(request)).status).toBe(403);
    const events = await entries();
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ decisionId: request.requestId, answer: decision, scope: { runId: run.id } });
    if (process.env.MC_E2E_EVIDENCE === "1") {
      const directory = artifactsDir("workflow-operator-decision");
      mkdirSync(directory, { recursive: true });
      await page.getByRole("tabpanel", { name: /^Intent/ })
        .screenshot({ path: join(directory, "recorded-decision.png") });
    }

    const question = "Which recovery behavior applies to newly identified leases?";
    const response = "Recover newly identified leases automatically.";
    const filed = await fetch(`${daemon.baseURL}/mcp/reviews`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
      body: JSON.stringify({ env: {}, sessionId: session.id, cwd: session.cwd, kind: "input",
        title: question, body: question, workflowDecisionEligible: true }),
    });
    expect(filed.ok).toBe(true);
    const { id } = await filed.json();
    const inbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(async () => {
      if (!(await inbox.isVisible())) await page.locator("button.pulse-seg", { hasText: "to answer" }).click({ timeout: 3000 });
      await expect(inbox).toBeVisible({ timeout: 3000 });
    }).toPass({ timeout: 30_000 });
    const answerField = inbox.getByPlaceholder("Your answer…");
    await answerField.fill(response);
    await expect(inbox.getByText("not recorded as a workflow decision")).toHaveCount(0);
    await answerField.press("Meta+Enter");
    await expect(answerField).toBeHidden();
    // Accepted by the daemon after the shell confirmed the click, and recorded as a verified decision.
    expect(await api(daemon, `/api/reviews/${id}`)).toMatchObject({ status: "answered", response });
    expect(storedDecisionVerified(daemon, id)).toBe(true);
    const answers = await api(daemon, `/api/sessions/${encodeURIComponent(session.id)}/workflow-input-decisions`);
    expect(answers).toEqual(expect.arrayContaining([expect.objectContaining({ reviewId: id, answer: response })]));

    const unverified = await fetch(`${daemon.baseURL}/mcp/reviews`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
      body: JSON.stringify({ env: {}, sessionId: session.id, cwd: session.cwd, kind: "input",
        title: "Report the recovery outcome", body: "Report what happened", workflowDecisionEligible: true }),
    });
    expect(unverified.ok).toBe(true);
    const { id: unverifiedId } = await unverified.json();
    const resolveUrl = `${daemon.baseURL}/api/reviews/${unverifiedId}/resolve`;
    const refuseVerification = () => page.route(resolveUrl, route => route.fulfill({ status: 409, json: {
      code: "workflow_decision_channel_unavailable",
      error: WORKFLOW_DECISION_CHANNEL_UNAVAILABLE,
    } }), { times: 1 });
    await refuseVerification();
    await expect(async () => {
      if (!(await inbox.isVisible())) await page.locator("button.pulse-seg", { hasText: "to answer" }).click({ timeout: 3000 });
      await expect(inbox).toBeVisible({ timeout: 3000 });
    }).toPass({ timeout: 30_000 });
    await answerField.fill("Recovery completed.");
    await inbox.getByRole("button", { name: "Send answer", exact: true }).click();
    await expect(inbox.getByRole("alert")).toContainText("cannot verify a workflow decision");
    await expect(answerField).toHaveValue("Recovery completed.");
    if (process.env.MC_E2E_EVIDENCE === "1") {
      await inbox.getByRole("region", { name: "Selected item" })
        .screenshot({ path: join(artifactsDir("workflow-operator-decision"), "standalone-answer-choice.png") });
    }
    await answerField.fill("Recovery completed with a manual check.");
    const sendToSession = inbox.getByRole("button", { name: "Send answer to session only" });
    await expect(sendToSession).toHaveCount(0);
    await refuseVerification();
    await inbox.getByRole("button", { name: "Send answer", exact: true }).click();
    await expect(sendToSession).toBeVisible();
    const send = page.waitForRequest(resolveUrl);
    await sendToSession.click();
    const sent = (await send).postDataJSON();
    expect(sent).not.toHaveProperty("workflowDecisionRequestId");
    expect(sent.response).toBe("Recovery completed with a manual check.");
    await expect(answerField).toBeHidden();
    expect(await api(daemon, `/api/sessions/${encodeURIComponent(session.id)}/workflow-input-decisions`)).toEqual(answers);

    // An external handoff is supplied by a daemon orchestrator. Seed its durable pin on this
    // existing preview so the real Runs page reads the recovery action after Persona feedback.
    // A real pin is the ensemble's full snapshot commit, and resubmission compares it exactly with
    // the checkout's full HEAD; the captured evidence keeps `rev-parse --short HEAD`, so seeding
    // that abbreviation made every resubmit refuse with workflow_artifact_mismatch.
    const expectedHeadSha = execFileSync("git", ["-C", session.cwd!, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    withDaemonDb(daemon, db => {
      db.prepare("UPDATE workflow_runs SET trigger_source = 'ensemble', current_phase = 'persona_feedback' WHERE id = ?").run(run.id);
      db.prepare("INSERT INTO workflow_events (run_id, ts, event_kind, payload_json) VALUES (?, ?, 'external_expectation_pinned', ?)")
        .run(run.id, Date.now(), JSON.stringify({ expectedHeadSha, requireCleanWorktree: true }));
    });
    await page.goto(`${daemon.baseURL}/#/runs/${run.id}`);
    await expect(page.getByRole("button", { name: "Preview fresh evidence" })).toBeVisible();
    const refreshed = await api(daemon, `${runPath}/resubmit`, { requestId: "capture-late-decisions" });
    expect(refreshed.submission.context.operatorAnswers).toHaveLength(2);
    await page.reload();
    const intentTab = page.getByRole("tab", { name: /^Intent/ });
    await expect(intentTab).toContainText(String(refreshed.submission.context.humanDecisions.length + 2));
    await intentTab.click();
    const intent = page.getByRole("tabpanel", { name: /^Intent/ });
    await intent.locator("summary").filter({ hasText: "Human decisions and rationale" }).click();
    await expect(intent.getByText(decision, { exact: true })).toBeVisible();
    await expect(intent.getByText(response, { exact: true })).toBeVisible();
    await expect(intent.getByText("Recorded on this run", { exact: false })).toBeVisible();
    await expect(intent.getByText("Input review answer", { exact: false })).toBeVisible();
    if (process.env.MC_E2E_EVIDENCE === "1") {
      await intent.screenshot({ path: join(artifactsDir("workflow-operator-decision"), "captured-operator-decisions.png") });
    }
  } finally {
    await app.close();
  }
});
