import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { GEMINI_INTEGRATION_FLAG_ID } from "../src/shared/feature-flag-registry.ts";

const home = tempDir("mission-gemini-flag-gate-");
process.env.MISSION_HOME = home;
const repoDir = join(home, "repo");
mkdirSync(repoDir, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: repoDir });

const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");

after(() => {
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

test("POST /api/tasks refuses Gemini with 400 while gemini-integration is off and allows it once enabled", async () => {
  const app = mkApp();
  const body = JSON.stringify({
    title: "Gemini preview test task",
    intent: "Summarize README.md",
    repoRoot: repoDir,
    agent: "gemini",
    backlog: true,
    workflowId: null,
  });
  const headers = { ...LOOPBACK, "content-type": "application/json" };

  // 1. Flag off -> HTTP 400 with actionable message.
  const denied = await app.request("/api/tasks", { method: "POST", headers, body });
  assert.equal(denied.status, 400);
  const deniedJson = (await denied.json()) as { error?: string };
  assert.match(deniedJson.error ?? "", /gemini-integration/);

  // 2. Enable gemini-integration through the shipped feature-flags route.
  const toggleOn = await app.request("/api/feature-flags", {
    method: "PUT",
    headers,
    body: JSON.stringify({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: true }),
  });
  assert.equal(toggleOn.status, 200);

  // 3. Flag on -> task creation succeeds (200).
  const allowed = await app.request("/api/tasks", { method: "POST", headers, body });
  assert.equal(allowed.status, 200);
  const created = (await allowed.json()) as { agent?: string; id?: string };
  assert.equal(created.agent, "gemini");
  assert.ok(created.id);

  // 4. Toggle flag back off -> subsequent task creation is refused again.
  const toggleOff = await app.request("/api/feature-flags", {
    method: "PUT",
    headers,
    body: JSON.stringify({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: false }),
  });
  assert.equal(toggleOff.status, 200);

  const deniedAgain = await app.request("/api/tasks", { method: "POST", headers, body });
  assert.equal(deniedAgain.status, 400);
});

test("GET /api/setup/checks hides gemini-cli while gemini-integration is off and exposes it once enabled", async () => {
  const app = mkApp();
  const headers = { ...LOOPBACK, "content-type": "application/json" };

  const offRes = await app.request("/api/setup/checks", { headers: LOOPBACK });
  assert.equal(offRes.status, 200);
  const offBody = (await offRes.json()) as { rows: Array<{ rowId: { source: string; id: string } }> };
  assert.equal(
    offBody.rows.some((r) => r.rowId.source === "dependency" && r.rowId.id === "gemini-cli"),
    false,
    "gemini-cli row must be withheld while flag is off",
  );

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
  assert.ok(row, "gemini-cli row must appear when gemini-integration is enabled");
  assert.equal(row.label, "Gemini CLI");
});
