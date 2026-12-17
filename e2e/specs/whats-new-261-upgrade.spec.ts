import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * Verifies the curated 2.6.0 What's new subset when running version 2.6.1 across fresh installs,
 * skipped-version upgrades (<2.6.0 -> 2.6.1), and installations already upgraded to 2.6.0.
 */
test.use({ shippedFlagDefaults: true });

const bundle = resolve("dist/server", `e2e-whats-new-261-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.6.1"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle } });

const KEPT_IDS = [
  "copilot-default-on",
  "achievements-default-on",
  "inbox-title-bar-default-on",
  "voice-on-by-default",
];

const KEPT_TITLES = [
  "Ask Copilot how to do anything",
  "Track your achievements",
  "One Inbox in the title bar",
  "Talk to your agents by name",
];

const RETIRED_IDS = [
  "voice-conversation-lets-talk",
  "workflow-judge-repair-limits-preview",
  "setup-tours-default-on",
  "voice-inbox-forms-preview",
  "trusted-folders-new-arrivals-preview",
  "setup-skill-every-package",
];

test("fresh 2.6.1 install seeds only kept card ids and shows no What's new cards even with all previews enabled", async ({ daemon, dashboard }) => {
  const uiView = await (await fetch(`${daemon.baseURL}/api/ui/config`)).json() as {
    config: { whatsNewSeen?: string[] };
  };
  expect(uiView.config.whatsNewSeen).toEqual(KEPT_IDS);

  expect((await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "master", enabled: true }),
  })).ok).toBe(true);
  expect((await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "voice-form-fill", enabled: true }),
  })).ok).toBe(true);

  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  await expect(dashboard.getByRole("dialog", { name: "What's new" })).toHaveCount(0);
});

test("skipped-version upgrade to 2.6.1 shows only the four kept cards and never retired 2.6.0 cards", async ({ daemon, dashboard }) => {
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.exec(`UPDATE app_config
    SET value = json_remove(value, '$.whatsNewSeen') WHERE key = 'ui'`));
  await daemon.restart();

  await dashboard.setViewportSize({ width: 1440, height: 900 });
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();

  const deck = dashboard.getByRole("dialog", { name: "What's new" });
  await expect(deck).toBeVisible();
  await expect(deck.getByText("1 of 4")).toBeVisible();
  await expect(deck.getByRole("button", { name: "Dismiss all (4)" })).toBeVisible();
  await expect(deck.getByRole("article", { name: KEPT_TITLES[0] })).toBeVisible();

  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("whats-new-261-upgrade");
    mkdirSync(dir, { recursive: true });
    await dashboard.mouse.move(0, 0);
    await dashboard.screenshot({ path: `${dir}skipped-upgrade-stack.png`, animations: "disabled" });
  }

  // Enabling all preview flags and opt-in voice form fill never resurrects retired cards.
  expect((await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "master", enabled: true }),
  })).ok).toBe(true);
  expect((await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "voice-form-fill", enabled: true }),
  })).ok).toBe(true);

  await dashboard.reload();
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  await expect(deck.getByText("1 of 4")).toBeVisible();
  await expect(deck.getByRole("button", { name: "Dismiss all (4)" })).toBeVisible();

  // Dismissing through the deck reveals only the four kept cards in display order, persists
  // across reload, and closes cleanly with zero retired cards.
  await deck.getByRole("article", { name: KEPT_TITLES[0] })
    .getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(deck.getByRole("article", { name: KEPT_TITLES[1] })).toBeVisible();

  await dashboard.reload();
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  await expect(deck.getByText("1 of 3")).toBeVisible();
  await expect(deck.getByRole("article", { name: KEPT_TITLES[1] })).toBeVisible();

  for (const title of KEPT_TITLES.slice(1)) {
    const card = deck.getByRole("article", { name: title });
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Dismiss", exact: true }).click();
  }
  await expect(deck).toHaveCount(0);
});

test("installations already upgraded to 2.6.0 preserve seen state across partial and full 2.6.0 history", async ({ daemon, dashboard }) => {
  const partialSeen = [
    "copilot-default-on",
    "inbox-title-bar-default-on",
    "setup-tours-default-on",
    "setup-skill-every-package",
  ];
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.prepare("UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'")
    .run(JSON.stringify(partialSeen)));
  await daemon.restart();

  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();

  const deck = dashboard.getByRole("dialog", { name: "What's new" });
  await expect(deck).toBeVisible();
  await expect(deck.getByText("1 of 2")).toBeVisible();
  await expect(deck.getByRole("button", { name: "Dismiss all (2)" })).toBeVisible();
  const achievements = deck.getByRole("article", { name: "Track your achievements" });
  await expect(achievements).toBeVisible();

  // Acknowledging a retired 2.6.0 card id is refused cleanly.
  expect((await fetch(`${daemon.baseURL}/api/whats-new/setup-tours-default-on/ack`, { method: "POST" })).status).toBe(404);

  // Dismissing an unread kept card reveals the one remaining kept card and appends without erasing prior kept or retired ids.
  await achievements.getByRole("button", { name: "Dismiss", exact: true }).click();
  const voice = deck.getByRole("article", { name: "Talk to your agents by name" });
  await expect(voice).toBeVisible();
  await expect(deck.getByRole("button", { name: /^Dismiss all/ })).toHaveCount(0);
  const afterPartial = await (await fetch(`${daemon.baseURL}/api/ui/config`)).json() as {
    config: { whatsNewSeen?: string[] };
  };
  expect(afterPartial.config.whatsNewSeen).toEqual([...partialSeen, "achievements-default-on"]);

  // A 2.6.0 installation holding all 10 original 2.6.0 ids preserves them and shows no cards on 2.6.1.
  const full260Seed = [...KEPT_IDS, ...RETIRED_IDS];
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.prepare("UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'")
    .run(JSON.stringify(full260Seed)));
  await daemon.restart();

  const seededView = await (await fetch(`${daemon.baseURL}/api/ui/config`)).json() as {
    config: { whatsNewSeen?: string[] };
  };
  expect(seededView.config.whatsNewSeen).toEqual(full260Seed);

  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  await expect(dashboard.getByRole("dialog", { name: "What's new" })).toHaveCount(0);
});
