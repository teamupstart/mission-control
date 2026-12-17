import assert from "node:assert/strict";
import test from "node:test";
import { buildApp } from "../src/server/routes.ts";
import type { CopilotSupervisor } from "../src/server/copilot/supervisor.ts";
import type { Registry } from "../src/server/registry.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { TaskManager } from "../src/server/tasks.ts";
import type { QueueManager } from "../src/server/queue.ts";
import type { CopilotStatus } from "../src/shared/copilot.ts";

// `POST /api/copilot/restart` (docs/copilot.md#the-console), behind the console's Restart and
// Try again: an operator restart reaches the supervisor and answers its status, a session or
// agent caller is refused before the supervisor is touched, and a refused restart answers 409.
// The route reads only the supervisor, so a stub keeps this hermetic.

const PROFILE = "builtin:copilot";

function supervisor(result: { ok: true } | { ok: false; error: string }) {
  const calls: Array<{ profileId: string; reason: string }> = [];
  let status: CopilotStatus = {
    profileId: PROFILE, enabled: true, runId: null, failures: 3, stoppedReason: "Copilot failed to start three times.",
    stoppedAt: 1, nextAttemptAt: null, waitingForIdle: null, unavailableReason: null,
  };
  const stub = {
    status: () => status,
    restartSystemResident: async (profileId: string, reason: "restart" | "reset") => {
      calls.push({ profileId, reason });
      if (result.ok) status = { ...status, runId: "run-2", failures: 0, stoppedReason: null, stoppedAt: null };
      return result;
    },
  };
  return { copilot: stub as unknown as CopilotSupervisor, calls };
}

function app(copilot?: CopilotSupervisor) {
  return buildApp({
    registry: {} as unknown as Registry,
    reviews: {} as unknown as ReviewManager,
    tasks: {} as unknown as TaskManager,
    queues: {} as unknown as QueueManager,
    copilot,
  });
}

const host = { host: "127.0.0.1:7317" };

test("an operator restart reaches the supervisor and answers Copilot's new status", async () => {
  const { copilot, calls } = supervisor({ ok: true });
  const res = await app(copilot).request("/api/copilot/restart", {
    method: "POST", headers: { ...host, origin: "http://127.0.0.1:7317" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [{ profileId: PROFILE, reason: "restart" }]);
  const body = await res.json() as CopilotStatus;
  assert.equal(body.runId, "run-2");
  assert.equal(body.stoppedReason, null);
  assert.equal(body.failures, 0);
});

test("a session, agent or foreign-origin caller is refused and never restarts Copilot", async () => {
  const callers: Array<Record<string, string>> = [
    { "x-harness-token": "a-session-token" },
    { "x-mission-operation-actor": "agent" },
    { origin: "https://evil.example.com" },
  ];
  for (const headers of callers) {
    const { copilot, calls } = supervisor({ ok: true });
    const res = await app(copilot).request("/api/copilot/restart", { method: "POST", headers: { ...host, ...headers } });
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.deepEqual(await res.json(), { error: "Only a dashboard window can restart Copilot." });
    assert.deepEqual(calls, [], `${JSON.stringify(headers)} must not reach the supervisor`);
  }
});

test("a restart the supervisor refuses answers 409 with its reason", async () => {
  const { copilot, calls } = supervisor({ ok: false, error: "Copilot is turned off" });
  const res = await app(copilot).request("/api/copilot/restart", { method: "POST", headers: host });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Copilot is turned off" });
  assert.equal(calls.length, 1);
});

test("with no supervisor the route answers 503", async () => {
  const res = await app().request("/api/copilot/restart", { method: "POST", headers: host });
  assert.equal(res.status, 503);
});
