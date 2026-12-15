import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

// Schema 124: `worktree_slots.prepared_layer`. Seed a schema 123 database whose slot table
// predates the column, holding one warm slot with a claim fingerprint, before importing db.ts
// and letting the production open path migrate it.
const home = process.env.HARNESS_HOME;
assert.ok(home, "test/setup-state.mjs must provide an isolated HARNESS_HOME");
mkdirSync(home, { recursive: true });
const legacy = new DatabaseSync(join(home, "harness.db"));
legacy.exec(`
  CREATE TABLE worktree_slots (
    id                        TEXT    NOT NULL PRIMARY KEY,
    pool_id                   TEXT    NOT NULL,
    ordinal                   INTEGER NOT NULL,
    path                      TEXT    NOT NULL,
    state                     TEXT    NOT NULL,
    version                   INTEGER NOT NULL,
    requested_head_sha        TEXT,
    current_head_sha          TEXT,
    active_lease_id           TEXT,
    active_owner_kind         TEXT,
    active_owner_key          TEXT,
    leased_at                 INTEGER,
    last_released_lease_id    TEXT,
    last_released_owner_kind  TEXT,
    last_released_owner_key   TEXT,
    last_used_at              INTEGER,
    quarantine_reason         TEXT,
    last_error                TEXT,
    created_at                INTEGER NOT NULL,
    updated_at                INTEGER NOT NULL,
    deps_state                TEXT,
    deps_fingerprint          TEXT,
    deps_fingerprint_sha      TEXT,
    deps_installed_roots      TEXT
  );
  INSERT INTO worktree_slots (id, pool_id, ordinal, path, state, version, created_at, updated_at,
      deps_state, deps_fingerprint, deps_fingerprint_sha, deps_installed_roots)
    VALUES ('slot-old', 'pool-old', 1, '/pool/1/repo', 'available', 7, 1, 1, 'current', 'fp-old', 'sha-old', 'roots-old');
  PRAGMA user_version = 123;
`);
legacy.close();

const { openDb, CURRENT_DATABASE_SCHEMA_VERSION } = await import("../src/server/db.ts");
const { WorktreeStore, pendingReturnCleanup } = await import("../src/server/worktrees/store.ts");
const db = openDb();
const store = new WorktreeStore(db);

function raw(id: string) {
  return { ...db.prepare(`SELECT prepared_layer, deps_fingerprint, deps_fingerprint_sha, deps_installed_roots, version
    FROM worktree_slots WHERE id = ?`).get(id) };
}

let ordinal = 1;
function seed(id: string, preparedLayer: string | null): void {
  db.prepare(`INSERT INTO worktree_slots (id, pool_id, ordinal, path, state, version, created_at, updated_at, prepared_layer)
    VALUES (?, 'pool-old', ?, ?, 'available', 3, 1, 1, ?)`).run(id, ++ordinal, `/pool/${id}/repo`, preparedLayer);
}

test("the upgrade to schema 124 adds prepared_layer, and an existing slot's layer reads as unknown", () => {
  assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 124);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  const columns = (db.prepare("PRAGMA table_info(worktree_slots)").all() as Array<{ name: string; type: string }>);
  assert.deepEqual(columns.find((column) => column.name === "prepared_layer")?.type, "TEXT");
  const slot = store.slot("slot-old");
  assert.ok(slot);
  assert.equal(slot.preparedLayer, null, "unknown: the slot's first lease with the flag on deletes every ignored entry");
  assert.equal(slot.version, 7, "the upgrade rewrote nothing it did not add");
  assert.equal(slot.depsFingerprint, "fp-old");
});

test("an upgraded slot has no env copy record, and only its current reservation can write one", () => {
  seed("env-copy-record", null);
  assert.equal(store.slot("env-copy-record")?.leaseEnvCopies, null);
  const reserved = store.reserveAvailable({
    slotId: "env-copy-record", version: 3, leaseId: "lease-env", ownerKind: "manual", ownerKey: "operator",
    requestedHeadSha: "head", now: 2,
  });
  assert.ok(reserved);
  assert.equal(store.recordLeaseEnvCopies(reserved.id, reserved.version - 1, "lease-env", [".env.local"]), false);
  assert.equal(store.recordLeaseEnvCopies(reserved.id, reserved.version, "old-lease", [".env.local"]), false);
  assert.equal(store.recordLeaseEnvCopies(reserved.id, reserved.version, "lease-env", []), true);
  assert.deepEqual(store.slot(reserved.id)?.leaseEnvCopies, []);
  assert.equal(store.recordLeaseEnvCopies(reserved.id, reserved.version, "lease-env", ["deps/.env.local"]), true);
  const leased = store.finalizeLease(reserved.id, reserved.version, "head", 3);
  assert.ok(leased);
  assert.deepEqual(leased.leaseEnvCopies, ["deps/.env.local"]);
  assert.equal(store.recordLeaseEnvCopies(reserved.id, leased.version, "lease-env", []), false);
});

test("lease cleanup advances only from clean and retains earlier omissions on retry", () => {
  const id = "lease-cleanup";
  seed(id, null);
  db.prepare("UPDATE worktree_slots SET state = 'returning', lease_env_copies = ? WHERE id = ?")
    .run('[".env.local"]', id);
  const inventory = { envCopies: [".env.local"], omittedPaths: ["saved/tool"] };
  const progress = () => pendingReturnCleanup(store.slot(id)!);
  assert.equal(store.recordLeaseOutputPending(id, 3, inventory), false);
  assert.equal(store.recordLeaseCleanPending(id, 3, inventory), true);
  assert.deepEqual(progress(), { ...inventory, phase: "clean" });
  assert.equal(store.recordLeaseCleanPending(id, 3, inventory), false);
  assert.equal(store.recordLeaseOutputPending(id, 2, inventory), false);
  assert.equal(store.recordLeaseOutputPending(id, 3, { ...inventory, envCopies: [] }), false);
  assert.equal(store.recordLeaseOutputPending(id, 3, { ...inventory, omittedPaths: [] }), false);
  assert.deepEqual(progress(), { ...inventory, phase: "clean" });

  const resumed = { ...inventory, omittedPaths: ["saved/tool", "saved/other"] };
  assert.equal(store.recordLeaseOutputPending(id, 3, resumed), true);
  assert.equal(store.recordLeaseOutputPending(id, 3, resumed), false);
  assert.deepEqual(progress(), { ...resumed, phase: "output" });
});

test("a selective sweep inventory cannot advance to lease output cleanup", () => {
  const id = "sweep-cleanup";
  seed(id, null);
  db.prepare("UPDATE worktree_slots SET state = 'returning' WHERE id = ?").run(id);
  const ignored = ["dist/output"];
  assert.equal(store.recordReturnCleanup(id, 3, ignored), true);
  const inventory = { envCopies: null, omittedPaths: [] };
  assert.equal(store.recordLeaseCleanPending(id, 3, inventory), false);
  assert.equal(store.recordLeaseOutputPending(id, 3, inventory), false);
  assert.deepEqual(pendingReturnCleanup(store.slot(id)!), ignored);
});

test("a malformed record reads as unknown, and an empty layer stays distinct from unknown", () => {
  const records: Array<[string, string | null, string[] | null]> = [
    ["layer-null", null, null],
    ["layer-empty", "[]", []],
    ["layer-valid", '[".tools","deps"]', [".tools", "deps"]],
    ["layer-bad-json", "[\".tools\"", null],
    ["layer-not-array", '".tools"', null],
    ["layer-object", '{"0":".tools"}', null],
    ["layer-number", '[".tools",3]', null],
    ["layer-empty-path", '[".tools",""]', null],
    ["layer-nested", '[[".tools"]]', null],
  ];
  for (const [id, value] of records) seed(id, value);
  for (const [id, , expected] of records) assert.deepEqual(store.slot(id)?.preparedLayer, expected, id);
});

test("raising an env ownership hold keeps the original quarantine time", () => {
  seed("quarantine-time", null);
  const quarantined = store.quarantine("quarantine-time", "observation", "Git did not answer", null, 10, 3);
  assert.ok(quarantined);
  const held = store.quarantine(quarantined.id, "env-ownership", "env ownership is unknown", null, 20, quarantined.version);
  assert.ok(held);
  assert.equal(held.quarantineCategory, "env-ownership");
  assert.equal(held.quarantinedAt, 10);
  assert.equal(held.updatedAt, 20);
});

test("a layer write at a stale version changes no column; a current one records or clears", () => {
  seed("layer-writes", null);
  db.prepare(`UPDATE worktree_slots SET deps_fingerprint = 'fp', deps_fingerprint_sha = 'sha', deps_installed_roots = 'roots'
    WHERE id = 'layer-writes'`).run();
  const before = raw("layer-writes");

  assert.equal(store.recordPreparedLayer("layer-writes", 2, ["deps"]), false);
  assert.deepEqual(raw("layer-writes"), before, "a stale record leaves every column unchanged");
  assert.equal(store.clearPreparedLayer("layer-writes", 4), false);
  assert.deepEqual(raw("layer-writes"), before, "a stale clear leaves the layer and every fingerprint unchanged");
  assert.equal(store.recordPreparedLayer("missing-slot", 3, ["deps"]), false);

  assert.equal(store.recordPreparedLayer("layer-writes", 3, []), true);
  assert.deepEqual(store.slot("layer-writes")?.preparedLayer, [], "an empty layer is recorded, not unknown");
  assert.equal(store.recordPreparedLayer("layer-writes", 3, ["deps", ".tools"]), true);
  assert.deepEqual(raw("layer-writes"), { ...before, prepared_layer: '["deps",".tools"]' }, "a record touches only the layer");

  assert.equal(store.clearPreparedLayer("layer-writes", 3), true);
  assert.deepEqual(raw("layer-writes"), {
    ...before, prepared_layer: null, deps_fingerprint: null, deps_fingerprint_sha: null, deps_installed_roots: null,
  }, "a clear forgets the layer and the fingerprint that could skip reinstalling it, and nothing else");
});
