// Builds the redesigned Claude Code mod (src/modv2) into `dist/modv2/mission-controller/`.
//
//   npm run build:modv2          one build
//   npm run dev:modv2            rebuild on every save; run `claude --plugin-dir dist/modv2/mission-controller`
//                               and the session hot-reloads each rebuild
//
//   .claude-plugin/plugin.json  src/modv2/.claude-plugin/plugin.json, which owns the `userConfig` defaults
//   hooks/hooks.json            names ./register.js
//   hooks/register.js           the bundled hooks module (`@shared` and v1's daemon link inlined)
//   hooks/pulse-dot.js          the banner's breathing green dot, a surface module the engine loads by itself
//   types/index.d.ts            the `$.state` contract
//
// `claude-code` stays external: the engine provides it at run time.
import { build, context, type BuildOptions } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findDisallowedModCalls } from "./mod-calls.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "src/modv2");
const pluginDir = join(root, "dist/modv2/mission-controller");
const watch = process.argv.includes("--watch");

const refused = findDisallowedModCalls(root, "src/modv2");
if (refused.length > 0) {
  throw new Error(`modv2 calls daemon paths outside src/mod/allowed-calls.json: ${refused.map((r) => `${r.path} (${r.file})`).join(", ")}`);
}

const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };

await rm(join(root, "dist/modv2"), { recursive: true, force: true });
await mkdir(join(pluginDir, ".claude-plugin"), { recursive: true });
await mkdir(join(pluginDir, "hooks"), { recursive: true });
await mkdir(join(pluginDir, "types"), { recursive: true });

await cp(join(source, ".claude-plugin/plugin.json"), join(pluginDir, ".claude-plugin/plugin.json"));
await cp(join(source, "types/index.d.ts"), join(pluginDir, "types/index.d.ts"));
await writeFile(join(pluginDir, "hooks/hooks.json"), `${JSON.stringify({ modules: ["./register.js"] }, null, 2)}\n`);

const options: BuildOptions = {
  entryPoints: {
    register: join(source, "hooks/register.ts"),
    "pulse-dot": join(source, "hooks/pulse-dot.ts"),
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
  logLevel: "info",
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
  console.log(`[dev:modv2] watching src/modv2; load it with: claude --plugin-dir ${pluginDir}`);
} else {
  await build(options);
  console.log(`[build:modv2] wrote ${pluginDir}`);
}
