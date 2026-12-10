// Builds the redesigned Claude Code mod (src/modv2), the `mission-controller` plugin.
//
//   npm run build:modv2          builds it into dist/modv2/mission-controller/, standalone. It is not
//                                part of the folder marketplace setup stages, so `mctl setup` does not
//                                install it; v1 stays the mod that ships.
//   npm run dev:modv2            rebuild that copy on every save; run
//                                `claude --plugin-dir dist/modv2/mission-controller` and the session
//                                hot-reloads each rebuild.
//
//   .claude-plugin/plugin.json  src/modv2/.claude-plugin/plugin.json, which owns the `userConfig`
//                               defaults, with the app's version
//   hooks/hooks.json            names ./register.js
//   hooks/register.js           the bundled hooks module (`@shared` and v1's daemon link inlined)
//   hooks/pulse-dot.js          the banner's breathing green dot, a surface module the engine loads by itself
//   hooks/working-glyph.js      the turning glyph for an agent at work, a surface module likewise
//   hooks/mod-calls.json        the bundle hash the source-aware mod-calls check passed
//   types/index.d.ts            the `$.state` contract
//
// `claude-code` stays external: the engine provides it at run time.
import { build, context, type BuildOptions } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile, cp } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MOD_API } from "../src/mod/constants.ts";
import { findDisallowedModCalls } from "./mod-calls.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "src/modv2");

/** The plugin's name: its folder under `dist/modv2` and the name in its manifest. */
export const MODV2_PLUGIN_NAME = "mission-controller";

/**
 * The most `hooks/register.js` may weigh. Claude Code refuses a hooks module over 1 MiB without
 * loading it, which takes the whole mod down (banner, launcher and inbox), not only what grew. This
 * leaves room under that cap, so a build fails here, by name, long before a session would.
 */
export const MODV2_BUNDLE_MAX_BYTES = 900 * 1024;

/** The standalone dev copy, the folder `--plugin-dir` loads. */
export const DEV_PLUGIN_DIR = join(root, "dist/modv2", MODV2_PLUGIN_NAME);

/** Builds the v2 plugin into `pluginDir`, replacing it; with `watch`, keeps rebuilding it on every save. */
export async function buildModV2(pluginDir: string, { watch = false }: { watch?: boolean } = {}): Promise<void> {
  const refused = findDisallowedModCalls(root, "src/modv2");
  if (refused.length > 0) {
    throw new Error(`modv2 calls daemon paths outside src/mod/allowed-calls.json: ${refused.map((r) => `${r.path} (${r.file})`).join(", ")}`);
  }
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };
  const manifest = JSON.parse(await readFile(join(source, ".claude-plugin/plugin.json"), "utf8")) as Record<string, unknown>;

  await rm(pluginDir, { recursive: true, force: true });
  await mkdir(join(pluginDir, ".claude-plugin"), { recursive: true });
  await mkdir(join(pluginDir, "hooks"), { recursive: true });
  await mkdir(join(pluginDir, "types"), { recursive: true });

  // The app's version and mod API, as v1's manifest carries them, so setup and doctor read both alike.
  await writeFile(join(pluginDir, ".claude-plugin/plugin.json"), `${JSON.stringify({ ...manifest, name: MODV2_PLUGIN_NAME, version: pkg.version, modApi: MOD_API }, null, 2)}\n`);
  await cp(join(source, "types/index.d.ts"), join(pluginDir, "types/index.d.ts"));
  await writeFile(join(pluginDir, "hooks/hooks.json"), `${JSON.stringify({ modules: ["./register.js"] }, null, 2)}\n`);

  const options: BuildOptions = {
    entryPoints: {
      register: join(source, "hooks/register.ts"),
      "pulse-dot": join(source, "hooks/pulse-dot.ts"),
      "working-glyph": join(source, "hooks/working-glyph.ts"),
    },
    outdir: join(pluginDir, "hooks"),
    bundle: true,
    platform: "neutral",
    format: "esm",
    target: "es2023",
    mainFields: ["module", "main"],
    external: ["claude-code"],
    alias: { "@shared": join(root, "src/shared") },
    define: { __MOD_VERSION__: JSON.stringify(pkg.version) },
    // Whitespace and syntax only: identifiers stay as written, so a stack trace in the debug log still
    // names the function that threw. Zod is most of the bundle, and this keeps it under the cap.
    minifyWhitespace: true,
    minifySyntax: true,
    logLevel: "info",
  };

  if (watch) {
    const ctx = await context(options);
    await ctx.watch();
    console.log(`[dev:modv2] watching src/modv2; load it with: claude --plugin-dir ${pluginDir}`);
    return;
  }
  await build(options);
  const bundle = await readFile(join(pluginDir, "hooks/register.js"));
  if (bundle.length > MODV2_BUNDLE_MAX_BYTES) {
    throw new Error(`modv2's hooks/register.js is ${bundle.length} bytes, over the ${MODV2_BUNDLE_MAX_BYTES} it may weigh; Claude Code does not load a hooks module over 1 MiB. Shrink what the mod imports before adding to it.`);
  }
  // The source-aware check above is the proof doctor cannot redo; its verdict travels with the bundle.
  const bundleSha256 = createHash("sha256").update(bundle).digest("hex");
  await writeFile(join(pluginDir, "hooks/mod-calls.json"), `${JSON.stringify({ checked: true, bundleSha256 }, null, 2)}\n`);
  console.log(`[build:modv2] wrote ${pluginDir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildModV2(DEV_PLUGIN_DIR, { watch: process.argv.includes("--watch") });
}
