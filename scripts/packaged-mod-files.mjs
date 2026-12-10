// Puts back the v2 Claude Code mod files electron-builder drops from the packaged app.
//
// electron-builder removes every TypeScript declaration file from an app, whatever `files:` says:
// its default exclusions (`excludedExts` in app-builder-lib's fileMatcher) are appended after the
// configured patterns, so no include can win against them. The v2 mod's `plugin.json` names its
// `$.state` contract as `types: "./types/index.d.ts"`, and `claude plugin validate` refuses a plugin
// whose named types file is missing, so without this step the packaged v2 mod would not load.
//
// v2 is built into `dist/modv2/<plugin>/` (`npm run build:modv2`) and packed with the rest of `dist/`,
// though nothing installs it yet. The files to restore are read from each built plugin's manifest,
// never listed here. After copying, every such file must exist in the app, or packaging fails rather
// than shipping a mod that will not load. The v1 mod under `dist/mod` is untouched.
//
// It runs as electron-builder's `afterPack` hook (electron-builder.yml), which runs before signing,
// so the restored files are inside the signature. `scripts/package-distribution.mjs` replaces the
// hook with its own and calls `restorePackagedModFiles` from it, so signed builds get it too.
import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Each file a built v2 plugin's manifest names that the app must carry, relative to `dist/modv2`. */
export async function modManifestFiles(modRoot) {
  if (!existsSync(modRoot)) return [];
  const files = [];
  for (const entry of await readdir(modRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(modRoot, entry.name, ".claude-plugin", "plugin.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (typeof manifest.types === "string") files.push(join(entry.name, manifest.types));
  }
  return files;
}

/**
 * Copy each manifest-named v2 mod file from the build (`{sourceRoot}/dist/modv2`) into the packaged
 * app root (`<app>/Contents/Resources/app`), then fail if any is still missing there.
 */
export async function restorePackagedModFiles(appRoot, sourceRoot = repoRoot) {
  const builtMod = join(sourceRoot, "dist", "modv2");
  const packagedMod = join(appRoot, "dist", "modv2");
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
