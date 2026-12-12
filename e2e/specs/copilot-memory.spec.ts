import type { CopilotLearnerView } from "../../src/shared/copilot.ts";
import type { ResidentProfileOverridesView } from "../../src/shared/resident-overrides.ts";
import { COPILOT_PROFILE_ID, copilotRegion, daemonApi, evidence, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

// What Copilot knows about you (Phase 4 of `docs/plans/copilot/`): a lesson Copilot records through
// `copilot_record_learning` (the real MCP tool, called by the fake Agent SDK) is listed, Forget
// removes it, and Reset Copilot's memory, confirmed, clears the list and starts Copilot again.
// The console's menu also carries Quiet mode, Daily wake and the teaching level. No model tokens.

const capture = evidence("copilot-memory");
const RECORD = (args: unknown) => `E2E_COPILOT_RECORD ${JSON.stringify(args)}`;

test("a recorded lesson is listed, Forget removes it, and Reset clears the memory and restarts Copilot", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.reload();
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const console = copilotRegion(page);

  // Copilot records two things on a person's turn: a lesson and a preference.
  const box = console.getByRole("textbox", { name: "Message Copilot" });
  await box.fill(RECORD({ kind: "lesson", state: "taught", topic: "The backlog", evidence: "asked how to queue work", feature: "task-queued" }));
  await box.press("Enter");
  await expect(console.getByText("copilot_record_learning answered: Recorded.")).toBeVisible({ timeout: 30_000 });
  await waitForCopilotIdle(daemon, live.sessionId);
  const reply = console.getByPlaceholder("Ask Copilot…");
  await reply.fill(RECORD({ kind: "preference", action: "set", key: "answer-length", value: "short answers" }));
  await reply.press("Enter");
  await expect(console.getByText("copilot_record_learning answered: Recorded.")).toHaveCount(2, { timeout: 30_000 });

  // The menu opens What Copilot knows about you, which lists both.
  await console.getByRole("button", { name: "Copilot menu" }).click();
  await page.getByRole("menu", { name: "Copilot" }).getByRole("menuitem", { name: "What Copilot knows about you" }).click();
  const memory = console.getByRole("region", { name: "What Copilot knows about you" });
  await expect(memory).toBeVisible();
  await expect(memory.getByText(/stays on this machine/)).toBeVisible();
  const lessons = memory.getByRole("list", { name: "Lessons" });
  await expect(lessons.getByRole("listitem")).toHaveCount(1);
  await expect(lessons).toContainText("The backlog");
  await expect(lessons).toContainText("Taught, not yet used");
  await expect(memory.getByRole("list", { name: "Preferences" })).toContainText("short answers");
  await capture(console, "01-what-copilot-knows");

  // Forget removes the one row, on screen and in the record.
  await memory.getByRole("button", { name: "Forget The backlog" }).click();
  await expect(memory.getByText("Copilot hasn't taught you anything yet.")).toBeVisible();
  await expect.poll(async () => (await daemonApi<CopilotLearnerView>(daemon, "/api/copilot/learner")).learner.lessons.length).toBe(0);
  await expect(memory.getByRole("list", { name: "Preferences" })).toContainText("short answers");

  // Reset asks first, in a modal whose content clears its border.
  await memory.getByRole("button", { name: "Reset Copilot's memory" }).click();
  const dialog = page.getByRole("dialog", { name: "Reset Copilot's memory" });
  await expect(dialog).toBeVisible();
  await expectContentClearsBorder(dialog);
  await capture(page, "02-reset-confirm");
  await dialog.getByRole("button", { name: "Reset memory" }).click();
  await expect(dialog).toHaveCount(0);

  // Copilot starts again: a new run, with nothing remembered.
  await expect.poll(() => {
    const run = withDaemonDb(daemon, (db) => db.prepare(
      "SELECT id FROM resident_runs WHERE profile_id = ? AND ended_at IS NULL AND launch_state != 'failed'",
    ).get(COPILOT_PROFILE_ID)) as { id: string } | undefined;
    return run && run.id !== live.runId ? "restarted" : "waiting";
  }, { timeout: 60_000 }).toBe("restarted");
  // The reset answers once the new run is up; the list then reads empty.
  await expect(memory.getByRole("status")).toContainText("Copilot's memory is cleared", { timeout: 60_000 });
  await expect(memory.getByText("You haven't told Copilot any preferences.")).toBeVisible();
  const after = await daemonApi<CopilotLearnerView>(daemon, "/api/copilot/learner");
  expect(after.learner.lessons).toEqual([]);
  expect(after.learner.preferences).toEqual({});
  await capture(console, "03-after-reset");
});

test("the menu sets Quiet mode, the daily wake and a pinned teaching level", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.reload();
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const console = copilotRegion(page);
  const learner = () => daemonApi<CopilotLearnerView>(daemon, "/api/copilot/learner");
  const openMenu = async () => {
    await console.getByRole("button", { name: "Copilot menu" }).click();
    return page.getByRole("menu", { name: "Copilot" });
  };

  let menu = await openMenu();
  await expect(menu.getByRole("menuitemcheckbox", { name: "Quiet mode" })).toHaveAttribute("aria-checked", "false");
  await expect(menu.getByRole("menuitemcheckbox", { name: "Daily wake" })).toHaveAttribute("aria-checked", "true");
  await expect(menu.getByRole("menuitemradio", { name: "Automatic" })).toHaveAttribute("aria-checked", "true");
  // The longer menu still fits the window at Half: its last item is on screen in full.
  await expect(menu.getByRole("menuitem", { name: "Restart" })).toBeInViewport({ ratio: 1 });
  await capture(page, "04-menu");
  // A daily cap set beforehand survives Quiet mode: the menu's patch names only `enabled`.
  const path = `/api/residents/profiles/${encodeURIComponent(COPILOT_PROFILE_ID)}/overrides`;
  const view = await daemonApi<ResidentProfileOverridesView>(daemon, path);
  await daemonApi(daemon, path, { expectedRevision: view.revision, expectedOverridesRevision: view.overridesRevision, overrides: { ...view.overrides, tips: { perDay: 1 } } }, "PUT");
  await menu.getByRole("menuitemcheckbox", { name: "Quiet mode" }).click();
  await expect.poll(async () => (await learner()).settings.tips).toEqual({ enabled: false, perDay: 1 });

  menu = await openMenu();
  await menu.getByRole("menuitemradio", { name: "Expert" }).click();
  await expect.poll(async () => (await learner()).teachingLevel).toBe("expert");
  await expect(console.getByText("Expert", { exact: true })).toBeVisible();

  // The new keys apply live: Copilot's run is the same one, not restarted.
  const runs = withDaemonDb(daemon, (db) => db.prepare("SELECT COUNT(*) AS n FROM resident_runs WHERE profile_id = ?").get(COPILOT_PROFILE_ID)) as { n: number };
  expect(runs.n).toBe(1);

  menu = await openMenu();
  await expect(menu.getByRole("menuitemcheckbox", { name: "Quiet mode" })).toHaveAttribute("aria-checked", "true");
  await menu.getByRole("menuitemcheckbox", { name: "Daily wake" }).click();
  await expect.poll(async () => (await learner()).dailyWakeOn, { timeout: 30_000 }).toBe(false);

  // Asking to type while the memory view is up returns to the conversation, caret in the composer.
  menu = await openMenu();
  await menu.getByRole("menuitem", { name: "What Copilot knows about you" }).click();
  await expect(console.getByRole("region", { name: "What Copilot knows about you" })).toBeVisible();
  await console.getByRole("button", { name: "Close Copilot" }).click();
  await expect(console).toHaveCount(0);
  await page.keyboard.press("Shift+C");
  await expect(copilotRegion(page).getByRole("textbox", { name: "Message Copilot" })).toBeFocused();
  await expect(copilotRegion(page).getByRole("region", { name: "What Copilot knows about you" })).toHaveCount(0);
});
