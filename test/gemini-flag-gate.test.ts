import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { GEMINI_INTEGRATION_FLAG_ID } from "../src/shared/feature-flag-registry.ts";

const home = tempDir("mission-gemini-flag-gate-");
process.env.MISSION_HOME = home;
// Setup probes the Antigravity CLI while the flag is on. An override naming a missing file reads
// as "not installed" with no fallback to PATH, so a developer's real, signed-in `agy` never runs.
process.env.MISSION_AGY_BIN = join(home, "missing-agy");
const repoDir = join(home, "repo");
mkdirSync(repoDir, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: repoDir });

const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskHarnessUnavailableError, TaskIdCollisionError, TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { ScheduleManager } = await import("../src/server/schedules/manager.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { setHarnessesConfig } = await import("../src/server/harnesses.ts");
const { buildApp } = await import("../src/server/routes.ts");

function setGeminiFlag(enabled: boolean): void {
  applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled });
}

const { closeDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const LOOPBACK = { host: "127.0.0.1:7317" };

function mkApp() {
  const registry = new Registry();
  return buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
  });
}

test("POST /api/tasks allows Gemini by default, refuses with 400 when gemini-integration is off, and re-enables live", async () => {
  const app = mkApp();
  const body = JSON.stringify({
    title: "Gemini default-on test task",
    intent: "Summarize README.md",
    repoRoot: repoDir,
    agent: "gemini",
    backlog: true,
    workflowId: null,
  });
  const headers = { ...LOOPBACK, "content-type": "application/json" };

  // 1. Default-on -> task creation succeeds (200) without enabling the flag first.
  const allowedByDefault = await app.request("/api/tasks", { method: "POST", headers, body });
  assert.equal(allowedByDefault.status, 200);
  const createdByDefault = (await allowedByDefault.json()) as { agent?: string; id?: string };
  assert.equal(createdByDefault.agent, "gemini");
  assert.ok(createdByDefault.id);

  // 2. Explicit off -> HTTP 400 with actionable message.
  const toggleOff = await app.request("/api/feature-flags", {
    method: "PUT",
    headers,
    body: JSON.stringify({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: false }),
  });
  assert.equal(toggleOff.status, 200);

  const denied = await app.request("/api/tasks", { method: "POST", headers, body });
  assert.equal(denied.status, 400);
  const deniedJson = (await denied.json()) as { error?: string };
  assert.match(deniedJson.error ?? "", /gemini-integration/);

  // 3. Re-enable gemini-integration through the shipped feature-flags route -> succeeds again.
  const toggleOn = await app.request("/api/feature-flags", {
    method: "PUT",
    headers,
    body: JSON.stringify({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: true }),
  });
  assert.equal(toggleOn.status, 200);

  const allowed = await app.request("/api/tasks", { method: "POST", headers, body });
  assert.equal(allowed.status, 200);
  const created = (await allowed.json()) as { agent?: string; id?: string };
  assert.equal(created.agent, "gemini");
  assert.ok(created.id);
});

test("GET /api/setup/checks shows Antigravity rows by default, hides them while Gemini is off, and keeps the old Gemini CLI row retired", async () => {
  const app = mkApp();
  const headers = { ...LOOPBACK, "content-type": "application/json" };

  const defaultRes = await app.request("/api/setup/checks", { headers: LOOPBACK });
  assert.equal(defaultRes.status, 200);
  const defaultBody = (await defaultRes.json()) as { rows: Array<{ rowId: { source: string; id: string }; label: string }> };
  assert.equal(defaultBody.rows.find((r) => r.rowId.source === "dependency" && r.rowId.id === "gemini-cli"), undefined, "the Gemini CLI row is retired");
  assert.deepEqual(
    defaultBody.rows
      .filter((r) => r.rowId.source === "dependency" && (r.rowId.id === "agy-cli" || r.rowId.id === "agy-auth" || r.rowId.id === "agy-mcp-trust"))
      .map((r) => r.label),
    ["Antigravity CLI", "Antigravity CLI sign-in", "Gemini (Antigravity) Mission Control MCP trust"],
  );

  const toggleOff = await app.request("/api/feature-flags", {
    method: "PUT",
    headers,
    body: JSON.stringify({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: false }),
  });
  assert.equal(toggleOff.status, 200);

  const offRes = await app.request("/api/setup/checks", { headers: LOOPBACK });
  assert.equal(offRes.status, 200);
  const offBody = (await offRes.json()) as { rows: Array<{ rowId: { source: string; id: string } }> };
  assert.equal(
    offBody.rows.some((r) => r.rowId.source === "dependency" && r.rowId.id === "gemini-cli"),
    false,
    "gemini-cli row must be withheld while flag is off",
  );
  for (const id of ["agy-cli", "agy-auth", "agy-mcp-trust"]) {
    assert.equal(
      offBody.rows.some((r) => r.rowId.source === "dependency" && r.rowId.id === id),
      false,
      `${id} row must be withheld while flag is off`,
    );
  }
  const offService = await app.request("/api/setup/service", {
    method: "POST",
    headers,
    body: JSON.stringify({ service: "agy-mcp-trust" }),
  });
  assert.equal(offService.status, 404, "agy-mcp-trust service repair must be refused while flag is off");

  const toggleOn = await app.request("/api/feature-flags", {
    method: "PUT",
    headers,
    body: JSON.stringify({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: true }),
  });
  assert.equal(toggleOn.status, 200);

  const onRes = await app.request("/api/setup/checks", { headers: LOOPBACK });
  assert.equal(onRes.status, 200);
  const onBody = (await onRes.json()) as { rows: Array<{ rowId: { source: string; id: string }; label: string }> };
  const row = onBody.rows.find((r) => r.rowId.source === "dependency" && r.rowId.id === "gemini-cli");
  assert.equal(row, undefined, "the Gemini CLI row is retired");
  const agyLabels = onBody.rows
    .filter((r) => r.rowId.source === "dependency" && (r.rowId.id === "agy-cli" || r.rowId.id === "agy-auth" || r.rowId.id === "agy-mcp-trust"))
    .map((r) => r.label);
  assert.deepEqual(agyLabels, ["Antigravity CLI", "Antigravity CLI sign-in", "Gemini (Antigravity) Mission Control MCP trust"]);
});

test("TaskManager.create replays a saved reserved-id Gemini task when flag is off while refusing fresh creates", () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const reservedId = "00000000-0000-4000-8000-000000002040";
  const scheduleMeta = {
    scheduleId: "sched-gemini-replay",
    scheduleOccurrenceId: "occ-gemini-replay-1",
    scheduledFor: 1_700_000_000_000,
  };

  setGeminiFlag(true);
  const saved = tasks.create(
    {
      title: "Scheduled Gemini task",
      intent: "Summarize repository health",
      kind: "ship",
      repoRoot: repoDir,
      agent: "gemini",
      backlog: true,
      workflowId: null,
    },
    { id: reservedId, schedule: scheduleMeta },
  );
  assert.equal(saved.id, reservedId);
  assert.equal(saved.agent, "gemini");

  // Turn the flag off: crash-recovery replay of the saved row must succeed, while colliding
  // provenance still fails closed and fresh creation is refused before writing.
  setGeminiFlag(false);
  const replayed = tasks.create(
    {
      title: "Scheduled Gemini task",
      intent: "Summarize repository health",
      kind: "ship",
      repoRoot: repoDir,
      agent: "gemini",
      backlog: true,
      workflowId: null,
    },
    { id: reservedId, schedule: scheduleMeta },
  );
  assert.equal(replayed.id, saved.id);
  assert.equal(replayed.agent, "gemini");

  assert.throws(
    () =>
      tasks.create(
        {
          title: "Scheduled Gemini task",
          intent: "Summarize repository health",
          kind: "ship",
          repoRoot: repoDir,
          agent: "gemini",
          backlog: true,
          workflowId: null,
        },
        {
          id: reservedId,
          schedule: { ...scheduleMeta, scheduleOccurrenceId: "occ-different" },
        },
      ),
    TaskIdCollisionError,
  );

  const freshId = "00000000-0000-4000-8000-000000002041";
  assert.throws(
    () =>
      tasks.create(
        {
          title: "Fresh Gemini task while off",
          intent: "Should be refused",
          kind: "ship",
          repoRoot: repoDir,
          agent: "gemini",
          backlog: true,
          workflowId: null,
        },
        {
          id: freshId,
          schedule: { ...scheduleMeta, scheduleOccurrenceId: "occ-fresh" },
        },
      ),
    TaskHarnessUnavailableError,
  );
  assert.equal(tasks.list().some((row) => row.id === freshId), false);
});

test("ScheduleManager fails an occurrence loudly when an inheriting schedule carries an effort unsupported by Gemini", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  const schedules = new ScheduleManager({
    tasks,
    resolveRepoRoot: async (raw) => ({ ok: true as const, repoRoot: raw }),
    now: () => now,
  });

  setGeminiFlag(true);
  setHarnessesConfig({
    kindDefaults: {
      ship: { agent: "gemini", model: null, effort: null },
    },
  });
  try {
    const created = await schedules.create({
      name: "Inherited effort schedule",
      expression: "0 * * * *",
      timezone: "UTC",
      overlapPolicy: "skip-active",
      missedPolicy: "coalesce-latest",
      completionPolicy: "manual",
      template: {
        repoRoot: repoDir,
        title: "Hourly health check",
        intent: "Inspect daemon health",
        kind: "ship",
        agent: null,
        model: null,
        effort: "max",
        priority: null,
        labels: [],
        workflowId: null,
      },
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    if (!created.ok) return;

    const run = await schedules.runNow(created.schedule.id);
    assert.equal(run.ok, true, JSON.stringify(run));
    if (!run.ok) return;
    assert.equal(run.occurrence.status, "failed", "expected occurrence to fail loudly on unsupported effort");
    assert.match(run.occurrence.error ?? "", /reasoning effort max is not supported by gemini/i);
    assert.equal(
      tasks.list().some((row) => row.scheduleId === created.schedule.id),
      false,
      "no task row should be filed when inherited effort is unsupported by Gemini",
    );
  } finally {
    setHarnessesConfig({
      kindDefaults: {
        ship: { agent: null, model: null, effort: null },
      },
    });
    setGeminiFlag(false);
  }
});
