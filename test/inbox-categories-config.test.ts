import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// Settings > Inbox, under the `inbox-title-bar` flag: every category is on unless the operator
// turned it off, and the Reports category starts from the old "Agent reports are listed in the
// inbox" switch, copied once, in the daemon, so every window agrees.

const home = tempDir("mission-inbox-categories-");
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { getUiConfig, setUiConfig, seedInboxCategories } = await import("../src/server/ui-config.ts");
const { UiConfigSchema, UI_CONFIG_DEFAULTS } = await import("../src/shared/protocol.ts");
const { INBOX_CATEGORIES } = await import("../src/shared/inbox/categories.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
});

const allOn = Object.fromEntries(INBOX_CATEGORIES.map((category) => [category, true]));

test("the schema defaults every category on, whether the object or one key is missing", () => {
  assert.deepEqual(UI_CONFIG_DEFAULTS.inbox.categories, allOn);
  assert.equal(UI_CONFIG_DEFAULTS.inboxCategoriesSeeded, false);
  assert.deepEqual(UiConfigSchema.parse({}).inbox.categories, allOn);
  assert.deepEqual(UiConfigSchema.parse({ inbox: {} }).inbox.categories, allOn);
  assert.deepEqual(
    UiConfigSchema.parse({ inbox: { categories: { pipelines: false } } }).inbox.categories,
    { ...allOn, pipelines: false },
  );
  assert.deepEqual(getUiConfig().inbox.categories, allOn);
});

test("one category's write keeps the others", () => {
  setUiConfig({ inbox: { categories: { ...getUiConfig().inbox.categories, stuck: false } } });
  setUiConfig({ inbox: { categories: { ...getUiConfig().inbox.categories, reports: false } } });
  assert.deepEqual(getUiConfig().inbox.categories, { ...allOn, stuck: false, reports: false });
});

test("PUT /api/ui/config protects Workflow runs visibility and refuses the whole patch when disabled", async () => {
  const { Registry } = await import("../src/server/registry.ts");
  const { ReviewManager } = await import("../src/server/reviews.ts");
  const { QueueManager } = await import("../src/server/queue.ts");
  const { TaskManager } = await import("../src/server/tasks.ts");
  const { buildApp } = await import("../src/server/routes.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { WORKFLOW_INBOX_CARDS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const registry = new Registry();
  const app = buildApp({
    registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
  });
  const enable = (enabled: boolean) =>
    assert.ok(applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_INBOX_CARDS_FLAG_ID, enabled }).ok);
  const put = (headers: Record<string, string> = {}) => app.request("/api/ui/config", {
    method: "PUT",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...headers },
    body: JSON.stringify({ inbox: { categories: { workflowRuns: false, stuck: false } } }),
  });
  enable(false);
  const disabled = await put();
  assert.equal(disabled.status, 404);
  assert.equal((await disabled.json()).feature, WORKFLOW_INBOX_CARDS_FLAG_ID);
  assert.deepEqual(getUiConfig().inbox.categories, allOn);

  enable(true);
  try {
    for (const actor of ["agent", "foreman"]) {
      const refused = await put({ "x-mission-operation-actor": actor });
      assert.equal(refused.status, 403, actor);
      assert.equal((await refused.json()).error, "Only the operator can change workflow visibility.");
      assert.deepEqual(getUiConfig().inbox.categories, allOn);
    }
    assert.equal((await put()).status, 200);
    assert.deepEqual(getUiConfig().inbox.categories, { ...allOn, workflowRuns: false, stuck: false });
  } finally {
    enable(false);
  }
});

test("the seed waits for the flag, copies the reports switch once, and never again", () => {
  setUiConfig({ alerts: { ...getUiConfig().alerts, reportsInInbox: false } });
  assert.equal(seedInboxCategories(false), false, "flag off: nothing is written");
  assert.equal(getUiConfig().inboxCategoriesSeeded, false);
  assert.equal(getUiConfig().inbox.categories.reports, true);

  assert.equal(seedInboxCategories(true), true);
  assert.equal(getUiConfig().inbox.categories.reports, false, "copied from the old switch");
  assert.equal(getUiConfig().inboxCategoriesSeeded, true);
  assert.deepEqual(getUiConfig().inbox.categories, { ...allOn, reports: false }, "only Reports is seeded");

  // The operator's later choice stands: a flag turned off and on again does not seed twice.
  setUiConfig({ inbox: { categories: { ...getUiConfig().inbox.categories, reports: true } } });
  assert.equal(seedInboxCategories(true), false);
  assert.equal(getUiConfig().inbox.categories.reports, true);
});

test("an operator who kept reports listed starts with the Reports category on", () => {
  assert.equal(seedInboxCategories(true), true);
  assert.deepEqual(getUiConfig().inbox.categories, allOn);
});
