import assert from "node:assert/strict";
import test from "node:test";
import { rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import workerThreads from "node:worker_threads";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-sse-initial-");
process.env.HARNESS_HOME = join(home, "state");

// Keep the snapshot race isolated from the extra voice_state frame.
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false });
const { Registry } = await import("../src/server/registry.ts");
const { streamRegistryEvents } = await import("../src/server/sse.ts");
const { repoIndexIdentity } = await import("../src/server/repos.ts");
type RestoringSession = import("../src/shared/types.ts").RestoringSession;
type ServerEvent = import("../src/shared/types.ts").ServerEvent;

const { closeDb } = await import("../src/server/db.ts");
test.after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const row: RestoringSession = {
  id: "sdk:sse-restore",
  agent: "claude",
  name: "Restore through the snapshot gap",
  cwd: "/repo/worktree",
  repoRoot: "/repo",
  taskId: null,
  taskTitle: null,
  createdAt: 1,
};

function parse(data: string): ServerEvent {
  return JSON.parse(data) as ServerEvent;
}

test("only the owning SSE stream receives a voice form request reference", async () => {
  const registry = new Registry();
  const owner = crypto.randomUUID();
  const request = { type: "voice_form_request", windowId: owner, reference: crypto.randomUUID() } satisfies ServerEvent;
  let snapshots = 0;
  async function collect(windowId: string) {
    const frames: ServerEvent[] = [];
    await streamRegistryEvents(registry, {
      get aborted() { return frames.at(-1)?.type === "ui_skin_changed"; },
      onAbort() {},
      async writeSSE({ data }) {
        const frame = parse(data);
        frames.push(frame);
        if (frame.type === "snapshot" && ++snapshots === 2) {
          // Both streams are subscribed. The next broadcast proves even the
          // non-owner drained its queue past the targeted event.
          registry.emit("event", request);
          registry.emit("event", { type: "ui_skin_changed" });
        }
      },
    }, windowId);
    assert.equal(frames[0]?.type, "snapshot");
    assert.equal(frames.at(-1)?.type, "ui_skin_changed");
    return frames.filter(frame => frame.type === "voice_form_request");
  }
  const [mine, theirs] = await Promise.all([collect(owner), collect(crypto.randomUUID())]);
  assert.deepEqual(mine, [request]);
  assert.deepEqual(theirs, []);
});

test("an upsert during snapshot write is queued after the snapshot", async () => {
  const registry = new Registry();
  const delivered: ServerEvent[] = [];
  let aborted = false;
  let abort: (() => void) | null = null;
  let writes = 0;

  await streamRegistryEvents(registry, {
    get aborted() {
      return aborted;
    },
    onAbort(callback) {
      abort = callback;
    },
    async writeSSE(message) {
      delivered.push(parse(message.data));
      writes += 1;
      if (writes === 1) registry.upsertRestoringSession(row);
      else {
        aborted = true;
        abort?.();
      }
    },
  });

  assert.equal(delivered[0]?.type, "snapshot");
  assert.deepEqual(
    delivered.slice(1),
    [{ type: "restoring_session_upsert", session: row }],
  );
  assert.equal(registry.listenerCount("event"), 0, "abort unsubscribes the Registry listener");
});

test("the initial snapshot supersedes queued fleet frames and preserves later updates on the same clock tick", async t => {
  const registry = new Registry();
  const fleet = registry.snapshot().fleetCost!;
  const publish = (tokensToday: number) => registry.emit("event", { type: "cost_fleet", fleet: { ...fleet, tokensToday } });
  const snapshot = registry.snapshot.bind(registry);
  t.mock.method(registry, "snapshot", () => {
    publish(1);
    registry.upsertRestoringSession(row);
    publish(2);
    queueMicrotask(() => publish(3));
    return { ...snapshot(), fleetCost: { ...fleet, tokensToday: 2 } };
  });
  const frames: ServerEvent[] = [];
  await streamRegistryEvents(registry, {
    get aborted() { return frames.some(frame => frame.type === "cost_fleet" && frame.fleet.tokensToday === 4); },
    onAbort() {},
    async writeSSE(message) {
      const frame = parse(message.data);
      frames.push(frame);
      if (frame.type === "snapshot") publish(4);
    },
  });
  assert.deepEqual(frames.map(frame => frame.type === "cost_fleet" ? frame.fleet.tokensToday
    : frame.type === "snapshot" ? ["snapshot", frame.fleetCost?.tokensToday] : frame.type),
    [["snapshot", 2], "restoring_session_upsert", 3, 4]);
});

test("a remove during snapshot write cannot leave the snapshotted row visible", async () => {
  const registry = new Registry();
  registry.upsertRestoringSession(row);
  const delivered: ServerEvent[] = [];
  let aborted = false;
  let abort: (() => void) | null = null;
  let writes = 0;

  await streamRegistryEvents(registry, {
    get aborted() {
      return aborted;
    },
    onAbort(callback) {
      abort = callback;
    },
    async writeSSE(message) {
      delivered.push(parse(message.data));
      writes += 1;
      if (writes === 1) registry.removeRestoringSession(row.id);
      else {
        aborted = true;
        abort?.();
        abort?.();
      }
    },
  });

  const snapshot = delivered[0];
  assert.equal(snapshot?.type, "snapshot");
  if (snapshot?.type === "snapshot") assert.deepEqual(snapshot.restoringSessions, [row]);
  assert.deepEqual(delivered.at(-1), { type: "restoring_session_remove", id: row.id });
  assert.equal(registry.listenerCount("event"), 0, "repeated abort cleanup remains exact");
});

test("the snapshot names the current repository index, so a reconnecting window can check its list", async () => {
  const registry = new Registry();
  const delivered: ServerEvent[] = [];
  let aborted = false;
  let abort: (() => void) | null = null;
  await streamRegistryEvents(registry, {
    get aborted() {
      return aborted;
    },
    onAbort(callback) {
      abort = callback;
    },
    async writeSSE(message) {
      delivered.push(parse(message.data));
      aborted = true;
      abort?.();
    },
  });
  const snapshot = delivered[0];
  assert.equal(snapshot?.type, "snapshot");
  assert.equal(snapshot.type === "snapshot" ? snapshot.repoIndexIdentity : undefined, repoIndexIdentity());
  assert.match(repoIndexIdentity(), /^[0-9a-f]{16}$/);
});

test("a snapshot sent while the index config cannot be read names the unknown index, and logs why", async (t) => {
  const { openDb } = await import("../src/server/db.ts");
  const { REPO_INDEX_IDENTITY_UNKNOWN } = await import("../src/shared/repo-index.ts");
  // Valid JSON, wrong shape: the config parse throws, as a corrupt or half-migrated row would.
  openDb().prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('repoIndex', ?)").run('{"directories":"nope"}');
  const warned: string[] = [];
  t.mock.method(console, "warn", (message: unknown) => {
    warned.push(String(message));
  });
  try {
    const registry = new Registry();
    const delivered: ServerEvent[] = [];
    let aborted = false;
    let abort: (() => void) | null = null;
    await streamRegistryEvents(registry, {
      get aborted() {
        return aborted;
      },
      onAbort(callback) {
        abort = callback;
      },
      async writeSSE(message) {
        delivered.push(parse(message.data));
        aborted = true;
        abort?.();
      },
    });
    const snapshot = delivered[0];
    assert.equal(snapshot?.type, "snapshot");
    // Never an absent field: a window that missed `repo_index_changed` must still let go.
    assert.equal(snapshot.type === "snapshot" ? snapshot.repoIndexIdentity : undefined, REPO_INDEX_IDENTITY_UNKNOWN);
    assert.ok(warned.some((line) => /\[repos\] could not read the repository index for the event snapshot/.test(line)));
  } finally {
    openDb().exec("DELETE FROM app_config WHERE key = 'repoIndex'");
  }
});

for (const [fault, title] of [
  ["sqlite", "a failed fleet query leaves the dashboard available and discovery fills in spend"],
  ["exit", "an early worker exit leaves the dashboard available and discovery fills in spend"],
] as const) test(title, { timeout: 10_000 }, async t => {
  const { openDb } = await import("../src/server/db.ts");
  const db = openDb();
  db.exec("DELETE FROM usage_ledger");
  const registry = new Registry();
  const ts = Date.now();
  const history = db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<256)
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd) SELECT ?,i,?+i,1,0.25 FROM n`);
  for (const key of ["a", "b", "visible"]) history.run(key, ts);
  assert.equal(registry.snapshot().fleetCost?.tokensToday, 768);
  db.prepare(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,input,cost_usd)
    VALUES ('review','a',?,'automation',1,2),('review','b',?,'automation',1,2)`).run(ts, ts);

  const pending = () => Number(db.prepare("SELECT COUNT(*) AS n FROM fleet_attribution_pending").get()!.n);
  assert.equal(pending(), 2);
  const frames: ServerEvent[] = [];
  const location = t.mock.method(db, "location");
  if (fault === "sqlite") location.mock.mockImplementationOnce(() => ":memory:");
  // Use a real thread that exits normally without posting totals or throwing.
  const earlyExit = fault === "exit" ? t.mock.method(workerThreads, "Worker", class extends workerThreads.Worker {
    constructor() { super("process.exit(23)", { eval: true, execArgv: [] }); }
  }) : null;
  if (earlyExit) syncBuiltinESMExports();
  const logged = t.mock.method(console, "error", () => {});
  registry.upsertRestoringSession(row);
  registry.applyAutomationUsage();
  await streamRegistryEvents(registry, {
    get aborted() { return frames.some(frame => frame.type === "cost_fleet"); },
    onAbort() {},
    async writeSSE(message) {
      const frame = parse(message.data);
      frames.push(frame);
      if (frame.type !== "snapshot") return;
      assert.equal(frame.fleetCost, null);
      assert.ok(frame.settingsStatus);
      assert.ok(frame.restoringSessions.some(session => session.id === row.id));
      assert.match(String(logged.mock.calls[0]?.arguments[1]), fault === "exit" ? /code 23/ : /no such table/);
      earlyExit?.mock.restore();
      if (earlyExit) syncBuiltinESMExports();
      registry.applyDiscovery([]);
    },
  });
  assert.equal(frames.filter(frame => frame.type === "snapshot").length, 1);
  const update = frames.find(frame => frame.type === "cost_fleet")!;
  assert.equal(update.fleet.tokensToday, 256);
  assert.equal(update.fleet.estimatedCostToday, 64);
  assert.equal(update.fleet.estimatedBurnPerHour, 64);
  assert.deepEqual(update.fleet.automation.roles, [{ role: "review", runs: 2, tokens: 2, costUsd: 4 }]);

});

for (const [scenario, title] of [
  ["same-day", "an existing dashboard receives same-day worker and coalesced post-commit fleet updates"],
  ["worker failure", "an existing dashboard receives the queued fleet refresh after an in-flight worker fails"],
  ["midnight with commits", "an existing dashboard receives only current-day fleet totals when commits cross midnight"],
  ["midnight without commits", "an existing dashboard receives current-day fleet totals when a worker crosses midnight without another request"],
] as const) test(title, async t => {
  const crossesMidnight = scenario.startsWith("midnight");
  const commits = scenario !== "midnight without commits";
  const workerFails = scenario === "worker failure";
  const { openDb } = await import("../src/server/db.ts");
  const db = openDb();
  db.exec("DELETE FROM usage_ledger");
  const registry = new Registry();
  const midnight = new Date(2026, 5, 11).getTime();
  let now = crossesMidnight ? midnight - 1 : midnight + 12 * 3_600_000;
  t.mock.method(Date, "now", () => now);
  db.exec("DELETE FROM inspector_prs");
  db.prepare(`INSERT INTO inspector_prs(key,url,owner,repo,number,source,state,adopted_at,updated_at)
    VALUES ('owner/repo#11','url','owner','repo',11,'hook','open',?,?)`).run(now, now);
  const history = db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<256)
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd) SELECT ?,i,?-i,1,0.25 FROM n`);
  // Same-day history sits just inside the first rolling hour. It ages out
  // before the follow-up while the cache is still well within its TTL.
  const historyEnd = crossesMidnight ? now : now - 3_600_000 + 257;
  for (const key of ["first", "second", "visible"]) history.run(key, historyEnd);

  const dispatched = t.mock.method(db, "location"); // Only the worker path asks for the database file.
  // Fail only the first worker against an empty database. Any queued read uses the real ledger.
  if (workerFails) dispatched.mock.mockImplementationOnce(() => ":memory:");
  const logged = t.mock.method(console, "error", () => {});
  const expectedUpdates = scenario === "same-day" ? 2 : 1;
  const updates: Extract<ServerEvent, { type: "cost_fleet" }>[] = [];
  const connection = new AbortController();
  const deadline = setTimeout(() => connection.abort(), 5000);
  let snapshots = 0;
  try {
    await streamRegistryEvents(registry, {
      get aborted() { return connection.signal.aborted; },
      onAbort(callback) { connection.signal.addEventListener("abort", callback, { once: true }); },
      async writeSSE(message) {
        const frame = parse(message.data);
        if (frame.type === "snapshot") {
          snapshots++;
          assert.equal(frame.fleetCost?.tokensToday, 768);
          assert.equal(frame.fleetCost.prsToday, 1);
          db.prepare(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,input,cost_usd) VALUES
            ('review','first',?,'automation',1,2),('review','second',?,'automation',1,2)`).run(now, now);
          registry.applyAutomationUsage();
          assert.equal(dispatched.mock.callCount(), 1);
          // Move the cutoff while the worker is in flight. The rolling hour
          // distinguishes the two same-day reads even if both see both commits.
          now = crossesMidnight ? midnight + 1 : now + 257;
          if (!commits) return;
          const insert = db.prepare(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd)
            VALUES ('visible',?,?,?,?)`);
          insert.run("new-1", now, 7, 1.25);
          registry.applyDurableUsage("visible");
          insert.run("new-2", now, 9, 0.75);
          registry.applyDurableUsage("visible");
          assert.equal(dispatched.mock.callCount(), 1);
          assert.equal(logged.mock.callCount(), 0, "the usage commits were queued before the worker settled");
        } else if (frame.type === "cost_fleet") {
          updates.push(frame);
          if (updates.length === expectedUpdates) connection.abort();
        }
      },
    });
  } finally {
    clearTimeout(deadline);
    connection.abort();
  }
  assert.equal(snapshots, 1);
  if (workerFails) {
    // The detached rejection logger can run after the queued refresh publishes.
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(logged.mock.callCount(), 1);
    const [message, error] = logged.mock.calls[0]!.arguments;
    assert.match(String(message), /fleet-cost.*ledger read failed/);
    assert.match(String(error), /no such table/);
  }
  assert.equal(updates.length, expectedUpdates, "the expected fleet updates must reach the original stream");
  const roles = [{ role: "review", costUsd: 4, tokens: 2, runs: 2 }];
  if (scenario === "same-day") {
    assert.deepEqual(updates[0]!.fleet.automation.roles, roles);
    assert.ok((updates[0]!.fleet.estimatedBurnPerHour ?? 0) >= 64, "the initial worker used the earlier rolling hour");
  }
  const final = updates.at(-1)!.fleet;
  if (crossesMidnight) {
    assert.equal(final.tokensToday, commits ? 16 : 0);
    assert.equal(final.estimatedCostToday, commits ? 2 : 0);
    assert.equal(final.estimatedBurnPerHour, commits ? 66 : 64);
    assert.equal(final.prsToday, 0);
    assert.deepEqual(final.automation, { estimatedCostToday: 0, tokensToday: 0, roles: [] });
  } else {
    assert.equal(final.tokensToday, 272);
    assert.equal(final.estimatedCostToday, 66);
    assert.equal(final.estimatedBurnPerHour, 2);
    assert.deepEqual(final.automation, { estimatedCostToday: 4, tokensToday: 2, roles });
  }
  await new Promise<void>(resolve => setImmediate(resolve));
});

test("the first dashboard frame uses the new reporting day when its initial worker crosses midnight", async t => {
  const { openDb } = await import("../src/server/db.ts");
  const db = openDb();
  db.exec("DELETE FROM usage_ledger; DELETE FROM inspector_prs");
  const midnight = new Date(2026, 5, 11).getTime();
  let now = midnight - 1;
  t.mock.method(Date, "now", () => now);
  const history = db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<64)
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd) SELECT ?,i,?-i,1,0.25 FROM n`);
  for (const key of ["first", "second", "visible"]) history.run(key, now);
  db.prepare(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,input,cost_usd) VALUES
    ('review','first',?,'automation',1,2),('review','second',?,'automation',1,2)`).run(now, now);
  db.prepare(`INSERT INTO inspector_prs(key,url,owner,repo,number,source,state,adopted_at,updated_at)
    VALUES ('owner/repo#1','url','owner','repo',1,'hook','open',?,?)`).run(now, now);
  const registry = new Registry();
  const dispatched = t.mock.method(db, "location");
  // Keep the committed attribution backlog across both reads regardless of how
  // many housekeeping slices fit into worker startup on this machine.
  db.exec(`CREATE TEMP TRIGGER hold_membership BEFORE UPDATE OF included ON fleet_note_buckets
    BEGIN SELECT RAISE(IGNORE); END`);
  const frames: ServerEvent[] = [];
  try {
    const connected = streamRegistryEvents(registry, {
      get aborted() { return frames.length > 0; },
      onAbort() {},
      async writeSSE(frame) { frames.push(parse(frame.data)); },
    });
    assert.equal(dispatched.mock.callCount(), 1);
    now = midnight + 1;
    await connected;
    const first = frames[0];
    assert.ok(first?.type === "snapshot");
    assert.equal(first.fleetCost?.tokensToday, 0);
    assert.equal(first.fleetCost.estimatedCostToday, 0);
    assert.equal(first.fleetCost.prsToday, 0);
    assert.equal(first.fleetCost.estimatedBurnPerHour, 16);
    assert.deepEqual(first.fleetCost.automation, { estimatedCostToday: 0, tokensToday: 0, roles: [] });
    const shipped = first.lineSummary.stages.find(stage => stage.stage === "shipped");
    assert.equal(shipped?.count, 1);
    assert.match(shipped.sentence, /none today/);
    // Let the publication's scheduled Line fold settle against this clock.
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(dispatched.mock.callCount(), 2);
  } finally {
    db.exec("DROP TRIGGER hold_membership");
  }
});
