// "Has the operator set Live delivery?" (`workflows.liveDeliverySet`): what the marker is on a fresh
// install and on an upgrade, which paths record it, and how `mctl setup`'s first run uses it.
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { QueueManager } from "../src/server/queue.ts";
import type { TaskManager } from "../src/server/tasks.ts";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-live-marker-");
// Above the imports: `openDb` refuses a state dir this file did not name.
process.env.MISSION_HOME = home;

const { closeDb, setAppConfig, deleteAppConfig, upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
const { getWorkflowPolicy, liveDeliverySet, patchWorkflowPolicy, setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { changeRepositoryTrust } = await import("../src/server/home-dispatch/trust.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const ENTRY = APP_CONFIG_ENTRIES.liveDeliverySet;
const markerOf = (d: DatabaseSync): unknown => {
  const row = d.prepare("SELECT value FROM app_config WHERE key = ?").get(ENTRY.key) as { value: string } | undefined;
  return row ? JSON.parse(row.value) : undefined;
};
/** The install as a first `mctl setup` finds it: nothing set. */
const neverSet = () => setAppConfig(ENTRY, false);

beforeEach(() => {
  neverSet();
  setAppConfig(APP_CONFIG_ENTRIES.workflows, { checksEnabled: true, autoTrustRepos: true, liveEnabled: true, repoAllowlist: [] });
});

test("a fresh database starts unset, and a database that existed before the marker counts as set", () => {
  const fresh = new DatabaseSync(":memory:");
  upgradeDatabaseToCurrentSchema(fresh);
  assert.equal(markerOf(fresh), false);
  fresh.close();

  // An install from the previous release: tables and a policy, no marker, an older schema version.
  const upgraded = new DatabaseSync(":memory:");
  upgradeDatabaseToCurrentSchema(upgraded);
  upgraded.prepare("DELETE FROM app_config WHERE key = ?").run(ENTRY.key);
  upgraded.exec("PRAGMA user_version = 165;");
  upgraded.prepare("UPDATE app_config SET value = ? WHERE key = ?")
    .run(JSON.stringify({ liveEnabled: false, checksEnabled: true }), APP_CONFIG_ENTRIES.workflows.key);
  upgradeDatabaseToCurrentSchema(upgraded);
  assert.equal(markerOf(upgraded), true, "upgrading changes nothing for anyone");
  upgraded.close();

  // Reading is as cautious as the migration: no marker is never "unset".
  deleteAppConfig(ENTRY);
  assert.equal(liveDeliverySet(), true);
});

test("an existing marker is kept by a later upgrade", () => {
  const d = new DatabaseSync(":memory:");
  upgradeDatabaseToCurrentSchema(d);
  d.exec("PRAGMA user_version = 165;");
  upgradeDatabaseToCurrentSchema(d);
  assert.equal(markerOf(d), false, "INSERT OR IGNORE: a database upgraded twice does not flip");
  d.close();
});

test("every path that changes Live delivery records it", async () => {
  assert.equal(liveDeliverySet(), false);

  // 1. The Workflows owner's merge (dashboard PATCH, `mission_settings`, auto-trust's neighbours).
  patchWorkflowPolicy({ repoAllowlist: ["/r/unrelated"] });
  assert.equal(liveDeliverySet(), false, "a patch that leaves Live delivery alone does not record it");
  patchWorkflowPolicy({ liveEnabled: false });
  assert.equal(liveDeliverySet(), true, "patchWorkflowPolicy");

  // 2. The full replace behind `PUT /api/workflows/config`.
  neverSet();
  setWorkflowPolicy({ ...getWorkflowPolicy(), liveEnabled: getWorkflowPolicy().liveEnabled });
  assert.equal(liveDeliverySet(), false, "a replace that keeps the value is not a choice");
  setWorkflowPolicy({ ...getWorkflowPolicy(), liveEnabled: !getWorkflowPolicy().liveEnabled });
  assert.equal(liveDeliverySet(), true, "setWorkflowPolicy");

  // 3. `mctl trust grant` and the launcher's enable-live, even when it is already on.
  patchWorkflowPolicy({ liveEnabled: true });
  neverSet();
  changeRepositoryTrust({ op: "grant", repo: "/r/a", enableLive: false });
  assert.equal(liveDeliverySet(), false, "a repo-only grant is not a choice about Live delivery");
  changeRepositoryTrust({ op: "grant", repo: "/r/a", enableLive: true });
  assert.equal(liveDeliverySet(), true, "grant with enableLive, already on");
  neverSet();
  changeRepositoryTrust({ op: "enable-live" });
  assert.equal(liveDeliverySet(), true, "enable-live, already on");
  neverSet();
  patchWorkflowPolicy({ liveEnabled: false });
  neverSet();
  assert.equal(changeRepositoryTrust({ op: "enable-live" }).liveChanged, true);
  assert.equal(liveDeliverySet(), true, "enable-live turning it on");

  // 4. The dashboard's PATCH route.
  neverSet();
  const app = buildApp({
    registry: new Registry(),
    reviews: {} as unknown as ReviewManager,
    tasks: {} as unknown as TaskManager,
    queues: {} as unknown as QueueManager,
  });
  const res = await app.request("/api/workflows/config", {
    method: "PATCH",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ liveEnabled: false }),
  });
  assert.equal(res.status, 200);
  assert.equal(getWorkflowPolicy().liveEnabled, false);
  assert.equal(liveDeliverySet(), true, "PATCH /api/workflows/config");
});

test("the first setup turns Live delivery on and records it, and a rerun leaves the choice alone", () => {
  patchWorkflowPolicy({ liveEnabled: false }); // off by default on this machine, never "set" by anyone
  neverSet();
  const first = changeRepositoryTrust({ op: "grant", repo: "/r/a", enableLive: false, firstSetup: true });
  assert.equal(first.liveFirstSet, true);
  assert.equal(first.liveChanged, true);
  assert.equal(first.policy.liveEnabled, true);
  assert.equal(liveDeliverySet(), true);

  // The operator turns it off on purpose; setup run again to repair a plugin must not undo that.
  patchWorkflowPolicy({ liveEnabled: false });
  const again = changeRepositoryTrust({ op: "grant", repo: "/r/b", enableLive: false, firstSetup: true });
  assert.equal(again.liveFirstSet, false);
  assert.equal(again.liveChanged, false);
  assert.equal(again.policy.liveEnabled, false);
  assert.equal(again.policy.repoAllowlist.includes("/r/b"), true, "the repository is still trusted");
});

test("a first setup on an install that starts on and already trusted still records the choice, once", () => {
  // The fresh-install shape: Live delivery on by default, the repository covered by auto-trust.
  patchWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/r/d"] });
  neverSet();
  const first = changeRepositoryTrust({ op: "grant", repo: "/r/d", enableLive: false, firstSetup: true });
  assert.equal(first.liveFirstSet, true);
  assert.equal(first.liveChanged, false, "nothing moved");
  assert.equal(first.repoChanged, false, "nothing moved");
  assert.equal(liveDeliverySet(), true, "the choice is recorded though no value changed");
  const second = changeRepositoryTrust({ op: "grant", repo: "/r/d", enableLive: false, firstSetup: true });
  assert.equal(second.liveFirstSet, false, "the second request sees it as already set");
});

test("an upgraded install with no marker is never changed by setup, even with Live delivery off", () => {
  patchWorkflowPolicy({ liveEnabled: false });
  deleteAppConfig(ENTRY);
  const result = changeRepositoryTrust({ op: "grant", repo: "/r/c", enableLive: false, firstSetup: true });
  assert.equal(result.liveFirstSet, false);
  assert.equal(result.policy.liveEnabled, false);
  assert.equal(liveDeliverySet(), true, "an absent marker is read as set");
});
