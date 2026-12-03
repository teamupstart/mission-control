import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CHECK_WORKTREES_DIR } from "../src/server/config.ts";
import { openDb } from "../src/server/db.ts";
import { Registry } from "../src/server/registry.ts";
import { ReviewManager } from "../src/server/reviews.ts";
import { TaskManager } from "../src/server/tasks.ts";
import { QueueManager } from "../src/server/queue.ts";
import { buildApp } from "../src/server/routes.ts";
import { WorktreeManager } from "../src/server/worktrees/manager.ts";
import { WorktreeOperationsService } from "../src/server/worktrees/operations.ts";
import { CheckLeaseManager, CheckLeaseStore } from "../src/server/workflows/check-lease.ts";
import { LegacyTreehouseService } from "../src/server/worktrees/legacy-treehouse.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import type { TerminalLaunchSpec } from "../src/server/terminal/targets.ts";
import type { TerminalBackendId } from "../src/shared/terminal.ts";
import { WorktreeActionRequestSchema } from "../src/shared/protocol.ts";
import { WORKTREE_INVENTORY_LIMITS } from "../src/shared/worktrees.ts";
import { gitIn, mkLinkedWorktree, mkOriginAndClone } from "./helpers/git-fixture.ts";

const db = openDb();
const registry = new Registry();
const tasks = new TaskManager(registry);
const manager = new WorktreeManager(db, {
  occupancy: (paths: readonly string[]): Promise<Map<string, WorktreeOccupancy>> =>
    Promise.resolve(new Map(paths.map((path) => [path, { status: "known", occupants: [] }]))),
  resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null }),
});
const checks = new CheckLeaseManager(db, { manager, legacy: new LegacyTreehouseService(db) });
const operations = new WorktreeOperationsService(manager, {
  legacy: new LegacyTreehouseService(db),
  tasks: { get: () => null, reclaim: (id) => tasks.reclaim(id) },
  checks,
  checkRecovery: async () => "unknown",
  notifyChanged: () => registry.emitWorktreesChanged(),
  diskBytes: async () => 0,
});
const launched: TerminalLaunchSpec[] = [];
const launch = async (_backend: TerminalBackendId, spec: TerminalLaunchSpec) => {
  launched.push(spec);
  return { ok: true, label: "Test terminal", homeName: null, status: 200 };
};
const app = buildApp({
  registry,
  reviews: new ReviewManager(registry),
  tasks,
  queues: new QueueManager(registry),
  launchSessionTerminal: launch,
  worktrees: manager,
  worktreeOperations: operations,
});
const HEADERS = { host: "127.0.0.1:7317", "content-type": "application/json" };

after(() => db.exec("DELETE FROM worktree_slots; DELETE FROM worktree_pools; DELETE FROM app_config WHERE key = 'worktrees';"));

test("inventory/config routes are bounded, validated, future-only, and content-free invalidated", async () => {
  const { clone } = mkOriginAndClone("mission-worktree-route-");
  const acquired = await manager.acquire({
    repositoryPath: clone,
    baseSha: gitIn(clone, "rev-parse", "HEAD"),
    owner: { kind: "manual", key: "manual-route" },
  });
  assert.equal(acquired.outcome, "acquired");
  if (acquired.outcome !== "acquired") return;

  const inventory = await app.request("/api/worktrees", { headers: HEADERS });
  assert.equal(inventory.status, 200);
  const body = await inventory.json() as { repositories: Array<{ slots: Array<{ id: string }> }>; revision: string };
  assert.equal(body.repositories[0]?.slots[0]?.id, acquired.lease.slotId);
  assert.match(body.revision, /^[a-f0-9]{64}$/);

  const events: unknown[] = [];
  registry.subscribe((event) => events.push(event));
  const update = await app.request("/api/worktrees/config", {
    method: "PUT",
    headers: HEADERS,
    body: JSON.stringify({ maxSlots: 1, repositories: { [manager.store.pool(acquired.lease.poolId)!.gitCommonDirectory]: { setupArgv: ["npm", "install"] } } }),
  });
  assert.equal(update.status, 200);
  assert.equal(manager.store.slot(acquired.lease.slotId)?.state, "leased", "capacity reduction has no cleanup side effect");
  assert.deepEqual(events.at(-1), { type: "worktrees_changed" });

  const invalid = await app.request("/api/worktrees/config", {
    method: "PUT",
    headers: HEADERS,
    body: JSON.stringify({ maxSlots: 0 }),
  });
  assert.equal(invalid.status, 400);
});

test("GET /api/worktrees reports disposable check-lease provenance and retention diagnostics", async (t) => {
  const { root, clone } = mkOriginAndClone("mission-worktree-check-route-");
  const attemptId = "census-check-attempt";
  const path = join(CHECK_WORKTREES_DIR, attemptId);
  const store = new CheckLeaseStore(db);
  t.after(() => {
    store.delete(attemptId);
    rmSync(path, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(CHECK_WORKTREES_DIR, { recursive: true });
  const leasePath = mkLinkedWorktree(clone, "census-check", path);
  store.insertHeld({
    attemptId, submissionId: "census-submission", nodeId: "check", repoRoot: clone,
    leasePath, holderToken: "census-check-holder", provider: "git", now: 100,
  });
  store.setState(attemptId, "returning", 200);

  const response = await app.request("/api/worktrees", { headers: HEADERS });
  assert.equal(response.status, 200);
  const { disposable, retention } = await response.json();
  assert.equal(disposable.checkRoot, "complete");
  assert.deepEqual(disposable.entries.find((entry: { root: string; name: string }) =>
    entry.root === "check" && entry.name === attemptId), {
    root: "check", name: attemptId, taskId: null, checkState: "returning", gitMetadata: "readable", orphanEvidence: null,
  });
  // The diagnostics name checkouts by root, name, task and position - never by location.
  const diagnostics = JSON.stringify({ disposable, retention });
  assert.ok(!diagnostics.includes(CHECK_WORKTREES_DIR), "no check checkout path in the response");
  assert.ok(!diagnostics.includes(path));
  assert.ok(!diagnostics.includes(root), "no repository path in the response");
  assert.ok(["configured", "report-only", "enforce"].includes(retention.mode));
  assert.ok(["off", "report-only", "enforce"].includes(retention.orphanReclaim));
  assert.ok(["off", "report-only", "enforce"].includes(retention.nativeLeaseReturn));
  assert.ok(Array.isArray(retention.entries));
  assert.ok(Number.isInteger(retention.total));
  assert.equal(store.get(attemptId)?.cleanupState, "returning");
});

test("preview/execute status vocabulary and injected terminal launcher stay exact", async () => {
  const inventory = await app.request("/api/worktrees", { headers: HEADERS });
  const body = await inventory.json() as { repositories: Array<{ slots: Array<{ id: string }> }> };
  const slotId = body.repositories[0]!.slots[0]!.id;

  const unknown = await app.request("/api/worktrees/actions/preview", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ action: "destroy", target: { kind: "slot", slotId: "missing" } }),
  });
  assert.equal(unknown.status, 404);

  const opened = await app.request(`/api/worktrees/${slotId}/open`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ backend: "wezterm" }),
  });
  assert.equal(opened.status, 200);
  assert.equal(launched.at(-1)?.cwd, await operations.slotPath(slotId));
  assert.deepEqual(launched.at(-1)?.argv.slice(-1), ["-l"]);

  const expired = await app.request("/api/worktrees/actions/execute", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ token: "00000000-0000-4000-8000-000000000000", acknowledgements: [] }),
  });
  assert.equal(expired.status, 409);

  // A valid Execute answers 202 as soon as the token is claimed; the work finishes behind it.
  const preview = await app.request("/api/worktrees/actions/preview", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ action: "return", slotId }),
  });
  assert.equal(preview.status, 200);
  const { token } = await preview.json() as { token: string };
  const accepted = await app.request("/api/worktrees/actions/execute", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ token, acknowledgements: [] }),
  });
  assert.equal(accepted.status, 202);
  const submitted = await accepted.json() as { operation: { id: string; state: string; request: { action: string } } };
  assert.equal(submitted.operation.state, "queued");
  assert.equal(submitted.operation.request.action, "return");
  await operations.idle();

  const dismissed = await app.request(`/api/worktrees/operations/${submitted.operation.id}/dismiss`, {
    method: "POST",
    headers: HEADERS,
    body: "{}",
  });
  assert.equal(dismissed.status, 404, "a finished operation leaves nothing to dismiss");
});

test("a bulk destroy selection accepts up to the bulk limit and rejects one more", async () => {
  assert.equal(WORKTREE_INVENTORY_LIMITS.bulkSlots, 128);
  const ids = (count: number) => Array.from({ length: count }, (_, index) => `slot-${index}`);
  const body = (count: number) => ({ action: "destroy", target: { kind: "slots", slotIds: ids(count) } });

  assert.equal(WorktreeActionRequestSchema.safeParse(body(1)).success, true);
  assert.equal(WorktreeActionRequestSchema.safeParse(body(128)).success, true);
  assert.equal(WorktreeActionRequestSchema.safeParse(body(129)).success, false);
  assert.equal(WorktreeActionRequestSchema.safeParse(body(0)).success, false);

  const preview = (count: number) => app.request("/api/worktrees/actions/preview", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body(count)),
  });
  // 128 unknown ids pass validation and reach the service, which answers with a blocked
  // preview naming the lost selection rather than a 404.
  const accepted = await preview(128);
  assert.equal(accepted.status, 200);
  const blocked = await accepted.json() as { allowed: boolean; blockers: string[] };
  assert.equal(blocked.allowed, false);
  assert.match(blocked.blockers.join("\n"), /128 selected slots no longer exist/);
  // 129 is refused at the boundary, before any observation runs.
  assert.equal((await preview(129)).status, 400);
  assert.equal((await preview(0)).status, 400);
});

test("worktree routes fail with 503 when the singleton operation service is absent", async () => {
  const bare = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks,
    queues: new QueueManager(registry),
  });
  assert.equal((await bare.request("/api/worktrees", { headers: HEADERS })).status, 503);
});

test("legacy observation changes invalidate once and unexpected outages stay explicit", async () => {
  let version = "v2.1.1";
  let unavailable = false;
  const legacy = {
    capabilities: async () => ({ kind: "conditional-json" as const, version }),
    inventory: async () => {
      if (unavailable) throw new Error("provider read failed");
      return [];
    },
  } as unknown as LegacyTreehouseService;
  const events: unknown[] = [];
  const observer = new WorktreeOperationsService(manager, {
    legacy,
    tasks: { get: () => null, reclaim: (id) => tasks.reclaim(id) },
    checks,
    checkRecovery: async () => "unknown",
    notifyChanged: () => events.push({ type: "worktrees_changed" }),
    diskBytes: async () => 0,
  });
  await observer.inventory();
  await observer.inventory();
  assert.deepEqual(events, [], "restating the same legacy view emits nothing");
  version = "v2.2.0";
  await observer.inventory();
  assert.deepEqual(events, [{ type: "worktrees_changed" }]);
  unavailable = true;
  await assert.rejects(
    observer.inventory(),
    (error: unknown) => error instanceof Error && /legacy worktree inventory unavailable/.test(error.message),
  );
});

test("Stop reaches a running claim through the claim registry, by slot and claim id only", async () => {
  const control = manager.claims.register("slot-claiming", { kind: "task", key: "task-stop-route:0" }, 0)!;
  const claimId = manager.claims.get("slot-claiming")!.id;
  const stop = (slotId: string, body: unknown) => app.request(`/api/worktrees/${slotId}/claim/stop`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body),
  });
  try {
    assert.equal((await stop("slot-claiming", {})).status, 400, "the claim id is required");
    assert.equal((await stop("slot-claiming", { claimId, extra: true })).status, 400, "the body is strict");
    const stale = await stop("slot-claiming", { claimId: "another-claim" });
    assert.equal(stale.status, 404);
    assert.deepEqual(await stale.json(), { error: "that dependency claim is no longer running" });
    assert.equal((await stop("another-slot", { claimId })).status, 404);
    assert.equal(control.signal.aborted, false, "no refused Stop touched the claim");

    const stopped = await stop("slot-claiming", { claimId });
    assert.equal(stopped.status, 200);
    assert.deepEqual(await stopped.json(), { ok: true });
    assert.equal(control.signal.aborted, true);
  } finally {
    manager.claims.unregister("slot-claiming", control);
  }
  assert.equal((await stop("slot-claiming", { claimId })).status, 404, "a finished claim cannot be stopped");
});
