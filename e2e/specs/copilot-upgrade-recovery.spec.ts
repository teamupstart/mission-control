import { rmSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import {
  COPILOT_PROFILE_ID,
  copilotRegion,
  daemonApi,
  evidence,
  startCopilot,
  waitForCopilotIdle,
} from "../fixtures/copilot.ts";
import type { ManagedEpisodeView, Session, Task } from "../../src/shared/types.ts";

const capture = evidence("copilot-upgrade-recovery");

async function openBoard(page: Page, daemon: DaemonHandle): Promise<void> {
  await daemonApi(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  const historyRead = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/managed-episodes" && response.status() === 200,
    { timeout: 30_000 },
  );
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
  await expect(page.getByRole("button", { name: /Copilot/i })).toBeVisible({ timeout: 30_000 });
  await historyRead;
}

async function startManagedCopilot(daemon: DaemonHandle) {
  await daemonApi(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  let episodeId: string | undefined;
  await expect.poll(() => {
    const row = withDaemonDb(daemon, (db) => db.prepare(
      "SELECT id, state FROM managed_episodes WHERE session_id = ? AND refusal IS NULL ORDER BY rowid DESC LIMIT 1",
    ).get(live.sessionId) as { id: string; state: string } | undefined);
    episodeId = row?.id;
    return row?.state ?? null;
  }, { timeout: 30_000 }).toBe("live");
  return { ...live, episodeId: episodeId! };
}

test("a Copilot upgrade restarts fresh without leaking the old session or showing a Session history card", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const first = await startManagedCopilot(daemon);

  // Clean shutdown + stale launch-inputs hash simulates upgrading to a new Mission Control build.
  await daemon.shutdown();
  withDaemonDb(daemon, (db) => {
    db.prepare("UPDATE system_resident_supervision SET run_digest_hash = ? WHERE profile_id = ?")
      .run("previous-build-digest-hash", COPILOT_PROFILE_ID);
  });
  await daemon.restart();

  // Copilot restarts onto a fresh run and session.
  let secondSessionId: string | null = null;
  await expect.poll(async () => {
    const run = withDaemonDb(daemon, (db) => db.prepare(
      "SELECT id, task_id FROM resident_runs WHERE profile_id = ? AND ended_at IS NULL AND launch_state = 'launched'",
    ).get(COPILOT_PROFILE_ID) as { id: string; task_id: string } | undefined);
    if (!run || run.id === first.runId) return null;
    const task = (await daemonApi<Task[]>(daemon, "/api/tasks")).find((t) => t.id === run.task_id);
    if (task?.status !== "running" || !task.sessionId) return null;
    secondSessionId = task.sessionId;
    return "restarted";
  }, { timeout: 90_000 }).toBe("restarted");
  await waitForCopilotIdle(daemon, secondSessionId!);

  // The old episode settles cleanly to `ended` (`Completed`), and the old session is gone.
  await expect.poll(() => withDaemonDb(daemon, (db) => db.prepare(
    "SELECT state, disposition, delivery_outcome AS deliveryOutcome FROM managed_episodes WHERE id = ?",
  ).get(first.episodeId) as { state: string; disposition: string | null; deliveryOutcome: string | null } | undefined), { timeout: 60_000 })
    .toEqual({
      state: "ended",
      disposition: "Completed",
      deliveryOutcome: "Restarted on Copilot's new settings or knowledge.",
    });
  await expect.poll(async () => (await daemonApi<Session[]>(daemon, "/api/sessions")).some((s) => s.id === first.sessionId), { timeout: 30_000 })
    .toBe(false);
  expect((await daemonApi<ManagedEpisodeView[]>(daemon, "/api/managed-episodes")).some((e) => e.id === first.episodeId)).toBe(false);

  // The Board shows no Session history column or Unexpected exit card, and Copilot is usable.
  await openBoard(page, daemon);
  await expect(page.getByRole("region", { name: "Managed session history" })).toHaveCount(0);
  await expect(page.getByText("Unexpected exit")).toHaveCount(0);
  await expect(page.getByText("Recoverable", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: /Copilot/i }).click();
  await expect(copilotRegion(page)).toBeVisible();
  await expect(copilotRegion(page).getByRole("textbox", { name: "Message Copilot" })).toBeEnabled();
  await capture(page, "copilot-after-upgrade");
});

test("an ungraceful upgrade restarts Copilot without showing Unexpected exit in Session history", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const first = await startManagedCopilot(daemon);

  // Crash/unclean stop + stale launch-inputs hash directly reproduces the pre-fix user-visible
  // bug: prepareRestore marks the old episode recoverable, then Copilot restarts on the new build.
  await daemon.crash();
  withDaemonDb(daemon, (db) => {
    db.prepare("UPDATE system_resident_supervision SET run_digest_hash = ? WHERE profile_id = ?")
      .run("previous-build-digest-hash", COPILOT_PROFILE_ID);
  });
  await daemon.restart();

  // Wait for Copilot's new post-upgrade run to be live and idle.
  let secondSessionId: string | null = null;
  await expect.poll(async () => {
    const run = withDaemonDb(daemon, (db) => db.prepare(
      "SELECT id, task_id FROM resident_runs WHERE profile_id = ? AND ended_at IS NULL AND launch_state = 'launched'",
    ).get(COPILOT_PROFILE_ID) as { id: string; task_id: string } | undefined);
    if (!run || run.id === first.runId) return null;
    const task = (await daemonApi<Task[]>(daemon, "/api/tasks")).find((t) => t.id === run.task_id);
    if (task?.status !== "running" || !task.sessionId) return null;
    secondSessionId = task.sessionId;
    return "restarted";
  }, { timeout: 90_000 }).toBe("restarted");
  await waitForCopilotIdle(daemon, secondSessionId!);

  // Assert the user-visible Board state first so a regression reproduces the exact Session history card.
  await openBoard(page, daemon);
  await expect(page.getByRole("region", { name: "Managed session history" })).toHaveCount(0);
  await expect(page.getByText("Unexpected exit")).toHaveCount(0);
  await expect(page.getByText("Restarted on Copilot's new settings or knowledge.")).toHaveCount(0);
  await expect(page.getByText("Recoverable", { exact: true })).toHaveCount(0);

  await expect.poll(() => withDaemonDb(daemon, (db) => db.prepare(
    "SELECT state, disposition, delivery_outcome AS deliveryOutcome FROM managed_episodes WHERE id = ?",
  ).get(first.episodeId) as { state: string; disposition: string | null; deliveryOutcome: string | null } | undefined), { timeout: 60_000 })
    .toEqual({
      state: "ended",
      disposition: "Completed",
      deliveryOutcome: "Restarted on Copilot's new settings or knowledge.",
    });
  await capture(page, "copilot-after-ungraceful-upgrade");
});

test("a stranded pre-fix Copilot episode from an older build is retired automatically on upgrade", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const stranded = await startManagedCopilot(daemon);

  // Reproduce the exact database state an older build left behind after restarting Copilot on
  // an upgrade: the old run ended and its task completed with the restart outcome, while its
  // managed episode was left `recoverable` with no disposition.
  await daemon.shutdown();
  withDaemonDb(daemon, (db) => {
    const endedAt = Date.now() - 1000;
    const outcome = "Restarted on Copilot's new settings or knowledge.";
    db.prepare("UPDATE resident_runs SET ended_at = ?, loop_state = 'paused', system_live_slot = NULL WHERE id = ?")
      .run(endedAt, stranded.runId);
    db.prepare("UPDATE tasks SET status = 'done', outcome = ?, completed_at = ?, updated_at = ? WHERE id = ?")
      .run(outcome, endedAt, endedAt, stranded.taskId);
    db.prepare("UPDATE sdk_sessions SET status = 'exited' WHERE id = ?")
      .run(stranded.sessionId);
    db.prepare("UPDATE managed_episodes SET state = 'recoverable', disposition = NULL, delivery_outcome = ? WHERE id = ?")
      .run(outcome, stranded.episodeId);
  });
  await daemon.restart();

  // Startup retires the stranded episode to `ended` and launches a fresh Copilot run.
  await expect.poll(() => withDaemonDb(daemon, (db) => db.prepare(
    "SELECT state, disposition FROM managed_episodes WHERE id = ?",
  ).get(stranded.episodeId) as { state: string; disposition: string | null } | undefined), { timeout: 60_000 })
    .toEqual({ state: "ended", disposition: "Completed" });
  await expect.poll(() => withDaemonDb(daemon, (db) => db.prepare(
    "SELECT id FROM resident_runs WHERE profile_id = ? AND ended_at IS NULL AND launch_state = 'launched'",
  ).get(COPILOT_PROFILE_ID) as { id: string } | undefined), { timeout: 60_000 })
    .toBeTruthy();

  await openBoard(page, daemon);
  await expect(page.getByRole("region", { name: "Managed session history" })).toHaveCount(0);
  await expect(page.getByText(stranded.taskId)).toHaveCount(0);
  await expect(page.getByText("Unexpected exit")).toHaveCount(0);
  await capture(page, "stranded-copilot-retired");
});

test("Copilot recovers cleanly after a crash, including when its workspace is gone", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1000 });
  const first = await startManagedCopilot(daemon);

  // 1. Crash on the same build with workspace intact -> recovers, closes the old episode on
  //    startup replacement, and starts a fresh Copilot conversation.
  await daemon.crash();
  await daemon.restart();
  let second: { runId: string; taskId: string; sessionId: string; repoRoot: string; episodeId: string } | null = null;
  await expect.poll(async () => {
    const run = withDaemonDb(daemon, (db) => db.prepare(
      "SELECT id, task_id FROM resident_runs WHERE profile_id = ? AND ended_at IS NULL AND launch_state = 'launched'",
    ).get(COPILOT_PROFILE_ID) as { id: string; task_id: string } | undefined);
    if (!run || run.id === first.runId) return null;
    const task = (await daemonApi<Task[]>(daemon, "/api/tasks")).find((t) => t.id === run.task_id);
    if (task?.status !== "running" || !task.sessionId) return null;
    const ep = withDaemonDb(daemon, (db) => db.prepare(
      "SELECT id, state FROM managed_episodes WHERE session_id = ? AND refusal IS NULL ORDER BY rowid DESC LIMIT 1",
    ).get(task.sessionId) as { id: string; state: string } | undefined);
    if (ep?.state !== "live") return null;
    second = { runId: run.id, taskId: run.task_id, sessionId: task.sessionId, repoRoot: task.repoRoot, episodeId: ep.id };
    return "replaced";
  }, { timeout: 90_000 }).toBe("replaced");
  await waitForCopilotIdle(daemon, second!.sessionId);

  await expect.poll(() => withDaemonDb(daemon, (db) => db.prepare(
    "SELECT state, disposition, delivery_outcome AS deliveryOutcome FROM managed_episodes WHERE id = ?",
  ).get(first.episodeId) as { state: string; disposition: string | null; deliveryOutcome: string | null } | undefined), { timeout: 60_000 })
    .toEqual({
      state: "ended",
      disposition: "Completed",
      deliveryOutcome: "Restarted with Mission Control.",
    });

  await openBoard(page, daemon);
  await expect(page.getByRole("region", { name: "Managed session history" })).toHaveCount(0);
  await expect(page.getByText("Unexpected exit")).toHaveCount(0);

  // 2. Crash on the same build with private workspace removed -> relaunches fresh via supervisor.
  await daemon.crash();
  rmSync(second!.repoRoot, { recursive: true, force: true });
  await daemon.restart();

  let replacementSessionId: string | null = null;
  await expect.poll(async () => {
    const run = withDaemonDb(daemon, (db) => db.prepare(
      "SELECT id, task_id FROM resident_runs WHERE profile_id = ? AND ended_at IS NULL AND launch_state = 'launched'",
    ).get(COPILOT_PROFILE_ID) as { id: string; task_id: string } | undefined);
    if (!run || run.id === second!.runId) return null;
    const task = (await daemonApi<Task[]>(daemon, "/api/tasks")).find((t) => t.id === run.task_id);
    if (task?.status !== "running" || !task.sessionId) return null;
    replacementSessionId = task.sessionId;
    return "replaced";
  }, { timeout: 120_000 }).toBe("replaced");
  await waitForCopilotIdle(daemon, replacementSessionId!);

  await expect.poll(() => withDaemonDb(daemon, (db) => db.prepare(
    "SELECT state, disposition FROM managed_episodes WHERE id = ?",
  ).get(second!.episodeId) as { state: string; disposition: string | null } | undefined), { timeout: 60_000 })
    .toEqual({ state: "ended", disposition: "Completed" });

  await openBoard(page, daemon);
  await expect(page.getByRole("region", { name: "Managed session history" })).toHaveCount(0);
  await expect(page.getByText("Recoverable", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Unexpected exit")).toHaveCount(0);
  await capture(page, "copilot-crash-recovered");
});
