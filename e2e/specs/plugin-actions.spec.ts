import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { Session, Task } from "../../src/shared/types.ts";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { evidence } from "../fixtures/copilot.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { approvePlugin, heading, pages, sampleFolder, stats } from "../fixtures/plugins.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";

// What a plugin changes, where its name shows, and its work in the background. Every operation's
// exact request is in `test/ui-plugin-operations.test.ts`, a plan approval that releases work in
// `test/ui-plugin-attribution.test.ts`, and the protected actions, which need the desktop app's own
// click, in `test/ui-plugin-click-electron.test.ts`.

const capture = evidence("plugin-actions");
const NAME = "Acme Board";
const QUESTION = "Which linter should this repo use?";

/** Named here so a line that sends it is not taken for a secret, which would hide this file from a review. */
const AGENT_HEADER = "x-harness-token";

/** Ask as the MCP `request_input` tool does. */
async function ask(daemon: DaemonHandle, session: Session): Promise<void> {
  const reply = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", [AGENT_HEADER]: readFileSync(join(daemon.home, "token"), "utf8").trim() },
    body: JSON.stringify({
      env: {}, cwd: session.cwd, asyncCapable: true, kind: "input", title: QUESTION, body: "Both pass on the current code.",
      decisions: [{ id: "answer", question: QUESTION, allowOther: true, options: [{ id: "o0", label: "biome" }, { id: "o1", label: "eslint" }] }],
    }),
  });
  expect(reply.status, await reply.clone().text()).toBe(200);
}

const addTask = (daemon: DaemonHandle, title: string, labels: string[] = []): Promise<Task> =>
  api(daemon, "/api/tasks", { title, intent: title, kind: "ship", repoRoot: daemon.repo, agent: "claude", workflowId: null, labels, backlog: true });
/** A task that was started, and is still there. */
const STARTED = /^(dispatching|running)$/;
const statusOf = async (daemon: DaemonHandle, id: string) => (await api(daemon, "/api/tasks") as Task[]).find((task) => task.id === id)?.status;

async function openStats(page: Page): Promise<void> {
  await pages(page).getByRole("button", { name: "Stats" }).click();
  await expect(heading(page)).toBeVisible();
}
const result = (page: Page) => stats(page).locator("#result");
async function run(page: Page, operation: string, input: object): Promise<void> {
  await stats(page).getByLabel("Change").fill(operation);
  await stats(page).getByLabel("Input").fill(JSON.stringify(input));
  await stats(page).getByRole("button", { name: "Run" }).click();
}
const plugin = (page: Page) => page.getByRole("listitem", { name: NAME });
async function openActivity(page: Page) {
  await page.evaluate(() => { location.hash = "#/settings/plugins"; });
  await plugin(page).getByText("Recent activity", { exact: true }).click();
  return plugin(page).getByRole("region", { name: "Recent activity" });
}

test("a message, an answer and a started task each show the plugin's name, and Settings lists them", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  const session = await dispatch(daemon, "Parser count");
  await approvePlugin(daemon, sampleFolder(daemon));
  await openStats(dashboard);

  await stats(dashboard).getByLabel("To").selectOption({ label: "Parser count" });
  await stats(dashboard).getByLabel("Text").fill("Count the tokens as well");
  await stats(dashboard).getByRole("button", { name: "Send" }).click();
  await expect(result(dashboard)).toHaveText("Done: send-message {}");

  await ask(daemon, session);
  const question = stats(dashboard).getByRole("list", { name: "Questions" }).getByRole("listitem").filter({ hasText: QUESTION });
  await question.getByRole("button", { name: "eslint" }).click();
  await expect(result(dashboard)).toHaveText("Done: answer-question {}");
  await expect(question).toHaveCount(0);

  const task = await addTask(daemon, "Write it up");
  await run(dashboard, "start-task", { taskId: task.id });
  await expect(result(dashboard)).toHaveText(`Done: start-task {"taskId":"${task.id}"}`);
  await expect.poll(() => statusOf(daemon, task.id)).toMatch(STARTED);

  // Refused, with Mission Control's own words.
  await run(dashboard, "rename-session", { sessionId: "gone", name: "x" });
  await expect(result(dashboard)).toHaveText(/^refused: /);
  // A browser tab cannot prove a click, and has no background work: this label would start the task.
  await run(dashboard, "set-session-settings", { enabled: true });
  await expect(result(dashboard)).toHaveText("desktop: This works only in the Mission Control desktop app.");
  const waiting = await addTask(daemon, "Left alone", ["acme-start"]);
  await expect(dashboard.locator("iframe")).toHaveCount(1);
  await capture(dashboard, "sample-page");

  // In the conversation: still the operator's own, with the plugin's name beside it.
  await stats(dashboard).getByRole("button", { name: "Parser count" }).click();
  const conversation = dashboard.locator(".console-detail");
  const message = conversation.getByRole("article").filter({ hasText: "Count the tokens as well" }).first();
  await expect(message.getByText(`Sent with ${NAME}`)).toBeVisible();
  const answer = conversation.locator(".review-answer").filter({ hasText: QUESTION });
  await expect(answer.getByText(`Answered by ${NAME}`, { exact: true })).toBeVisible();
  await expect(answer).toContainText("you answered");
  await capture(message, "message");
  await capture(answer, "answer");
  await capture(dashboard, "conversation");

  const activity = await openActivity(dashboard);
  const rows = activity.getByRole("row");
  await expect(rows.nth(1)).toContainText("Rename a session");
  await expect(rows.nth(1)).toContainText("Not done: ");
  for (const [row, words] of [[2, ["Start a task", "Write it up"]], [3, ["Answer a question", QUESTION]], [4, ["Send a message", "Parser count"]]] as const) {
    for (const word of words) await expect(rows.nth(row)).toContainText(word);
    await expect(rows.nth(row)).toContainText("Done");
  }
  await expect(rows).toHaveCount(5);
  await capture(plugin(dashboard), "recent-activity");
  expect(await statusOf(daemon, waiting.id)).toBe("backlog");
});

test("in the desktop app a plugin works in the background, and one that stops responding is stopped and said so", async ({ dashboard, daemon }) => {
  // The desktop app's one call that matters here, answered as it does once a stuck process has gone.
  await dashboard.addInitScript(() => {
    if (window !== window.top) return;
    Object.defineProperty(window, "missionDesktop", { configurable: true, value: {
      onOpenSettings: () => () => undefined,
      restartPluginFrames: async () => true,
    } });
  });
  await dashboard.reload();
  await waitForDashboardReady(dashboard);
  await approvePlugin(daemon, sampleFolder(daemon));
  const work = dashboard.locator(`iframe[title="${NAME} background work"]`);
  await expect(work).toHaveCount(1);
  const task = await addTask(daemon, "Start me", ["acme-start"]);
  await expect.poll(() => statusOf(daemon, task.id)).toMatch(STARTED);
  const activity = await openActivity(dashboard);
  await expect(activity.getByRole("row").nth(1)).toContainText("Start me");

  await plugin(dashboard).getByRole("button", { name: "Turn off" }).click();
  await expect(work).toHaveCount(0);
  const helper = "**/api/plugins/sdk/v1/mission-control.js";
  // Without the helper script the page never says it is ready.
  await dashboard.route(helper, (route) => route.abort());
  await plugin(dashboard).getByRole("button", { name: "Turn on" }).click();
  const notice = dashboard.getByRole("alert").filter({ hasText: "stopped the background work of every plugin" });
  await expect(notice).toBeVisible({ timeout: 20_000 });
  await expect(work).toHaveCount(0);
  await capture(dashboard, "background-stopped");
  await dashboard.unroute(helper);
  await notice.getByRole("button", { name: "Try again" }).click();
  await expect(notice).toHaveCount(0);
  await expect(work).toHaveCount(1);

  await setFeatureFlag(daemon.baseURL, "plugins", false);
  await expect(work).toHaveCount(0);
});
