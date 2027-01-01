import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { stagedGraph } from "../../test/helpers/workflow-v2-graph.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";
import { TOP_BAR_WORKFLOWS_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";
import { V2_FAST, allowV2, askForWork, bindV2, capturer, setCommand, tell } from "../fixtures/workflow-v2.ts";

/**
 * The top bar's figure for work that runs in workflows, against the real daemon.
 *
 * One run on each engine holds a real process open, so what is running is known exactly. The
 * figure counts runs, stands beside `working` rather than in it, opens the runs it counts, and is
 * gone once nothing runs. What each engine counts is pinned in `test/`. No model runs.
 */

test.use({ daemonEnv: V2_FAST });
const capture = capturer("topbar-workflow-count");

const segment = (page: Page, label: string): Locator =>
  page.getByRole("banner").locator(".pulse-seg").filter({ has: page.getByText(label, { exact: true }) });

/** A Command that says it is up, and then runs until the spec lets it end. */
function held(daemon: DaemonHandle, name: string) {
  const up = join(daemon.home, `${name}-up`);
  const go = join(daemon.home, `${name}-go`);
  return {
    argv: ["sh", "-c", 'touch "$1"; while [ ! -f "$2" ]; do sleep 0.05; done', name, up, go],
    isUp: () => existsSync(up),
    end: () => writeFileSync(go, ""),
  };
}

/** A V1 workflow with one Command, bound to a new session and submitted. */
async function runV1(daemon: DaemonHandle, name: string, slot: "build"): Promise<void> {
  const graph = stagedGraph([[{ id: slot, kind: "check", slot }]]);
  const { workflow } = await api(daemon, "/api/workflows", {
    name,
    draft: {
      nodes: graph.nodes.map((node, index) => ({ ...node, position: { x: index * 220, y: 0 }, ...(node.kind === "end" ? { outcome: "Approved" } : {}) })),
      edges: graph.edges,
    },
  }) as { workflow: { id: string } };
  const { version } = await api(daemon, `/api/workflows/${workflow.id}/publish`, { expectedDraftRevision: 1 }) as { version: { id: string } };
  const session = await dispatch(daemon, `${name} session`);
  const binding = await api(daemon, "/api/workflow-bindings", {
    workflowVersionId: version.id, sessionId: session.id, deliveryMode: "preview", maxRepairRounds: 3,
  }) as { id: string };
  await api(daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: "topbar-workflow-count" });
}

test("the top bar counts the runs with something running, beside the sessions that are working", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1680, height: 900 });
  // Disposable worktrees: a pool return needs a census of the whole host, which isn't what this is about.
  await api(daemon, "/api/worktrees/config", { enabled: false }, "PUT");
  await allowV2(daemon);
  const build = held(daemon, "build");
  const unit = held(daemon, "test");
  await setCommand(daemon, "build", { defaultCommand: build.argv });
  await setCommand(daemon, "test", { defaultCommand: unit.argv });
  await setCommand(daemon, "lint", { defaultCommand: ["sh", "-c", "echo fine"] });

  const figure = segment(page, "in workflows");
  const working = segment(page, "working");
  await runV1(daemon, "First engine", "build");
  await expect.poll(build.isUp, { timeout: 60_000 }).toBe(true);
  await expect(segment(page, "session")).toBeVisible();
  await expect(figure, "the preview is off").toHaveCount(0);
  await setFeatureFlag(daemon.baseURL, TOP_BAR_WORKFLOWS_FLAG_ID, true);
  await expect(figure).toHaveText("1in workflows");
  await expect(working, "a workflow's Command is not a working session").toHaveCount(0);

  // The second run has two Commands, which take turns: one runs, and one waits.
  const session = await bindV2(daemon, "Second engine session", { name: "Second engine", stages: [[{ slot: "test" }, { slot: "lint" }]] });
  await askForWork(daemon, session);
  await expect.poll(unit.isUp, { timeout: 60_000 }).toBe(true);
  await expect(figure).toHaveText("2in workflows");
  await expect(working).toHaveCount(0);

  // The session goes on working while its own workflow runs, and each is counted where it belongs.
  await tell(daemon, session, "E2E_HOLD_TURN_UNTIL_RELEASED");
  await expect(working).toHaveText("1working");
  await expect(figure).toHaveText("2in workflows");
  await capture(page, page.getByRole("banner"), "top-bar");
  await capture(page, page.locator(".pulse"), "status-group");
  await figure.hover();
  const tip = page.locator(".tooltip");
  await expect(tip).toHaveText("2 Commands are running in 2 workflow runs. 1 more is waiting for a free slot or a retry. Open Runs");
  if (process.env.MC_E2E_EVIDENCE) {
    await page.screenshot({ path: "e2e/.artifacts/topbar-workflow-count/tooltip.png", clip: { x: 0, y: 0, width: 1680, height: 130 } });
  }

  // The bar stays on one row when it has little room, and the figure outlives its word.
  await page.setViewportSize({ width: 900, height: 900 });
  await expect(figure.locator(".pulse-n")).toHaveText("2");
  await expect.poll(async () => (await page.getByRole("banner").boundingBox())!.height).toBeLessThan(60);
  await capture(page, page.getByRole("banner"), "top-bar-narrow");
  await page.setViewportSize({ width: 1680, height: 900 });

  await figure.click();
  await expect(page).toHaveURL(/#\/runs\?status=running$/);
  await expect(page.getByRole("button", { name: "Running", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: /First engine/ }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /Second engine/ }).first()).toBeVisible();

  build.end();
  await expect(figure).toHaveText("1in workflows", { timeout: 30_000 });
  unit.end();
  await expect(figure, "nothing runs any more").toHaveCount(0, { timeout: 30_000 });
  await expect(working, "the session still does").toHaveText("1working");
  await capture(page, page.getByRole("banner"), "top-bar-nothing-running");
  writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");
});

test("Settings lists the figure while the preview is on, and hiding it takes it off the bar", async ({ dashboard: page, daemon }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1680, height: 1000 });
  await api(daemon, "/api/worktrees/config", { enabled: false }, "PUT");
  await allowV2(daemon);
  const build = held(daemon, "build");
  await setCommand(daemon, "build", { defaultCommand: build.argv });
  await runV1(daemon, "Held run", "build");
  await page.goto(`${daemon.baseURL}/#/settings/display`);
  await openDisplaySection(page, "Top bar & Line");
  const box = page.getByRole("checkbox", { name: "In workflows", exact: true });
  await expect(page.getByRole("checkbox", { name: "Working", exact: true })).toBeVisible();
  await expect(box).toHaveCount(0);

  await setFeatureFlag(daemon.baseURL, TOP_BAR_WORKFLOWS_FLAG_ID, true);
  await expect(box).toBeChecked();
  const figure = segment(page, "in workflows");
  await expect(figure).toHaveText("1in workflows", { timeout: 60_000 });
  // The preview is out of the accessibility tree, so it is read by its class.
  const drawn = page.locator(".topbar-preview .pulse-workflows");
  await expect(drawn).toHaveText("2in workflows");
  await capture(page, page.locator('[data-anchor="display/topbar"]'), "settings");
  await box.uncheck();
  await expect(figure).toHaveCount(0);
  await expect(drawn).toHaveCount(0);
  await page.reload();
  await openDisplaySection(page, "Top bar & Line");
  await expect(box).not.toBeChecked();
  await expect(figure).toHaveCount(0);
  await box.check();
  await expect(figure).toHaveText("1in workflows");
  build.end();
});
