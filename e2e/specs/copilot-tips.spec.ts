import type { CopilotLearnerView } from "../../src/shared/copilot.ts";
import { copilotRegion, daemonApi, evidence, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { dispatch } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";

// Copilot's tips (Phase 4 of `docs/plans/copilot/`): the daemon's first-dispatch rule fires on a
// fresh install and lights the console tab; opening the console shows the tip card; Show me asks
// Copilot the tip's question; a real dispatch marks the tip learned; and Don't suggest this
// retires a rule that later events never raise again. The fake Agent SDK answers; no model tokens.

const capture = evidence("copilot-tips");
const FIRST_DISPATCH = "You haven't dispatched a task yet.";

async function tipState(daemon: Parameters<typeof daemonApi>[0], ruleId: string): Promise<string | null> {
  const view = await daemonApi<CopilotLearnerView>(daemon, "/api/copilot/learner");
  return view.learner.tips.find((tip) => tip.ruleId === ruleId)?.state ?? null;
}

test("the first-dispatch tip lights the tab, Show me asks Copilot, and a dispatch marks it learned", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await expect.poll(() => tipState(daemon, "first-dispatch"), { timeout: 30_000 }).toBe("pending");
  await page.reload();

  // Closed, the tab carries the waiting tip as its description.
  const tab = page.getByRole("button", { name: "Open Copilot", exact: true });
  await expect(tab).toHaveAccessibleDescription(/A tip is waiting/);
  await capture(page, "01-tab-with-tip");

  await tab.click();
  const console = copilotRegion(page);
  const card = console.getByRole("region", { name: "Copilot tip" });
  await expect(card).toContainText(FIRST_DISPATCH);
  // The teaching level is derived (achievements are off here, so Beginner) and shown in the header.
  await expect(console.getByText("Beginner", { exact: true })).toBeVisible();
  await capture(console, "02-tip-card");

  // Show me sends the rule's prepared question to Copilot, and the tip is marked seen.
  await card.getByRole("button", { name: "Show me" }).click();
  await expect(console.getByText("Mock reply to: How do I dispatch my first task?")).toBeVisible({ timeout: 30_000 });
  await expect(card).toHaveCount(0);
  await expect.poll(() => tipState(daemon, "first-dispatch")).toBe("shown");
  await console.getByRole("button", { name: "Close Copilot" }).click();
  await expect(tab).toBeVisible();
  await expect(tab).not.toHaveAccessibleDescription(/A tip is waiting/);

  // A real dispatch is the sign the lesson landed.
  await dispatch(daemon, "first-dispatch-fixture");
  await expect.poll(() => tipState(daemon, "first-dispatch"), { timeout: 30_000 }).toBe("learned");
});

test("Don't suggest this retires the tip, and later events never raise it again", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await expect.poll(() => tipState(daemon, "first-dispatch"), { timeout: 30_000 }).toBe("pending");
  await page.reload();

  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const card = copilotRegion(page).getByRole("region", { name: "Copilot tip" });
  await expect(card).toContainText(FIRST_DISPATCH);
  await card.getByRole("button", { name: "Don't suggest this" }).click();
  await expect(card).toHaveCount(0);
  await expect.poll(() => tipState(daemon, "first-dispatch")).toBe("dismissed");

  // Another daemon event the engine looks again on: a task queued in the backlog.
  await daemonApi(daemon, "/api/tasks", {
    repoRoot: daemon.repo, intent: "queue something for later", title: "Queued for later", kind: "ship", agent: "claude", backlog: true, workflowId: null, enabled: false,
  });
  await expect.poll(async () => {
    const view = await daemonApi<CopilotLearnerView>(daemon, "/api/copilot/learner");
    return view.learner.featuresUsed["task-queued"]?.count ?? 0;
  }, { timeout: 30_000 }).toBe(1);
  expect(await tipState(daemon, "first-dispatch")).toBe("dismissed");
  const view = await daemonApi<CopilotLearnerView>(daemon, "/api/copilot/learner");
  expect(view.pendingTip?.ruleId ?? null).not.toBe("first-dispatch");
  // After a reload the console is still open (its layout persists), with no tip card for the rule.
  await page.reload();
  await expect(copilotRegion(page)).toBeVisible();
  await expect(copilotRegion(page).getByText(FIRST_DISPATCH)).toHaveCount(0);
  await capture(copilotRegion(page), "03-dismissed");
});
