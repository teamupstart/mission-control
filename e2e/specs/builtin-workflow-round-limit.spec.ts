import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * Changing a built-in workflow's maximum repair rounds in place, without Duplicate.
 *
 * `test/builtin-workflow-round-limit.test.ts` pins the store and the route, and
 * `test/builtin-workflows-web.test.ts` pins that the rail renders exactly one live field. Only
 * a browser can see the number an operator types reach `PUT /api/workflows/:id/round-limit`,
 * come back on reload, show in both editing views, and leave every other control disabled.
 *
 * No model tokens: nothing here binds or runs the workflow.
 */

const EVIDENCE = artifactsDir("builtin-workflow-round-limit");
const BUILTIN = "No-Mistakes Review (High Rigor)";
// Anchor the built-in badge so a copy could never match.
const BUILTIN_BUTTON = /^No-Mistakes Review \(High Rigor\)\s*built-in\b/i;

async function shoot(target: Page | Locator, name: string): Promise<void> {
  const capture = process.env.MC_E2E_EVIDENCE;
  if (!capture || (capture !== "1" && capture !== name)) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/builtin-workflow-round-limit/${name}.png`);
}

interface Defaults { triggerMode: string; deliveryMode: string; maxRepairRounds: number }
interface Detail {
  workflow: {
    id: string;
    name: string;
    description: string;
    draft: unknown;
    completionPolicy: unknown;
    evidenceReadinessPolicy: string;
    bindingDefaults: Defaults;
    shippedMaxRepairRounds?: number;
  };
  versions: Array<{ version: number; bindingDefaults: Defaults; completionPolicy: unknown }>;
}

async function builtinDetail(daemon: DaemonHandle): Promise<Detail> {
  const summaries = await (await fetch(`${daemon.baseURL}/api/workflows`)).json() as Array<{ id: string; name: string }>;
  const id = summaries.find((summary) => summary.name === BUILTIN)!.id;
  return await (await fetch(`${daemon.baseURL}/api/workflows/${encodeURIComponent(id)}`)).json() as Detail;
}

/** Everything the operator must NOT be able to change, as the daemon reports it. */
function lockedFields(detail: Detail) {
  const { maxRepairRounds: _rounds, ...otherDefaults } = detail.workflow.bindingDefaults;
  return {
    name: detail.workflow.name,
    description: detail.workflow.description,
    draft: detail.workflow.draft,
    completionPolicy: detail.workflow.completionPolicy,
    evidenceReadinessPolicy: detail.workflow.evidenceReadinessPolicy,
    otherDefaults,
    versions: detail.versions.map(({ version, completionPolicy, bindingDefaults }) => ({
      version,
      completionPolicy,
      triggerMode: bindingDefaults.triggerMode,
      deliveryMode: bindingDefaults.deliveryMode,
    })),
  };
}

test("a built-in workflow's repair rounds can be changed and saved, and nothing else can", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  const before = await builtinDetail(daemon);
  const shipped = before.workflow.bindingDefaults.maxRepairRounds;
  expect(before.workflow.shippedMaxRepairRounds).toBeUndefined();

  await dashboard.goto(`${daemon.baseURL}/#/workflows`);
  await dashboard.getByRole("button", { name: BUILTIN_BUTTON }).click();
  await expect(dashboard.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(BUILTIN);
  await expect(dashboard.locator(".wf-state.builtin"))
    .toContainText("Only its repair settings can be changed here");

  const rail = dashboard.getByRole("complementary", { name: "Workflow settings and validation" });
  const rounds = rail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true });
  const save = rail.getByRole("button", { name: "Save repair settings" });

  // Every other workflow setting stays read-only beside the live repair settings.
  await expect(rail.getByRole("textbox", { name: "Name", exact: true })).toBeDisabled();
  await expect(rail.getByRole("textbox", { name: "Description" })).toBeDisabled();
  for (const label of ["Default trigger", "Default delivery", "Final gate"]) {
    await expect(rail.getByRole("combobox", { name: label })).toBeDisabled();
  }
  const preflight = rail.getByRole("group", { name: "Evidence preflight" });
  await expect(preflight.getByRole("radio", { name: "Off" })).toBeDisabled();
  await expect(preflight.getByRole("radio", { name: "Criterion mapped" })).toBeDisabled();
  await expect(preflight.getByRole("radio", { name: "Criterion mapped" })).toBeChecked();
  await expect(rounds).toBeEnabled();
  await expect(rounds).toHaveValue(String(shipped));
  await expect(save).toBeDisabled();
  await expect(rail.getByRole("button", { name: "Reset repair settings" })).toHaveCount(0);

  // Out of range is refused on screen before anything is sent.
  await rounds.fill("0");
  await expect(rail.getByRole("alert")).toHaveText("Enter a whole number from 1 through 40.");
  await expect(save).toBeDisabled();

  const target = shipped + 3;
  await rounds.fill(String(target));
  await expect(save).toBeEnabled();
  const put = dashboard.waitForResponse((response) =>
    response.url().endsWith("/round-limit") && response.request().method() === "PUT");
  await save.click();
  expect((await put).status()).toBe(200);
  await expect(rail.getByRole("button", { name: "Reset repair settings" })).toBeVisible();
  await expect(save).toBeDisabled();
  await dashboard.mouse.move(0, 0);
  await shoot(rail, "saved-rounds");

  // The daemon stored the rounds on the definition and every version, and nothing else moved.
  const after = await builtinDetail(daemon);
  expect(after.workflow.bindingDefaults.maxRepairRounds).toBe(target);
  expect(after.workflow.shippedMaxRepairRounds).toBe(shipped);
  expect(after.versions.map((version) => version.bindingDefaults.maxRepairRounds))
    .toEqual(after.versions.map(() => target));
  expect(lockedFields(after)).toEqual(lockedFields(before));

  // The current version reports the same budget a new binding of it will start from.
  const newest = Math.max(...after.versions.map((version) => version.version));
  const history = dashboard.locator(".workflow-version-history");
  await history.getByRole("button", { name: new RegExp(`^Version ${newest}\\b`) }).click();
  await expect(history.locator("dl > div").filter({ hasText: "Maximum repair rounds" }))
    .toContainText(String(target));

  // A reload shows what the daemon stored, in both editing views.
  await dashboard.reload();
  await dashboard.getByRole("button", { name: BUILTIN_BUTTON }).click();
  await expect(rounds).toHaveValue(String(target));
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  const graphRail = dashboard.getByRole("complementary", { name: "Workflow properties and validation" });
  const graphRounds = graphRail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true });
  await expect(graphRounds).toHaveValue(String(target));
  await expect(graphRounds).toBeEnabled();
  await expect(graphRail.getByRole("textbox", { name: "Name", exact: true })).toBeDisabled();
  await shoot(graphRail, "graph-view-rounds");

  // Reset returns to the shipped value and stores no override.
  await graphRail.getByRole("button", { name: "Reset repair settings" }).click();
  await expect(graphRounds).toHaveValue(String(shipped));
  await expect(graphRail.getByRole("button", { name: "Reset repair settings" })).toHaveCount(0);
  const reset = await builtinDetail(daemon);
  expect(reset.workflow.bindingDefaults.maxRepairRounds).toBe(shipped);
  expect(reset.workflow.shippedMaxRepairRounds).toBeUndefined();
});

test("another built-in saves both accepted endpoints, 40 and 1, and reads each back", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  const name = "General Review";
  const button = /^General Review\s*built-in\b/i;
  const summaries = await (await fetch(`${daemon.baseURL}/api/workflows`)).json() as Array<{ id: string; name: string }>;
  const id = summaries.find((summary) => summary.name === name)!.id;
  const read = async () => (await (await fetch(`${daemon.baseURL}/api/workflows/${encodeURIComponent(id)}`)).json() as Detail);

  await dashboard.goto(`${daemon.baseURL}/#/workflows`);
  await dashboard.getByRole("button", { name: button }).click();
  await expect(dashboard.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(name);
  const rail = dashboard.getByRole("complementary", { name: "Workflow settings and validation" });
  const rounds = rail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true });

  for (const value of [40, 1]) {
    await rounds.fill(String(value));
    await expect(rail.getByRole("alert")).toHaveCount(0);
    const put = dashboard.waitForResponse((response) =>
      response.url().endsWith("/round-limit") && response.request().method() === "PUT");
    await rail.getByRole("button", { name: "Save repair settings" }).click();
    expect((await put).status()).toBe(200);
    await expect(rail.getByRole("button", { name: "Reset repair settings" })).toBeVisible();
    const stored = await read();
    expect(stored.workflow.bindingDefaults.maxRepairRounds).toBe(value);
    expect(stored.versions.every((version) => version.bindingDefaults.maxRepairRounds === value)).toBe(true);

    await dashboard.reload();
    await dashboard.getByRole("button", { name: button }).click();
    await expect(rounds).toHaveValue(String(value));
  }
  await dashboard.mouse.move(0, 0);
  await shoot(rail, "general-review-min-rounds");

  // The other built-in was not touched by this one's saves.
  const noMistakes = await builtinDetail(daemon);
  expect(noMistakes.workflow.shippedMaxRepairRounds).toBeUndefined();
});

test("a save in flight blocks a second save or reset, even after switching views", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  const shipped = (await builtinDetail(daemon)).workflow.bindingDefaults.maxRepairRounds;
  // Seed an override so Reset is offered, then reopen on that state.
  const seeded = await fetch(
    `${daemon.baseURL}/api/workflows/${encodeURIComponent((await builtinDetail(daemon)).workflow.id)}/round-limit`,
    { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxRepairRounds: shipped + 2 }) },
  );
  expect(seeded.status).toBe(200);

  // Hold the next round-limit PUT open so the request is still in flight across a view switch.
  let puts = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await dashboard.route("**/round-limit", async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    puts += 1;
    await held;
    await route.continue();
  });

  await dashboard.goto(`${daemon.baseURL}/#/workflows`);
  await dashboard.getByRole("button", { name: BUILTIN_BUTTON }).click();
  const pipelineRail = dashboard.getByRole("complementary", { name: "Workflow settings and validation" });
  await expect(pipelineRail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true })).toHaveValue(String(shipped + 2));
  await pipelineRail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true }).fill(String(shipped + 7));
  await pipelineRail.getByRole("button", { name: "Save repair settings" }).click();
  await expect(pipelineRail.getByRole("button", { name: "Saving…" })).toBeDisabled();

  // The Graph rail is a fresh field, and it still knows a request is in flight.
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  const graphRail = dashboard.getByRole("complementary", { name: "Workflow properties and validation" });
  await expect(graphRail.getByRole("button", { name: "Reset repair settings" })).toBeDisabled();
  await expect(graphRail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true })).toBeDisabled();
  await graphRail.getByRole("button", { name: "Reset repair settings" }).click({ force: true });

  release();
  await expect(graphRail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true })).toHaveValue(String(shipped + 7));
  await expect(graphRail.getByRole("button", { name: "Reset repair settings" })).toBeEnabled();
  expect(puts, "exactly one request was sent while the first was in flight").toBe(1);
  expect((await builtinDetail(daemon)).workflow.bindingDefaults.maxRepairRounds).toBe(shipped + 7);
});

test("a saved round limit whose version refresh fails is reported as saved, with Retry", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  const before = await builtinDetail(daemon);
  const shipped = before.workflow.bindingDefaults.maxRepairRounds;
  const newest = Math.max(...before.versions.map((version) => version.version));

  // Only the follow-up version list fails. The detail load and the PUT itself go through.
  let failVersions = true;
  await dashboard.route(/\/api\/workflows\/[^/]+\/versions$/, async (route) => {
    if (failVersions) return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"unavailable"}' });
    return route.continue();
  });

  await dashboard.goto(`${daemon.baseURL}/#/workflows`);
  await dashboard.getByRole("button", { name: BUILTIN_BUTTON }).click();
  const rail = dashboard.getByRole("complementary", { name: "Workflow settings and validation" });
  await rail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true }).fill(String(shipped + 4));
  // Let the owned save's SSE summary arrive before its HTTP acknowledgement. It
  // must not start a competing detail reload that can erase the stale-history flag.
  let stored = false, competingReads = 0;
  let release!: () => void;
  const acknowledgement = new Promise<void>((resolve) => { release = resolve; });
  await dashboard.route(/\/api\/workflows\/[^/]+$/, async (route) => {
    competingReads++;
    await route.continue();
  });
  await dashboard.route("**/round-limit", async (route) => {
    const response = await route.fetch();
    stored = true;
    await acknowledgement;
    await route.fulfill({ response });
  });
  try {
    await rail.getByRole("button", { name: "Save repair settings" }).click();
    await expect.poll(() => stored).toBe(true);
    // This is injected acknowledgement latency, giving the real SSE update time to render.
    await dashboard.waitForTimeout(250);
    expect(competingReads, "an owned round-limit save must not reload its own SSE update").toBe(0);
  } finally { release(); }
  await dashboard.unroute(/\/api\/workflows\/[^/]+$/);

  // The save landed, and says so; the stale history is named rather than reported as a failed save.
  const notice = dashboard.getByRole("alert").filter({ hasText: "Repair rounds saved, but the version history could not be refreshed." });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole("button", { name: "Retry" })).toBeVisible();
  await shoot(notice, "saved-with-history-retry");
  await expect(rail.getByRole("button", { name: "Reset repair settings" })).toBeVisible();
  expect((await builtinDetail(daemon)).workflow.bindingDefaults.maxRepairRounds).toBe(shipped + 4);

  failVersions = false;
  await notice.getByRole("button", { name: "Retry" }).click();
  await expect(notice).toHaveCount(0);
  const history = dashboard.locator(".workflow-version-history");
  await history.getByRole("button", { name: new RegExp(`^Version ${newest}\\b`) }).click();
  await expect(history.locator("dl > div").filter({ hasText: "Maximum repair rounds" }))
    .toContainText(String(shipped + 4));

  // Fail again, then let a LATER save's refresh land: that save clears the stale warning and
  // its Retry on its own, with no Retry pressed.
  failVersions = true;
  await rail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true }).fill(String(shipped + 5));
  await rail.getByRole("button", { name: "Save repair settings" }).click();
  await expect(notice).toBeVisible();
  failVersions = false;
  await rail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true }).fill(String(shipped + 6));
  await rail.getByRole("button", { name: "Save repair settings" }).click();
  await expect(rail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true })).toHaveValue(String(shipped + 6));
  await expect(rail.getByRole("button", { name: "Save repair settings" })).toBeDisabled();
  await expect(notice).toHaveCount(0);
  await expect(dashboard.getByRole("button", { name: "Retry" })).toHaveCount(0);
  expect((await builtinDetail(daemon)).workflow.bindingDefaults.maxRepairRounds).toBe(shipped + 6);

  // The stale flag is gone, not merely hidden: a later, unrelated save failure reports itself
  // without offering a history Retry that no longer applies.
  await dashboard.route("**/round-limit", (route) => route.request().method() === "PUT"
    ? route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"round limit write failed"}' })
    : route.continue());
  await rail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true }).fill(String(shipped + 7));
  await rail.getByRole("button", { name: "Save repair settings" }).click();
  const failure = dashboard.getByRole("alert").filter({ hasText: "round limit write failed" });
  await expect(failure).toBeVisible();
  await expect(failure.getByRole("button", { name: "Retry" })).toHaveCount(0);
});

test("built-in judge repair settings use shipped defaults, validate input, and save from both rails", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.setViewportSize({ width: 1440, height: 900 });

  const catalog = await (await dashboard.request.get(`${daemon.baseURL}/api/workflows`)).json() as
    Array<{ id: string; name: string; builtin: boolean }>;
  const expectedByName: Record<string, { maxRepairRounds: number; judgeRepairPolicy: { maxRounds: number; exhaustion: "skip" } }> = {
    "No-Mistakes Review (High Rigor)": { maxRepairRounds: 15, judgeRepairPolicy: { maxRounds: 5, exhaustion: "skip" } },
    "General Review": { maxRepairRounds: 15, judgeRepairPolicy: { maxRounds: 5, exhaustion: "skip" } },
    "Bug Fix Review": { maxRepairRounds: 15, judgeRepairPolicy: { maxRounds: 5, exhaustion: "skip" } },
    "Plan Validation": { maxRepairRounds: 10, judgeRepairPolicy: { maxRounds: 3, exhaustion: "skip" } },
    "Local Plan Validation": { maxRepairRounds: 10, judgeRepairPolicy: { maxRounds: 3, exhaustion: "skip" } },
    "Documentation Review": { maxRepairRounds: 10, judgeRepairPolicy: { maxRounds: 3, exhaustion: "skip" } },
  };
  const builtins = catalog.filter(({ builtin }) => builtin);
  expect(builtins).toHaveLength(6);
  for (const { id, name } of builtins) {
    const expected = expectedByName[name];
    expect(expected, name).toBeDefined();
    const { workflow, versions } = await (await dashboard.request.get(
      `${daemon.baseURL}/api/workflows/${encodeURIComponent(id)}`,
    )).json() as Detail;
    for (const { bindingDefaults } of [workflow, ...versions]) {
      expect(bindingDefaults).toMatchObject(expected!);
    }
  }

  await dashboard.goto(`${daemon.baseURL}/#/workflows`);
  await dashboard.getByRole("button", { name: /^Plan Validation\s*built-in\b/i }).click();
  const rail = dashboard.getByRole("complementary", { name: "Workflow settings and validation" });
  await expect(rail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true })).toHaveValue("10");
  await expect(rail.getByRole("spinbutton", { name: "Maximum repair rounds per judge" })).toHaveValue("3");
  await shoot(rail, "plan-validation-defaults");

  await dashboard.getByRole("button", { name: /^General Review\s*built-in\b/i }).click();
  await expect(rail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true })).toHaveValue("15");
  const perJudge = rail.getByRole("spinbutton", { name: "Maximum repair rounds per judge" });
  const choices = rail.getByRole("group", { name: "When a judge reaches its limit" });
  const skip = choices.getByRole("radio", { name: "Skip this judge and continue" });
  const pause = choices.getByRole("radio", { name: "Pause and let me decide" });
  const expectInlineChoices = async () => {
    await expect(skip).toBeVisible();
    await expect(pause).toBeVisible();
    await expect(choices.getByText("Leave this judge out for the rest of the run.", { exact: true })).toBeVisible();
    await expect(choices.getByText("Wait for your decision before continuing.", { exact: true })).toBeVisible();
    await expect(skip).toHaveAccessibleDescription("Leave this judge out for the rest of the run.");
    await expect(pause).toHaveAccessibleDescription("Wait for your decision before continuing.");
  };
  await expect(perJudge).toHaveValue("5");
  await expect(skip).toBeChecked();
  await expectInlineChoices();
  const overallCapHint = "Once the overall repair allowance is used, requesting another repair blocks the workflow. New bindings use these settings.";
  await expect(rail.getByText(overallCapHint, { exact: true })).toBeVisible();
  await shoot(rail, "judge-repair-overall-cap");

  const save = rail.getByRole("button", { name: "Save repair settings" });
  await pause.check();
  await expect(pause).toBeChecked();
  await expectInlineChoices();
  await shoot(rail, "judge-repair-inline-pause");
  await expect(save).toBeEnabled();
  await perJudge.fill("41");
  await expect(perJudge).toHaveAttribute("aria-invalid", "true");
  await expect(rail.getByRole("alert")).toHaveText("Enter a whole number from 1 through 40.");
  await expect(save).toBeDisabled();
  await shoot(rail, "judge-repair-invalid-limit");
  await perJudge.fill("3");
  await expect(rail.getByRole("alert")).toHaveCount(0);
  await expect(save).toBeEnabled();
  await save.click();
  await expect(rail.getByRole("button", { name: "Reset repair settings" })).toBeVisible();
  await dashboard.reload();
  await dashboard.getByRole("button", { name: /^General Review\s*built-in\b/i }).click();
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  const graphRail = dashboard.getByRole("complementary", { name: "Workflow properties and validation" });
  await expect(graphRail.getByRole("spinbutton", { name: "Maximum repair rounds per judge" })).toHaveValue("3");
  await expect(graphRail.getByRole("radio", { name: "Pause and let me decide" })).toBeChecked();
  await expect(graphRail.getByText(overallCapHint, { exact: true })).toBeVisible();
  await shoot(graphRail.getByText("Workflow settings", { exact: true }).locator(".."), "judge-repair-pause");

  const total = graphRail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true });
  await total.fill("22");
  await graphRail.getByRole("button", { name: "Reset repair settings" }).click();
  await expect(total).toHaveValue("15");
  await expect(graphRail.getByRole("spinbutton", { name: "Maximum repair rounds per judge" })).toHaveValue("5");
  await expect(graphRail.getByRole("radio", { name: "Skip this judge and continue" })).toBeChecked();
});

test("resetting a built-in does not replace another workflow's judge settings", async ({ dashboard, daemon }) => {
  const catalog = await (await dashboard.request.get(`${daemon.baseURL}/api/workflows`)).json() as
    Array<{ id: string; name: string }>;
  const origin = catalog.find(({ name }) => name === BUILTIN)!;
  const destination = catalog.find(({ name }) => name === "General Review")!;
  for (const [workflow, maxRounds] of [[origin, 3], [destination, 8]] as const) {
    const saved = await dashboard.request.put(`${daemon.baseURL}/api/workflows/${workflow.id}/round-limit`, {
      data: { maxRepairRounds: 20 + maxRounds, judgeRepairPolicy: { maxRounds, exhaustion: "pause" } },
    });
    expect(saved.ok()).toBe(true);
  }

  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await dashboard.route(`**/api/workflows/${origin.id}/round-limit`, async (route) => {
    await held;
    await route.continue();
  });
  await dashboard.goto(`${daemon.baseURL}/#/workflows`);
  await dashboard.getByRole("button", { name: BUILTIN_BUTTON }).click();
  const rail = dashboard.getByRole("complementary", { name: "Workflow settings and validation" });
  const response = dashboard.waitForResponse((result) => result.url().endsWith("/round-limit"));
  await rail.getByRole("button", { name: "Reset repair settings" }).click();
  await dashboard.getByRole("button", { name: /^General Review\s*built-in\b/i }).click();
  const judge = rail.getByRole("spinbutton", { name: "Maximum repair rounds per judge" });
  await expect(judge).toHaveValue("8");
  release();
  expect((await response).ok()).toBe(true);
  await expect(judge).toBeEnabled();
  await expect(judge).toHaveValue("8");
  await expect(rail.getByRole("spinbutton", { name: "Maximum repair rounds", exact: true })).toHaveValue("28");
  await expect(rail.getByRole("radio", { name: "Pause and let me decide" })).toBeChecked();
});

test("an authored workflow saves judge settings and restores the saved limit on invalid blur", async ({
  dashboard, daemon,
}) => {
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  const created = await dashboard.request.post(`${daemon.baseURL}/api/workflows`, {
    data: { name: "Authored judge repair settings" },
  });
  expect(created.ok()).toBe(true);
  const { workflow } = await created.json() as Detail;
  await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${workflow.id}`);
  const rail = dashboard.getByRole("complementary", { name: /^Workflow (settings|properties) and validation$/ });
  const rounds = rail.getByRole("spinbutton", { name: "Maximum repair rounds per judge" });
  const pause = rail.getByRole("radio", { name: "Pause and let me decide" });
  const readDefaults = async () => {
    const response = await dashboard.request.get(`${daemon.baseURL}/api/workflows/${workflow.id}`);
    expect(response.ok()).toBe(true);
    return ((await response.json()) as Detail).workflow.bindingDefaults;
  };
  await expect(rounds).toHaveValue("5");
  await rounds.fill("4");
  await pause.check();
  await expect.poll(readDefaults).toMatchObject({ judgeRepairPolicy: { maxRounds: 4, exhaustion: "pause" } });
  const saved = await readDefaults();
  await dashboard.reload();
  await expect(rounds).toHaveValue("4");
  await expect(pause).toBeChecked();

  await rounds.fill("0");
  await expect(rounds).toHaveValue("0");
  await expect(rail.getByRole("alert")).toHaveText("Enter a whole number from 1 through 40.");
  await rounds.press("Tab");
  await expect(rounds).toHaveValue("4");
  await expect(rail.getByRole("alert")).toHaveCount(0);
  await expect(pause).toBeChecked();
  expect(await readDefaults()).toEqual(saved);
});
