// Builds the Claude Code mod Mission Control ships, v2, into `dist/mod/mission-controller/` through
// scripts/build-modv2.ts, and writes the folder marketplace listing it beside it (spec 7.10, 7.10a).
// Run through `npm run build:mod`, which `npm run build` includes, so the app ships this marketplace.
//
//   dist/mod/.claude-plugin/marketplace.json          lists v2 only, with a relative `source`
//   dist/mod/mission-controller/.claude-plugin/plugin.json
//   dist/mod/mission-controller/hooks/                the bundled hooks module and its surface modules
//   dist/mod/mission-controller/types/index.d.ts      the `$.state` contract, named in plugin.json
//
// The v1 mod is retired: it is never listed, so neither setup nor Claude Code's plugin browser can
// install it. Only its own tests still run its bundle, and they ask for it with
// `MISSION_MOD_BUILD_V1=1`, which also builds `mission-control/` (unlisted) into the output.
//
// It writes to `dist/mod` by default. `MISSION_MOD_OUT_DIR` may name another directory, but only one
// inside `dist/` or the temp directory, and never the checkout, one of its ancestors, or a path inside
// it outside `dist/` (see `resolveOutRoot`). Staging into `{stateDir}/mod/` and installing are P14's.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MOD_API } from "../src/mod/constants.ts";
import { findDisallowedModCalls } from "./mod-calls.mjs";
import { MOD_MARKETPLACE, MOD_PLUGIN_NAMES } from "../src/shared/mod-plugins.ts";
import { buildModV2 } from "./build-modv2.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** The real path of `path`, resolving symlinks in its nearest existing ancestor. */
function realPathOfNearest(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  while (!existsSync(current)) {
    missing.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...missing);
}

/**
 * The build replaces its output directory wholesale, so an override must name somewhere this
 * script may delete: strictly inside `dist/` or the temp directory, judged after symlinks are
 * resolved (the same shape of check as `openDb`'s test-home guard). `MISSION_MOD_OUT_DIR` lets a
 * test build into a temporary directory instead of `dist/mod`.
 */
function resolveOutRoot(): string {
  const override = process.env.MISSION_MOD_OUT_DIR;
  if (!override) return join(root, "dist", "mod");
  const target = realPathOfNearest(override);
  const strictlyInside = (base: string, path: string) => {
    const rel = relative(base, path);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  };
  const checkout = realPathOfNearest(root);
  const dist = realPathOfNearest(join(root, "dist"));
  // Under dist/ is always fine. Under the temp directory is fine too, unless that would delete
  // the checkout (the target is the checkout or one of its ancestors) or a path inside it that is
  // not under dist/, which matters when the checkout itself lives under the temp directory.
  const underDist = strictlyInside(dist, target);
  const underTmp = strictlyInside(realPathOfNearest(tmpdir()), target);
  const touchesCheckout = target === checkout || strictlyInside(target, checkout) || strictlyInside(checkout, target);
  if (!(underDist || (underTmp && !touchesCheckout))) {
    throw new Error(`MISSION_MOD_OUT_DIR ${override} resolves to ${target}, which is not inside dist/ or a temp directory outside the checkout; refusing to replace it`);
  }
  // The checked path is the one acted on: a symlinked override would otherwise be unlinked, not replaced.
  return target;
}
const outRoot = resolveOutRoot();
const pluginDir = join(outRoot, MOD_PLUGIN_NAMES.v1);
const DESCRIPTION = "Mission Control inside Claude Code: dispatch, the Mission Control pane and attention.";
const V2_DESCRIPTION = "Mission Control wherever your terminal is: the banner, the inbox pane and the launcher.";

const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };

// A build is a whole replacement: never leave a file from an older layout behind.
await rm(outRoot, { recursive: true, force: true });
await mkdir(join(outRoot, ".claude-plugin"), { recursive: true });
await writeFile(
  join(outRoot, ".claude-plugin", "marketplace.json"),
  `${JSON.stringify(
    {
      name: MOD_MARKETPLACE,
      owner: { name: "Mission Control" },
      // v2 only: setup installs it, and a retired v1 it finds is uninstalled.
      plugins: [
        { name: MOD_PLUGIN_NAMES.v2, source: `./${MOD_PLUGIN_NAMES.v2}`, description: V2_DESCRIPTION, version: pkg.version },
      ],
    },
    null,
    2,
  )}\n`,
);

/** The retired v1 bundle, unlisted, for v1's own tests only (`MISSION_MOD_BUILD_V1=1`). */
async function buildRetiredV1(): Promise<void> {
  await mkdir(join(pluginDir, ".claude-plugin"), { recursive: true });
  await mkdir(join(pluginDir, "hooks"), { recursive: true });
  await mkdir(join(pluginDir, "types"), { recursive: true });

  await build({
    entryPoints: [join(root, "src/mod/register.ts")],
    outfile: join(pluginDir, "hooks", "register.js"),
    bundle: true,
    platform: "neutral",
    format: "esm",
    target: "es2023",
    mainFields: ["module", "main"],
    alias: { "@shared": join(root, "src/shared") },
    define: { __MOD_VERSION__: JSON.stringify(pkg.version) },
    // Claude Code reads no hooks module over 1 MiB, and this retired bundle only runs in its own engine tests.
    minifyWhitespace: true,
    logLevel: "warning",
  });

  // The source-aware `mod-calls` check runs here, where the TypeScript compiler is available, and
  // its verdict travels with the bundle. `mctl doctor` cannot parse source, so it checks that the
  // staged bundle is byte for byte the one this check passed, and fails when it cannot establish that.
  const refused = findDisallowedModCalls(root);
  if (refused.length > 0) {
    throw new Error(`the mod calls daemon paths outside src/mod/allowed-calls.json: ${refused.map((r) => `${r.path} (${r.file})`).join(", ")}`);
  }
  const bundleSha256 = createHash("sha256").update(await readFile(join(pluginDir, "hooks", "register.js"))).digest("hex");
  await writeFile(join(pluginDir, "hooks", "mod-calls.json"), `${JSON.stringify({ checked: true, bundleSha256 }, null, 2)}\n`);

  await cp(join(root, "src/mod/types/index.d.ts"), join(pluginDir, "types", "index.d.ts"));
  await writeFile(join(pluginDir, "hooks", "hooks.json"), `${JSON.stringify({ modules: ["./register.js"] }, null, 2)}\n`);
  await writeFile(
    join(pluginDir, ".claude-plugin", "plugin.json"),
    `${JSON.stringify(
      {
        name: MOD_PLUGIN_NAMES.v1,
        version: pkg.version,
        description: DESCRIPTION,
        author: { name: "Mission Control" },
        modApi: MOD_API,
        // Relative to the plugin root, not to .claude-plugin/: `claude plugin validate` requires a "./"
        // prefix and rejects "..", so "../types/index.d.ts" is invalid.
        types: "./types/index.d.ts",
      },
      null,
      2,
    )}\n`,
  );
}

if (process.env.MISSION_MOD_BUILD_V1 === "1") await buildRetiredV1();

await buildModV2(join(outRoot, MOD_PLUGIN_NAMES.v2));

console.log(`[build:mod] wrote ${join(outRoot, MOD_PLUGIN_NAMES.v2)} (version ${pkg.version}, modApi ${MOD_API})`);
