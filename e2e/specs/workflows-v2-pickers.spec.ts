import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { WORKFLOWS_V2_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { V2_FAST, allowV2, askForWork, capturer, openRun, publishV2 } from "../fixtures/workflow-v2.ts";
import { v2DoorClosed, type V2Door } from "../../src/shared/workflow-v2/doors.ts";

/**
 * Every place a workflow is picked offers V2's next to V1's, labeled, exactly where V2 can run
 * them, and never while the preview is off. Then binding one by hand and following it to its end.
 *
 * What a picker offers is read from the doors, so a phase that opens one doesn't edit this file.
 */

test.use({ daemonEnv: V2_FAST });
const capture = capturer("workflows-v2-pickers");
const V1 = /^General Review(?! \(V2\))/;
const BUILTIN_V2 = /^General Review \(V2\)/;
const V2 = /^Second opinion \(V2\)/;

async function openBind(page: Page, daemon: DaemonHandle): Promise<Locator> {
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search everything" }).fill("bind a workflow");
  await page.getByRole("option", { name: /Bind a workflow to a session…, command/ }).click();
  const dialog = page.getByRole("dialog", { name: "Bind workflow" });
  await expect(dialog).toBeVisible();
  return dialog;
}

for (const on of [true, false]) {
  test(`all six pickers, with the preview ${on ? "on" : "off"}`, async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await allowV2(daemon);
    await publishV2(daemon, { name: "Second opinion", stages: [[{ name: "Easy judge", marker: "E2E_PASS_VERDICT" }]] });
    if (!on) await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, false);
    await dispatch(daemon, "Picker session");
    for (const title of ["First card", "Second card"]) {
      await api(daemon, "/api/tasks", { repoRoot: daemon.repo, title, intent: `${title}.`, backlog: true });
    }
    await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
    /** V1's is there, so the list has loaded, and V2's exactly when it can be used here. */
    const offers = async (picker: Locator, ...doors: V2Door[]): Promise<void> => {
      await expect(picker.getByRole("option", { name: V1 })).toHaveCount(1);
      await expect(picker.getByRole("option", { name: V2 })).toHaveCount(on && doors.every((door) => v2DoorClosed(door) === null) ? 1 : 0);
      await expect(picker.getByRole("option", { name: BUILTIN_V2 })).toHaveCount(on && doors.every((door) => v2DoorClosed(door) === null) ? 1 : 0);
    };

    await page.goto(`${daemon.baseURL}/#/fleet`);
    await page.reload();
    await page.getByRole("button", { name: "Dispatch" }).click();
    const form = page.getByRole("dialog", { name: "Dispatch an agent" });
    await offers(form.getByRole("combobox", { name: "After work", exact: true }), "taskLaunch");
    await form.getByRole("radio", { name: "Ensemble" }).click();
    const winner = form.getByRole("combobox", { name: /^After the winner/ });
    await offers(winner, "ensemble");
    if (on) {
      // Its default is live delivery, which V1 takes only with a preview of its own.
      await winner.selectOption({ label: (await winner.getByRole("option", { name: V2 }).textContent())! });
      await expect(form.getByText("The workflow starts automatically on the confirmed winner.")).toBeVisible();
      await expect(form.getByText(/Enable Live review for ensemble winners/)).toHaveCount(0);
      await winner.selectOption({ index: 0 });
    }
    await page.keyboard.press("Escape");
    await expect(form).toBeHidden();

    await page.getByRole("checkbox", { name: 'Select "First card"' }).click();
    await page.getByRole("checkbox", { name: 'Select "Second card"' }).click();
    await page.getByRole("toolbar", { name: "Selected backlog tasks" }).getByRole("button", { name: "Edit 2 tasks…" }).click();
    const bulk = page.getByRole("dialog", { name: "Edit 2 backlog tasks" });
    await offers(bulk.getByRole("combobox", { name: "After work" }), "taskLaunch");
    await bulk.getByRole("button", { name: "Cancel" }).click();
    await expect(bulk).toBeHidden();

    await page.getByRole("button", { name: "Recurring missions" }).click();
    await page.getByRole("button", { name: "Create mission" }).click();
    await offers(page.getByRole("combobox", { name: "After work" }), "taskLaunch");

    await page.goto(`${daemon.baseURL}/#/settings/tasks`);
    await page.reload();
    await offers(page.getByRole("combobox", { name: "Default after-work Workflow for ship tasks" }), "taskLaunch");

    // Binding by hand is what V2 could do first.
    const bind = await openBind(page, daemon);
    await offers(bind.getByRole("combobox", { name: "Published workflow" }));
  });
}

test("give a new task a V2 workflow in the Dispatch form, with Foreman off", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  await api(daemon, "/api/foreman/config", { enabled: false }, "PUT");
  await publishV2(daemon, { name: "Second opinion", stages: [[{ name: "Easy judge", marker: "E2E_PASS_VERDICT" }]] });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
  await page.getByRole("button", { name: "Dispatch" }).click();
  const form = page.getByRole("dialog", { name: "Dispatch an agent" });
  const afterWork = form.getByRole("combobox", { name: "After work", exact: true });
  await expect(afterWork.getByRole("option", { name: V2 })).toHaveCount(1);

  // V1 waits for Foreman to say the work is complete. A V2 session submits by itself.
  await afterWork.selectOption({ label: (await afterWork.getByRole("option", { name: V1 }).textContent())! });
  await expect(form.getByText(/turn on Foreman before dispatching/)).toBeVisible();
  await afterWork.selectOption({ label: "Second opinion (V2) · v1" });
  await expect(form.getByText(/turn on Foreman before dispatching/)).toHaveCount(0);
  await expect(form.getByText("Submits its work")).toBeVisible();
  await capture(page, form, "dispatch");

  await form.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await form.getByPlaceholder("What should this agent do?").fill("Write work.txt. E2E_SUBMIT_WORK");
  await form.getByRole("button", { name: "Dispatch now" }).click();
  await expect(form).toBeHidden({ timeout: 30_000 });
  const run = await openRun(page, daemon, "Second opinion");
  await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 1.", { timeout: 60_000 });
});

test("bind a V2 workflow by hand, follow it to the end, then switch the session to V1", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  await publishV2(daemon, { name: "Second opinion", stages: [[{ name: "Easy judge", marker: "E2E_PASS_VERDICT" }]] });
  const session = await dispatch(daemon, "Bound session");
  const bindings = async (): Promise<string[]> =>
    (await api(daemon, "/api/workflow-bindings") as Array<{ id: string; sessionId: string; state: string }>)
      .filter((binding) => binding.sessionId === session.id && binding.state !== "archived").map((binding) => binding.id);

  let bind = await openBind(page, daemon);
  await bind.getByRole("combobox", { name: "Published workflow" }).selectOption({ label: "Second opinion (V2) · v1" });
  // V2's own words, and none of the steps it doesn't have.
  await expect(bind).toContainText("The judges review a copy of the session's work");
  await expect(bind).toContainText("By default this version starts when the session submits its work, with live delivery.");
  await expect(bind.getByRole("combobox", { name: "Trigger" })).toHaveValue("foreman_complete");
  await expect(bind).not.toContainText("Foreman");
  await expect(bind.getByText(/evidence/i)).toHaveCount(0);
  await expectContentClearsBorder(bind);
  await capture(page, bind, "bind");
  await bind.getByRole("button", { name: "Bind only" }).click();
  await expect(bind).toBeHidden();
  await expect.poll(bindings).toHaveLength(1);
  expect((await bindings())[0]).toMatch(/^v2-/);

  // The session hands its work in, and the run is followed without touching the API.
  await askForWork(daemon, session);
  await page.goto(`${daemon.baseURL}/#/runs`);
  await page.getByRole("button", { name: /V2.*Second opinion/ }).first().click();
  const run = page.getByRole("article", { name: "Second opinion run" });
  await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 1.", { timeout: 60_000 });
  const first = page.url();

  // Still the session's workflow once its run is over, and Submit now reviews the work again.
  bind = await openBind(page, daemon);
  await expect(bind.getByRole("combobox", { name: "Published workflow" })).toHaveValue(/.+/);
  await expect(bind).toContainText("Already bound to Second opinion");
  await bind.getByRole("button", { name: "Submit now" }).click();
  await expect(bind).toBeHidden();
  await expect(page).toHaveURL(/#\/runs\/v2-/);
  await expect(page).not.toHaveURL(first);
  await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 1.", { timeout: 60_000 });

  bind = await openBind(page, daemon);
  const version = bind.getByRole("combobox", { name: "Published workflow" });
  await expect(version).toHaveValue(/.+/);
  await version.selectOption({ label: (await version.getByRole("option", { name: V1 }).textContent())! });
  await bind.getByRole("combobox", { name: "Trigger" }).selectOption("manual");
  await bind.getByRole("combobox", { name: "Delivery" }).selectOption("preview");
  await expect(bind).toContainText("This conversation is already bound to");
  await bind.getByRole("button", { name: "Switch workflow" }).click();
  await expect(bind).toBeHidden();
  await expect.poll(async () => (await bindings()).map((id) => id.startsWith("v2-"))).toEqual([false]);
});
