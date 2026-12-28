import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { buildApp } from "../src/server/routes.ts";
import type { Registry } from "../src/server/registry.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { TaskManager } from "../src/server/tasks.ts";
import type { QueueManager } from "../src/server/queue.ts";

// The /api/health handler reads none of the managers, so minimal stubs keep this
// test hermetic (no db, no discovery pollers).
const registry = {} as unknown as Registry;
const reviews = {} as unknown as ReviewManager;
const tasks = {} as unknown as TaskManager;
const queues = {} as unknown as QueueManager;
const app = buildApp({ registry, reviews, tasks, queues });

// The endpoint should surface exactly the version declared in package.json.
const pkgVersion = (
  JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
    version: string;
  }
).version;

test("/api/health reports ok, service, the package.json version, and pid", async () => {
  const res = await app.request("/api/health", { headers: { host: "127.0.0.1:7317" } });
  assert.equal(res.status, 200);

  const body = (await res.json()) as {
    ok: boolean;
    service: string;
    version: string;
    pid: number;
  };
  assert.equal(body.ok, true);
  assert.equal(body.service, "mission-control");
  assert.equal(typeof body.version, "string");
  assert.equal(body.version, pkgVersion);
  assert.equal(body.pid, process.pid);
});

test("/api/health says a daemon the desktop app did not start cannot confirm a workflow decision", async () => {
  // This process has no `process.parentPort`, as the background service's daemon has none.
  assert.equal(process.parentPort, undefined);
  const res = await app.request("/api/health", { headers: { host: "127.0.0.1:7317" } });
  assert.equal(((await res.json()) as { workflowDecisionChannel: boolean }).workflowDecisionChannel, false);
});

test("/api/health says a daemon with a desktop authorizer can confirm a workflow decision", async () => {
  const linked = buildApp({ registry, reviews, tasks, queues, authorizeWorkflowDecision: async () => true });
  const res = await linked.request("/api/health", { headers: { host: "127.0.0.1:7317" } });
  assert.equal(((await res.json()) as { workflowDecisionChannel: boolean }).workflowDecisionChannel, true);
});

test("the loopback guard rejects a non-loopback Host (DNS-rebinding defense)", async () => {
  const res = await app.request("/api/health", { headers: { host: "evil.example.com" } });
  assert.equal(res.status, 403);
});
