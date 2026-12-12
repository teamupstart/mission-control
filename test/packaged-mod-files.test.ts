import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { modManifestFiles, packedAppRoot, restorePackagedModFiles } from "../scripts/packaged-mod-files.mjs";
import { tempDir } from "./temp-root.mjs";

const require = createRequire(import.meta.url);

function put(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

/** A checkout with a built two-plugin marketplace, and an app packed from it without its `.d.ts` files. */
function packedFixture(): { source: string; appRoot: string } {
  const source = tempDir("packaged-mod-files-");
  const mod = join(source, "dist", "mod");
  put(join(mod, ".claude-plugin", "marketplace.json"), JSON.stringify({
    plugins: [{ name: "mission-controller", source: "./mission-controller" }, { name: "no-types", source: "./no-types" }],
  }));
  put(join(mod, "mission-controller", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "mission-controller", types: "./types/index.d.ts" }));
  put(join(mod, "mission-controller", "types", "index.d.ts"), "declare module \"claude-code\" {}\n");
  put(join(mod, "no-types", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "no-types" }));
  const appRoot = join(source, "release", "Agent Mission Control.app", "Contents", "Resources", "app");
  put(join(appRoot, "dist", "mod", "mission-controller", ".claude-plugin", "plugin.json"), "{}");
  return { source, appRoot };
}

test("the files to restore are the ones each marketplace plugin's manifest names", async () => {
  const { source } = packedFixture();
  assert.deepEqual(await modManifestFiles(join(source, "dist", "mod")), [join("mission-controller", "types", "index.d.ts")]);
});

test("restoring puts the dropped types file back into the packed app", async () => {
  const { source, appRoot } = packedFixture();
  await restorePackagedModFiles(appRoot, source);
  const restored = join(appRoot, "dist", "mod", "mission-controller", "types", "index.d.ts");
  assert.equal(readFileSync(restored, "utf8"), "declare module \"claude-code\" {}\n");
});

test("a manifest naming a file the build does not have fails packaging", async () => {
  const { source, appRoot } = packedFixture();
  put(join(source, "dist", "mod", "no-types", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "no-types", types: "./types/index.d.ts" }));
  await assert.rejects(restorePackagedModFiles(appRoot, source), /ENOENT/);
  assert.equal(existsSync(join(appRoot, "dist", "mod", "no-types", "types", "index.d.ts")), false);
});

test("a checkout with no built marketplace fails packaging rather than shipping an app with no mod", async () => {
  const source = tempDir("packaged-mod-files-none-");
  const appRoot = join(source, "app");
  mkdirSync(appRoot, { recursive: true });
  await assert.rejects(restorePackagedModFiles(appRoot, source), /ENOENT/);
});

test("the hook finds the app root electron-builder packed", () => {
  const context = { appOutDir: "/out/mac-arm64", packager: { appInfo: { productFilename: "Agent Mission Control" } } };
  assert.equal(packedAppRoot(context), "/out/mac-arm64/Agent Mission Control.app/Contents/Resources/app");
});

test("electron-builder.yml runs the hook after packing", () => {
  const config = require("js-yaml").load(readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8"));
  assert.equal(config.afterPack, "./scripts/packaged-mod-files.mjs");
});

// electron-builder's own exclusion is what makes the hook necessary: if a future version stops
// dropping `.d.ts` files, this fails and the hook can be retired.
test("electron-builder still excludes .d.ts files from the app", () => {
  const { excludedExts } = require("app-builder-lib/out/fileMatcher.js");
  assert.ok(String(excludedExts).split(",").includes("d.ts"));
});
