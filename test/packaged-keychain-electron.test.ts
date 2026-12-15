import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { _electron, type ElectronApplication } from "playwright";
import { assertElectronGuiLaunchAllowed } from "./helpers/electron-gui.ts";
import { launchTestElectron } from "./helpers/electron-playwright.ts";
import { withElectronStartupSlot } from "./helpers/electron-startup-slot.mjs";
import { tempDir } from "./temp-root.mjs";

test("an explicit Electron executable on Linux forwards launch options unchanged", async t => {
  const options = {
    executablePath: "/fixture/mission-control",
    args: ["--user-data-dir=/fixture/profile"],
  };
  const expectedOptions = structuredClone(options);
  const launch = t.mock.method(_electron, "launch", async () => ({} as ElectronApplication));
  const originalPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  try {
    await launchTestElectron(options);
    assert.equal(launch.mock.callCount(), 1);
    assert.deepEqual(launch.mock.calls[0]?.arguments, [expectedOptions]);
  } finally {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  }
});

test("an explicit Electron executable uses the mock Keychain before voice storage is accessed", {
  skip: process.platform !== "darwin",
  timeout: 60_000,
}, async () => {
  assertElectronGuiLaunchAllowed();
  const home = tempDir("electron-keychain-");
  const entry = join(home, "main.cjs");
  writeFileSync(entry, "// The main process is driven by Playwright.\n");
  const executablePath = createRequire(import.meta.url)("electron") as string;
  const desktop = await withElectronStartupSlot(() => launchTestElectron({
    executablePath,
    args: [entry, `--user-data-dir=${join(home, "profile")}`],
    env: { ...process.env, HOME: home },
  }));
  try {
    // Check the actual process before invoking anything that could open the Keychain.
    assert.equal(await desktop.evaluate(({ app }) => app.commandLine.hasSwitch("use-mock-keychain")), true);
    const recovered = await desktop.evaluate(async ({ app, safeStorage }) => {
      await app.whenReady();
      const sealed = await safeStorage.encryptStringAsync("fixture credential");
      return (await safeStorage.decryptStringAsync(sealed)).result;
    });
    assert.equal(recovered, "fixture credential");
  } finally {
    await desktop.close();
  }
});
