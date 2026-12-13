import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// Settings > Inbox, under the `inbox-title-bar` preview: every category is on unless the operator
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
