import type { ResidentProfileOverridesView } from "../../src/shared/resident-overrides.ts";
import type { ReviewItem } from "../../src/shared/types.ts";
import { COPILOT_PROFILE_ID, copilotRegion, daemonApi, evidence, setUiConfig, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

// Copilot acting for you (Phase 5 of `docs/plans/copilot/`). On a person's turn Copilot creates a
// task through the real `create_task` tool, with no confirmation step, and it is next up on the backlog;
// it creates, edits and archives a recurring mission;
// it changes one of its own settings with `update_copilot_settings` and restarts on it; a wake
// turn's call to an Act tool is refused and nothing is created; and a reply that hands ongoing
// work to Sidekick offers Launch Sidekick, then Open Sidekick. The fake Agent SDK makes every tool
// call (`E2E_COPILOT_CALL`, `E2E_COPILOT_SAY`, `Fixture wake call:`), so no model tokens are spent.

const capture = evidence("copilot-acting");
const CALL = (name: string, args: unknown) => `E2E_COPILOT_CALL ${JSON.stringify({ name, arguments: args })}`;

async function openConsole(page: import("@playwright/test").Page) {
  await page.reload();
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const console = copilotRegion(page);
  await expect(console).toBeVisible();
  return console;
}

async function send(console: import("@playwright/test").Locator, text: string) {
  const first = console.getByRole("textbox", { name: "Message Copilot" });
  const box = (await first.count()) > 0 ? first : console.getByPlaceholder("Ask Copilot…");
  await box.fill(text);
  await box.press("Enter");
}

test("Copilot's filed questions reach the Inbox, can be replaced and wake it with the operator's answer", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await daemonApi(daemon, "/api/feature-flags", { kind: "flag", id: "inbox-title-bar", enabled: true }, "PUT");
  await setUiConfig(page, daemon, { residentPlacement: "drawer", residentDrawerPinned: false, layout: "board" });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  const console = await openConsole(page);
  const question = "Which additional voice phrases should select an option?";
  const options = [{ label: "Use option numbers" }, { label: "Use option names" }];
  const openQuestions = async () => (await daemonApi<ReviewItem[]>(daemon, "/api/reviews"))
    .filter((review) => review.sessionId === live.sessionId && review.status === "pending");
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const inboxMark = (count: number) => page.getByRole("button", { name: new RegExp(`^Inbox, ${count} to answer`) });

  await send(console, CALL("request_input", { question, options }));
  await expect(console.getByText(/request_input answered: Filed, not answered/)).toBeVisible();
  const [original] = await openQuestions();
  expect(original).toMatchObject({ title: question, waitMode: "message" });
  expect(original?.snooze).toBeFalsy();

  // Copilot lives outside the fleet. Its live review event must still update the Inbox.
  await expect(page.locator(".board-col", { hasText: "Copilot" })).toHaveCount(0);
  await expect(inboxMark(1)).toBeVisible();
  await console.getByRole("button", { name: "Close Copilot" }).click();
  await inboxMark(1).click();
  await expect(inbox.getByRole("radio", { name: "Use option numbers" })).toBeVisible();
  await expectContentClearsBorder(inbox);

  // The resident can be paused between turns. The same pending question must change tone
  // even though the fleet has no Copilot row to supply its pause state.
  await waitForCopilotIdle(daemon, live.sessionId);
  await expect(inbox.getByText("Still working", { exact: true })).toBeVisible();
  await expect(inboxMark(1)).toHaveAccessibleName(/0 blocking, 1 still working/);
  await daemonApi(daemon, `/api/residents/runs/${live.runId}/pause`, {});
  await expect(inboxMark(1)).toHaveAccessibleName(/1 blocking, 0 still working/);
  await expect(inbox.getByText("Stopped, waiting on this answer", { exact: true })).toBeVisible();
  await expect(inbox.getByRole("radio", { name: "Use option numbers" })).toBeEnabled();
  await expect.poll(async () => (await openQuestions()).map((review) => review.id)).toEqual([original!.id]);
  await capture(inbox, "copilot-question-paused");
  await daemonApi(daemon, `/api/residents/runs/${live.runId}/resume`, {});
  await expect(inboxMark(1)).toHaveAccessibleName(/0 blocking, 1 still working/);

  await inbox.getByRole("button", { name: "Open session" }).click();
  await expect(console).toBeVisible();
  await expect(inbox).toBeHidden();

  await waitForCopilotIdle(daemon, live.sessionId);
  await send(console, CALL("request_input", {
    question, context: "Revised choices for voice selection.",
    options: [options[0], { label: "Use exact option labels" }],
  }));
  await expect(inboxMark(2)).toBeVisible();
  const [replacement] = (await openQuestions()).filter((review) => review.id !== original!.id);
  expect(replacement).toMatchObject({ title: question, waitMode: "message" });
  await inboxMark(2).click();
  const questions = inbox.getByRole("group", { name: "Questions from agents" });
  await expect(questions.getByRole("option", { name: /^Copilot .*Question · 1 of 2$/ })).toBeVisible();
  await questions.getByRole("option", { name: /^Copilot .*Question · 2 of 2$/ }).click();
  await expect(inbox.getByRole("radio", { name: "Use exact option labels" })).toBeVisible();
  await inbox.getByRole("button", { name: "Open session" }).click();

  await waitForCopilotIdle(daemon, live.sessionId);
  await send(console, CALL("withdraw_question", { id: original!.id, reason: "The operator asked for revised choices." }));
  await expect(console.getByText(/withdraw_question answered:.*withdrawn/)).toBeVisible();
  await expect.poll(async () => (await openQuestions()).map((review) => review.id)).toEqual([replacement!.id]);
  await inboxMark(1).click();
  await expect(inbox.getByRole("radio", { name: "Use exact option labels" })).toBeVisible();
  await expect(inbox.getByRole("radio", { name: "Use option names" })).toHaveCount(0);
  await page.reload();
  await inboxMark(1).click();
  await expect(inbox.getByRole("radio", { name: "Use exact option labels" })).toBeVisible();
  await capture(inbox, "copilot-question-in-inbox");

  await inbox.getByRole("button", { name: "Remind me later", exact: true }).click();
  const reminder = inbox.getByRole("group", { name: "Remind me later" });
  await reminder.getByRole("button", { name: /^Remind me (at|tomorrow)/ }).click();
  await expect(inboxMark(0)).toHaveAccessibleName(/1 snoozed/);
  await inbox.getByRole("tab", { name: /^Snoozed 1$/ }).click();
  const snoozed = inbox.getByRole("region", { name: `Snoozed: ${question}` });
  await expect(snoozed.getByText("Copilot", { exact: true })).toBeVisible();
  await expect.poll(async () => (await daemonApi<ReviewItem[]>(daemon, "/api/reviews"))
    .find((review) => review.id === replacement!.id)?.status).toBe("snoozed");
  await capture(inbox, "copilot-question-snoozed");
  await snoozed.getByRole("button", { name: "Answer now" }).click();
  await expect(inboxMark(1)).toBeVisible();
  await expect(inbox.getByRole("tab", { name: /^Snoozed 0$/ })).toBeVisible();
  await inbox.getByRole("tab", { name: /^To answer 1$/ }).click();
  await expect(inbox.getByRole("radio", { name: "Use exact option labels" })).toBeVisible();
  await expect.poll(async () => (await openQuestions()).map((review) => review.id)).toEqual([replacement!.id]);

  await inbox.getByRole("radio", { name: "Use exact option labels" }).check();
  await inbox.getByRole("button", { name: /^Submit/ }).click();
  await expect.poll(openQuestions).toEqual([]);
  await expect(inboxMark(1)).toHaveCount(0);
  await expect.poll(async () => {
    const transcript = await daemonApi<{ messages: Array<{ role: string; text?: string }> }>(
      daemon, `/api/sessions/${encodeURIComponent(live.sessionId)}/transcript?turns=10`,
    );
    return transcript.messages.some((message) => message.role === "user"
      && (message.text ?? "").includes(question) && (message.text ?? "").includes("Use exact option labels"));
  }).toBe(true);
});

test("a report from running Copilot can be answered from the Inbox", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await daemonApi(daemon, "/api/feature-flags", { kind: "flag", id: "inbox-title-bar", enabled: true }, "PUT");
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  const console = await openConsole(page);
  const title = "Repository setup checked";
  // The transcript placeholder appears while history loads. Wait for the first-run
  // greeting so its composer cannot replace the filled box before Enter.
  await expect(console.getByRole("textbox", { name: "Message Copilot" })).toBeVisible();
  await send(console, CALL("post_report", { title, body: "The repository is ready for dispatch." }));
  await expect(console.getByText(/post_report answered:/)).toBeVisible();
  await console.getByRole("button", { name: "Close Copilot" }).click();

  await page.getByRole("button", { name: /^Inbox, .*1 unread report/ }).click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expectContentClearsBorder(inbox);
  const card = inbox.getByRole("article", { name: `Report: ${title}, from Copilot` });
  const box = card.getByRole("textbox", { name: "Reply to Copilot" });
  await expect(box).toBeVisible();
  await box.fill("Please explain how to dispatch the first task.");
  await capture(card, "copilot-report-reply-box");
  await card.getByRole("button", { name: "Send reply" }).click();
  await expect(card).toHaveCount(0);
  if (await inbox.isVisible()) await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  await expect(console.getByText(/Please explain how to dispatch the first task\./).first()).toBeVisible();
});

test("asked to schedule work, Copilot creates the task with no confirmation and it is next up on the backlog", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  const console = await openConsole(page);

  // "Schedule a task to update the README": one tool call, no confirmation card, a task on the backlog.
  await send(console, CALL("create_task", {
    title: "Update the README",
    intent: "Update the README so its setup steps match the current scripts.",
    repository: daemon.repo,
    workflowId: null,
  }));
  await expect(console.getByText(/create_task answered:/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(async () => {
    const tasks = await daemonApi<Array<{ title: string; status: string }>>(daemon, "/api/tasks");
    return tasks.find((task) => task.title === "Update the README")?.status ?? null;
  }, { timeout: 30_000 }).toBe("backlog");
  await capture(console, "01-created-task");
  const backlog = page.getByRole("button", { name: /^Backlog, 1 task waiting - next up: Update the README/ });
  await expect(backlog).toBeVisible({ timeout: 30_000 });
  await capture(page, "02-backlog-next-up");
});

test("asked to, Copilot creates, edits and cancels a recurring mission", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  const console = await openConsole(page);
  const definition = {
    name: "README check", expression: "0 9 * * *", timezone: "UTC",
    template: { title: "Check the README", intent: "Check the README's setup steps match the scripts.", repoRoot: daemon.repo },
  };
  const missions = () => daemonApi<Array<{ id: string; name: string; expression: string }>>(daemon, "/api/schedules");

  await send(console, CALL("create_schedule", definition));
  await expect(console.getByText(/create_schedule answered:/)).toBeVisible({ timeout: 30_000 });
  let id = "";
  await expect.poll(async () => {
    id = (await missions()).find((mission) => mission.name === "README check")?.id ?? "";
    return id;
  }, { timeout: 30_000 }).not.toBe("");
  await waitForCopilotIdle(daemon, live.sessionId);

  // "Make it weekly": the whole definition, with only the cadence changed.
  await send(console, CALL("update_schedule", { scheduleId: id, ...definition, name: "Weekly README check", expression: "0 9 * * 1" }));
  await expect(console.getByText(/update_schedule answered:/)).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await missions()).find((mission) => mission.id === id)?.expression, { timeout: 30_000 }).toBe("0 9 * * 1");
  await waitForCopilotIdle(daemon, live.sessionId);

  // "Cancel it": archived, so it leaves the live catalog and keeps its history.
  await send(console, CALL("archive_schedule", { scheduleId: id }));
  await expect(console.getByText(/archive_schedule answered:/)).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await missions()).some((mission) => mission.id === id), { timeout: 30_000 }).toBe(false);
  const archived = await daemonApi<Array<{ id: string; name: string }>>(daemon, "/api/schedules/archived");
  expect(archived.find((mission) => mission.id === id)?.name).toBe("Weekly README check");
  await capture(console, "07-schedule-edit-cancel");
});

test("Copilot changes its own teaching level when asked, and restarts on the new profile", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  const console = await openConsole(page);

  await send(console, CALL("update_copilot_settings", { teachingLevel: "expert" }));
  const overrides = () => daemonApi<ResidentProfileOverridesView>(daemon, `/api/residents/profiles/${encodeURIComponent(COPILOT_PROFILE_ID)}/overrides`);
  await expect.poll(async () => (await overrides()).overrides?.teachingLevel ?? null, { timeout: 30_000 }).toBe("expert");
  const view = await overrides();
  // When the turn ends, a new run takes over: the old conversation stays readable.
  await expect.poll(() => {
    const run = withDaemonDb(daemon, (db) => db.prepare(
      "SELECT id FROM resident_runs WHERE profile_id = ? AND ended_at IS NULL AND launch_state != 'failed'",
    ).get(COPILOT_PROFILE_ID)) as { id: string } | undefined;
    return run && run.id !== live.runId ? "restarted" : "waiting";
  }, { timeout: 60_000 }).toBe("restarted");
  // The old conversation stays readable, with the tool's answer in it.
  const transcript = await daemonApi<{ messages: Array<{ role: string; text?: string }> }>(daemon, `/api/sessions/${encodeURIComponent(live.sessionId)}/transcript?turns=10`);
  expect(transcript.messages.some((message) => message.role === "assistant"
    && /update_copilot_settings answered: Saved\. Copilot restarts on its new settings/.test(message.text ?? ""))).toBe(true);
  // The console follows the new run, which explains at the pinned level.
  await expect(console.getByText("Expert", { exact: true })).toBeVisible({ timeout: 30_000 });
  // The spend cap and the model stayed the shipped ones: the tool cannot name them.
  expect(view.overrides?.execution).toBeUndefined();
  expect(view.overrides?.loop?.spendCapUsd).toBeUndefined();
  await capture(console, "03-self-edit");
});

test("a wake turn cannot act: Copilot's create_task is refused and no task is created", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  // Copilot's profile exists once the flag is on. Its instructions then tell the fake to call
  // create_task on the opening turn of its next run, which nobody asked for: a new revision
  // restarts Copilot at idle, so that turn is the wake under test.
  const first = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, first.sessionId);
  const view = await daemonApi<ResidentProfileOverridesView>(daemon, `/api/residents/profiles/${encodeURIComponent(COPILOT_PROFILE_ID)}/overrides`);
  const wakeCall = { name: "create_task", arguments: { title: "Made on a wake", intent: "Nobody asked for this.", repository: daemon.repo, workflowId: null } };
  await daemonApi(daemon, `/api/residents/profiles/${encodeURIComponent(COPILOT_PROFILE_ID)}/overrides`, {
    expectedRevision: view.revision,
    expectedOverridesRevision: view.overridesRevision,
    overrides: { ...view.overrides, instructions: { markdown: `Fixture wake call: ${JSON.stringify(wakeCall)}` } },
  }, "PUT");
  let live = first;
  await expect.poll(async () => {
    live = await startCopilot(daemon);
    return live.runId !== first.runId;
  }, { timeout: 60_000 }).toBe(true);
  await waitForCopilotIdle(daemon, live.sessionId);
  // The console greets over the opening exchange, so read the wake turn's answer from its transcript.
  await expect.poll(async () => {
    const transcript = await daemonApi<{ messages: Array<{ role: string; text?: string }> }>(daemon, `/api/sessions/${encodeURIComponent(live.sessionId)}/transcript?turns=10`);
    return transcript.messages.find((message) => message.role === "assistant" && (message.text ?? "").startsWith("create_task answered:"))?.text ?? null;
  }, { timeout: 30_000 }).toMatch(/may not call `create_task` on a wake turn/);
  const console = await openConsole(page);
  const tasks = await daemonApi<Array<{ title: string }>>(daemon, "/api/tasks");
  expect(tasks.some((task) => task.title === "Made on a wake")).toBe(false);
  await capture(console, "04-wake-refused");
});

test("ongoing work goes to Sidekick: Launch Sidekick when it is not running, then Open Sidekick", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  const console = await openConsole(page);
  // No footer before Copilot names Sidekick.
  await expect(console.getByRole("button", { name: "Launch Sidekick" })).toHaveCount(0);

  await send(console, "E2E_COPILOT_SAY Keeping an eye on CI all week is ongoing work, so Sidekick, the project manager on call, should take it.");
  await expect(console.getByText("Keeping an eye on CI all week is ongoing work, so Sidekick, the project manager on call, should take it.", { exact: true }))
    .toBeVisible({ timeout: 30_000 });
  const launch = console.getByRole("button", { name: "Launch Sidekick" });
  await expect(launch).toBeVisible({ timeout: 30_000 });
  await capture(console, "05-launch-sidekick");

  // Sidekick has no default repository on a fresh home: Launch opens Dispatch > Resident on it.
  await launch.click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog.getByRole("radio").filter({ hasText: "Sidekick" })).toHaveAttribute("aria-checked", "true");
  await dialog.getByLabel("Repository").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Launch resident" }).click();
  await expect(dialog).toBeHidden({ timeout: 60_000 });

  // Once Sidekick runs, the footer offers to open it instead, and Open goes to its session.
  const open = console.getByRole("button", { name: "Open Sidekick" });
  await expect(open).toBeVisible({ timeout: 60_000 });
  await capture(console, "06-open-sidekick");
  await open.click();
  await expect(page.getByRole("group", { name: "Resident Sidekick" })).toBeVisible({ timeout: 30_000 });
});
