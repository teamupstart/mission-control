import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "../fixtures/test.ts";
import { expectRowStatus, openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";

/**
 * The Herdr app installed, Mission Control's panels not yet added: the state right after the
 * operator turns the preview on. Setup offers the panels on the app's own row and writes the
 * mods, a `mission-control` layout, a cloned tab bar, the daemon's profile and the chords into the
 * app's config folder (a disposable one here, seeded with what the app ships). Nothing is docked
 * or opened: the person switches layouts in the app when they want it.
 */
test.use({ daemonEnv: { MC_E2E_HERDR_APP: "1" } });

const ROW = "dependency-herdr-app";

test("Setup adds the Mission Control panels to the Herdr app's home and the row turns ready", async ({ page, context, daemon }) => {
  const flags = await context.newPage();
  await flags.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await flags.getByRole("button", { name: "Headless mode: off" }).click();
  await expect(flags.getByRole("button", { name: "Headless mode: on" })).toBeVisible();

  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(page, "terminals");
  const row = setupRow(page, ROW);
  await expectRowStatus(page, ROW, "Needs setup");
  await expect(row).toContainText("Add the Mission Control panels to answer requests and follow sessions from Herdr's tab bar.");

  const home = join(daemon.home, "herdr-app-config");
  const path = (...parts: string[]) => join(home, ...parts);
  expect(existsSync(path("layouts", "mission-control.json"))).toBe(false);
  const mainBefore = readFileSync(path("layouts", "main.json"), "utf8");

  const added = page.waitForResponse((response) =>
    response.url().endsWith("/api/setup/service") && response.request().method() === "POST");
  await row.getByRole("button", { name: "Add the Mission Control panels" }).click();
  const response = await added;
  expect(response.request().postDataJSON()).toEqual({ service: "herdr-app-layout" });
  const body = (await response.json()) as { ok: boolean; service: string; detail: string };
  expect(body).toMatchObject({ ok: true, service: "herdr-app-layout" });
  expect(body.detail).toContain("The Inbox and Sessions buttons are added to the Mission Control layout.");
  // The seeded keys file already binds two of the default chords, so Setup says which it skipped.
  expect(body.detail).toContain("no chord for sessions");
  expect(body.detail).toContain("no chord for new-task");

  await expectRowStatus(page, ROW, "Ready");
  await expect(row).toContainText("Mission Control panels added");

  // The four panel mods and the cloned tab bar.
  for (const mod of ["inbox", "sessions", "status", "new-task"]) {
    expect(existsSync(path("mods", `mission-control-${mod}`, "main.js"))).toBe(true);
    expect(existsSync(path("mods", `mission-control-${mod}`, "mod.json"))).toBe(true);
  }
  expect(readFileSync(path("mods", "mission-control-tabs", "main.js"), "utf8")).toContain("Inbox and Sessions buttons added");

  // The layout shows both panels; the app's own `main` layout is not edited.
  const layout = readFileSync(path("layouts", "mission-control.json"), "utf8");
  expect(layout).toContain("mission-control-inbox");
  expect(layout).toContain("mission-control-sessions");
  expect(layout).toContain("mission-control-tabs");
  expect(readFileSync(path("layouts", "main.json"), "utf8")).toBe(mainBefore);

  // The chord that was free is bound, in a section that applies only while the layout shows.
  const keys = JSON.parse(readFileSync(path("keys.json"), "utf8")) as Record<string, Record<string, string>>;
  expect(keys["layout:mission-control"]).toEqual({ "cmd-alt-i": "mission-control-tabs.inbox" });

  // The daemon's profile: prod, with the mctl the panels run and the key it answers with.
  const key = readFileSync(join(daemon.home, "herdr-board.key"), "utf8").trim();
  expect(key).toMatch(/^[0-9a-f]{64}$/);
  const profiles = JSON.parse(readFileSync(path("mods", "mission-control-panels", "daemons.json"), "utf8")) as {
    daemons: Array<{ id: string; label: string; mctl: string[]; key: string }>;
  };
  expect(profiles.daemons).toHaveLength(1);
  const profile = profiles.daemons[0]!;
  expect(profile).toMatchObject({ id: "prod", label: "prod", transport: "installed-mctl", key });
  expect(profile.mctl).toEqual([
    "/usr/bin/env",
    "-u", "MISSION_API_TOKEN",
    "-u", "MISSION_API_TOKEN_FILE",
    `MISSION_PORT=${new URL(daemon.baseURL).port}`,
    `MISSION_HOME=${daemon.home}`,
    expect.stringMatching(/^PATH=/),
    join(daemon.home, "bin", "mctl"),
  ]);
});
