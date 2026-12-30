import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";

import {
  ENGINEER_STEP_NAMES,
  type PipelineCommission,
  type PipelineRun,
} from "../../src/shared/pipeline.ts";
import type { EnsembleRunDetailResponse } from "../../src/web/ensembles/types.ts";
import { addLocalDays, startOfLocalDay } from "../../src/web/lib/ship-log.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectDashboardReady, waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { startDevDashboard } from "../fixtures/dev-dashboard.ts";
import { writeScoutBundle } from "../../test/helpers/archive-fixture.ts";

const PIPELINE_RUNS_MOUNT = fileURLToPath(
  new URL("../fixtures/pipeline-runs-mount.tsx", import.meta.url),
);

// Keep archive reconciliation quick so seeded Scout bundles appear immediately.
test.use({ daemonEnv: { MISSION_SCOUT_RECONCILE_MS: "200" } });

/**
 * Orca restyle Phase 4 (Authoring & Execution Pages): Library & its four editors
 * (including React Flow Workflow Canvas), Runs & Pipelines monitor, Ensembles dossier,
 * Ship Log, and Scouts archive dossier.
 *
 * Drives the built dashboard against an isolated daemon with fake agents (zero model
 * tokens) across Orca Dark and Orca Light skins, asserting flat 8px cards, segmented
 * tabs, monochrome primary CTAs, Lucide vector controls with preserved accessible names,
 * preserved non-color workflow failure cues, gradient-free Ensembles stepper, and quiet
 * Scouts rail selection without the 2px green outline.
 */

const EVIDENCE = artifactsDir("orca-authoring-pages");

async function expectSegmentedSelection(
  page: Page,
  active: Locator,
  inactive: Locator,
): Promise<void> {
  await page.mouse.move(0, 0);
  const expected = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(--surface-active)";
    probe.style.border = "1px solid var(--surface-active-border)";
    probe.style.color = "var(--fg)";
    document.body.appendChild(probe);
    const activeBg = getComputedStyle(probe).backgroundColor;
    const activeBorder = getComputedStyle(probe).borderTopColor;
    const activeFg = getComputedStyle(probe).color;
    probe.remove();
    return { activeBg, activeBorder, activeFg };
  });
  await expect(active).toHaveCSS("background-color", expected.activeBg);
  await expect(active).toHaveCSS("border-top-color", expected.activeBorder);
  await expect(active).toHaveCSS("color", expected.activeFg);
  await expect(inactive).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(inactive).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
}

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/orca-authoring-pages/${name}.png`);
}

async function setUiConfig(daemon: DaemonHandle, patch: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  expect(response.ok, "daemon should accept ui config update").toBe(true);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

interface SessionRow {
  id: string;
  state: string;
  agent: string;
  cwd: string;
  agentSessionId: string | null;
}

async function dispatchFakeSession(page: Page, daemon: DaemonHandle, goal: string): Promise<SessionRow> {
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(goal);
  await dialog
    .locator("select")
    .filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let live: SessionRow | undefined;
  await expect
    .poll(async () => {
      const sessions = await api<SessionRow[]>(daemon, "/api/sessions");
      live = sessions.find((session) => session.state !== "exited");
      return live?.state ?? "";
    }, { timeout: 60_000, message: "dispatched session should settle idle" })
    .toBe("idle");
  return live!;
}

test("Library, Workflow Canvas, and Persona, Command, and Action editors render cleanly in Orca Dark and Orca Light", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // Seed one Persona, one custom Session Action, and one draft Workflow with pass + fail edges.
  const persona = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Release Reviewer",
    description: "Checks release criteria and diff clarity.",
    guidanceMarkdown: "# Release Reviewer\n\nCheck acceptance criteria and diff clarity.",
  });
  const action = await api<{ id: string }>(daemon, "/api/session-actions", {
    name: "Prepare Release Notes",
    description: "Draft concise changelog bullets.",
    promptMarkdown: "# Prepare Release Notes\n\nSummarize user-visible changes clearly.\n",
    completion: { kind: "session_turn" },
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Release Gate",
    description: "Verify tests and review sign-off before shipping.",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 40, y: 120 } },
        { id: "check", kind: "check", slot: "test", position: { x: 280, y: 120 } },
        { id: "reviewer", kind: "persona", personaId: persona.id, position: { x: 520, y: 120 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 760, y: 120 } },
      ],
      edges: [
        { id: "submit", source: "session", sourcePort: "submitted", target: "check", targetPort: "activate" },
        { id: "check-pass", source: "check", sourcePort: "pass", target: "reviewer", targetPort: "activate" },
        { id: "check-fail", source: "check", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        { id: "rev-pass", source: "reviewer", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "rev-fail", source: "reviewer", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });

  await setUiConfig(daemon, { skin: "orca-dark", layout: "console" });
  await page.goto(`${daemon.baseURL}/#/library`);
  await expectDashboardReady(page);

  // ---- Library hub: flat 8px cards and clean Lucide-backed New buttons ----
  await expect(page.getByRole("heading", { level: 2, name: "Library" })).toBeVisible();
  for (const label of ["New mission", "New workflow", "New Persona", "New action"]) {
    const card = page.getByRole("button", { name: new RegExp(`^${label}\\b`) });
    await expect(card).toBeVisible();
    await expect(card.locator("svg[aria-hidden='true']")).toHaveCount(1);
  }
  const libraryMetrics = await page.evaluate(() => {
    const asset = document.querySelector<HTMLElement>(".lib-asset");
    const glyphSvgs = document.querySelectorAll(".lib-asset-glyph svg[aria-hidden='true']").length;
    return {
      assetRadius: asset ? getComputedStyle(asset).borderRadius : null,
      assetShadow: asset ? getComputedStyle(asset).boxShadow : null,
      glyphSvgs,
    };
  });
  expect(libraryMetrics.assetRadius).toBe("8px");
  expect(libraryMetrics.assetShadow).toBe("none");
  expect(libraryMetrics.glyphSvgs).toBeGreaterThanOrEqual(4);
  await shoot(page, "orca-dark-library");

  // ---- Workflow Builder & React Flow Graph Canvas ----
  await page.goto(`${daemon.baseURL}/#/library/workflows/${workflow.workflow.id}`);
  const backBtn = page.getByRole("button", { name: "Back to Library" });
  await expect(backBtn).toBeVisible();
  await expect(backBtn.locator("svg[aria-hidden='true']")).toHaveCount(1);

  const publishBtn = page.getByRole("button", { name: "Publish", exact: true });
  await expect(publishBtn).toBeVisible();
  await expect(publishBtn).toHaveClass(/\bbtn-primary\b/);
  await expect(publishBtn).toHaveCSS("background-color", "rgb(229, 229, 229)");

  const pipelineBtn = page.getByRole("button", { name: "Pipeline", exact: true });
  const graphBtn = page.getByRole("button", { name: "Graph", exact: true });
  await expectSegmentedSelection(page, pipelineBtn, graphBtn);

  await graphBtn.click();
  await expect(page.locator(".workflow-canvas .workflow-node").first()).toBeVisible();
  await expectSegmentedSelection(page, graphBtn, pipelineBtn);

  // Floating React Flow controls preserve accessible names and use Lucide SVGs.
  for (const name of ["Zoom in", "Zoom out", "Fit the graph to view", "Reset canvas zoom"]) {
    const btn = page.getByRole("button", { name, exact: true });
    await expect(btn).toBeVisible();
    if (name !== "Reset canvas zoom") {
      await expect(btn.locator("svg[aria-hidden='true']")).toHaveCount(1);
    }
  }

  // Non-color workflow cues remain active on the canvas: dashed fail edges and node focus ring.
  const canvasMetrics = await page.evaluate(() => {
    const failPath = document.querySelector<SVGPathElement>(".workflow-canvas .workflow-edge-fail path");
    const toggle = document.querySelector<HTMLElement>(".wf-view-toggle");
    const controls = document.querySelector<HTMLElement>(".workflow-canvas .react-flow__controls");
    return {
      failDash: failPath ? getComputedStyle(failPath).strokeDasharray : null,
      toggleRadius: toggle ? getComputedStyle(toggle).borderRadius : null,
      controlsRadius: controls ? getComputedStyle(controls).borderRadius : null,
    };
  });
  expect(canvasMetrics.failDash).not.toBeNull();
  expect(canvasMetrics.failDash).not.toBe("none");
  expect(canvasMetrics.toggleRadius).toBe("6px");
  expect(canvasMetrics.controlsRadius).toBe("8px");
  await page.getByRole("button", { name: "Fit the graph to view", exact: true }).click();
  await shoot(page, "orca-dark-workflow-canvas");

  const verifyActiveSurfaceTokens = async (selector: string) => {
    const expected = await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.backgroundColor = "var(--surface-active)";
      probe.style.border = "1px solid var(--surface-active-border)";
      document.body.appendChild(probe);
      const bg = getComputedStyle(probe).backgroundColor;
      const border = getComputedStyle(probe).borderTopColor;
      probe.remove();
      return { bg, border };
    });
    const active = page.locator(selector).first();
    await expect(active).toHaveCSS("border-radius", "6px");
    await expect(active).toHaveCSS("background-color", expected.bg);
    await expect(active).toHaveCSS("border-top-color", expected.border);
  };

  const verifyEditorsForSkin = async (
    skin: "orca-dark" | "orca-light",
    primaryBg: string,
    primaryColor: string,
    personaNote: string,
    actionNote: string,
  ) => {
    // ---- Persona Editor: shared back row, active rail item, monochrome Save + Lucide overflow ----
    await page.goto(`${daemon.baseURL}/#/library/personas/${persona.id}`);
    await expect(page.getByRole("heading", { level: 2, name: "Release Reviewer" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Back to Library" }).locator("svg[aria-hidden='true']")).toHaveCount(1);
    await verifyActiveSurfaceTokens(".persona-list-item.active");
    const morePersonaBtn = page.getByRole("button", { name: "More Persona actions" });
    await expect(morePersonaBtn).toBeVisible();
    await expect(morePersonaBtn.locator("svg[aria-hidden='true']")).toHaveCount(1);
    await morePersonaBtn.click();
    await expect(morePersonaBtn).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");

    await page.getByRole("textbox", { name: "Description", exact: true }).fill(personaNote);
    await page.mouse.move(0, 0);
    const personaSave = page.getByRole("button", { name: "Save", exact: true });
    await expect(personaSave).toBeEnabled();
    await expect(personaSave).toHaveClass(/\bbtn-primary\b/);
    await expect(personaSave).toHaveCSS("background-color", primaryBg);
    await expect(personaSave).toHaveCSS("color", primaryColor);
    await shoot(page, `${skin}-persona-editor`);
    await personaSave.click();
    await expect(personaSave).toBeDisabled();

    // ---- Command Editor: shared back row, active rail slot, property chips, monochrome Save Command ----
    await page.goto(`${daemon.baseURL}/#/library/commands/test`);
    await expect(page.getByRole("heading", { level: 3, name: "test" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Back to Library" }).locator("svg[aria-hidden='true']")).toHaveCount(1);
    await verifyActiveSurfaceTokens(".wf-command-list-item.active");
    const commandSave = page.getByRole("button", { name: "Save Command", exact: true });
    await expect(commandSave).toBeVisible();
    await expect(commandSave).toHaveClass(/\bbtn-primary\b/);
    await expect(commandSave).toHaveCSS("background-color", primaryBg);
    await expect(commandSave).toHaveCSS("color", primaryColor);
    await expect(page.getByText("no shell, commit-pinned checkout")).toBeVisible();
    await shoot(page, `${skin}-command-editor`);

    // ---- Action Editor: shared back row, active rail item, contract chips, monochrome Save + overflow ----
    await page.goto(`${daemon.baseURL}/#/library/actions/${action.id}`);
    await expect(page.getByRole("heading", { level: 2, name: "Prepare Release Notes" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Back to Library" }).locator("svg[aria-hidden='true']")).toHaveCount(1);
    await verifyActiveSurfaceTokens(".wf-action-list-item.active");
    const moreActionBtn = page.getByRole("button", { name: "More session action options" });
    await expect(moreActionBtn).toBeVisible();
    await expect(moreActionBtn.locator("svg[aria-hidden='true']")).toHaveCount(1);
    await moreActionBtn.click();
    await expect(moreActionBtn).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");

    await page.getByRole("textbox", { name: "Description", exact: true }).fill(actionNote);
    await page.mouse.move(0, 0);
    const actionSave = page.getByRole("button", { name: "Save", exact: true });
    await expect(actionSave).toBeEnabled();
    await expect(actionSave).toHaveClass(/\bbtn-primary\b/);
    await expect(actionSave).toHaveCSS("background-color", primaryBg);
    await expect(actionSave).toHaveCSS("color", primaryColor);
    await shoot(page, `${skin}-action-editor`);
    await actionSave.click();
    await expect(actionSave).toBeDisabled();
  };

  await verifyEditorsForSkin(
    "orca-dark",
    "rgb(229, 229, 229)",
    "rgb(23, 23, 23)",
    "Checks release criteria and diff clarity in dark skin.",
    "Draft concise changelog bullets in dark skin.",
  );

  // ---- Switch to Orca Light and verify Library, Workflow Canvas, and all three editors ----
  await setUiConfig(daemon, { skin: "orca-light" });
  await page.goto(`${daemon.baseURL}/#/library`);
  await page.reload();
  await expectDashboardReady(page);
  await expect(page.locator("html")).toHaveAttribute("data-skin", "orca-light");
  await expect(page.getByRole("heading", { level: 2, name: "Library" })).toBeVisible();
  await shoot(page, "orca-light-library");

  await page.goto(`${daemon.baseURL}/#/library/workflows/${workflow.workflow.id}`);
  await expect(page.getByRole("button", { name: "Publish", exact: true })).toHaveCSS(
    "background-color",
    "rgb(23, 23, 23)",
  );
  await expectSegmentedSelection(page, pipelineBtn, graphBtn);
  await graphBtn.click();
  await expect(page.locator(".workflow-canvas .workflow-node").first()).toBeVisible();
  await expectSegmentedSelection(page, graphBtn, pipelineBtn);
  await page.getByRole("button", { name: "Fit the graph to view", exact: true }).click();
  await shoot(page, "orca-light-workflow-canvas");

  await verifyEditorsForSkin(
    "orca-light",
    "rgb(23, 23, 23)",
    "rgb(250, 250, 250)",
    "Checks release criteria and diff clarity in light skin.",
    "Draft concise changelog bullets in light skin.",
  );
});

test("Runs, Ensembles, Ship Log, and Scouts render cleanly in Orca Dark and Orca Light", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setUiConfig(daemon, { skin: "orca-dark", layout: "console" });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expectDashboardReady(page);

  // 1. Seed one completed workflow run (zero model tokens via fake agent).
  const session = await dispatchFakeSession(page, daemon, "Prepare release notes for verification");
  const persona = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Quality Judge",
    guidanceMarkdown: "# Quality Judge\n\nE2E_PASS_VERDICT",
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Phase 4 Verification",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "reviewer", kind: "persona", personaId: persona.id, position: { x: 220, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "submit", source: "session", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
        { id: "pass", source: "reviewer", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "fail", source: "reviewer", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  const published = await api<{ version: { id: string } }>(
    daemon,
    `/api/workflows/${workflow.workflow.id}/publish`,
    { expectedDraftRevision: 1 },
  );
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id,
    sessionId: session.id,
    deliveryMode: "preview",
  });
  const submitted = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: "e2e-orca-phase4-run" },
  );
  await expect
    .poll(
      async () =>
        (await api<{ run: { status: string } }>(daemon, `/api/workflow-runs/${submitted.run.id}`)).run
          .status,
      { message: "seeded workflow run should settle completed", timeout: 40_000 },
    )
    .toBe("completed");

  // 2. Seed one live Best-of-N ensemble run and keep it active so we can exercise the
  // destructive inline Cancel confirmation through the UI in both Orca Dark and Orca Light.
  const ensemble = await api<{ run: { id: string } }>(daemon, "/api/ensembles", {
    sourceKey: "e2e-orca-phase4-ensemble",
    title: "Compare parser recovery strategies",
    intent: "Evaluate two candidate implementations for bounded streaming recovery.",
    repoRoot: daemon.repo,
    strategyId: "best_of_n",
    strategyConfig: { members: [{}, {}] },
  });
  await expect
    .poll(
      async () =>
        (await api<{ members: Array<{ status: string }> }>(daemon, `/api/ensembles/${ensemble.run.id}`))
          .members.filter((m) => m.status === "active").length,
      { message: "ensemble members should become active", timeout: 45_000 },
    )
    .toBe(2);

  // 3. Seed adopted PRs into Ship Log so Today (+1 positive), 7 days (-2 negative), and
  // 30 days (0 level) exercise every live trend branch.
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const hookRes = await fetch(`${daemon.baseURL}/hooks/Stop`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token },
    body: JSON.stringify({
      agent: session.agent,
      sessionId: session.agentSessionId ?? session.id,
      cwd: session.cwd,
      prCreated: true,
      prUrl: "https://github.com/acme-demo/workbench/pull/101",
    }),
  });
  expect(hookRes.ok, "daemon hook should adopt PR").toBe(true);
  await expect
    .poll(async () => (await api<unknown[]>(daemon, "/api/inspector/prs")).length)
    .toBeGreaterThanOrEqual(1);
  withDaemonDb(daemon, (db) => {
    const now = Date.now();
    const today = startOfLocalDay(now);
    const tenDaysAgo = addLocalDays(today, -10) + 12 * 3_600_000;
    const thirtyEightDaysAgo = addLocalDays(today, -38) + 12 * 3_600_000;
    db.prepare(
      `UPDATE inspector_prs
          SET head_ref_name = ?, title = ?, observed_state = 'MERGED', state = 'merged',
              merged_at = ?, observed_at = ?
        WHERE owner = 'acme-demo' AND repo = 'workbench'`,
    ).run("orca/phase-4-pages", "Align authoring and execution pages with Orca tokens", now, now);

    const insertPr = db.prepare(
      `INSERT INTO inspector_prs (
        key, url, owner, repo, number, source, state, observed_state,
        head_ref_name, title, merged_at, observed_at, adopted_at, updated_at
      ) VALUES (?, ?, 'acme-demo', 'workbench', ?, 'hook', 'merged', 'MERGED', ?, ?, ?, ?, ?, ?)`,
    );
    for (const [index, offsetMs] of [0, 60_000, 120_000].entries()) {
      const prNum = 90 + index;
      const at = tenDaysAgo + offsetMs;
      insertPr.run(
        `acme-demo/workbench#${prNum}`,
        `https://github.com/acme-demo/workbench/pull/${prNum}`,
        prNum,
        `orca/prior-week-${prNum}`,
        `Prior week PR ${prNum}`,
        at,
        at,
        at,
        at,
      );
    }
    for (const [index, offsetMs] of [0, 60_000, 120_000, 180_000].entries()) {
      const prNum = 70 + index;
      const at = thirtyEightDaysAgo + offsetMs;
      insertPr.run(
        `acme-demo/workbench#${prNum}`,
        `https://github.com/acme-demo/workbench/pull/${prNum}`,
        prNum,
        `orca/prior-month-${prNum}`,
        `Prior month PR ${prNum}`,
        at,
        at,
        at,
        at,
      );
    }
  });

  // 4. Seed two Scout bundles (one with a prompt trail) under archives/.
  const olderScout = writeScoutBundle(join(daemon.home, "archives"), {
    title: "Investigate worktree lease reuse",
    agent: "claude",
    model: "claude-sonnet",
    prompts: {
      truncated: false,
      entries: [
        { kind: "initial", at: "2026-04-12T15:10:00.000Z", text: "Trace how native worktree slots are leased and released across retries." },
        { kind: "follow_up", at: "2026-04-12T15:30:00.000Z", text: "Confirm lease rotation when a checkout is abandoned." },
      ],
    },
    supporting: { "repo-01/notes.txt": "Lease table verified across restarts.\n" },
  });
  writeScoutBundle(join(daemon.home, "archives"), {
    title: "Audit React Flow canvas token coverage",
    agent: "codex",
    model: "gpt-5",
  });
  await expect
    .poll(
      async () =>
        ((await api<{ archives: Array<{ key: string }> }>(daemon, "/api/archives")).archives).some(
          (row) => row.key === olderScout.key,
        ),
      { timeout: 20_000, message: "reconciler should index seeded scout bundles" },
    )
    .toBe(true);

  // ---- Verify Runs Monitor in Orca Dark ----
  await page.goto(`${daemon.baseURL}/#/runs/${submitted.run.id}`);
  await expect(page.getByRole("heading", { level: 3, name: /Phase 4 Verification/ })).toBeVisible();
  const runsMetrics = await page.evaluate(() => {
    const tabs = document.querySelector<HTMLElement>(".workflow-tabs");
    const worklistSeg = document.querySelector<HTMLElement>(".wf-run-worklist-seg");
    return {
      tabsRadius: tabs ? getComputedStyle(tabs).borderRadius : null,
      worklistSegRadius: worklistSeg ? getComputedStyle(worklistSeg).borderRadius : null,
    };
  });
  expect(runsMetrics.tabsRadius).toBe("6px");
  expect(runsMetrics.worklistSegRadius).toBe("6px");
  const verifyRunsSegmentedControls = async () => {
    const worklistTab = page.getByRole("tab", { name: /^Review worklist/ });
    const intentTab = page.getByRole("tab", { name: /^Intent/ });
    await expectSegmentedSelection(page, worklistTab, intentTab);

    // Worklist segment toggle (`.wf-run-worklist-seg`): switch active segment and verify swap.
    const worklistSeg = page.getByRole("group", { name: "Worklist segment" });
    const initialActiveSeg = worklistSeg.locator("button[aria-pressed='true']");
    const initialInactiveSeg = worklistSeg.locator("button[aria-pressed='false']").first();
    await expectSegmentedSelection(page, initialActiveSeg, initialInactiveSeg);
    const otherSegName = (await initialInactiveSeg.textContent())?.trim() ?? "";
    const firstSegName = (await initialActiveSeg.textContent())?.trim() ?? "";
    await initialInactiveSeg.click();
    await expectSegmentedSelection(
      page,
      worklistSeg.getByRole("button", { name: otherSegName, exact: true }),
      worklistSeg.getByRole("button", { name: firstSegName, exact: true }),
    );
    await worklistSeg.getByRole("button", { name: firstSegName, exact: true }).click();
    await expectSegmentedSelection(
      page,
      worklistSeg.getByRole("button", { name: firstSegName, exact: true }),
      worklistSeg.getByRole("button", { name: otherSegName, exact: true }),
    );

    // Run record tabs (`.workflow-tabs`): switch active tab and verify neutral token swap.
    await intentTab.click();
    await expect(intentTab).toHaveAttribute("aria-selected", "true");
    await expectSegmentedSelection(page, intentTab, worklistTab);
    await worklistTab.click();
    await expect(worklistTab).toHaveAttribute("aria-selected", "true");
    await expectSegmentedSelection(page, worklistTab, intentTab);
  };

  await verifyRunsSegmentedControls();
  await shoot(page, "orca-dark-runs");

  // ---- Verify Ensembles Dossier & destructive Cancel confirmation in Orca Dark ----
  await page.goto(`${daemon.baseURL}/#/ensembles/${ensemble.run.id}`);
  await expect(page.getByRole("heading", { level: 3, name: "Compare parser recovery strategies" })).toBeVisible();
  const ensembleMetrics = await page.evaluate(() => {
    const pipeline = document.querySelector<HTMLElement>(".ensemble-pipeline");
    const section = document.querySelector<HTMLElement>(".ensemble-section");
    return {
      pipelineBgImage: pipeline ? getComputedStyle(pipeline).backgroundImage : null,
      pipelineRadius: pipeline ? getComputedStyle(pipeline).borderRadius : null,
      sectionRadius: section ? getComputedStyle(section).borderRadius : null,
    };
  });
  expect(ensembleMetrics.pipelineBgImage).toBe("none");
  expect(ensembleMetrics.pipelineRadius).toBe("8px");
  expect(ensembleMetrics.sectionRadius).toBe("8px");
  await shoot(page, "orca-dark-ensembles");

  // Exercise the destructive inline confirmation in Orca Dark (danger fill + white ink, not btn-primary).
  const darkConfirm = page.getByRole("group", { name: "Confirm cancel" });
  await expect(async () => {
    if (!(await darkConfirm.isVisible())) {
      const trigger = page.getByRole("button", { name: "Cancel run…", exact: true });
      await trigger.scrollIntoViewIfNeeded();
      await trigger.click();
    }
    await expect(darkConfirm).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await page.mouse.move(0, 0);
  const darkCancelBtn = darkConfirm.getByRole("button", { name: "Cancel run", exact: true });
  await darkCancelBtn.scrollIntoViewIfNeeded();
  await expect(darkCancelBtn).toHaveClass(/\bbtn-danger\b/);
  await expect(darkCancelBtn).not.toHaveClass(/\bbtn-primary\b/);
  await expect(darkCancelBtn).toHaveCSS("background-color", "rgb(220, 38, 38)");
  await expect(darkCancelBtn).toHaveCSS("color", "rgb(255, 255, 255)");
  await shoot(page, "orca-dark-ensembles-confirm");
  await darkConfirm.getByRole("button", { name: "Keep running", exact: true }).click();
  await expect(darkConfirm).toBeHidden();

  // ---- Verify Ship Log & trend indicators (negative, positive, zero) in Orca Dark ----
  await page.goto(`${daemon.baseURL}/#/shipped`);
  await expect(page.getByRole("heading", { level: 2, name: "Ship log" })).toBeVisible();
  await expect(page.getByText("Align authoring and execution pages with Orca tokens")).toBeVisible();
  const shiplogMetrics = await page.evaluate(() => {
    const ranges = document.querySelector<HTMLElement>(".shiplog-ranges");
    const activeChip = document.querySelector<HTMLElement>(".shiplog-chip.is-active");
    const kpi = document.querySelector<HTMLElement>(".shiplog-kpi");
    return {
      rangesRadius: ranges ? getComputedStyle(ranges).borderRadius : null,
      activeChipRadius: activeChip ? getComputedStyle(activeChip).borderRadius : null,
      kpiRadius: kpi ? getComputedStyle(kpi).borderRadius : null,
    };
  });
  expect(shiplogMetrics.rangesRadius).toBe("6px");
  expect(shiplogMetrics.activeChipRadius).toBe("4px");
  expect(shiplogMetrics.kpiRadius).toBe("8px");

  // Default 7-day range: 1 vs 3 (-2) renders negative trend with decorative SVG.
  const todayChip = page.getByRole("button", { name: "Today", exact: true });
  const weekChip = page.getByRole("button", { name: "7 days", exact: true });
  const monthChip = page.getByRole("button", { name: "30 days", exact: true });
  await expectSegmentedSelection(page, weekChip, todayChip);

  const volumeKpi = page.locator(".shiplog-kpi").first();
  await expect(volumeKpi.locator(".shiplog-kpi-note.is-down")).toContainText("-2 vs last week");
  const downGlyph = volumeKpi.locator(".shiplog-kpi-glyph");
  await expect(downGlyph).toHaveAttribute("aria-hidden", "true");
  await expect(downGlyph.locator("svg[aria-hidden='true']")).toHaveCount(1);
  const downSvgHtml = await downGlyph.locator("svg").innerHTML();

  // Today range: 1 vs 0 (+1) renders positive trend with a distinct decorative SVG.
  await todayChip.click();
  await expectSegmentedSelection(page, todayChip, weekChip);
  await expect(volumeKpi.locator(".shiplog-kpi-note.is-up")).toContainText("+1 vs yesterday");
  const upGlyph = volumeKpi.locator(".shiplog-kpi-glyph");
  await expect(upGlyph).toHaveAttribute("aria-hidden", "true");
  await expect(upGlyph.locator("svg[aria-hidden='true']")).toHaveCount(1);
  const upSvgHtml = await upGlyph.locator("svg").innerHTML();
  expect(upSvgHtml).not.toBe(downSvgHtml);

  // 30-day range: 4 vs 4 (0) renders flat trend with no icon.
  await monthChip.click();
  await expect(monthChip).toHaveAttribute("aria-pressed", "true");
  await expectSegmentedSelection(page, monthChip, todayChip);
  await expect(volumeKpi.locator(".shiplog-kpi-note.is-flat")).toContainText("level vs the 30 before");
  await expect(volumeKpi.locator(".shiplog-kpi-glyph")).toHaveCount(0);
  await expect(volumeKpi.locator(".shiplog-kpi-note svg")).toHaveCount(0);
  await shoot(page, "orca-dark-shiplog");

  // ---- Verify Scouts Archive in Orca Dark ----
  await page.goto(`${daemon.baseURL}/#/scouts/${encodeURIComponent(olderScout.key)}`);
  await expect(page.getByRole("heading", { level: 1, name: "Investigate worktree lease reuse" })).toBeVisible();
  const scoutsMetrics = await page.evaluate(() => {
    const selected = document.querySelector<HTMLElement>(".scouts-row.is-selected");
    const moreSvg = document.querySelectorAll(".scouts-row-more svg[aria-hidden='true']").length;
    const caretSvg = document.querySelectorAll(".scouts-prompt-caret svg[aria-hidden='true']").length;
    return {
      selectedOutlineStyle: selected ? getComputedStyle(selected).outlineStyle : null,
      selectedBg: selected ? getComputedStyle(selected).backgroundColor : null,
      moreSvg,
      caretSvg,
    };
  });
  expect(scoutsMetrics.selectedOutlineStyle).toBe("none");
  expect(scoutsMetrics.selectedBg).not.toBe("rgba(0, 0, 0, 0)");
  expect(scoutsMetrics.moreSvg).toBeGreaterThanOrEqual(2);
  expect(scoutsMetrics.caretSvg).toBe(1);

  const promptToggle = page.getByRole("button", { name: /^Prompt context/ });
  await expect(promptToggle).toHaveAttribute("aria-expanded", "true");
  await promptToggle.click();
  await expect(promptToggle).toHaveAttribute("aria-expanded", "false");
  await promptToggle.click();
  await expect(promptToggle).toHaveAttribute("aria-expanded", "true");
  await shoot(page, "orca-dark-scouts");

  // ---- Repeat key surfaces in Orca Light ----
  await setUiConfig(daemon, { skin: "orca-light" });
  await page.goto(`${daemon.baseURL}/#/runs/${submitted.run.id}`);
  await page.reload();
  await expectDashboardReady(page);
  await expect(page.locator("html")).toHaveAttribute("data-skin", "orca-light");
  await expect(page.getByRole("heading", { level: 3, name: /Phase 4 Verification/ })).toBeVisible();
  await verifyRunsSegmentedControls();
  await shoot(page, "orca-light-runs");

  await page.goto(`${daemon.baseURL}/#/ensembles/${ensemble.run.id}`);
  await expect(page.getByRole("heading", { level: 3, name: "Compare parser recovery strategies" })).toBeVisible();
  await expect(page.locator(".ensemble-pipeline")).toHaveCSS("background-image", "none");
  await shoot(page, "orca-light-ensembles");

  // Exercise the destructive inline confirmation in Orca Light and actually cancel through the UI.
  const lightConfirm = page.getByRole("group", { name: "Confirm cancel" });
  await expect(async () => {
    if (!(await lightConfirm.isVisible())) {
      const trigger = page.getByRole("button", { name: "Cancel run…", exact: true });
      await trigger.scrollIntoViewIfNeeded();
      await trigger.click();
    }
    await expect(lightConfirm).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await page.mouse.move(0, 0);
  const lightCancelBtn = lightConfirm.getByRole("button", { name: "Cancel run", exact: true });
  await lightCancelBtn.scrollIntoViewIfNeeded();
  await expect(lightCancelBtn).toHaveClass(/\bbtn-danger\b/);
  await expect(lightCancelBtn).not.toHaveClass(/\bbtn-primary\b/);
  await expect(lightCancelBtn).toHaveCSS("background-color", "rgb(228, 0, 20)");
  await expect(lightCancelBtn).toHaveCSS("color", "rgb(255, 255, 255)");
  await shoot(page, "orca-light-ensembles-confirm");
  await lightCancelBtn.click();
  await expect
    .poll(
      async () =>
        (await api<{ run: { status: string } }>(daemon, `/api/ensembles/${ensemble.run.id}`)).run
          .status,
      { message: "UI cancel confirmation should settle ensemble cancelled", timeout: 30_000 },
    )
    .toBe("cancelled");
  await expect(page.getByRole("button", { name: "Delete run…", exact: true })).toBeVisible();

  await page.goto(`${daemon.baseURL}/#/shipped`);
  await expect(page.getByText("Align authoring and execution pages with Orca tokens")).toBeVisible();
  await expectSegmentedSelection(page, weekChip, monthChip);
  await monthChip.click();
  await expectSegmentedSelection(page, monthChip, weekChip);
  await weekChip.click();
  await expectSegmentedSelection(page, weekChip, monthChip);
  await shoot(page, "orca-light-shiplog");

  await page.goto(`${daemon.baseURL}/#/scouts/${encodeURIComponent(olderScout.key)}`);
  await expect(page.getByRole("heading", { level: 1, name: "Investigate worktree lease reuse" })).toBeVisible();
  await expect(page.locator(".scouts-row.is-selected")).toHaveCSS("outline-style", "none");
  await shoot(page, "orca-light-scouts");
});

test("Pipelines monitor empty state and populated run selection render cleanly in Orca Dark and Orca Light", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const dev = await startDevDashboard(daemon);
  try {
    const now = Date.now();
    const haltedRun: PipelineRun = {
      provider: "ai-conductor",
      repoRoot: "/repo/workbench",
      slug: "fix-the-thing",
      worktree: "/repo/workbench/.worktrees/fix-the-thing",
      tier: "L",
      track: "technical",
      steps: [
        { name: "worktree", state: "done" },
        { name: "build", state: "done" },
        { name: "build_review", state: "failed" },
      ],
      lastStep: "build_review",
      halt: { class: "needs-human", reason: "the build review found two blocking defects" },
      group: "halted",
      prUrl: null,
      costTokens: null,
      updatedAt: now - 5 * 60_000,
    };
    const buildingRun: PipelineRun = {
      provider: "ai-conductor",
      repoRoot: "/repo/workbench",
      slug: "add-widgets",
      worktree: "/repo/workbench/.worktrees/add-widgets",
      tier: "M",
      track: "product",
      steps: [
        { name: "worktree", state: "done" },
        { name: "memory", state: "done" },
        { name: "plan", state: "done" },
        { name: "build", state: "in_progress" },
      ],
      lastStep: "build",
      halt: null,
      group: "building",
      prUrl: "https://github.com/acme-demo/workbench/pull/88",
      costTokens: 42_000,
      updatedAt: now - 2 * 60_000,
    };
    const linkedCommission: PipelineCommission = {
      id: "commission-phase4-1",
      taskId: "task-phase4-1",
      provider: "ai-conductor",
      repoRoot: "/repo/workbench",
      correlationId: "corr-phase4-1",
      lifecycle: "awaiting_spec_merge",
      attempts: [{
        attempt: 1,
        origin: "mission_control",
        launchKey: "launch-phase4-1",
        engineerRunId: "engineer-phase4-1",
        previousEngineerRunId: null,
        providerRevision: 2,
        state: "settled",
        terminalReason: "awaiting_spec_merge",
        evidenceCommit: null,
        evidenceCommitProvenance: null,
        evidenceFrozenAt: null,
        updatedAt: now - 15 * 60_000,
      }],
      activeAttempt: 1,
      steps: ENGINEER_STEP_NAMES.map((name) => ({ name, state: "done" })),
      currentStep: null,
      tier: "M",
      track: "product",
      project: "workbench",
      authoringWorktree: "/repo/workbench/.worktrees/spec",
      authoringBranch: "plan/add-widgets",
      planSlug: "add-widgets",
      handoff: {
        planSlug: "add-widgets",
        branch: "plan/add-widgets",
        prUrl: "https://github.com/acme-demo/workbench/pull/84",
        outcome: "pr_opened",
      },
      linkedRun: {
        provider: "ai-conductor",
        repoRoot: "/repo/workbench",
        slug: "add-widgets",
      },
      blocker: null,
      error: null,
      createdAt: now - 30 * 60_000,
      updatedAt: now - 15 * 60_000,
    };

    let currentRepoRuns = 0;
    await page.route("**/api/pipelines/repos", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          repos: [
            {
              provider: "ai-conductor",
              repoRoot: "/repo/workbench",
              daemon: "running",
              runs: currentRepoRuns,
              halted: currentRepoRuns > 0 ? 1 : 0,
              lastReadAt: now,
              error: null,
            },
          ],
        }),
      });
    });
    await page.route("**/api/pipelines/run?*", async (route) => {
      const slug = new URL(route.request().url()).searchParams.get("slug");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          provider: "ai-conductor",
          repoRoot: "/repo/workbench",
          slug: slug ?? "fix-the-thing",
          gates:
            slug === "add-widgets"
              ? [
                  {
                    step: "plan",
                    satisfied: true,
                    reason: "approved",
                    checkedAt: now - 10 * 60_000,
                    kickbackFrom: null,
                    skipped: false,
                  },
                ]
              : [
                  {
                    step: "build_review",
                    satisfied: false,
                    reason: "two blocking defects",
                    checkedAt: now - 6 * 60_000,
                    kickbackFrom: null,
                    skipped: false,
                  },
                ],
        }),
      });
    });

    const verifyActiveRowColors = async () => {
      const expected = await page.evaluate(() => {
        // Resolve the skin's `--surface-active` and `--surface-active-border` tokens on a probe
        // element so computed colors can be compared byte-for-byte without hardcoding alpha math.
        const probe = document.createElement("div");
        probe.style.backgroundColor = "var(--surface-active)";
        probe.style.border = "1px solid var(--surface-active-border)";
        document.body.appendChild(probe);
        const bg = getComputedStyle(probe).backgroundColor;
        const border = getComputedStyle(probe).borderTopColor;
        probe.remove();
        return { bg, border };
      });
      // `toHaveCSS` retries through `.pipelines-row`'s 120ms background/border transition.
      const activeRow = page.locator("aside.pipelines-rail .pipelines-row.active").last();
      await expect(activeRow).toHaveCSS("border-radius", "6px");
      await expect(activeRow).toHaveCSS("background-color", expected.bg);
      await expect(activeRow).toHaveCSS("border-top-color", expected.border);
    };

    const mountPipelines = async (
      skin: "orca-dark" | "orca-light",
      runs: PipelineRun[],
      commissions: PipelineCommission[],
    ) => {
      currentRepoRuns = runs.length;
      await setUiConfig(daemon, { skin, layout: "console" });
      await page.goto(`${dev.origin}/#/runs`);
      await expectDashboardReady(page, { timeout: 90_000 });
      await expect(page.locator("html")).toHaveAttribute("data-skin", skin);
      await page.evaluate(
        async ({ modulePath, initial }) => {
          const w = window as unknown as Record<string, { unmount: () => void } | undefined>;
          w.__phase4PipelinesMount?.unmount();
          const mod = await import(/* @vite-ignore */ `/@fs${modulePath}`);
          w.__phase4PipelinesMount = mod.mountPipelineRunsHarness(initial);
        },
        { modulePath: PIPELINE_RUNS_MOUNT, initial: { runs, commissions } },
      );
    };

    // 1. Orca Dark: Empty state presentation + accessible Conductor settings control.
    await mountPipelines("orca-dark", [], []);
    await expect(page.getByRole("heading", { level: 3, name: "No pipelines yet" })).toBeVisible();
    await expect(page.locator(".pipelines-reader .workflow-empty-mark svg[aria-hidden='true']")).toHaveCount(1);
    const emptySettingsBtn = page.locator(".pipelines-reader").getByRole("button", { name: "Conductor settings" });
    await expect(emptySettingsBtn).toBeVisible();
    await expect(emptySettingsBtn.locator("svg[aria-hidden='true']")).toHaveCount(1);
    await emptySettingsBtn.click();
    const emptySettingsClicks = await page.evaluate(() => {
      const w = window as unknown as Record<string, { getSettingsClicks: () => number }>;
      return w.__phase4PipelinesMount.getSettingsClicks();
    });
    expect(emptySettingsClicks).toBe(1);

    // 2. Orca Dark: Populated runs, selection treatment, row switching, and accessible controls.
    currentRepoRuns = 2;
    await page.evaluate(
      ({ runs, commissions }) => {
        const w = window as unknown as Record<string, { update: (s: unknown) => void }>;
        w.__phase4PipelinesMount.update({ runs, commissions });
      },
      { runs: [haltedRun, buildingRun], commissions: [linkedCommission] },
    );
    await expect(page.getByRole("tab", { name: /^Pipelines/ })).toHaveAttribute("aria-selected", "true");
    const haltedRow = page.locator("aside.pipelines-rail button.pipelines-row", { hasText: "fix-the-thing" });
    const buildingRow = page.locator("aside.pipelines-rail button.pipelines-row", { hasText: "add-widgets" }).last();
    await expect(haltedRow).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("heading", { level: 3, name: "fix-the-thing" })).toBeVisible();
    await verifyActiveRowColors();

    // Accessible controls on the halted run + linked commission row.
    await expect(page.getByRole("button", { name: "Park", exact: true })).toBeVisible();
    const grantBtn = page.getByRole("button", { name: "Grant DECIDE re-entry", exact: true });
    await expect(grantBtn).toBeVisible();
    await expect(grantBtn.locator("svg[aria-hidden='true']")).toHaveCount(1);
    const consoleBtn = page.getByRole("button", { name: "Open daemon console", exact: true });
    await expect(consoleBtn).toBeVisible();
    await expect(consoleBtn.locator("svg[aria-hidden='true']")).toHaveCount(1);
    const openLinkedBtn = page.getByRole("button", { name: "Open implementation run add-widgets" });
    await expect(openLinkedBtn).toBeVisible();
    await expect(openLinkedBtn.locator("svg[aria-hidden='true']")).toHaveCount(1);

    // Switch selection to the building run and verify active styling + Pull request control.
    await buildingRow.click();
    await expect(buildingRow).toHaveAttribute("aria-current", "true");
    await expect(haltedRow).toHaveAttribute("aria-current", "false");
    await expect(page.getByRole("heading", { level: 3, name: "add-widgets" })).toBeVisible();
    const prLink = page.getByRole("link", { name: "Pull request", exact: true });
    await expect(prLink).toBeVisible();
    await expect(prLink.locator("svg[aria-hidden='true']")).toHaveCount(1);
    await verifyActiveRowColors();
    await shoot(page, "orca-dark-pipelines");

    // 3. Orca Light: Empty state + populated selection treatment.
    await mountPipelines("orca-light", [], []);
    await expect(page.getByRole("heading", { level: 3, name: "No pipelines yet" })).toBeVisible();
    await expect(page.locator(".pipelines-reader .workflow-empty-mark svg[aria-hidden='true']")).toHaveCount(1);

    currentRepoRuns = 2;
    await page.evaluate(
      ({ runs, commissions }) => {
        const w = window as unknown as Record<string, { update: (s: unknown) => void }>;
        w.__phase4PipelinesMount.update({ runs, commissions });
      },
      { runs: [haltedRun, buildingRun], commissions: [linkedCommission] },
    );
    await expect(page.getByRole("heading", { level: 3, name: "fix-the-thing" })).toBeVisible();
    await verifyActiveRowColors();
    await shoot(page, "orca-light-pipelines");
  } finally {
    dev.stop();
  }
});

test("Ensembles Skip handoff and Reset checkout confirmations keep danger styling in Orca Dark and Orca Light", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const runId = "e2e-destructive-confirm-run";
  const now = Date.now();
  const detail: EnsembleRunDetailResponse = {
    run: {
      id: runId,
      sourceKind: "manual",
      sourceKey: "e2e-destructive-confirm",
      sourceId: null,
      strategyId: "best_of_n",
      strategyKey: "best_of_n@1",
      strategyVersion: 1,
      strategyLabel: "Best of N",
      title: "Verify destructive confirmation controls",
      intent: "Confirm Skip handoff and Reset checkout retain danger-red fills in both Orca skins.",
      repoRoot: daemon.repo,
      baseBranch: "main",
      baseSha: "abcdef0123456789",
      plan: {
        planVersion: 1,
        strategyKey: "best_of_n@1",
        budget: {
          maxMembers: 1,
          maxConcurrentMembers: 1,
          maxWaves: 1,
          maxStageAttempts: 2,
          deadlineMs: null,
        },
        information: { kind: "isolated" },
        roles: [],
        stages: [],
      },
      strategyConfig: {},
      status: "finalizing",
      activeStageId: "stage-4-finalize",
      outcome: null,
      workflowHandoff: {
        workflowId: "wf-1",
        workflowVersionId: "wfv-1",
        workflowVersion: 1,
        workflowName: "Release Gate",
        triggerMode: "manual",
        deliveryMode: "preview",
        maxRepairRounds: 2,
        completionPolicy: "review_only",
        state: "failed",
        sourceKey: "handoff-source-1",
        expectedHeadSha: "1111111111abcdef",
        bindingId: null,
        runId: null,
        submissionId: null,
        error: "Workflow handoff delivery failed",
      },
      unreadable: null,
      failureAcknowledgedAt: null,
      error: null,
      createdAt: now - 10 * 60_000,
      updatedAt: now - 60_000,
      completedAt: null,
    },
    members: [
      {
        id: "member-1",
        runId,
        roleKey: "candidate-1",
        roleLabel: "Candidate 1",
        ordinal: 1,
        wave: 1,
        taskId: "task-1",
        status: "submitted",
        selectedAttemptId: "attempt-1",
        resultLabel: null,
        error: null,
        createdAt: now - 10 * 60_000,
        updatedAt: now - 2 * 60_000,
      },
    ],
    attempts: [
      {
        id: "attempt-1",
        runId,
        memberId: "member-1",
        attempt: 1,
        taskId: "task-1",
        sessionId: "sess-1",
        agent: "claude",
        requestedModel: null,
        requestedEffort: null,
        observedModel: "claude-sonnet",
        baseSha: "abcdef0123456789",
        worktreePath: daemon.repo,
        branch: "orca/candidate-1",
        status: "submitted",
        error: null,
        createdAt: now - 10 * 60_000,
        updatedAt: now - 2 * 60_000,
        startedAt: now - 9 * 60_000,
        finishedAt: now - 2 * 60_000,
      },
    ],
    artifacts: [
      {
        id: "art-restore-1",
        runId,
        attemptId: "attempt-1",
        kind: "commit",
        formatVersion: 1,
        attempt: 1,
        status: "ready",
        locator: {
          ref: `refs/mission-control/ensembles/${runId}/art-restore-1`,
          snapshotSha: "1111111111abcdef",
          baseSha: "abcdef0123456789",
        },
        digest: "deadbeef0011",
        metadata: {
          reported: { summary: "Candidate snapshot ready for restore", checks: ["npm test"] },
          observed: { filesChanged: 2, insertions: 12, deletions: 4 },
        },
        error: null,
        createdAt: now - 2 * 60_000,
      },
    ],
    evaluations: [],
    decisions: [],
    stageAttempts: [],
    llmCalls: [],
    events: [],
    pagination: {
      eventsTotal: 0,
      eventsReturned: 0,
      attemptsTotal: 1,
      attemptsReturned: 1,
    },
  };

  await page.route(`**/api/ensembles/${runId}`, async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(detail),
    });
  });

  for (const [skin, expectedDangerBg] of [
    ["orca-dark", "rgb(220, 38, 38)"],
    ["orca-light", "rgb(228, 0, 20)"],
  ] as const) {
    await setUiConfig(daemon, { skin, layout: "console" });
    await page.goto(`${daemon.baseURL}/#/ensembles/${runId}`);
    if (skin === "orca-light") await page.reload();
    await expectDashboardReady(page);
    await expect(page.locator("html")).toHaveAttribute("data-skin", skin);
    await expect(
      page.getByRole("heading", { level: 3, name: "Verify destructive confirmation controls" }),
    ).toBeVisible();

    // 1. Artifact checkout reset confirmation (`EnsembleArtifacts.tsx`).
    await page.getByRole("button", { name: "Reset checkout…", exact: true }).click();
    await page.mouse.move(0, 0);
    const restoreGroup = page.getByRole("group", { name: "Confirm checkout reset" });
    await expect(restoreGroup).toBeVisible();
    const restoreConfirmBtn = restoreGroup.getByRole("button", {
      name: "Reset checkout",
      exact: true,
    });
    await expect(restoreConfirmBtn).toHaveClass(/\bbtn-danger\b/);
    await expect(restoreConfirmBtn).not.toHaveClass(/\bbtn-primary\b/);
    await expect(restoreConfirmBtn).toHaveCSS("background-color", expectedDangerBg);
    await expect(restoreConfirmBtn).toHaveCSS("color", "rgb(255, 255, 255)");
    await restoreGroup.getByRole("button", { name: "Keep checkout", exact: true }).click();
    await expect(restoreGroup).toBeHidden();

    // 2. Skip workflow handoff confirmation (`EnsembleActions.tsx`).
    await page.getByRole("button", { name: "Skip workflow handoff…", exact: true }).click();
    await page.mouse.move(0, 0);
    const skipGroup = page.getByRole("group", { name: "Confirm skip workflow handoff" });
    await expect(skipGroup).toBeVisible();
    const skipConfirmBtn = skipGroup.getByRole("button", { name: "Skip handoff", exact: true });
    await expect(skipConfirmBtn).toHaveClass(/\bbtn-danger\b/);
    await expect(skipConfirmBtn).not.toHaveClass(/\bbtn-primary\b/);
    await expect(skipConfirmBtn).toHaveCSS("background-color", expectedDangerBg);
    await expect(skipConfirmBtn).toHaveCSS("color", "rgb(255, 255, 255)");
    await skipGroup.getByRole("button", { name: "Keep handoff", exact: true }).click();
    await expect(skipGroup).toBeHidden();
  }
});

test("Ensembles decision dossier renders completed comparison and monochrome Adopt CTA in Orca Dark and Orca Light", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 1200 });
  const runId = "e2e-decision-dossier-run";
  const now = Date.now();
  const detail: EnsembleRunDetailResponse = {
    run: {
      id: runId,
      sourceKind: "manual",
      sourceKey: "e2e-decision-dossier",
      sourceId: null,
      strategyId: "best_of_n",
      strategyKey: "best_of_n@1",
      strategyVersion: 1,
      strategyLabel: "Best of N",
      title: "Compare streaming parser recovery strategies",
      intent: "Keep streaming recovery bounded without dropping trailing tokens.",
      repoRoot: daemon.repo,
      baseBranch: "main",
      baseSha: "abcdef0123456789",
      plan: {
        planVersion: 1,
        strategyKey: "best_of_n@1",
        budget: {
          maxMembers: 2,
          maxConcurrentMembers: 2,
          maxWaves: 1,
          maxStageAttempts: 2,
          deadlineMs: null,
        },
        information: { kind: "isolated" },
        roles: [],
        stages: [],
      },
      strategyConfig: {},
      status: "awaiting_decision",
      activeStageId: "stage-3-decision",
      outcome: null,
      workflowHandoff: null,
      unreadable: null,
      failureAcknowledgedAt: null,
      error: null,
      createdAt: now - 12 * 60_000,
      updatedAt: now - 60_000,
      completedAt: null,
    },
    members: [
      {
        id: "member-1",
        runId,
        roleKey: "candidate-1",
        roleLabel: "Candidate 1",
        ordinal: 1,
        wave: 1,
        taskId: "task-1",
        status: "submitted",
        selectedAttemptId: "attempt-1",
        resultLabel: null,
        error: null,
        createdAt: now - 12 * 60_000,
        updatedAt: now - 4 * 60_000,
      },
      {
        id: "member-2",
        runId,
        roleKey: "candidate-2",
        roleLabel: "Candidate 2",
        ordinal: 2,
        wave: 1,
        taskId: "task-2",
        status: "submitted",
        selectedAttemptId: "attempt-2",
        resultLabel: null,
        error: null,
        createdAt: now - 12 * 60_000,
        updatedAt: now - 3 * 60_000,
      },
    ],
    attempts: [
      {
        id: "attempt-1",
        runId,
        memberId: "member-1",
        attempt: 1,
        taskId: "task-1",
        sessionId: "sess-1",
        agent: "claude",
        requestedModel: null,
        requestedEffort: null,
        observedModel: "claude-opus",
        baseSha: "abcdef0123456789",
        worktreePath: daemon.repo,
        branch: "orca/candidate-1",
        status: "submitted",
        error: null,
        createdAt: now - 12 * 60_000,
        updatedAt: now - 4 * 60_000,
        startedAt: now - 11 * 60_000,
        finishedAt: now - 4 * 60_000,
      },
      {
        id: "attempt-2",
        runId,
        memberId: "member-2",
        attempt: 1,
        taskId: "task-2",
        sessionId: "sess-2",
        agent: "codex",
        requestedModel: null,
        requestedEffort: null,
        observedModel: "gpt-5",
        baseSha: "abcdef0123456789",
        worktreePath: daemon.repo,
        branch: "orca/candidate-2",
        status: "submitted",
        error: null,
        createdAt: now - 12 * 60_000,
        updatedAt: now - 3 * 60_000,
        startedAt: now - 11 * 60_000,
        finishedAt: now - 3 * 60_000,
      },
    ],
    artifacts: [
      {
        id: "art-1",
        runId,
        attemptId: "attempt-1",
        kind: "commit",
        formatVersion: 1,
        attempt: 1,
        status: "ready",
        locator: {
          ref: `refs/mission-control/ensembles/${runId}/art-1`,
          snapshotSha: "1111111111abcdef",
          baseSha: "abcdef0123456789",
        },
        digest: "deadbeef0011",
        metadata: {
          reported: {
            summary: "Bounded ring buffer recovery with zero extra allocations.",
            checks: ["npm test", "npm run typecheck"],
          },
          observed: { filesChanged: 2, insertions: 34, deletions: 8 },
          agentCostUsd: 0.42,
        },
        error: null,
        createdAt: now - 4 * 60_000,
        readyAt: now - 4 * 60_000,
      },
      {
        id: "art-2",
        runId,
        attemptId: "attempt-2",
        kind: "commit",
        formatVersion: 1,
        attempt: 1,
        status: "ready",
        locator: {
          ref: `refs/mission-control/ensembles/${runId}/art-2`,
          snapshotSha: "2222222222abcdef",
          baseSha: "abcdef0123456789",
        },
        digest: "deadbeef0022",
        metadata: {
          reported: {
            summary: "Full token re-scan recovery path.",
            checks: ["npm test"],
          },
          observed: { filesChanged: 5, insertions: 118, deletions: 41 },
          agentCostUsd: 0.65,
        },
        error: null,
        createdAt: now - 3 * 60_000,
        readyAt: now - 3 * 60_000,
      },
    ],
    stageAttempts: [
      {
        id: "sa-review-1",
        runId,
        stageId: "stage-2-review",
        driverKind: "review",
        driverKey: "comparative_review@1",
        attempt: 1,
        commandKey: "cmd-review-1",
        status: "succeeded",
        input: {},
        output: {},
        error: null,
        createdAt: now - 2 * 60_000,
        updatedAt: now - 60_000,
        startedAt: now - 2 * 60_000,
        finishedAt: now - 60_000,
      },
    ],
    evaluations: [
      {
        id: "eval-1",
        runId,
        stageAttemptId: "sa-review-1",
        attempt: 1,
        method: "comparative_review",
        runnerId: "claude",
        modelId: "claude-opus",
        inputFingerprint: "fp-decision-1",
        subjectArtifactIds: ["art-1", "art-2"],
        result: {
          payloadVersion: 1,
          body: {
            version: 1,
            recommendedArtifactId: "art-1",
            comparison: "Both candidates pass all parser recovery tests; Candidate 1 is smaller and avoids full re-scans.",
            caveats: [],
            scorecards: [
              {
                artifactId: "art-1",
                score: 92,
                rank: 1,
                strengths: ["Minimal targeted diff", "Preserves streaming memory bound"],
                risks: [],
                rationale: "Clean bounded recovery without rewriting the tokenizer.",
                confidence: 0.9,
              },
              {
                artifactId: "art-2",
                score: 74,
                rank: 2,
                strengths: ["Covers trailing newline edge case"],
                risks: ["Re-scans entire buffer on malformed frames"],
                rationale: "Correct output but broader blast radius.",
                confidence: 0.75,
              },
            ],
            evidenceTruncated: false,
          },
        },
        status: "succeeded",
        error: null,
        createdAt: now - 2 * 60_000,
        updatedAt: now - 60_000,
        finishedAt: now - 60_000,
      },
    ],
    decisions: [],
    llmCalls: [],
    events: [],
    pagination: {
      eventsTotal: 0,
      eventsReturned: 0,
      attemptsTotal: 2,
      attemptsReturned: 2,
    },
  };

  await page.route(`**/api/ensembles/${runId}`, async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(detail),
    });
  });

  for (const [skin, primaryBg, primaryColor] of [
    ["orca-dark", "rgb(229, 229, 229)", "rgb(23, 23, 23)"],
    ["orca-light", "rgb(23, 23, 23)", "rgb(250, 250, 250)"],
  ] as const) {
    await setUiConfig(daemon, { skin, layout: "console" });
    await page.goto(`${daemon.baseURL}/#/ensembles/${runId}`);
    if (skin === "orca-light") await page.reload();
    await expectDashboardReady(page);
    await expect(page.locator("html")).toHaveAttribute("data-skin", skin);
    await expect(
      page.getByRole("heading", { level: 3, name: "Compare streaming parser recovery strategies" }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { level: 4, name: "Comparison" })).toBeVisible();
    await expect(page.getByText(/score 92\/100/)).toBeVisible();
    await expect(page.getByText(/score 74\/100/)).toBeVisible();

    const decisionForm = page.getByRole("form", { name: "Confirm a winner" });
    await expect(decisionForm).toBeVisible();
    await decisionForm
      .getByLabel(/Rationale/)
      .fill("Candidate 1 keeps streaming recovery minimal and avoids re-scanning.");
    await decisionForm.getByRole("checkbox").check();
    await page.mouse.move(0, 0);

    const adoptBtn = decisionForm.getByRole("button", { name: "Confirm winner", exact: true });
    await page
      .locator(".ensemble-result-head")
      .evaluate((el) => el.scrollIntoView({ block: "start" }));
    await expect(adoptBtn).toBeEnabled();
    await expect(adoptBtn).toHaveClass(/\bbtn-primary\b/);
    await expect(adoptBtn).toHaveCSS("background-color", primaryBg);
    await expect(adoptBtn).toHaveCSS("color", primaryColor);
    await shoot(page, `${skin}-ensembles-decision`);
  }
});
