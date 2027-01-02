import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import { build } from "esbuild";
import { Hono } from "hono";
import { DASHBOARD_CONTENT_POLICY } from "../../src/shared/dashboard-policy.ts";
import { PLUGIN_SECTION } from "../../src/shared/plugin-api/v1/manifest.ts";
import type { UiPluginRouteDeps } from "../../src/server/ui-plugins/routes.ts";
import { assertElectronGuiLaunchAllowed, electronGuiCommand } from "./electron-gui.ts";
import { pluginManifestText, writePluginFolder } from "./ui-plugin-folder.ts";

/**
 * Plugins in the Electron version Mission Control ships: the real daemon routes, frames, preload
 * and desktop rules, with `test/fixtures/plugin-frame-dashboard.tsx` as the dashboard around them.
 * The caller sets `MISSION_HOME` and `MISSION_PLUGIN_SDK_DIR` first, inside `home`.
 */

const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = (name: string) => join(root, "test/fixtures", name);

/** The head every page that uses the helper script starts with. */
export const helped = (body: string, script = "") => `<!doctype html><link rel="stylesheet" href="/api/plugins/sdk/v1/mission-control.css">
<script src="/api/plugins/sdk/v1/mission-control.js"></script>${script}<body style="height: 100vh">${body}</body>`;

/** The dashboard's own rules for a plugin, which decide what a page can be seen and clicked in, and how fast it runs. */
const styles = readFileSync(join(root, "src/web/styles.css"), "utf8").match(/^\.plugin-[^\n]*\}$/gm)!.join("\n");
const PAGE = `<!doctype html><title>Dashboard</title><style>body { margin: 0 }\n${styles}</style><body><div id="root"></div>
<script>holdEffects = 0; setImmediate = (run) => setTimeout(run, holdEffects)</script><script type="module" src="/dashboard.js"></script>`;

export interface ApprovedElectronPlugin {
  id: string;
  /** The address its own files are served under. */
  files: string;
}

export interface PluginElectron {
  origin: string;
  /** Approve a plugin with these pages, and a background page when `background.html` is among the files. */
  approved(name: string, screens: readonly string[], files: Record<string, string>): Promise<ApprovedElectronPlugin>;
  /** Run one script in Electron and read the line of JSON it prints last. */
  run<Results>(script: string, input: object): Promise<Results>;
  close(): void;
}

export async function startPluginElectron(
  home: string, { operations, handlers = () => {} }: { operations?: UiPluginRouteDeps["operations"]; handlers?: (daemon: Hono) => void } = {},
): Promise<PluginElectron> {
  assertElectronGuiLaunchAllowed();
  const db = await import("../../src/server/db.ts");
  const { PLUGINS_FLAG_ID } = await import("../../src/shared/feature-flag-registry.ts");
  const { applyFeatureFlagIntent } = await import("../../src/server/feature-flags/index.ts");
  const { UiPluginStore } = await import("../../src/server/ui-plugins/store.ts");
  const { registerUiPluginRoutes } = await import("../../src/server/ui-plugins/routes.ts");

  const out = join(home, "bundles");
  const shared = { bundle: true, tsconfig: join(root, "tsconfig.json"), logLevel: "error" } as const;
  const main = { ...shared, platform: "node" as const, format: "cjs" as const, external: ["electron"] };
  await Promise.all([
    build({ ...main, entryPoints: [join(root, "src/main/plugin-frames.ts")], outfile: join(out, "frames.cjs") }),
    build({ ...main, entryPoints: [join(root, "src/preload/index.ts")], outfile: join(out, "preload.cjs") }),
    build({ ...main, outfile: join(out, "clicks.cjs"), stdin: {
      resolveDir: join(root, "src/main"), loader: "ts",
      contents: 'export * from "./dashboard-click-ipc.ts"; export * from "./session-control-authorization.ts"; export * from "./product-issue-authorization.ts";',
    } }),
    build({ ...shared, entryPoints: [fixture("plugin-frame-dashboard.tsx")], outfile: join(out, "dashboard.js"), format: "esm", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' } }),
    build({ ...shared, entryPoints: [join(root, "src/plugin-sdk/mission-control.ts"), join(root, "src/plugin-sdk/mission-control.css")], outdir: process.env.MISSION_PLUGIN_SDK_DIR!, format: "iife" }),
  ]);

  db.openDb();
  applyFeatureFlagIntent({ kind: "flag", id: PLUGINS_FLAG_ID, enabled: true });
  const store = new UiPluginStore();
  const daemon = new Hono();
  registerUiPluginRoutes(daemon, { authed: () => false, store, operations });
  handlers(daemon);
  daemon.get("/dashboard.js", (c) => c.body(readFileSync(join(out, "dashboard.js"), "utf8"), 200, { "content-type": "text/javascript; charset=utf-8" }));
  // React runs effects after paint through `setImmediate` where it exists, so a test can hold them back.
  daemon.get("/", (c) => c.html(PAGE, 200, { "content-security-policy": DASHBOARD_CONTENT_POLICY }));
  let close = (): void => {};
  const port = await new Promise<number>((resolve) => {
    const server = serve({ fetch: daemon.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
    close = () => { server.close(); };
  });
  const origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    close,
    async approved(name, screens, files) {
      const added = await store.add(writePluginFolder(join(home, name), {
        "plugin.json": pluginManifestText({ name, extensions: { [PLUGIN_SECTION]: {
          api: 1, access: "isolated", screens: screens.map((id) => ({ id, kind: "page", title: id, entry: `${id}.html` })),
          ...(files["background.html"] !== undefined && { background: "background.html" }),
        } } }),
        ...Object.fromEntries(Object.entries(files).map(([path, text]) => [`${PLUGIN_SECTION}/${path}`, text])),
      }));
      assert.ok(added.ok, JSON.stringify(added));
      const { fingerprint } = added.plugin.waiting!;
      assert.ok((await store.approve(added.plugin.id, fingerprint)).ok);
      return { id: added.plugin.id, files: `/api/plugins/${added.plugin.id}/files/${fingerprint}/${PLUGIN_SECTION}` };
    },
    async run<Results>(script: string, input: object) {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const { stdout } = await promisify(execFile)(...electronGuiCommand(createRequire(import.meta.url)("electron") as string, [
        ...(process.platform === "linux" ? ["--no-sandbox"] : []),
        `--user-data-dir=${join(home, "profile")}`,
        fixture(script),
        JSON.stringify({ frames: join(out, "frames.cjs"), preload: join(out, "preload.cjs"), clicks: join(out, "clicks.cjs"), origin, dir: home, ...input }),
      ]), { encoding: "utf8", env, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
      return JSON.parse(stdout.trim().split("\n").at(-1)!) as Results;
    },
  };
}
