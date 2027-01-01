import { readFile } from "node:fs/promises";
import type { Locator, Page } from "@playwright/test";

import type { WorkflowV2RunDetails } from "../../src/shared/workflow-v2/details.ts";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { displayItemsShowing } from "../fixtures/display-items.ts";
import { WORKFLOWS_V2_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectKeepsFocus } from "../fixtures/modal-focus.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api } from "../fixtures/session-control.ts";
import { V2_FAST, allowV2, askForWork, bindV2, capturer, detailsOf, openRun } from "../fixtures/workflow-v2.ts";

/**
 * A V2 run on every screen that shows one: its own page with each round, the evidence, the
 * messages and every button, the session's Workflows tab, its Board tile and the Line's count.
 * What each button does in the daemon is `workflows-v2-loop.spec.ts`'s and the route tests'.
 */

test.use({ daemonEnv: V2_FAST });
const capture = capturer("workflows-v2-run-page");

const useLayout = async (page: Page, daemon: DaemonHandle, layout: "board" | "console"): Promise<void> => {
  await api(daemon, "/api/ui/config", { layout, hiddenDisplayItems: displayItemsShowing("workflowDetails") }, "PUT");
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
};

test("the page follows a run by itself, and shows every round with its diff, evidence and messages", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  const session = await bindV2(daemon, "Round session", {
    name: "All rounds", stages: [[{ name: "Repair judge", marker: "E2E_PASS_WHEN_REPAIRED" }]],
  });
  await askForWork(daemon, session, "E2E_WITH_SCREENSHOT");
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const run = await openRun(page, daemon, "All rounds");
  await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 2.", { timeout: 60_000 });

  // It moved on to the newest round, and any other is one click away.
  const rounds = run.getByRole("region", { name: "Rounds" });
  const round = (n: number): Locator => rounds.getByRole("button", { name: `Round ${n}`, exact: true });
  await expect(round(2)).toHaveAttribute("aria-pressed", "true");
  await expect(rounds).toContainText("I made the changes round 1 asked for.");
  await expect(rounds).not.toContainText("E2E requested change");
  await round(1).click();
  await expect(round(1)).toHaveAttribute("aria-pressed", "true");
  await expect(rounds).toContainText("I wrote work.txt.");
  await expect(rounds.getByRole("list", { name: "Findings of Repair judge" })).toContainText("E2E requested change");
  await rounds.getByRole("button", { name: "Show diff" }).click();
  const diff = rounds.getByRole("region", { name: /^Diff of / });
  await expect(diff).toContainText("work.txt");
  await expect(diff).toContainText("first try");
  await capture(page, rounds, "round-1-diff");
  await rounds.getByRole("button", { name: "Hide diff" }).click();
  await expect(diff).toHaveCount(0);

  const evidence = run.getByRole("region", { name: "Evidence" });
  const picture = evidence.getByRole("img", { name: "The page as it looks now" });
  await picture.scrollIntoViewIfNeeded();
  await expect.poll(() => picture.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(160);
  await evidence.getByRole("listitem").filter({ hasText: "What the file says now" }).getByRole("button", { name: "Show cat work.txt" }).click();
  // The second hand-in replaced what the command printed.
  await expect(evidence.locator("pre")).toContainText("after round 1");
  await capture(page, evidence, "evidence");

  const sent = run.getByRole("region", { name: "Messages to the session" });
  await sent.getByText(/^Findings of round 1/).or(sent.locator("summary", { hasText: "Findings of round 1" })).first().click();
  await expect(sent.locator("pre").first()).toContainText("looked at your work and wants changes from Repair judge");
  await expect(run.getByRole("region", { name: "What happened" }).getByRole("listitem").first()).toBeVisible();

  const [saved] = await Promise.all([page.waitForEvent("download"), run.getByRole("button", { name: "Download run" }).click()]);
  expect(saved.suggestedFilename()).toMatch(/^all-rounds-run-.*\.json$/);
  const file = JSON.parse(await readFile(await saved.path(), "utf8")) as { rounds: unknown[] };
  expect(file.rounds).toHaveLength(2);
  await capture(page, page, "passed");
});

test("rounds, critical feedback and judges are changed from the page of an open run", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  const session = await bindV2(daemon, "Button session", {
    name: "Every button", deliveryMode: "preview", maxRepairRounds: 3,
    stages: [[{ name: "Never satisfied", marker: "E2E_FAIL_VERDICT" }, { name: "Easy judge", marker: "E2E_PASS_VERDICT" }]],
  });
  await askForWork(daemon, session);
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const run = await openRun(page, daemon, "Every button");
  await expect(run.getByRole("region", { name: "Message for the session" })).toContainText("E2E requested change", { timeout: 60_000 });

  const more = run.getByRole("button", { name: "Give more rounds" });
  await more.click();
  const rounds = page.getByRole("dialog", { name: "Give more rounds" });
  await expect(rounds.getByLabel("More rounds")).toBeFocused();
  await expectKeepsFocus(rounds);
  await page.keyboard.press("Escape");
  await expect(rounds).toBeHidden();
  await expect(more).toBeFocused();
  await more.click();
  await expect(rounds).toContainText("The judges may send this run's work back 3 times in all.");
  await expectContentClearsBorder(rounds);
  const give = rounds.getByRole("button", { name: "Give rounds" });
  await rounds.getByLabel("More rounds").fill("0");
  await expect(give).toBeDisabled();
  await rounds.getByLabel("More rounds").fill("2");
  await rounds.getByLabel("Note (optional)").fill("Nearly there");
  await capture(page, rounds, "give-rounds");
  await give.click();
  await expect(rounds).toBeHidden();
  expect((await detailsOf(page, daemon)).limits).toEqual({ maxRepairRounds: 3, extraRounds: 2 });
  await expect(run.getByRole("region", { name: "What happened" })).toContainText("You gave it 2 more rounds. You wrote: Nearly there");

  const stages = run.getByRole("region", { name: "Stages" });
  const member = (name: string): Locator => stages.getByRole("listitem").filter({ hasText: name });
  await run.getByRole("button", { name: "Critical feedback for Never satisfied" }).click();
  const guide = page.getByRole("dialog", { name: "Guide this reviewer's future rounds" });
  await guide.getByLabel("Feedback for Never satisfied").fill("Only look at work.txt.");
  await guide.getByRole("button", { name: "Save for future rounds" }).click();
  await expect(guide).toBeHidden();
  await expect(member("Never satisfied")).toContainText("Your critical feedback: Only look at work.txt.");
  await capture(page, page, "open-run");
  await run.getByRole("button", { name: "Critical feedback for Never satisfied" }).click();
  await guide.getByRole("button", { name: "Remove feedback" }).click();
  await expect(guide).toBeHidden();
  await expect(member("Never satisfied")).not.toContainText("Your critical feedback");

  await run.getByRole("button", { name: "Switch Easy judge off" }).click();
  await expect(run.getByRole("button", { name: "Switch Easy judge on" })).toBeVisible();
  // A round you picked stays picked while the run goes on, and says who didn't review it.
  const history = run.getByRole("region", { name: "Rounds" });
  await run.getByRole("button", { name: "Submit now" }).click();
  await history.getByRole("button", { name: "Round 2", exact: true }).click({ timeout: 30_000 });
  await expect(history).toContainText("You submitted it");
  await expect(history.getByRole("list", { name: "Findings of Never satisfied" })).toContainText("E2E requested change", { timeout: 30_000 });
  await expect(history.getByRole("listitem").filter({ hasText: "Easy judge" })).toContainText("Switched off for this run.");
  await run.getByRole("button", { name: "Switch Easy judge on" }).click();
  await expect(run.getByRole("button", { name: "Switch Easy judge off" })).toBeVisible();

  await run.getByRole("button", { name: "Stop", exact: true }).click();
  await page.getByRole("dialog", { name: "Stop this run?" }).getByRole("button", { name: "Stop the run" }).click();
  await expect(run.getByRole("status")).toContainText("The run was stopped.");
  // Over: only what still does something is offered.
  await expect(run.getByRole("button", { name: /^(Submit now|Stop|Give more rounds|Critical feedback|Switch)/ })).toHaveCount(0);
  await expect(run.getByRole("button", { name: "Review again" })).toBeVisible();
});

test("the session, its Board tile, the Line and Runs show the same run, also once the preview is off", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });

  // Before there is anything of V2 and with its flag off, Runs doesn't tell engines apart.
  const engines = page.getByRole("group", { name: "Workflow engine" });
  await page.goto(`${daemon.baseURL}/#/runs`);
  await expect(page.getByRole("heading", { name: "No workflow runs yet" })).toBeVisible();
  await expect(engines).toHaveCount(0);

  await allowV2(daemon);
  const session = await bindV2(daemon, "Seen session", {
    name: "Seen everywhere", deliveryMode: "preview",
    stages: [[{ name: "Never satisfied", marker: "E2E_FAIL_VERDICT" }], [{ name: "Later judge", marker: "E2E_PASS_VERDICT" }]],
  });
  await askForWork(daemon, session);
  const opened = await openRun(page, daemon, "Seen everywhere");
  await expect(opened.getByRole("region", { name: "Open findings" })).toContainText("E2E requested change", { timeout: 60_000 });
  const address = page.url();

  for (const on of [true, false]) {
    await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, on);
    const shot = (name: string): string => `${name}-${on ? "on" : "off"}`;

    await page.goto(`${daemon.baseURL}/#/runs`);
    await engines.getByRole("button", { name: "V1", exact: true }).click();
    await expect(page.getByRole("button", { name: /Seen everywhere/ })).toHaveCount(0);
    await engines.getByRole("button", { name: "V2", exact: true }).click();
    await expect(page.getByRole("button", { name: /V2.*Seen everywhere/ })).toBeVisible();
    await capture(page, page, shot("runs"));

    await useLayout(page, daemon, "console");
    const rail = page.getByRole("navigation", { name: "Sessions" });
    await rail.locator("button.rail-row").first().click();
    await page.getByRole("tablist", { name: "Session detail" }).getByRole("tab", { name: /Workflows$/ }).click();
    const ladder = page.getByRole("region", { name: "Seen everywhere workflow stages" });
    await expect(ladder).toContainText("Seen everywhere (V2)");
    await expect(ladder.locator("li.wf-ladder-member").filter({ hasText: "Never satisfied" })).toContainText("Deterministic e2e objection");
    await expect(ladder.locator("li.wf-ladder-member").filter({ hasText: "Later judge" })).toContainText("Not yet");
    await capture(page, page, shot("session"));

    await useLayout(page, daemon, "board");
    const tile = page.locator(".tile").filter({ has: page.locator(".tile-workflow-disclosure") });
    await expect(tile).toHaveCount(1);
    await expect(tile.locator(".wf-tile-peek")).toContainText("Seen everywhere (V2)");
    await expect(tile.locator(".wf-tile-peek-sentence")).toContainText("Never satisfied");
    await tile.getByRole("button", { name: "Show full workflow" }).click();
    await expect(tile.getByRole("region", { name: "Seen everywhere workflow stages" })).toContainText("Later judge");
    await capture(page, tile, shot("board-tile"));

    await page.getByRole("navigation", { name: "The Line" }).getByRole("button", { name: /^Review,/ }).click();
    const drawer = page.getByRole("region", { name: "Review drawer" });
    await expect(drawer.locator(".line-drawer-count")).toContainText("1 run live");
    await drawer.getByRole("button", { name: "Open run" }).click();
    await expect(page).toHaveURL(address);
    await expect(page.getByRole("article", { name: "Seen everywhere run" })).toBeVisible();
  }
});

test("a dialog says why it was refused, and never why something else was", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  const session = await bindV2(daemon, "Refused session", {
    name: "Often refused", deliveryMode: "preview",
    stages: [[{ name: "Never satisfied", marker: "E2E_FAIL_VERDICT" }, { name: "Easy judge", marker: "E2E_PASS_VERDICT" }]],
  });
  await askForWork(daemon, session);
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const run = await openRun(page, daemon, "Often refused");
  await expect(run.getByRole("region", { name: "Message for the session" })).toContainText("E2E requested change", { timeout: 60_000 });
  const refuse = (action: string, error: string): Promise<unknown> =>
    page.route(`**/api/workflows-v2/runs/*/${action}`, (route) => route.fulfill({ status: 409, json: { error } }), { times: 1 });
  const rounds = page.getByRole("dialog", { name: "Give more rounds" });
  const guide = page.getByRole("dialog", { name: "Guide this reviewer's future rounds" });

  // A button on the page is refused: the page says so, and a dialog opened next doesn't.
  await refuse("submit", "Not submitted.");
  await run.getByRole("button", { name: "Submit now" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Not submitted." })).toBeVisible();
  await run.getByRole("button", { name: "Give more rounds" }).click();
  await expect(rounds.getByRole("button", { name: "Give rounds" })).toBeEnabled();
  await expect(rounds.getByRole("alert")).toHaveCount(0);

  // A dialog's own refusal shows in it, and is gone when it is opened again.
  await refuse("rounds", "No more rounds.");
  await rounds.getByRole("button", { name: "Give rounds" }).click();
  await expect(rounds.getByRole("alert")).toHaveText("No more rounds.");
  await rounds.getByRole("button", { name: "Cancel" }).click();
  await run.getByRole("button", { name: "Give more rounds" }).click();
  await expect(rounds).toBeVisible();
  await expect(rounds.getByRole("alert")).toHaveCount(0);
  await rounds.getByRole("button", { name: "Cancel" }).click();

  // One judge's refusal doesn't follow you to another judge.
  await refuse("feedback", "Not saved.");
  await run.getByRole("button", { name: "Critical feedback for Never satisfied" }).click();
  await guide.getByLabel("Feedback for Never satisfied").fill("Only look at work.txt.");
  await guide.getByRole("button", { name: "Save for future rounds" }).click();
  await expect(guide.getByRole("alert")).toHaveText("Not saved.");
  await page.keyboard.press("Escape");
  await expect(guide).toBeHidden();
  await run.getByRole("button", { name: "Critical feedback for Easy judge" }).click();
  await expect(guide.getByLabel("Feedback for Easy judge")).toBeVisible();
  await expect(guide.getByRole("alert")).toHaveCount(0);
});

test("what went wrong with one run never shows on another, and a slow answer doesn't pull you back", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  const session = await bindV2(daemon, "Two runs", { name: "Run twice", stages: [[{ name: "Easy judge", marker: "E2E_PASS_VERDICT" }]] });
  await askForWork(daemon, session);
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const run = await openRun(page, daemon, "Run twice");
  await expect(run.getByRole("button", { name: "Review again" })).toBeVisible({ timeout: 60_000 });
  const first = await detailsOf(page, daemon);
  const again = async (): Promise<string> => {
    const next = await api(daemon, `/api/workflows-v2/bindings/${first.binding.id}/start`, { requestId: crypto.randomUUID() }) as WorkflowV2RunDetails;
    return next.summary.id;
  };
  const second = await again();
  const show = (id: string): Promise<unknown> => page.goto(`${daemon.baseURL}/#/runs/${id}`);
  const refusal = page.getByRole("alert").filter({ hasText: "Not this time." });

  // A refusal stays on the run it was about.
  await show(second);
  await expect(run.getByRole("button", { name: "Review again" })).toBeVisible({ timeout: 60_000 });
  await page.route("**/api/workflows-v2/bindings/*/start", (route) => route.fulfill({ status: 409, json: { error: "Not this time." } }), { times: 1 });
  await run.getByRole("button", { name: "Review again" }).click();
  await expect(refusal).toBeVisible();
  await show(first.summary.id);
  await expect(run.getByRole("status")).toBeVisible();
  await expect(refusal).toHaveCount(0);

  // The new run is ready only after you went to look at another one.
  await show(second);
  let release = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/workflows-v2/bindings/*/start", async (route) => { await held; await route.continue(); }, { times: 1 });
  await run.getByRole("button", { name: "Review again" }).click();
  await show(first.summary.id);
  await expect(run.getByRole("status")).toBeVisible();
  const answered = page.waitForResponse(/\/bindings\/[^/]+\/start$/);
  release();
  const third = (await (await answered).json() as WorkflowV2RunDetails).summary.id;
  await expect(page.getByRole("button", { name: /V2.*Run twice/ })).toHaveCount(3);
  await expect(page).toHaveURL(new RegExp(`${first.summary.id}$`));
  await expect.poll(async () => (await api(daemon, `/api/workflows-v2/runs/${third}`) as WorkflowV2RunDetails).state, { timeout: 60_000 }).toBe("finished");

  // The session's ladder moves to its newest run, and leaves the last one's error behind.
  await page.route(`**/api/workflows-v2/runs/${third}`, (route) => route.fulfill({ status: 500, json: { error: "This one is broken." } }));
  await useLayout(page, daemon, "console");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  await page.getByRole("tablist", { name: "Session detail" }).getByRole("tab", { name: /Workflows$/ }).click();
  const broken = page.getByRole("alert").filter({ hasText: "This one is broken." });
  await expect(broken).toBeVisible();
  let answer = (): void => {};
  const waiting = new Promise<void>((resolve) => { answer = resolve; });
  await page.route((url) => /\/api\/workflows-v2\/runs\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(third),
    async (route) => { await waiting; await route.continue(); });
  await again();
  await expect(page.getByText("Loading workflow stages…")).toBeVisible();
  await expect(broken).toHaveCount(0);
  answer();
  await expect(page.getByRole("region", { name: "Run twice workflow stages" })).toContainText("Easy judge");
});
