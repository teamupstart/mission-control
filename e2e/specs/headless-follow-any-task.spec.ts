import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "../fixtures/test.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { api, seedRoundLimitedRun } from "../fixtures/round-limited-run.ts";
import { stand } from "../fixtures/inbox-pane-stand.ts";

/**
 * What is at stake: the inbox pane is global, so a home session must be able to open any card it
 * lists, including a dashboard task. Before, such a card read "Couldn't read the conversation.
 * Retrying…" forever because the transcript route answered 403 and the pane retried it. A refusal
 * the daemon will repeat (a task the pane does not list) must now stop the reads and show the
 * daemon's reason instead.
 *
 * Everything behind the pane is real: the built daemon, a task dispatched from the dashboard (so its
 * origin is the dashboard, not a home session), the transcript route and the mod's own controller,
 * view and drawing. The page only stands in for the terminal's paint. No model is called.
 */

const SESSION = "e2e-follow-any-task";
const HIDDEN_TITLE = "E2E finished long ago";

test("a home session opens a dashboard task, and a refused read stops with the daemon's reason", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: true }, "PUT");

  // A task that finished long ago: the pane no longer lists it, so the daemon refuses to follow it.
  await daemon.shutdown();
  withDaemonDb(daemon, (db) => {
    db.prepare(`INSERT INTO tasks (id, title, intent, kind, agent, repo_root, status, created_at, updated_at, completed_at)
      VALUES ('e2e-hidden-task', ?, '', 'ship', 'claude', ?, 'done', 1, 1, 1)`).run(HIDDEN_TITLE, daemon.repo);
  });
  await daemon.restart();
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: true }, "PUT");

  await seedRoundLimitedRun(page, daemon);
  const { ctl, transcriptReads } = await stand(page, daemon, SESSION, { followTasks: true });
  ctl.setShown(true);
  ctl.selectTab("needs-you");
  const pane = page.getByLabel("Mission Control inbox");
  await expect(pane.getByText(/R\d+\/1 · no repairs left/)).toBeVisible({ timeout: 30_000 });

  // The dashboard-origin card opens to its conversation, not to the read failure.
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const inbox = await (await fetch(`${daemon.baseURL}/dispatch/inbox?session=${SESSION}`, {
    headers: { "x-harness-token": token, "x-harness-surface": "mod" },
  })).json() as { items: Array<{ taskId: string; title: string; origin: string }> };
  const card = inbox.items.find((item) => item.origin === "dashboard");
  expect(card, "the dispatched task is a dashboard-origin card").toBeTruthy();
  ctl.follow({ taskId: card!.taskId, title: card!.title });
  await expect.poll(() => ctl.snapshot().chat?.canMessage, { timeout: 30_000 }).not.toBeNull();
  expect(ctl.snapshot().chat?.error).toBeNull();
  await expect(pane.getByText("Couldn't read the conversation")).toHaveCount(0);

  // A task the pane does not list is refused with a reason, and the reads stop.
  ctl.back();
  ctl.follow({ taskId: "e2e-hidden-task", title: HIDDEN_TITLE });
  await expect(pane.getByText("this task is not listed in the inbox pane")).toBeVisible({ timeout: 30_000 });
  await expect(pane.getByText("Retrying")).toHaveCount(0);
  const stopped = transcriptReads();
  await page.waitForTimeout(4_000);
  expect(transcriptReads(), "no transcript read after the refusal").toBe(stopped);
});
