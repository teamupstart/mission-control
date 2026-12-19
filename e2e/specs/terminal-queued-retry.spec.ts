import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Session, Task } from "../../src/shared/types.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";

// The terminal fixture scripts OS I/O, never an actual agent. A generous live window
// enables terminal holds without making the browser test depend on a deadline race.
// The unit regression separately drives expiry with a mocked clock.
test.use({ daemonEnv: {
  MC_E2E_TERMINAL_BOUNDARY: "1", MISSION_POLL_MS: "100",
  MISSION_DISPATCH_HOOK_READY_MS: "50", MISSION_DISPATCH_SETTLE_MS: "0",
  MISSION_LIVE_DURATION: "3m",
} });

test("Retry selects its retained terminal message ahead of an unrelated older queued row", async ({
  dashboard, daemon, request,
}) => {
  test.setTimeout(120_000);
  const url = (path: string) => `${daemon.baseURL}${path}`;
  const title = "Terminal queue retry regression";
  const initial = "Start a terminal retry fixture";
  const older = "Older held spoken message";
  const retried = "Retry this uncertain terminal message";
  const configured = await request.put(url("/api/harnesses/config"), { data: {
    sessionRuntime: { claude: "terminal" }, terminalBackend: { claude: "ghostty" },
  } });
  expect(configured.ok(), await configured.text()).toBe(true);
  expect((await request.put(url("/api/ui/config"), { data: { layout: "console" } })).ok()).toBe(true);
  const created = await request.post(url("/api/tasks"), { data: {
    repoRoot: daemon.repo, title, intent: initial, kind: "ship", agent: "claude", workflowId: null,
  } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = await created.json() as Task;
  const inputPath = join(daemon.home, "terminal-input.txt");
  const input = () => existsSync(inputPath) ? readFileSync(inputPath, "utf8") : "";
  let session: Session | undefined;
  await expect.poll(async () => {
    const response = await request.get(url("/api/sessions"));
    expect(response.ok()).toBe(true);
    session = (await response.json() as Session[]).find(candidate => candidate.runtime === "terminal");
    return session !== undefined && input().includes(initial);
  }, { timeout: 45_000 }).toBe(true);
  const hook = async (event: "UserPromptSubmit" | "Stop") => {
    const response = await request.post(url(`/hooks/${event}`), {
      headers: { "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
      data: { agent: "claude", sessionId: session!.agentSessionId ?? "terminal-retry-fixture",
        cwd: session!.cwd, env: {} },
    });
    expect(response.status(), await response.text()).toBe(204);
  };
  // A submitted initial prompt can still await pickup after dispatch returns.
  // Acknowledge the actual fixture write before requiring its task to be running.
  await hook("UserPromptSubmit");
  await expect.poll(async () => {
    const tasks = await (await request.get(url("/api/tasks"))).json() as Task[];
    return tasks.find(candidate => candidate.id === task.id)?.status;
  }).toBe("running");
  const submit = async (text: string) => {
    const response = await request.post(url(`/api/sessions/${encodeURIComponent(session!.id)}/send`), {
      data: { text, submit: true },
    });
    expect(response.ok(), await response.text()).toBe(true);
    const body = await response.json() as { pendingTurn: { id: string } };
    return body.pendingTurn.id;
  };
  const olderId = await submit(older);
  // Model a spoken row already waiting while voice is disabled. The short fixture
  // seed happens while the terminal is busy; the following route refreshes the queue.
  // No recognizer, microphone, or model call is involved.
  withDaemonDb(daemon, db => db.prepare("UPDATE pending_turns SET spoken_words=text WHERE id=?").run(olderId));
  const retriedId = await submit(retried);
  await hook("Stop");
  await dashboard.goto(url("/#/fleet"));
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: title }).click();
  const row = dashboard.locator(".pending-turn").filter({ hasText: retried });
  await expect(row.getByRole("button", { name: "Retry", exact: true })).toBeVisible({ timeout: 30_000 });
  expect(input()).not.toContain(older);
  const flags = await request.put(url("/api/feature-flags"), { data: { kind: "flag", id: "voice", enabled: true } });
  expect(flags.ok(), await flags.text()).toBe(true);
  const retryResponse = dashboard.waitForResponse(response =>
    new URL(response.url()).pathname.endsWith(`/pending-turns/${retriedId}/retry`) && response.request().method() === "POST");
  await row.getByRole("button", { name: "Retry", exact: true }).click();
  expect((await retryResponse).status()).toBe(200);
  await expect.poll(() => input().split(retried).length - 1, { timeout: 30_000 }).toBe(2);
  await expect(row).toHaveClass(/is-sending/);
  const current = await (await request.get(url("/api/sessions"))).json() as Session[];
  const held = current.find(candidate => candidate.id === session!.id)?.pendingTurns.find(turn => turn.id === olderId);
  expect(held?.state).toBe("queued");
  expect(held?.lastError).toBeNull();
  await expect(dashboard.locator(".pending-turn").filter({ hasText: older })).toHaveClass(/is-queued/);
  expect(input()).not.toContain(older);
});
