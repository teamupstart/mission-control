import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { EDITABLE_INTENT_FLAG_ID, RELAYED_GOAL_FLAG } from "../src/shared/feature-flag-registry.ts";
import { tempDir } from "./temp-root.mjs";

// Schema 131: intent cards and stop-asking grants on a database schema 130 wrote. Both tables
// arrive empty, an existing pending review stays an ordinary question, and reopening is idempotent.

const home = tempDir("mission-intent-proposals-migration-");
process.env.MISSION_HOME = home;

const db = await import("../src/server/db.ts");
const flags = await import("../src/server/feature-flags/index.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const tables = (): string[] =>
  (db.openDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);

test("a schema 130 database gains the intent card tables and keeps its reviews", () => {
  const d = db.openDb();
  assert.equal(flags.featureEnabled(EDITABLE_INTENT_FLAG_ID), true, "on at first launch");
  assert.equal(db.getAppConfig(APP_CONFIG_ENTRIES.featureFlags), undefined);
  // An ordinary pending question written before the upgrade, carrying the card's decision id.
  const decisions = [{ id: "decide-intent-proposal", question: "Which?", options: [{ id: "accept", label: "Accept" }] }];
  db.insertReview({
    id: "review-before-131", sessionId: "sdk:before", kind: "input", title: "A question", body: "body",
    status: "pending", response: null, snoozable: false, createdAt: 1, resolvedAt: null, decisions,
  } as never);
  d.exec(`
    DROP TABLE intent_proposals;
    DROP TABLE intent_standing_approvals;
    PRAGMA user_version = 130;
  `);
  assert.equal(tables().includes("intent_proposals"), false);
  db.closeDb();

  const upgraded = db.openDb();
  assert.equal(flags.featureEnabled(EDITABLE_INTENT_FLAG_ID), true, "on after upgrade without a stored choice");
  assert.equal(db.getAppConfig(APP_CONFIG_ENTRIES.featureFlags), undefined, "upgrade does not seed a choice");
  assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(db.CURRENT_DATABASE_SCHEMA_VERSION >= 131);
  assert.ok(tables().includes("intent_proposals"));
  assert.ok(tables().includes("intent_standing_approvals"));
  assert.equal(db.loadOpenIntentProposal("agent:nobody"), null);
  assert.deepEqual(db.loadIntentStopAsking("task-none"), { taskId: "task-none", enabled: false, grantedAt: null });
  const kept = db.loadPendingReviews().find((review) => review.id === "review-before-131");
  assert.ok(kept, "the pending review survived the upgrade");
  assert.equal(kept.status, "pending");
  assert.deepEqual(kept.decisions?.map((decision) => decision.id), ["decide-intent-proposal"]);
  assert.equal(kept.intentProposal ?? null, null, "it is still an ordinary question");
  assert.equal(db.isStoredIntentCard(kept), false);

  db.closeDb();
  assert.equal((db.openDb().prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
});

test("upgrading with an explicit off preserves it under Enable all and allows a later opt-in", () => {
  const config = { enableAll: true, overrides: { [EDITABLE_INTENT_FLAG_ID]: false, [RELAYED_GOAL_FLAG]: false } };
  db.setAppConfig(APP_CONFIG_ENTRIES.featureFlags, config);
  db.closeDb();
  assert.equal(flags.featureEnabled(EDITABLE_INTENT_FLAG_ID), false);
  assert.deepEqual(flags.getFeatureFlagsConfig(), config);
  assert.ok(flags.applyFeatureFlagIntent({ kind: "flag", id: EDITABLE_INTENT_FLAG_ID, enabled: true }).ok);
  db.closeDb();
  assert.equal(flags.featureEnabled(EDITABLE_INTENT_FLAG_ID), true);
  assert.equal(flags.featureEnabled(RELAYED_GOAL_FLAG), false);
});
