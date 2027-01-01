import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PLUGIN_SECTION } from "../../src/shared/plugin-api/v1/manifest.ts";

/** The plan's example `plugin.json`, with any top-level field replaced. */
export function pluginManifestText(top: Record<string, unknown> = {}): string {
  return JSON.stringify({
    $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
    name: "acme-board",
    version: "1.0.0",
    displayName: "Acme Board",
    extensions: {
      [PLUGIN_SECTION]: {
        api: 1,
        access: "isolated",
        screens: [
          { id: "board", kind: "board", title: "Acme Board", entry: "board.html" },
          { id: "stats", kind: "page", title: "Stats", entry: "stats.html" },
        ],
        background: "background.html",
      },
    },
    ...top,
  }, null, 2);
}

export function writeFiles(root: string, files: Record<string, string | Buffer>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

/** Write the example plugin into `root`, with any file replaced or added. */
export function writePluginFolder(root: string, files: Record<string, string | Buffer> = {}): string {
  return writeFiles(root, {
    "plugin.json": pluginManifestText(),
    [`${PLUGIN_SECTION}/board.html`]: "<!doctype html><title>Board</title>",
    [`${PLUGIN_SECTION}/stats.html`]: "<!doctype html><title>Stats</title>",
    [`${PLUGIN_SECTION}/background.html`]: "<!doctype html><title>Background</title>",
    ...files,
  });
}
