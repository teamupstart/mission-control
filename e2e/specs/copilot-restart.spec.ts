import { RESIDENT_RESTART_PAUSE_REASON } from "../../src/shared/residents.ts";
import type { Session } from "../../src/shared/types.ts";
import { COPILOT_PROFILE_ID, copilotRegion, daemonApi, evidence, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { dispatch } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";

const capture = evidence("copilot-restart");

test("an upgrade and an unchanged restart each replace Copilot exactly once", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1400, height: 960 });
  const first = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, first.sessionId);
  const user = await dispatch(daemon, "Release notes");
  const sessions = () => daemonApi<Session[]>(daemon, "/api/sessions");
  const runs = () => withDaemonDb(daemon, db => db.prepare(`
    SELECT r.id, r.ended_at, t.id AS task_id, t.status, t.outcome, t.session_id, s.status AS sdk_status, m.state AS episode
    FROM resident_runs r JOIN tasks t ON r.task_id = t.id
    JOIN sdk_sessions s ON s.id = t.session_id LEFT JOIN managed_episodes m ON m.session_id = s.id
    WHERE r.profile_id = ? ORDER BY r.created_at`).all(COPILOT_PROFILE_ID));

  // Simulate installing a build whose version or knowledge differs from the previous launch.
  await daemon.shutdown();
  withDaemonDb(daemon, db => {
    expect(db.prepare("UPDATE system_resident_supervision SET run_digest_hash = 'older-build' WHERE run_id = ?")
      .run(first.runId).changes).toBe(1);
  });
  await daemon.restart();
  await expect.poll(() => runs().length, { timeout: 60_000 }).toBe(2);
  const next = String(runs()[1]!.session_id);
  await waitForCopilotIdle(daemon, next);
  expect(next).not.toBe(first.sessionId);
  // A stopped session can linger in the Registry. Its durable end must already
  // be recorded even if the next shutdown happens during that interval.
  await expect.soft.poll(() => runs()[0]?.sdk_status, { timeout: 20_000 }).toBe("exited");
  const afterUpgrade = runs();
  // oxlint-disable-next-line no-console
  if (process.env.MC_E2E_EVIDENCE) console.log("After upgrade", afterUpgrade);

  // Reboot beyond the Registry's recent finished-task window. Before the fix the
  // old SDK session came back without its system task, under its cwd basename.
  await daemon.shutdown();
  withDaemonDb(daemon, db => {
    const insert = db.prepare(`INSERT INTO tasks (id, title, intent, kind, agent, repo_root, status, created_at, updated_at, completed_at)
      VALUES (?, 'Finished', 'Finished', 'chat', 'claude', ?, 'done', ?, ?, ?)`);
    const now = Date.now();
    for (let i = 0; i < 51; i++) insert.run(`finished-${i}`, daemon.repo, now, now, now);
  });
  await daemon.restart();
  // Keep the launch hash and settings intact on this boot. The old session
  // becoming idle during SDK restore is not evidence of a fresh launch.
  await expect.poll(() => runs().length, { timeout: 60_000 }).toBe(3);
  const fresh = String(runs()[2]!.session_id);
  expect([first.sessionId, next]).not.toContain(fresh);
  await waitForCopilotIdle(daemon, fresh);
  await expect.poll(runs, { timeout: 30_000 }).toMatchObject([
    { id: first.runId, task_id: first.taskId, ended_at: afterUpgrade[0]!.ended_at, episode: "ended", sdk_status: "exited" },
    { id: afterUpgrade[1]!.id, task_id: afterUpgrade[1]!.task_id, session_id: next, ended_at: expect.any(Number),
      status: "done", episode: "ended", sdk_status: "exited" },
    { ended_at: null, session_id: fresh, status: "running", episode: "live", sdk_status: "running" },
  ]);
  // oxlint-disable-next-line no-console
  if (process.env.MC_E2E_EVIDENCE) console.log("After same-build restart", runs());
  await page.reload();
  const rail = page.getByRole("navigation", { name: "Sessions", exact: true });
  await expect(rail).toContainText("Release notes");
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const restored = await sessions();
  // oxlint-disable-next-line no-console
  if (process.env.MC_E2E_EVIDENCE) console.log("Restored", restored.map(s => ({ id: s.id, name: s.name, state: s.state, task: s.task?.title })));
  await expect(copilotRegion(page).getByRole("textbox", { name: "Message Copilot" })).toBeInViewport({ ratio: 1 });
  await capture(page, "sessions");
  await expect(rail).not.toContainText("workspace");
  expect(restored.map(s => s.id).sort()).toEqual([user.id, fresh].sort());
  expect(restored.find(s => s.id === fresh)).toMatchObject({ name: "Copilot", state: "idle" });
  expect(afterUpgrade[0]).toMatchObject({ status: "done", sdk_status: "exited", ended_at: expect.any(Number) });
});

for (const stop of ["shutdown", "crash", "prior crash recovery"] as const) {
  test(`restart retires an idle Copilot left by an older build after ${stop} without completing the task twice`, async ({ daemon }) => {
    const old = await startCopilot(daemon);
    await waitForCopilotIdle(daemon, old.sessionId);
    await daemon[stop === "shutdown" ? "shutdown" : "crash"]();
    const completed = Date.now();
    const outcome = "Restarted on Copilot's new settings or knowledge.";
    withDaemonDb(daemon, db => {
      const previous = db.prepare("SELECT status, turn_in_progress FROM sdk_sessions WHERE id = ?").get(old.sessionId);
      expect(previous).toMatchObject({ status: stop === "shutdown" ? "suspended" : "running", turn_in_progress: 0 });
      if (stop === "prior crash recovery") {
        // An older daemon already ran prepareRestore and managedDeparture.
        db.prepare("UPDATE sdk_sessions SET status = 'exited' WHERE id = ?").run(old.sessionId);
        db.prepare("UPDATE managed_episodes SET state = 'recoverable' WHERE session_id = ?").run(old.sessionId);
      }
      // oxlint-disable-next-line no-console
      if (process.env.MC_E2E_EVIDENCE) console.log("Before restart", stop, old.sessionId, db.prepare(
        "SELECT s.status, s.turn_in_progress, m.state FROM sdk_sessions s JOIN managed_episodes m ON m.session_id=s.id WHERE s.id=?",
      ).get(old.sessionId));
      db.prepare(`UPDATE resident_runs SET ended_at = ?, loop_state = 'ended', system_live_slot = NULL,
        pause_reason = ? WHERE id = ?`).run(completed, RESIDENT_RESTART_PAUSE_REASON, old.runId);
      db.prepare("UPDATE tasks SET status = 'done', completed_at = ?, outcome = ? WHERE id = ?")
        .run(completed, outcome, old.taskId);
      db.prepare("UPDATE managed_episodes SET delivery_at = ?, delivery_outcome = ? WHERE session_id = ?")
        .run(completed, outcome, old.sessionId);
    });
    await daemon.restart();
    await expect.poll(async () => (await daemonApi<Session[]>(daemon, "/api/sessions"))
      .filter(s => s.name === "Copilot" && s.state === "idle" && s.id !== old.sessionId).length,
    { timeout: 60_000 }).toBe(1);
    const original = () => withDaemonDb(daemon, db => db.prepare(`
      SELECT t.completed_at, t.outcome, m.state, s.status FROM tasks t
      JOIN sdk_sessions s ON t.session_id = s.id JOIN managed_episodes m ON m.session_id = s.id
      WHERE t.id = ?`).get(old.taskId));
    await expect.poll(original, { timeout: 30_000 }).toEqual({
      completed_at: completed, outcome, state: "ended", status: "exited",
    });
    // oxlint-disable-next-line no-console
    if (process.env.MC_E2E_EVIDENCE) console.log("After restart", stop, old.sessionId, original());
  });
}
