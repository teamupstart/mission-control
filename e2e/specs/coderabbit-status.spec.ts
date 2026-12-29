import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { api, detail, start, yaml } from "../fixtures/coderabbit-workflow.ts";
import { loadModv2Inbox } from "../fixtures/modv2-inbox.ts";
import { sessionCard } from "../../src/modv2/hooks/inbox-card.ts";
import { HomeDispatchInboxSchema } from "../../src/shared/home-dispatch.ts";
import type { HomeDispatchWorkflowBandView } from "../../src/shared/home-dispatch-workflow-band.ts";
import type { WorkflowCheckOutcome, WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { WORKFLOW_COMMAND_TIMEOUT_MIN_MS } from "../../src/shared/workflow.ts";
import { tempDir } from "../../test/temp-root.mjs";

test.use({ legacyInbox: false, screenshot: "off", trace: "off" });

async function expectNarrowStagePicker(dashboard: Page, view: HomeDispatchWorkflowBandView, label: string) {
  const columns = 32;
  const maxRows = 10;
  const { bandTabs, buildBand, CLOSED_VIEW, drawWorkflowBand } = await loadModv2Inbox();
  const tabs = bandTabs({ runs: [{
    id: view.runId, status: "waiting_for_session", workflowName: "CodeRabbit review", sessionName: "Review",
    repoRoot: null, inThisRepo: true, round: view.round?.number ?? 1, maxRepairRounds: 3, updatedAt: 0,
  }] });
  // Preserve the daemon's member names and status text. Keep paths and command output out of evidence.
  const pickerView = {
    ...view,
    stages: view.stages?.map((stage) => ({
      ...stage,
      rows: stage.rows.map((row) => ({
        ...row, title: "$ review --agent --format ndjson", note: "Check details", tail: [],
      })),
    })) ?? null,
  };
  const band = buildBand(tabs, pickerView, { ...CLOSED_VIEW, isOpen: true, runId: view.runId, stageIndex: 0 });
  const rendered = drawWorkflowBand({
    Box: ({ children, key, flexDirection, flexWrap, justifyContent, paddingX, gap }) => createElement("div", {
      key: String(key), style: {
        display: "flex", flexDirection: flexDirection === "column" ? "column" : "row",
        flexWrap: flexWrap === "wrap" ? "wrap" : undefined,
        justifyContent: justifyContent === "space-between" ? "space-between" : undefined,
        paddingInline: typeof paddingX === "number" ? `${paddingX}ch` : undefined,
        gap: typeof gap === "number" ? `${gap}ch` : undefined,
      },
    }, children as ReactNode),
    Text: ({ children, key, dimColor, color, wrap }) => createElement("span", {
      key: String(key), "data-tone": color, style: {
        opacity: dimColor ? 0.76 : 1,
        ...(wrap === "truncate" ? { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } : {}),
      },
    }, children as ReactNode),
    Button: ({ children, key, label }) => createElement("button", {
      key: String(key), type: "button", "aria-label": label,
    }, children as ReactNode),
  }, { columns, maxRows, isFocused: true }, { band, tabs, problem: null, loaded: true }, () => undefined);
  const page = await dashboard.context().newPage();
  try {
    const markup = renderToStaticMarkup(createElement("section", { "aria-label": "Workflow stage picker" }, rendered as ReactNode));
    await page.setContent(`<style>
      body{margin:20px;background:#16181d;color:#e6edf3;font:14px/1.5 Menlo,monospace;white-space:pre}
      section{width:${columns}ch;overflow:hidden}
      button{font:inherit;color:inherit;background:transparent;border:0;padding:0;text-align:left;white-space:pre}
      [data-tone="error"]{color:#fd8493}
    </style>${markup}`);
    const picker = page.getByRole("region", { name: "Workflow stage picker" });
    const stage = picker.getByRole("button", { name: new RegExp(`^1\\. .*: ${label}$`) });
    await expect(stage).toBeVisible();
    if (label === "Failed") {
      await expect(picker.getByRole("button", { name: /^2\. .*lint/i })).toBeVisible();
      await expect(picker.getByText("test", { exact: true }).locator("..").getByText("Failed", { exact: true })).toBeVisible();
    }
    const member = picker.getByText(/^\s*coderabbit$/i);
    await expect(member).toBeVisible();
    const checkStatus = member.locator("..").getByText("Changes requested", { exact: true });
    await expect(checkStatus).toBeVisible();
    await expect(picker.getByText(/Esc close/)).toBeVisible();
    expect(await picker.evaluate((element, rows) =>
      element.scrollHeight <= rows * parseFloat(getComputedStyle(element).lineHeight), maxRows)).toBe(true);
    const stageStatus = picker.getByText(new RegExp(`^\\s*${label}\\s*$`)).first();
    for (const status of [stageStatus, checkStatus]) {
      expect(await status.evaluate((element) => {
        const text = document.createRange();
        text.selectNodeContents(element);
        return text.getBoundingClientRect().right <= element.closest("section")!.getBoundingClientRect().right;
      })).toBe(true);
    }
    if (process.env.MC_E2E_EVIDENCE) {
      const directory = artifactsDir("coderabbit-repair-8");
      mkdirSync(directory, { recursive: true });
      const kind = label === "Failed" ? "mixed" : "changes";
      await picker.screenshot({ path: join(directory, `narrow-picker-${kind}.png`), animations: "disabled" });
    }
  } finally {
    await page.close();
  }
}

const blocking = { member: "Changes requested", stage: "Changes requested", run: "waiting_for_session" } as const;

// A complete blocked gate requires exit 2. An incomplete gate with otherwise verified
// completion, coverage and counts accepts any of the three defined exit codes.
for (const scenario of [
  {
    ...blocking, name: "blocking findings with gate blocked and exit 2",
    script: { mode: "findings" }, gate: "blocked", exitCode: 2, verifiedCount: 2, unverifiedCount: 0, fullViews: true,
  },
  ...([0, 1, 2] as const).map((exitCode) => ({
    ...blocking, name: `blocking findings with gate incomplete and exit ${exitCode}`,
    script: { reviewedFiles: true, verifiedSeverities: ["major"], unverified: 2, unverifiedExit: exitCode },
    gate: "incomplete", exitCode, verifiedCount: 1, unverifiedCount: 2,
  } as const)),
  {
    ...blocking, name: "mixed stage with gate incomplete and exit 1",
    script: { mode: "findings", reviewedFiles: true, unverified: 1, unverifiedExit: 1 },
    gate: "incomplete", exitCode: 1, verifiedCount: 2, unverifiedCount: 1, stage: "Failed", failingTest: true,
  },
  { name: "vendor error after findings", script: { mode: "incomplete", verifiedSeverities: ["major"], retryAfterSeconds: 0 }, member: "Command failed to run", stage: "Failed", run: "blocked", fullViews: true },
  { name: "unverified-only review", script: { reviewedFiles: true, unverified: 1, unverifiedExit: 2 }, member: "Passed with warning", stage: "Passed", run: "completed" },
  { name: "clean review", script: { mode: "clean" }, member: "Passed", stage: "Passed", run: "completed" },
] as const) {
  test(`CodeRabbit status for ${scenario.name}`, async ({ dashboard, daemon }) => {
    test.setTimeout(180_000);
    yaml(daemon, "reviews: {}");
    writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify(scenario.script));
    for (const flag of ["headless-mode", "workflow-inbox-cards", "workflow-inbox-stage-ledger"]) {
      await api(daemon, "/api/feature-flags", { kind: "flag", id: flag, enabled: true }, "PUT");
    }
    const { id, sessionId } = await start(dashboard, daemon, { failingTest: "failingTest" in scenario });
    await expect.poll(async () => (await detail(daemon, id)).run.status, { timeout: 100_000 }).toBe(scenario.run);
    const recorded = await detail(daemon, id);
    const check = recorded.attempts.find(attempt => attempt.nodeId === "cr");
    expect(check).toBeDefined();

    await dashboard.goto(`${daemon.baseURL}/#/runs/${id}`);
    const stage = dashboard.locator(".wf-pipeline-stage").filter({ hasText: "coderabbit" });
    const stageChip = stage.locator(".wf-pipeline-stage-head .wf-pipeline-status");
    const memberChip = stage.locator(".wf-pipeline-reviewer").filter({ hasText: "coderabbit" }).locator(".wf-pipeline-status");
    await expect(stageChip).toHaveText(scenario.stage);
    await expect(memberChip).toHaveText(scenario.member);

    if ("gate" in scenario) {
      expect(check?.state).toBe("completed");
      expect(check?.output).toMatchObject({ status: "failed", changesRequested: true });
      expect(check?.verdict).toMatchObject({ verdict: "fail" });
      expect(recorded.events.find(event => event.kind === "check_outcome" && (event.payload as { nodeId?: string })?.nodeId === "cr")?.payload)
        .toMatchObject({ status: "failed", changesRequested: true });
      const output = check?.output as WorkflowCheckOutcome | undefined;
      expect(output?.exitCode).toBe(scenario.exitCode);
      expect(output?.review?.status).toBe("complete");
      expect(output?.review?.counts.major).toBe(1);
      const stdout = output?.artifacts?.find((artifact) => artifact.kind === "stdout");
      expect(stdout?.id).toBeDefined();
      // Only completion state and counts leave the page. Finding records are never returned or logged.
      const terminal = await dashboard.evaluate(async (path) => {
        const response = await fetch(path);
        if (!response.ok) return null;
        const { text } = await response.json() as { text: string };
        for (const line of text.trim().split("\n")) {
          const record = JSON.parse(line) as {
            type: string; gate?: { status: string; blockingFindings: number }; findings?: number; unverifiedFindings?: number;
          };
          if (record.type === "complete") return {
            gate: record.gate?.status, blockingCount: record.gate?.blockingFindings,
            verifiedCount: record.findings, unverifiedCount: record.unverifiedFindings ?? 0,
          };
        }
        return null;
      }, `/api/workflow-runs/${id}/attempts/${check?.id}/command-output/${stdout?.id}`);
      expect(terminal).toEqual({
        gate: scenario.gate, blockingCount: 1, verifiedCount: scenario.verifiedCount, unverifiedCount: scenario.unverifiedCount,
      });
      const repairEdge = "failingTest" in scenario ? "jf" : "f";
      const receipt = recorded.receipts.find((candidate) => candidate.edgeId === repairEdge);
      expect(receipt?.id).toBeDefined();
      const repairDelivery = (run: WorkflowRunDetail) => run.deliveries.find((delivery) => delivery.kind === "persona_feedback"
        && delivery.sessionId === sessionId && delivery.submissionId === check?.submissionId);
      await expect.poll(async () => repairDelivery(await detail(daemon, id))?.id, { timeout: 60_000 }).toBeDefined();
      const exported = await api<{ data: WorkflowRunDetail }>(daemon, `/api/workflow-runs/${id}/export`);
      expect(exported.data.attempts.find(attempt => attempt.id === check?.id)?.output)
        .toMatchObject({ status: "failed", changesRequested: true });
      if (process.env.MC_E2E_EVIDENCE) {
        const delivery = repairDelivery(await detail(daemon, id));
        console.log(JSON.stringify({
          caseId: scenario.name, runId: id, attemptId: check?.id, exitCode: output?.exitCode, ...terminal,
          runState: recorded.run.status, attemptState: check?.state, reviewState: output?.review?.status,
          verdict: (check?.verdict as { verdict?: string } | null)?.verdict,
          checkLabel: await memberChip.textContent(), stageLabel: await stageChip.textContent(),
          repairEdgeId: receipt?.edgeId, repairReceiptId: receipt?.id,
          deliveryId: delivery?.id, deliveryKind: delivery?.kind, deliveryState: delivery?.state,
        }));
      }
    } else if (scenario.run === "blocked") {
      expect(check).toMatchObject({
        state: "error", verdict: null, error: expect.stringContaining("rate limit"), output: { codeRabbitExecutionError: true },
      });
    }

    if ("failingTest" in scenario) {
      await expect(stage.locator(".wf-pipeline-reviewer").filter({ hasText: "test" }).locator(".wf-pipeline-status")).toHaveText("Failed");
      const ledgerStage = await dashboard.evaluate(async (id) => {
        const response = await fetch(`/api/workflow-runs/${id}?inbox=stage-ledger`);
        return ((await response.json()) as WorkflowRunDetail).stageLedger?.stages[0];
      }, id);
      expect(ledgerStage).toMatchObject({ status: "Failed" });
      expect(ledgerStage?.members).toEqual(expect.arrayContaining([
        expect.objectContaining({ slot: "coderabbit", status: "Changes requested" }),
        expect.objectContaining({ slot: "test", status: "Failed" }),
      ]));
    }
    const worklist = dashboard.locator(".wf-run-worklist-row").filter({ hasText: /Command · coderabbit/i });
    await expect(worklist.locator(".workflow-chip")).toHaveText(scenario.member);
    await worklist.click();
    const card = dashboard.getByRole("article").filter({ hasText: /Command · coderabbit/i });
    await expect(card.locator(".wf-run-card-head .workflow-chip")).toHaveText(scenario.member);
    if (scenario.run === "blocked") await expect(card).toContainText("rate limit");

    const headers = { "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim(), "x-harness-surface": "cli" };
    const repo = encodeURIComponent(daemon.repo);
    if ("fullViews" in scenario || "failingTest" in scenario) {
      const response = await fetch(`${daemon.baseURL}/dispatch/workflow-runs/${id}?repo=${repo}`, { headers });
      expect(response.ok).toBe(true);
      const band = await response.json() as HomeDispatchWorkflowBandView;
      expect(band.stages?.[0]?.statusLabel).toBe(scenario.stage);
      expect(band.stages?.[0]?.rows[0]?.meta).toContain(scenario.member);
      if (scenario.run === "blocked") expect(band.stages?.[0]?.rows[0]?.note).toContain("rate limit");
      else await expectNarrowStagePicker(dashboard, band, scenario.stage);
    }

    if ("fullViews" in scenario) {
      await dashboard.goto(`${daemon.baseURL}/#/fleet`);
      await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
      await dashboard.getByRole("tablist", { name: "Session detail" }).getByRole("tab", { name: /Workflows$/ }).click();
      const rung = dashboard.locator(".wf-ladder-rung").filter({ hasText: "Command · coderabbit" });
      await expect(rung.locator(".wf-ladder-state")).toHaveText(scenario.stage);
      await expect(rung.locator(".wf-ladder-member-state")).toHaveText(scenario.member);

      await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
      await dashboard.reload();
      const peek = dashboard.locator(".wf-tile-peek").filter({ hasText: "Arbitrary CodeRabbit workflow" });
      await expect(peek.getByRole("img", { name: `Command · coderabbit: ${scenario.stage}` })).toBeVisible();
      await expect(peek.getByText(scenario.stage, { exact: true })).toBeVisible();
      await dashboard.getByRole("button", { name: /^Inbox, [1-9]/ }).click();
      const ledger = dashboard.getByRole("region", { name: "Stage progress" });
      await expect(ledger.getByText(scenario.stage, { exact: true }).first()).toBeVisible();
      await expect(ledger.getByText(scenario.member, { exact: true }).last()).toBeVisible();

      const inboxResponse = await fetch(`${daemon.baseURL}/dispatch/inbox?repo=${repo}`, { headers });
      expect(inboxResponse.ok).toBe(true);
      const inbox = HomeDispatchInboxSchema.parse(await inboxResponse.json());
      const item = inbox.items.find((item) => item.run?.checks.some((check) => check.name === "cr"));
      expect(item).toBeDefined();
      const lines = sessionCard(item!, 44).lines.map((line) => line.map(({ text }) => text).join(""));
      expect(lines.some((line) => line.includes(scenario.member))).toBe(true);
      if (scenario.run === "blocked") {
        expect(item?.run?.checks).toContainEqual({
          name: "cr", state: "failed", codeRabbitError: { cause: expect.stringContaining("rate limit") },
        });

        // Keep the real attempt and its run. Replay its pre-marker shape through the same Runs detail route.
        const history = structuredClone(recorded);
        const historical = history.attempts.find((attempt) => attempt.id === check?.id);
        const output = historical?.output;
        if (output && typeof output === "object" && !Array.isArray(output)) delete output.codeRabbitExecutionError;
        await dashboard.route((url) => url.pathname === `/api/workflow-runs/${id}`,
          (route) => route.fulfill({ json: history }));
        await dashboard.goto(`${daemon.baseURL}/#/runs/${id}`);
        await dashboard.reload();
        await worklist.click();
        const historicalHeader = card.locator(".wf-run-card-head");
        await expect(historicalHeader.getByText("errored · attempt 1", { exact: true })).toBeVisible({ timeout: 7000 });
        await expect(historicalHeader.getByText("Command failed to run", { exact: true })).toHaveCount(0);
        await expect(card).toContainText("rate limit");
      }
    }
  });
}

const commandFailureTest = test.extend({
  daemonEnv: async ({ daemonEnv }, provide) => {
    const binary = join(realpathSync(tempDir("mission-coderabbit-error-bin-")), "coderabbit.mjs");
    writeFileSync(binary, readFileSync(new URL("../fixtures/fake-coderabbit.mjs", import.meta.url)), { mode: 0o700 });
    await provide({ ...daemonEnv, MISSION_CODERABBIT_BIN: binary, MC_E2E_MUTABLE_CODERABBIT: binary });
  },
});

for (const scenario of [
  { name: "spawn", script: { reviewFailure: "spawn" }, cause: /the check command could not be started/i },
  { name: "signal", script: { reviewFailure: "signal" }, cause: /killed by SIGTERM/i },
  { name: "timeout", script: { holdMs: 2 * WORKFLOW_COMMAND_TIMEOUT_MIN_MS }, cause: /did not finish within 60000ms/i, timeoutMs: WORKFLOW_COMMAND_TIMEOUT_MIN_MS },
  { name: "malformed", script: { reviewFailure: "malformed" }, cause: /Malformed CodeRabbit NDJSON/ },
  { name: "truncated", script: { reviewFailure: "truncated" }, cause: /Malformed CodeRabbit NDJSON/ },
] as const) {
  commandFailureTest(`CodeRabbit command failure for ${scenario.name}`, async ({ dashboard, daemon }) => {
    commandFailureTest.setTimeout(180_000);
    yaml(daemon, "reviews: {}");
    for (const flag of ["headless-mode", "workflow-inbox-cards", "workflow-inbox-stage-ledger"]) {
      await api(daemon, "/api/feature-flags", { kind: "flag", id: flag, enabled: true }, "PUT");
    }
    const { id } = await start(dashboard, daemon, {
      script: scenario.script, timeoutMs: "timeoutMs" in scenario ? scenario.timeoutMs : undefined,
    });
    await expect.poll(async () => (await detail(daemon, id)).run.status, { timeout: 130_000 }).toBe("blocked");
    const recorded = await detail(daemon, id);
    const check = recorded.attempts.find((attempt) => attempt.nodeId === "cr");
    const output = check?.output as { codeRabbitExecutionError?: true; changesRequested?: true } | undefined;
    expect(check?.state).toBe("error");
    expect(check?.error).toMatch(scenario.cause);
    expect(check?.verdict).toBeNull();
    expect(output?.codeRabbitExecutionError).toBe(true);
    expect(output?.changesRequested).toBeUndefined();
    expect(recorded.run.currentPhase).toBe("command_action_required");
    expect(recorded.receipts.some((receipt) => receipt.edgeId === "f")).toBe(false);
    expect(recorded.deliveries).toHaveLength(0);

    await dashboard.goto(`${daemon.baseURL}/#/runs/${id}`);
    const stage = dashboard.locator(".wf-pipeline-stage").filter({ hasText: "coderabbit" });
    await expect(stage.locator(".wf-pipeline-stage-head .wf-pipeline-status")).toHaveText("Failed");
    const chip = stage.locator(".wf-pipeline-reviewer .wf-pipeline-status");
    await expect(chip).toHaveText("Command failed to run");
    const worklist = dashboard.locator(".wf-run-worklist-row").filter({ hasText: /Command · coderabbit/i });
    await worklist.click();
    const card = dashboard.getByRole("article").filter({ hasText: /Command · coderabbit/i });
    await expect(card.locator(".wf-run-card-head .workflow-chip")).toHaveText("Command failed to run");
    await expect(card.locator(".wf-run-error")).toContainText(scenario.cause);

    if (process.env.MC_E2E_EVIDENCE) {
      console.log(JSON.stringify({
        caseId: scenario.name, runId: id, attemptId: check?.id, attemptState: check?.state,
        phase: recorded.run.currentPhase, causeMatches: scenario.cause.test(check?.error ?? ""),
        verdict: check?.verdict, changeRequested: output?.changesRequested === true,
        repairPackets: recorded.deliveries.length, visibleState: await chip.textContent(),
      }));
    }
  });
}
