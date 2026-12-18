import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { openFeatureFlagsAdvanced } from "../fixtures/feature-flags-advanced.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

const EVIDENCE = artifactsDir("workflow-pr-draft-preflight");

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, fullPage: true });
  console.log(`CAPTURED e2e/.artifacts/workflow-pr-draft-preflight/${name}.png`);
}

async function api<T>(
  daemon: DaemonHandle,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

async function enablePullRequestWritingPreview(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await openFeatureFlagsAdvanced(page);
  const toggle = page.getByRole("button", { name: /^Pull request writing instructions:/ });
  await expect(toggle).toBeVisible({ timeout: 20_000 });
  if ((await toggle.getAttribute("aria-pressed")) !== "true") {
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
  }
}

async function dispatchSession(
  page: Page,
  daemon: DaemonHandle,
  prompt: string,
  branch: string,
  excludeIds: ReadonlySet<string> = new Set(),
): Promise<string> {
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(prompt);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let session: { id: string; state: string; cwd: string; agent: string; agentSessionId: string | null } | undefined;
  await expect
    .poll(async () => {
      const sessions = await api<Array<NonNullable<typeof session>>>(daemon, "/api/sessions");
      const live = sessions.filter((item) => item.state !== "exited" && !excludeIds.has(item.id));
      session = live[live.length - 1];
      return session?.state ?? "";
    }, { message: "dispatched session should settle to idle", timeout: 40_000 })
    .toBe("idle");

  execFileSync("git", ["-C", session!.cwd, "switch", "-q", "-c", branch]);
  writeFileSync(join(session!.cwd, `${branch.replace(/[^a-z0-9]+/gi, "-")}.txt`), `change for ${branch}\n`);
  execFileSync("git", ["-C", session!.cwd, "add", "."]);
  execFileSync("git", [
    "-C",
    session!.cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "-m",
    `Work for ${branch}`,
  ]);

  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const hook = await fetch(`${daemon.baseURL}/hooks/Stop`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token },
    body: JSON.stringify({
      agent: session!.agent,
      sessionId: session!.agentSessionId ?? session!.id,
      cwd: session!.cwd,
    }),
  });
  expect(hook.ok, await hook.text()).toBe(true);
  return session!.id;
}

async function stageDraftAndWaitIdle(daemon: DaemonHandle, sessionId: string, tag: string): Promise<void> {
  // A draft revision keeps the same objective. Otherwise the fake classifier can open
  // an intent review during the retry loop, which correctly pauses automatic resumption.
  const text = `E2E_STEER_KEEP E2E_STAGE_PR_DRAFT:${tag}`;
  const before = (await api<Array<{ id: string; lastActivity: number }>>(daemon, "/api/sessions"))
    .find((s) => s.id === sessionId)?.lastActivity ?? 0;
  await api(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/send`, { text, submit: true });
  await expect
    .poll(async () => {
      const current = (await api<Array<{ id: string; state: string; lastActivity: number }>>(daemon, "/api/sessions"))
        .find((s) => s.id === sessionId);
      return current && current.lastActivity > before ? current.state : "pending";
    }, { message: `session should complete turn for ${text}`, timeout: 40_000 })
    .toBe("idle");
}

async function publishPrWorkflow(daemon: DaemonHandle, name: string): Promise<string> {
  const persona = await api<{ id: string }>(daemon, "/api/personas", {
    name: `${name} reviewer`,
    guidanceMarkdown: `# ${name} reviewer\n\nE2E_PASS_VERDICT`,
    runner: "claude",
    repositoryAccess: "none",
    model: null,
  });
  const action = await api<{ id: string }>(daemon, "/api/session-actions", {
    name: `${name} PR action`,
    description: "Open the pull request for the reviewed work",
    promptMarkdown: "# Pull Request\n\nOpen the pull request for the reviewed work.\n",
    requiredSkillId: null,
    completion: { kind: "pull_request" },
  });
  const created = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name,
    resumptionPolicy: "auto",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 80 } },
        { id: "reviewer", kind: "persona", personaId: persona.id, position: { x: 220, y: 80 } },
        { id: "pr", kind: "session_action", sessionActionId: action.id, position: { x: 440, y: 80 } },
        { id: "end", kind: "end", outcome: "Complete", position: { x: 660, y: 80 } },
      ],
      edges: [
        { id: "e-submit", source: "session", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
        { id: "e-pass", source: "reviewer", sourcePort: "pass", target: "pr", targetPort: "activate" },
        { id: "e-fail", source: "reviewer", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        { id: "e-done", source: "pr", sourcePort: "complete", target: "end", targetPort: "terminal" },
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

interface RunDetailProbe {
  run: { status: string; currentPhase: string };
  summary: { round: number };
  submissions: Array<{ round: number; segment: number; refinementReason: string | null }>;
  deliveries: Array<{ kind: string; state: string; payload: string }>;
}

test("PR draft preflight needs_changes delivers findings, recovers automatically without operator action, and escalates cleanly when exhausted", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(240_000);

  await api(daemon, "/api/workflows/config", { liveEnabled: true, repoAllowlist: [daemon.repo] }, "PUT");
  await enablePullRequestWritingPreview(dashboard, daemon);
  const versionId = await publishPrWorkflow(daemon, "E2E PR draft preflight");

  // --- Scenario 1: Repairable preflight needs_changes -> automatic recovery without operator intervention ---
  const sessionId = await dispatchSession(
    dashboard,
    daemon,
    "Implement the change and prepare a PR draft for preflight.",
    "e2e/pr-preflight-recover",
  );
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: versionId,
    sessionId,
    deliveryMode: "live",
  });
  await stageDraftAndWaitIdle(daemon, sessionId, "E2E_PREFLIGHT_NEEDS_CHANGES");

  const submitted = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: "e2e-pr-preflight-recover-1" },
  );
  const runId = submitted.run.id;

  // Run parks as repairable waiting_for_session / pull_request_draft_preflight (NOT capture_error)
  // and delivers the structured preflight packet automatically.
  await expect
    .poll(async () => {
      const detail = await api<RunDetailProbe>(daemon, `/api/workflow-runs/${runId}`);
      const delivered = detail.deliveries.some(
        (d) => d.kind === "pull_request_draft_preflight" && d.state === "delivered",
      );
      return `${detail.run.status}:${detail.run.currentPhase}:${delivered}`;
    }, { message: "run should park in pull_request_draft_preflight with delivered packet", timeout: 45_000 })
    .toBe("waiting_for_session:pull_request_draft_preflight:true");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  const banner = header.getByRole("status");
  await expect(banner).toBeVisible({ timeout: 20_000 });
  await expect(header).not.toContainText("capture_error");

  const deliveriesTab = dashboard.getByRole("tab", { name: /^Deliveries/ });
  await expect(deliveriesTab).toBeVisible({ timeout: 20_000 });
  await deliveriesTab.click();
  const deliveriesPanel = dashboard.getByRole("tabpanel", { name: /^Deliveries/ });
  await expect(deliveriesPanel).toContainText("PR draft preflight");
  await deliveriesPanel.getByRole("button", { name: "Show packet" }).click();
  await expect(deliveriesPanel).toContainText("Missing Migration Note");
  await shoot(dashboard, "01-preflight-waiting");

  // Agent revises ONLY the staged PR draft (no git changes, no dashboard button clicked).
  await stageDraftAndWaitIdle(daemon, sessionId, "E2E_PREFLIGHT_FIXED");

  // Automatic resumption recaptures segment 1 in round 1, reruns preflight -> pass -> Persona -> PR action.
  await expect
    .poll(async () => {
      const detail = await api<RunDetailProbe>(daemon, `/api/workflow-runs/${runId}`);
      const latest = detail.submissions[detail.submissions.length - 1];
      return `${detail.run.status}:${latest?.round}:${latest?.segment}:${latest?.refinementReason}`;
    }, { message: "revised PR draft should auto-recapture and reach waiting_for_action", timeout: 90_000 })
    .toBe("waiting_for_action:1:1:pull_request_draft_preflight");

  await expect(banner).toContainText("No action needed", { timeout: 20_000 });
  await shoot(dashboard, "02-preflight-recovered");

  // --- Scenario 2: Repeated failures exhaust bounded retries (3) and escalate cleanly ---
  const session2Id = await dispatchSession(
    dashboard,
    daemon,
    "Implement second change to verify bounded preflight escalation.",
    "e2e/pr-preflight-escalate",
    new Set([sessionId]),
  );
  const binding2 = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: versionId,
    sessionId: session2Id,
    deliveryMode: "live",
  });
  await stageDraftAndWaitIdle(daemon, session2Id, "E2E_PREFLIGHT_NEEDS_CHANGES-0");
  const submitted2 = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding2.id}/submit`,
    { requestId: "e2e-pr-preflight-escalate-1" },
  );
  const run2Id = submitted2.run.id;

  // Drive 3 automatic repair attempts that all keep failing preflight.
  for (let retry = 1; retry <= 3; retry += 1) {
    await expect
      .poll(async () => {
        const detail = await api<RunDetailProbe>(daemon, `/api/workflow-runs/${run2Id}`);
        return detail.deliveries.filter(
          (d) => d.kind === "pull_request_draft_preflight" && d.state === "delivered",
        ).length;
      }, { message: `preflight delivery ${retry} should complete`, timeout: 60_000 })
      .toBe(retry);
    await stageDraftAndWaitIdle(daemon, session2Id, `E2E_PREFLIGHT_NEEDS_CHANGES-${retry}`);
  }

  // On the 4th rejection, the run must escalate to blocked / pull_request_draft_preflight_exhausted.
  await expect
    .poll(async () => {
      const detail = await api<RunDetailProbe>(daemon, `/api/workflow-runs/${run2Id}`);
      return `${detail.run.status}:${detail.run.currentPhase}`;
    }, { message: "4th preflight rejection should escalate to pull_request_draft_preflight_exhausted", timeout: 90_000 })
    .toBe("blocked:pull_request_draft_preflight_exhausted");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${run2Id}`);
  const escalatedHeader = dashboard.locator("header.wf-run-head");
  const escalatedBanner = escalatedHeader.getByRole("status");
  await expect(escalatedBanner).toContainText("Your move", { timeout: 20_000 });
  await expect(escalatedBanner).toContainText(
    "Pull request draft preflight stayed unresolved after 3 automatic repair attempts",
  );
  await expect(escalatedBanner).toContainText("Add the required Migration Note section");
  await shoot(dashboard, "03-preflight-escalated");
});

test("unstaged PR draft capture repairs automatically without operator action and renders segment provenance", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(180_000);

  await api(daemon, "/api/workflows/config", { liveEnabled: true, repoAllowlist: [daemon.repo] }, "PUT");
  await enablePullRequestWritingPreview(dashboard, daemon);
  const versionId = await publishPrWorkflow(daemon, "E2E PR draft capture repair");

  const sessionId = await dispatchSession(
    dashboard,
    daemon,
    "Implement the change and complete review.",
    "e2e/pr-capture-repair",
  );
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: versionId,
    sessionId,
    deliveryMode: "live",
  });

  // Submit without staging a PR draft first: capture refuses with pull_request_draft_missing,
  // parks in blocked / pull_request_draft_capture, and automatically delivers the repair packet.
  const submitRes = await fetch(`${daemon.baseURL}/api/workflow-bindings/${binding.id}/submit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "e2e-pr-capture-repair-1" }),
  });
  const submitBody = (await submitRes.json()) as { run?: { id?: string }; error?: string };
  expect(submitRes.status).toBe(202);
  expect(submitBody.run?.id).toBeTruthy();

  const runId = submitBody.run!.id!;
  await expect
    .poll(async () => {
      const detail = await api<RunDetailProbe>(daemon, `/api/workflow-runs/${runId}`);
      const delivered = detail.deliveries.some(
        (d) => d.kind === "pull_request_draft_capture_repair" && d.state === "delivered",
      );
      return `${detail.run.status}:${detail.run.currentPhase}:${delivered}`;
    }, { message: "unstaged draft should park in pull_request_draft_capture with delivered repair packet", timeout: 45_000 })
    .toBe("blocked:pull_request_draft_capture:true");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  await expect(header).toContainText(
    "Automatic pull request draft repair 1 of 3 asks the session to stage the required pull request draft",
    { timeout: 20_000 },
  );
  await expect(header).not.toContainText("capture_error");

  const deliveriesTab = dashboard.getByRole("tab", { name: /^Deliveries/ });
  await expect(deliveriesTab).toBeVisible({ timeout: 20_000 });
  await deliveriesTab.click();
  const deliveriesPanel = dashboard.getByRole("tabpanel", { name: /^Deliveries/ });
  await expect(deliveriesPanel).toContainText("PR draft capture repair");

  // Session stages the required PR draft without any operator dashboard action.
  await stageDraftAndWaitIdle(daemon, sessionId, "E2E_PREFLIGHT_FIXED");

  await expect
    .poll(async () => {
      const detail = await api<RunDetailProbe>(daemon, `/api/workflow-runs/${runId}`);
      const latest = detail.submissions[detail.submissions.length - 1];
      return `${detail.run.status}:${latest?.round}:${latest?.segment}:${latest?.refinementReason}`;
    }, { message: "staging draft should auto-resume same round and reach waiting_for_action", timeout: 90_000 })
    .toBe("waiting_for_action:1:1:pull_request_draft_capture");

  // Reload and verify the repaired segment provenance in the Runs UI DOM.
  await dashboard.reload();
  const contextLine = dashboard.locator(".wf-run-context");
  await expect(contextLine).toContainText("no repair round spent", { timeout: 20_000 });
  await contextLine.getByRole("button", { name: "Why? Explain this round" }).click();
  await expect(contextLine).toContainText(
    "Evidence 2 of round 1, captured after staging the pull request draft. This refinement does not spend a Persona repair round.",
  );
});

test("a Preflight runner crash names its scrubbed cause in the run view, and reviewing again recovers the run", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(180_000);

  await api(daemon, "/api/workflows/config", { liveEnabled: true, repoAllowlist: [daemon.repo] }, "PUT");
  await enablePullRequestWritingPreview(dashboard, daemon);
  const versionId = await publishPrWorkflow(daemon, "E2E PR draft Preflight crash");

  const sessionId = await dispatchSession(
    dashboard,
    daemon,
    "Implement the change and stage a PR draft whose Preflight runner crashes.",
    "e2e/pr-preflight-crash",
  );
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: versionId,
    sessionId,
    deliveryMode: "live",
  });
  // The fake Preflight runner exits 1 with an authenticating proxy URL on stderr while this
  // marker is in the staged draft and the release file is absent.
  await stageDraftAndWaitIdle(daemon, sessionId, "E2E_PREFLIGHT_PROXY_CRASH");

  const submitted = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: "e2e-pr-preflight-crash-1" },
  );
  const runId = submitted.run.id;

  // Both executions crash (the first, then the one transient retry), so capture stops on the
  // Preflight code rather than parking for a draft repair.
  await expect
    .poll(async () => {
      const detail = await api<{ run: { status: string; currentPhase: string; gateState: { code?: string } | null } }>(
        daemon, `/api/workflow-runs/${runId}`);
      return `${detail.run.status}:${detail.run.currentPhase}:${detail.run.gateState?.code ?? ""}`;
    }, { message: "a crashing Preflight should stop capture with its own code", timeout: 60_000 })
    .toBe("blocked:capture_error:pull_request_draft_preflight_unavailable");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  // The operator reads which step failed, on which runner, and the runner's own error ...
  await expect(header).toContainText(
    "Pull request draft Preflight could not verify the reviewed content: the assessment on claude",
    { timeout: 20_000 },
  );
  await expect(header).toContainText("proxy https://[redacted]@proxy.invalid:8080 refused the connection");
  // ... and never the proxy's credentials.
  await expect(header).not.toContainText("e2e-secret");
  await expect(header).not.toContainText("e2e-user");
  await shoot(dashboard, "04-preflight-crash-cause");

  // The runner recovers. The operator restarts the review from the run view: nothing in the
  // repository moved, so the dashboard asks to review the same work again.
  writeFileSync(join(daemon.recordDir, "preflight-proxy-release"), "release");
  await header.getByRole("button", { name: "Start repair round 2" }).click();
  const start = dashboard.getByRole("dialog", { name: "Start repair round 2" });
  await start.getByRole("button", { name: "Start round 2" }).click();
  await expect(start).toBeHidden();
  await expect(header).toContainText("The repository has not changed since round 1", { timeout: 20_000 });
  await header.getByRole("button", { name: "Review it anyway" }).click();
  const confirmation = dashboard.getByRole("dialog", { name: "Review unchanged work" });
  await confirmation.getByRole("button", { name: "Review it anyway" }).click();

  await expect
    .poll(async () => (await api<RunDetailProbe>(daemon, `/api/workflow-runs/${runId}`)).run.status,
      { message: "the recovered Preflight should let the run reach its PR action", timeout: 90_000 })
    .toBe("waiting_for_action");
  const after = await api<RunDetailProbe>(daemon, `/api/workflow-runs/${runId}`);
  expect(after.submissions.map((submission) => submission.round)).toEqual([1, 2]);
  await expect(header).toContainText("No action needed", { timeout: 20_000 });
  await expect(header).not.toContainText("could not verify the reviewed content");
  await shoot(dashboard, "05-preflight-crash-recovered");
});
