import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { WORKFLOWS_V2_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { V2_FAST, allowV2, capturer, detailsOf } from "../fixtures/workflow-v2.ts";
import type { Task, TaskKind } from "../../src/shared/types.ts";
import type { WorkflowConfig } from "../../src/shared/workflow.ts";

/**
 * Settings → Workflows: which engine's workflows new tasks get. V1 is the default for everyone, and V2
 * takes two steps: the preview, then this choice, which says what it changes before it changes it.
 */

test.use({ daemonEnv: { ...V2_FAST } });
const capture = capturer("workflows-v2-defaults");
const KINDS: TaskKind[] = ["ship", "bugfix", "plan", "document", "scout"];
const V1 = ["builtin-workflow:no-mistakes-review", "builtin-workflow:bug-fix-review", "builtin-workflow:plan-validation", "builtin-workflow:documentation-review", null];
const V2 = V1.map((id) => id && id.replace("builtin-workflow:", "builtin-workflow-v2:"));

const chooser = (page: Page): Locator => page.getByRole("group", { name: "New tasks use" });
const comparison = (page: Page): Locator => page.getByRole("table").filter({ hasText: "Rounds per run" });

async function openSettings(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/settings/workflows`);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Live delivery" })).toBeVisible();
}

/** A backlog task of each kind that names no workflow, as the API and the dispatch form file it. */
async function filed(daemon: DaemonHandle): Promise<Array<string | null>> {
  const ids: Array<string | null> = [];
  for (const kind of KINDS) {
    const task = await api(daemon, "/api/tasks", { repoRoot: daemon.repo, intent: `Try a ${kind}`, title: `Try a ${kind}`, agent: "claude", kind, backlog: true }) as Task;
    ids.push(task.workflowId ?? null);
  }
  return ids;
}

test("V2 becomes the default in two steps, and says what moves before it does", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  // Every preview at once, as Alpha updates does it, takes neither step.
  await api(daemon, "/api/feature-flags", { kind: "master", enabled: true }, "PUT");
  await openSettings(page, daemon);
  await expect(chooser(page)).toHaveCount(0);
  await expect(comparison(page)).toHaveCount(0);

  // The first step shows the choice, and it is still V1.
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, true);
  await openSettings(page, daemon);
  await expect(chooser(page).getByRole("radio", { name: "V1" })).toBeChecked();
  expect(await filed(daemon)).toEqual(V1);
  await expect(comparison(page).getByRole("columnheader")).toHaveText(["Kept runs", "V1", "V2"]);
  await expect(comparison(page).getByRole("row", { name: /^Runs finished/ })).toBeVisible();
  await expect(page.getByText("No V2 workflow has run yet.", { exact: false })).toBeVisible();
  await capture(page, page, "settings");

  // The second one names each workflow before and after, and keeps what you chose yourself.
  await api(daemon, "/api/workflows/config", { kindWorkflowDefaults: { bugfix: "builtin-workflow:general-review" } }, "PATCH");
  await openSettings(page, daemon);
  await chooser(page).getByRole("radio", { name: "V2" }).click();
  const confirm = page.getByRole("dialog", { name: "Use V2 workflows by default" });
  await expect(confirm).toContainText("Plan Validation");
  await expect(confirm).toContainText("Plan Validation (V2)");
  await expect(confirm).toContainText("Repository setup");
  await expect(confirm).toContainText("Ship it");
  await expect(confirm).toContainText("General Review (your own choice, stays)");
  await expectContentClearsBorder(confirm);
  await capture(page, confirm, "what-moves");

  // Closing it changes nothing.
  await page.keyboard.press("Escape");
  await expect(confirm).toBeHidden();
  await expect(chooser(page).getByRole("radio", { name: "V1" })).toBeChecked();
  expect((await api(daemon, "/api/workflows/config") as WorkflowConfig).useV2ByDefault).toBeUndefined();

  await chooser(page).getByRole("radio", { name: "V2" }).click();
  await confirm.getByRole("button", { name: "Use V2" }).click();
  await expect(confirm).toBeHidden();
  await expect(chooser(page).getByRole("radio", { name: "V2" })).toBeChecked();
  const mine = [...V2];
  mine[1] = "builtin-workflow:general-review";
  expect(await filed(daemon)).toEqual(mine);

  // The dispatch form and Settings → Tasks say the same.
  await page.goto(`${daemon.baseURL}/#/settings/tasks`);
  const row = page.getByRole("combobox", { name: "Default after-work Workflow for ship tasks", exact: true });
  await expect(row.locator("option:checked")).toHaveText("Built-in default (No-Mistakes Review (High Rigor) (V2))");

  // With the preview off the choice has no effect, and going back to V1 needs no question.
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, false);
  await openSettings(page, daemon);
  await expect(chooser(page)).toHaveCount(0);
  expect((await filed(daemon))[0]).toBe(V1[0]);
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, true);
  await openSettings(page, daemon);
  await expect(chooser(page).getByRole("radio", { name: "V2" })).toBeChecked();
  await chooser(page).getByRole("radio", { name: "V1" }).click();
  await expect(chooser(page).getByRole("radio", { name: "V1" })).toBeChecked();
  await expect.poll(async () => (await api(daemon, "/api/workflows/config") as WorkflowConfig).useV2ByDefault).toBe(false);
  expect((await filed(daemon))[0]).toBe(V1[0]);
});

test("a plan filed under V1 says it stays there when its storage changes, and does", async ({ dashboard: page, daemon }) => {
  const plan = await api(daemon, "/api/tasks", {
    repoRoot: daemon.repo, intent: "Plan it", title: "Plan it", agent: "claude", kind: "plan", planStorage: "repository", backlog: true,
  }) as Task;
  expect(plan.workflowId).toBe("builtin-workflow:plan-validation");
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, true);
  await api(daemon, "/api/workflows/config", { useV2ByDefault: true }, "PATCH");
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.reload();
  await page.locator(".bl-card", { hasText: plan.title }).getByRole("button", { name: plan.title, exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit a backlog task" });
  await editor.getByRole("button", { name: /^Advanced/ }).click();
  await editor.getByRole("combobox", { name: "Plan storage", exact: true }).selectOption("local");
  await expect(editor.getByRole("combobox", { name: "After work", exact: true }).locator("option:checked"))
    .toHaveText(/^Dispatch default — Local Plan Validation · v\d+$/);
  await capture(page, editor.locator(".dispatch-workflow"), "plan-stays-on-v1");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toBeHidden();
  const saved = (await api(daemon, "/api/tasks") as Task[]).find((task) => task.id === plan.id)!;
  expect([saved.planPolicy?.storage, saved.workflowId]).toEqual(["local", "builtin-workflow:local-plan-validation"]);
});

test("a plan filed under V1 stays there when its storage changes before the form could read the defaults", async ({ dashboard: page, daemon }) => {
  const plan = await api(daemon, "/api/tasks", {
    repoRoot: daemon.repo, intent: "Plan it", title: "Plan it", agent: "claude", kind: "plan", planStorage: "repository", backlog: true,
  }) as Task;
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, true);
  await api(daemon, "/api/workflows/config", { useV2ByDefault: true }, "PATCH");
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  // The form opens without the defaults, and can read them again by the time it saves.
  await page.route("**/api/workflows/config", (route) => route.abort());
  await page.reload();
  await page.locator(".bl-card", { hasText: plan.title }).getByRole("button", { name: plan.title, exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit a backlog task" });
  await editor.getByRole("button", { name: /^Advanced/ }).click();
  // Switching the kind there and back drops the plan's Workflow, so the save has to settle it.
  const kind = editor.getByRole("combobox", { name: "Kind", exact: true });
  await kind.selectOption("document");
  await kind.selectOption("plan");
  await editor.getByRole("combobox", { name: "Plan storage", exact: true }).selectOption("local");
  await page.unroute("**/api/workflows/config");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toBeHidden();
  const saved = (await api(daemon, "/api/tasks") as Task[]).find((task) => task.id === plan.id)!;
  expect([saved.planPolicy?.storage, saved.workflowId]).toEqual(["local", "builtin-workflow:local-plan-validation"]);
});

test("a V2 workflow picked while editing a V1 plan stays V2 when its storage changes", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, true);
  const plan = await api(daemon, "/api/tasks", {
    repoRoot: daemon.repo, intent: "Plan it", title: "Plan it", agent: "claude", kind: "plan", planStorage: "repository", backlog: true,
  }) as Task;
  expect(plan.workflowId).toBe("builtin-workflow:plan-validation");
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.reload();
  await page.locator(".bl-card", { hasText: plan.title }).getByRole("button", { name: plan.title, exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit a backlog task" });
  await editor.getByRole("button", { name: /^Advanced/ }).click();
  const afterWork = editor.getByRole("combobox", { name: "After work", exact: true });
  await afterWork.selectOption("builtin-workflow-v2:plan-validation");
  await editor.getByRole("combobox", { name: "Plan storage", exact: true }).selectOption("local");
  await expect(afterWork).toHaveValue("builtin-workflow-v2:local-plan-validation");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toBeHidden();
  const saved = (await api(daemon, "/api/tasks") as Task[]).find((task) => task.id === plan.id)!;
  expect([saved.planPolicy?.storage, saved.workflowId]).toEqual(["local", "builtin-workflow-v2:local-plan-validation"]);
});

test("Ship it starts the V2 review once V2 is the default", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  await api(daemon, "/api/workflows/config", { useV2ByDefault: true }, "PATCH");
  await api(daemon, "/api/foreman/config", { wrapup: "ask" }, "PUT");
  const session = await dispatch(daemon, "Ready to ship");
  await expect.poll(async () => (await api(daemon, "/api/sessions") as Array<{ id: string; state: string }>).find(({ id }) => id === session.id)?.state, { timeout: 60_000 }).toBe("idle");
  await api(daemon, `/api/sessions/${encodeURIComponent(session.id)}/queue/wrapup/asked`, { clearAnswer: true });

  await page.goto(`${daemon.baseURL}/`);
  await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Ready to ship/ }).first().click();
  await page.getByRole("tab", { name: "Work queue" }).click();
  const review = page.getByRole("button", { name: "Run No-Mistakes Review" });
  // Every run this session has, in either engine.
  const engines = async () => {
    const { items } = await api(daemon, `/api/workflow-runs?session=${encodeURIComponent(session.id)}`) as { items: Array<{ engine?: string }> };
    return items.map((run) => run.engine ?? "v1");
  };
  const confirm = page.getByRole("dialog", { name: "Run No-Mistakes Review" });
  // Without the settings there is no telling which review it is, so it says so and can be tried again.
  await page.route("**/api/workflows/config", (route) => route.abort());
  await review.click();
  await expect(page.getByText("Couldn't read which review this session gets. Try again.")).toBeVisible();
  await expect(confirm).toBeHidden();
  expect(await engines()).toEqual([]);
  await page.unroute("**/api/workflows/config");
  // The dialog named V1's review, and then the default changed. That starts neither.
  await api(daemon, "/api/workflows/config", { useV2ByDefault: false }, "PATCH");
  await review.click();
  await expect(confirm).toContainText("start the built-in review workflow");
  await api(daemon, "/api/workflows/config", { useV2ByDefault: true }, "PATCH");
  await confirm.getByRole("button", { name: "Run review" }).click();
  await expect(page.getByText("Nothing was started. Run it again to see the current one.", { exact: false })).toBeVisible();
  expect(await engines()).toEqual([]);
  await review.click();
  await expect(confirm).toContainText("Start No-Mistakes Review (V2)");
  // V2 reviews what the session hands in, so there is nothing to attach here.
  await expect(confirm.getByText(/evidence/i)).toHaveCount(0);
  await expectContentClearsBorder(confirm);
  await capture(page, confirm, "ship-it");
  await confirm.getByRole("button", { name: "Run review" }).click();
  await expect(review).toBeHidden();

  // Its run is a V2 one, and the only one in either engine.
  await expect.poll(engines).toEqual(["v2"]);
  await page.goto(`${daemon.baseURL}/#/runs`);
  const started = page.getByRole("button", { name: /V2.*No-Mistakes Review/ });
  await expect(started).toHaveCount(1);
  await started.click();
  await expect(page.getByRole("article", { name: "No-Mistakes Review (High Rigor) run" })).toBeVisible();
  expect((await detailsOf(page, daemon)).binding.sessionId).toBe(session.id);
});
