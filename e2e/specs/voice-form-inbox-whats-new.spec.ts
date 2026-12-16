import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { WHATS_NEW_CARDS } from "../../src/server/whats-new-registry.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { expect, test } from "../fixtures/test.ts";

const bundle = resolve("dist/server", `e2e-whats-new-inbox-voice-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.6.0"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle } });

for (const announcement of [
  {
    scenario: "the Inbox voice card stays hidden under Enable all and appears on individual opt-in",
    id: "voice-inbox-forms-preview",
    individualOnly: true,
    flag: "Voice form fill",
    title: "Answer Inbox questions by voice",
    copy: ["Say “Inbox” outside a text field", "“stop” to cancel the two-second countdown"],
    folder: "voice-form-inbox",
  },
  {
    scenario: "the Push-to-talk conversation card starts hidden and appears with Enable all alongside both spoken commands in Settings",
    id: "voice-conversation-lets-talk",
    individualOnly: false,
    flag: "Push-to-talk conversations",
    title: "Start or switch conversations by name",
    copy: ["“Sidekick, let’s talk”", "leading fillers like “um” and “hmm”", "without sending the command as a message"],
    folder: "voice-conversation",
  },
]) test(`${announcement.scenario} and stays dismissed after upgrade`, async ({ context, daemon, dashboard }) => {
  const otherCards = WHATS_NEW_CARDS.filter(c => c.id !== announcement.id).map(c => c.id);
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.prepare(
    `UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'`,
  ).run(JSON.stringify(otherCards)));
  await daemon.restart();
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  const card = dashboard.getByRole("article", { name: announcement.title });
  await expect(card).toHaveCount(0);

  const settings = await context.newPage();
  await settings.goto(daemon.baseURL + "/#/settings/feature-flags");
  const master = settings.getByRole("checkbox", { name: /Enable all feature flags/ });
  await master.click();
  await settings.getByRole("dialog", { name: "Enable all feature flags" }).getByRole("button", { name: "Keep them off" }).click();
  await expect(master).toBeChecked();
  await settings.getByRole("textbox", { name: "Filter feature flags" }).fill(announcement.flag);
  const flag = settings.getByRole("button", { name: new RegExp(`^${announcement.flag}:`) });
  const row = settings.locator(".feature-flag-row").filter({ has: flag });
  if (announcement.individualOnly) {
    await expect(flag).toHaveAttribute("aria-pressed", "false");
    await expect(row).toContainText("Opt-in: Enable all leaves this off");
    await dashboard.reload();
    await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
    await expect(card).toHaveCount(0);
  } else {
    await expect(flag).toHaveAttribute("aria-pressed", "true");
    await expect(row).toContainText("“talk to Sidekick”");
    await expect(row).toContainText("“Sidekick, let’s talk”");
    await expect(row).toContainText("Conversation on a session");
    await expect(row).toContainText("On release, ordinary speech goes straight to the connected session, even with a text field focused.");
  }
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir(announcement.folder);
    mkdirSync(dir, { recursive: true });
    await settings.screenshot({ path: dir + "enable-all.png", animations: "disabled" });
  }
  if (announcement.individualOnly) await flag.click();
  for (const text of announcement.copy) await expect(card).toContainText(text);
  await expect(card.getByText("v2.6.0")).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir(announcement.folder);
    mkdirSync(dir, { recursive: true });
    await card.screenshot({ path: dir + "announcement.png", animations: "disabled" });
  }
  await flag.click();
  await expect(card).toHaveCount(0);
  await flag.click();
  await card.getByRole("button", { name: "Dismiss" }).click();
  await expect(card).toHaveCount(0);
  await dashboard.reload();
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  await expect(card).toHaveCount(0);
});
