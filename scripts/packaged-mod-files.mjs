// Puts back the Claude Code mod files electron-builder drops from the packaged app.
//
// electron-builder removes every `*.d.ts` file from an app, whatever `files:` says: its default
// exclusions (`excludedExts` in app-builder-lib's fileMatcher) are appended after the configured
// patterns, so no include can win against them. Each mod's `plugin.json` names its `$.state`
// contract as `types: "./types/index.d.ts"`, and `claude plugin validate` refuses a plugin whose
// named types file is missing, so without this step `mctl setup` cannot install the mod from the app.
//
// The files to restore are read from the built marketplace, never listed here: every plugin the
// marketplace names, and the `types` file its manifest names. After copying, every such file must
// exist in the app, or packaging fails rather than shipping a mod that will not install.
//
// It runs as electron-builder's `afterPack` hook (electron-builder.yml), which runs before signing,
// so the restored files are inside the signature. `scripts/package-distribution.mjs` replaces the
// hook with its own and calls `restorePackagedModFiles` from it, so signed builds get it too.
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Each file a built mod's manifest names that the app must carry, relative to `dist/mod`. */
export async function modManifestFiles(modRoot) {
  const marketplace = JSON.parse(await readFile(join(modRoot, ".claude-plugin", "marketplace.json"), "utf8"));
  const files = [];
  for (const plugin of marketplace.plugins ?? []) {
    const pluginDir = join(modRoot, plugin.source);
    const manifest = JSON.parse(await readFile(join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"));
    if (typeof manifest.types === "string") files.push(join(plugin.source, manifest.types));
  }
  return files;
}

/**
 * Copy each manifest-named mod file from the build (`{sourceRoot}/dist/mod`) into the packaged app
 * root (`<app>/Contents/Resources/app`), then fail if any is still missing there.
 */
export async function restorePackagedModFiles(appRoot, sourceRoot = repoRoot) {
  const builtMod = join(sourceRoot, "dist", "mod");
  const packagedMod = join(appRoot, "dist", "mod");
  const files = await modManifestFiles(builtMod);
  for (const file of files) {
    await mkdir(dirname(join(packagedMod, file)), { recursive: true });
    await copyFile(join(builtMod, file), join(packagedMod, file));
  }
  const missing = files.filter((file) => !existsSync(join(packagedMod, file)));
  if (missing.length > 0) throw new Error(`the packaged mod is missing files its manifest names: ${missing.join(", ")}`);
  return files;
}

/** The app root electron-builder packed, from its `afterPack` context. */
export function packedAppRoot(context) {
  return join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources", "app");
}

/** electron-builder's `afterPack` hook. */
export default async function afterPack(context) {
  await restorePackagedModFiles(packedAppRoot(context));
}
