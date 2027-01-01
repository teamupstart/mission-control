import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FrameLocator, Page, Route } from "@playwright/test";
import type { UiPluginView } from "../../src/shared/ui-plugins.ts";
import { FIXTURE_GIT_ENV } from "../../test/helpers/fixture-git-env.ts";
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

/** Add a plugin as `mctl plugin add` does, which leaves it waiting. */
async function addThroughAgentRoute(daemon: DaemonHandle, from: string): Promise<void> {
  const added = await fetch(`${daemon.baseURL}/mcp/plugins`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
    body: JSON.stringify({ path: from }),
  });
  if (!added.ok) throw new Error(`Adding the plugin answered ${added.status}: ${await added.text()}`);
}

/** Turn plugins on and approve what is in `folder`. The approving click has its own desktop test. */
export async function approvePlugin(daemon: DaemonHandle, folder: string): Promise<UiPluginView> {
  await setFeatureFlag(daemon.baseURL, "plugins", true);
  await addThroughAgentRoute(daemon, folder);
  withDaemonDb(daemon, (db) => db.exec("UPDATE ui_plugin_versions SET status = 'current', approved_at = 1 WHERE status = 'waiting'"));
  // Reading the list makes the daemon check the approved files, and tell every window if they
  // are files it has not checked before. So two plugins in one test need different files.
  const { plugins } = await (await fetch(`${daemon.baseURL}/api/plugins`)).json() as { plugins: UiPluginView[] };
  return plugins.at(-1)!;
}

/**
 * A repository at `https://git.example.com/acme/board`, for a daemon started with
 * `MC_E2E_PLUGIN_GIT_HOST=1`. Its `git` reads that host from a folder, and everything else it does is real.
 */
export class PluginGitHost {
  readonly link = "https://git.example.com/acme/board";
  private readonly work: string;

  constructor(daemon: DaemonHandle) {
    const bare = join(daemon.home, "plugin-git-host", "acme", "board");
    this.work = join(daemon.home, "plugin-git-work");
    for (const args of [["--bare", bare], [this.work]]) execFileSync("git", ["init", "--quiet", "--initial-branch=main", ...args], { env: FIXTURE_GIT_ENV });
    this.git("remote", "add", "origin", bare);
  }

  /** The plugin's folder in the repository's checkout. */
  get folder(): string { return join(this.work, "plugins", "board"); }

  private git(...args: string[]): string {
    return execFileSync("git", ["-C", this.work, "-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: FIXTURE_GIT_ENV }).trim();
  }

  /** Publish what the checkout holds now. Returns the commit. */
  publish(): string {
    this.git("add", "--all");
    this.git("commit", "--quiet", "--message", "Change the plugin");
    this.git("push", "--quiet", "origin", "HEAD:main");
    return this.git("rev-parse", "HEAD");
  }
}

/**
 * Make a browser page stand in for the desktop app, so its approval buttons work on every
 * platform. What the daemon would do with a real click is written to its database instead. The
 * real click, signed ticket included, is in `test/ui-plugin-service-electron.test.ts`.
 */
export async function standInForDesktop(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(window, "missionDesktop", { configurable: true, value: {
      onOpenSettings: () => () => undefined,
      claimSessionControlAuthorization: () => "e2e-capability",
      authorizePluginApproval: () => true,
    } });
  });
  const asApp = async (route: Route): Promise<void> => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...(await response.json()), approval: "app" } });
  };
  await page.route("**/api/plugins", asApp);
  await page.route("**/api/plugins/*/folder", asApp);
  const approve = async (route: Route): Promise<void> => {
    const [, id = "", action] = /\/api\/plugins\/([0-9a-f]{16})\/(approve|load)$/.exec(new URL(route.request().url()).pathname) ?? [];
    const { fingerprint } = route.request().postDataJSON() as { fingerprint: string };
    const list = async () => (await (await fetch(`${daemon.baseURL}/api/plugins`)).json() as { plugins: UiPluginView[] }).plugins;
    const plugin = (await list()).find((candidate) => candidate.id === id)!;
    if (action === "load" && plugin.source.kind === "folder") await addThroughAgentRoute(daemon, plugin.source.path);
    withDaemonDb(daemon, (db) => {
      const { total } = db.prepare("SELECT count(*) AS total FROM ui_plugin_versions WHERE plugin_id = ? AND status = 'waiting' AND fingerprint = ?").get(id, fingerprint) as { total: number };
      if (total !== 1) throw new Error("The button named other files than the ones that wait.");
      db.prepare("DELETE FROM ui_plugin_versions WHERE plugin_id = ? AND status = 'previous'").run(id);
      db.prepare("UPDATE ui_plugin_versions SET status = 'previous' WHERE plugin_id = ? AND status = 'current'").run(id);
      db.prepare("UPDATE ui_plugin_versions SET status = 'current', approved_at = ? WHERE plugin_id = ? AND status = 'waiting'").run(Date.now(), id);
    });
    // Reading the list checks the files that are approved now, and sends every window the news.
    await route.fulfill({ json: { plugin: (await list()).find((candidate) => candidate.id === id) } });
  };
  await page.route("**/api/plugins/*/approve", approve);
  await page.route("**/api/plugins/*/load", approve);
}
