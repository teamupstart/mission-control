import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FrameLocator, Page } from "@playwright/test";
import type { UiPluginView } from "../../src/shared/ui-plugins.ts";
import { withDaemonDb } from "./daemon-db.ts";
import type { DaemonHandle } from "./daemon.ts";
import { setFeatureFlag } from "./feature-flags-advanced.ts";

const SAMPLE = fileURLToPath(new URL("./plugins/sample", import.meta.url));

/** The title bar's page buttons, the sample's page, and the heading that says it has loaded. */
export const pages = (page: Page) => page.getByRole("navigation", { name: "Pages" });
export const stats = (page: Page): FrameLocator => page.frameLocator('iframe[title="Stats"]');
export const heading = (page: Page) => stats(page).getByRole("heading", { name: "Acme Stats" });

/** A copy of the sample plugin the calling test may edit, under another name when one is given. */
export function sampleFolder(daemon: DaemonHandle, name = "acme-board", displayName?: string): string {
  const folder = join(daemon.home, "plugin-sources", name);
  mkdirSync(join(daemon.home, "plugin-sources"), { recursive: true });
  cpSync(SAMPLE, folder, { recursive: true });
  if (displayName) {
    const manifest = join(folder, "plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), displayName }));
  }
  return folder;
}

/** Turn plugins on and approve what is in `folder`. The approving click has its own desktop test. */
export async function approvePlugin(daemon: DaemonHandle, folder: string): Promise<UiPluginView> {
  await setFeatureFlag(daemon.baseURL, "plugins", true);
  const added = await fetch(`${daemon.baseURL}/mcp/plugins`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
    body: JSON.stringify({ path: folder }),
  });
  if (!added.ok) throw new Error(`Adding the plugin answered ${added.status}: ${await added.text()}`);
  withDaemonDb(daemon, (db) => db.exec("UPDATE ui_plugin_versions SET status = 'current', approved_at = 1 WHERE status = 'waiting'"));
  // Reading the list makes the daemon check the approved files, and tell every window if they
  // are files it has not checked before. So two plugins in one test need different files.
  const { plugins } = await (await fetch(`${daemon.baseURL}/api/plugins`)).json() as { plugins: UiPluginView[] };
  return plugins.at(-1)!;
}
