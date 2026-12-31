import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Page } from "@playwright/test";

import type { DaemonHandle } from "../fixtures/daemon.ts";
import { intentRead, resolvedIntent, sendReplace, setFlag } from "../fixtures/intent.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";
import {
  V2_FAST, allowV2, askForWork, bindV2, capturer, createV2, detailsOf, openInbox, openRun,
} from "../fixtures/workflow-v2.ts";
import type { ManagedPlanCatalog, ManagedPlanRevision } from "../../src/shared/managed-plans.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * V2 outside its own pages: a plan that is kept in Mission Control, a run that moves to a terminal
 * with its session, and what the dashboard says about a changed request. The agent, the judges and
 * the terminal are fakes. Everything between them is the daemon's own.
 */

const capture = capturer("workflows-v2-integrations");

/** Open the only session there is, from the list. */
async function openSession(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  await expect(page.locator(".console-detail")).toBeVisible();
}

test.describe("a local plan", () => {
  test.use({ daemonEnv: V2_FAST });

  test("is reviewed without attaching it, repaired, approved and published", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    await allowV2(daemon);
    await api(daemon, "/api/skills/config", { planStorage: "local", enabled: true, skills: { "html-plans": true } }, "PUT");
    // This judge passes only when the text of the second revision reaches it. The session never attaches it.
    const { workflowId } = await createV2(daemon, { name: "Plan review", stages: [[{ name: "Plan judge", marker: "E2E_PASS_WHEN_REPAIRED" }]] });
    const task = await api(daemon, "/api/tasks", {
      repoRoot: daemon.repo, title: "Plan the documentation", intent: "Plan the documentation. E2E_SUBMIT_PLAN", kind: "plan", agent: "claude", workflowId,
    }) as Task;

    const run = await openRun(page, daemon, "Plan review");
    await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 2.", { timeout: 60_000 });
    await capture(page, page, "plan-reviewed");

    // Its review has passed, and still nothing is published before somebody approves it.
    const session = (await api(daemon, "/api/sessions") as Session[]).find((item) => item.task?.id === task.id)!;
    const asSession = async <T>(route: string, body: object): Promise<T> => {
      const response = await fetch(`${daemon.baseURL}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
        body: JSON.stringify({ env: {}, sessionId: session.id, cwd: session.cwd, ...body }),
      });
      expect(response.ok, `${route}: ${await response.clone().text()}`).toBe(true);
      return await response.json() as T;
    };
    const { plans } = await asSession<ManagedPlanCatalog>("/mcp/plans/read", { input: { repoSlot: "repo-01" } });
    const plan = { repoSlot: "repo-01", planId: plans[0]!.manifest.planId, revision: 2 };
    const taskNow = async () => (await api(daemon, "/api/tasks") as Task[]).find((item) => item.id === task.id)?.status;
    expect((await asSession<ManagedPlanRevision>("/mcp/plans/read", { input: plan })).readiness?.state).toBe("blocked");
    expect(await taskNow()).toBe("running");

    await asSession("/mcp/v2/reviews", { kind: "plan-decisions", title: "Approve the documentation plan", body: "Review the complete bundle.", managedPlan: plan });
    const inbox = await openInbox(page);
    await inbox.getByRole("radio", { name: "Approve final bundle", exact: true }).check();
    await capture(page, inbox, "plan-approval");
    await inbox.getByRole("button", { name: "Submit", exact: true }).click();
    await expect.poll(taskNow, { timeout: 30_000 }).toBe("done");
    await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 2.");
    await capture(page, page, "plan-published");
  });
});

test.describe("a session with an open run", () => {
  test.use({ daemonEnv: { ...V2_FAST, MC_E2E_TERMINAL_BOUNDARY: "1", MC_E2E_RESUME_TOOLS: "1", MC_E2E_RESUME_SUBMITS: "1", MISSION_POLL_MS: "100" } });

  test("continues in a terminal, where its card, its findings and its next round go on", async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    await allowV2(daemon);
    const source = await bindV2(daemon, "Moves to a terminal", {
      name: "Moving review", maxRepairRounds: 1, stages: [[{ name: "Terminal judge", marker: "E2E_PASS_ONCE_IN_TERMINAL" }]],
    });
    await askForWork(daemon, source);
    const run = await openRun(page, daemon, "Moving review");
    await expect(run.getByRole("status")).toContainText("Answer the card", { timeout: 60_000 });
    const before = await detailsOf(page, daemon);

    await openSession(page, daemon);
    const recorded = (name: string) => join(daemon.recordDir, name);
    try {
      const moved = page.waitForResponse((response) => response.url().endsWith(`/api/sessions/${encodeURIComponent(source.id)}/handoff`));
      await page.getByRole("button", { name: "terminal", exact: true }).click();
      expect((await moved).ok(), await (await moved).text()).toBe(true);
      let session: Session | undefined;
      await expect.poll(async () => {
        session = (await api(daemon, "/api/sessions") as Session[]).find((item) => item.runtime === "terminal" && item.agentSessionId === source.agentSessionId);
        return session?.task?.id;
      }, { timeout: 30_000 }).toBe(source.task?.id);

      // The same card is there to answer, and the findings go to the terminal.
      const inbox = await openInbox(page);
      await expect(inbox).toContainText("Moving review has reviewed this work 2 times, and the last round still wants changes.");
      await capture(page, inbox, "card-after-the-move");
      await inbox.getByRole("radio", { name: "Give it 5 more rounds" }).check();
      await inbox.getByRole("button", { name: "Submit", exact: true }).click();
      const typed = join(daemon.home, "terminal-input.txt");
      await expect.poll(() => (existsSync(typed) ? readFileSync(typed, "utf8") : ""), { timeout: 30_000 }).toContain("E2E requested change");

      writeFileSync(recorded("resume-submit"), "go on");
      await expect.poll(() => existsSync(recorded("resume-submitted.json")), { timeout: 30_000 }).toBe(true);
      expect(JSON.parse(readFileSync(recorded("resume-submitted.json"), "utf8")).isError ?? false).toBe(false);
      const after = await openRun(page, daemon, "Moving review");
      await expect(after.getByRole("status")).toHaveText("Every judge passed the work in round 3.", { timeout: 60_000 });
      expect((await detailsOf(page, daemon)).summary.id).toBe(before.summary.id);
      await capture(page, page, "passed-in-the-terminal");
    } finally {
      writeFileSync(recorded("resume-submit"), "go on");
      writeFileSync(recorded("resume-stop"), "stop");
    }
  });
});

test.describe("a changed request", () => {
  test.use({ daemonEnv: { ...V2_FAST, MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "20" } });

  test("the intent card and the Intent tab say that it applies from the next round", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1600, height: 1100 });
    await allowV2(daemon);
    await setFlag(page, daemon, "editable-intent", true);
    const session = await bindV2(daemon, "Asks for more", {
      name: "Intent review", maxRepairRounds: 1, stages: [[{ name: "Strict judge", marker: "E2E_FAIL_VERDICT" }]],
    });
    await resolvedIntent(daemon, session.id);
    await askForWork(daemon, session);
    const run = await openRun(page, daemon, "Intent review");
    await expect(run.getByRole("status")).toContainText("Answer the card", { timeout: 60_000 });

    await openSession(page, daemon);
    const detail = page.locator(".console-detail");
    await detail.getByRole("tab", { name: /^Intent/ }).click();
    const runs = detail.getByRole("region", { name: "Workflow runs" });
    await expect(runs).toContainText("Intent review (V2) reads the intent when a round starts, so a change applies from its next round.");
    await expect(runs.getByRole("button", { name: "Apply to this run" })).toHaveCount(0);
    await capture(page, page, "intent-tab");

    await sendReplace(page, daemon, session.id, "Write a limerick instead");
    await expect.poll(async () => (await intentRead(daemon, session.id)).proposal !== null).toBe(true);
    await detail.getByRole("button", { name: "to review" }).click();
    const card = page.getByRole("dialog", { name: "Review request" });
    await expect(card.getByText("The session's workflow reads the intent when a round starts, so a change applies from its next round.")).toBeVisible();
    await expectContentClearsBorder(card);
    await capture(page, card, "intent-card");
  });
});
