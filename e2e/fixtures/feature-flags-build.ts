import { build as bundle, type Plugin } from "esbuild";
import { build as buildWeb } from "vite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "../../test/temp-root.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

export async function bundleRegistryDaemon(daemonBundle: string, registry: "feature-flag-registry" | "whats-new-registry") {
  const fixture = join(root, "e2e/fixtures", registry + ".ts");
  await bundleDaemon(daemonBundle, { name: registry, setup(plugin) {
    plugin.onResolve({ filter: new RegExp("/" + registry + "[.]ts$") }, () => ({ path: fixture }));
  } });
}

/** Use the shipped card registry and simulate the next installed release. */
export async function bundleWhatsNewReleaseDaemon(daemonBundle: string, version: string) {
  await bundleDaemon(daemonBundle, { name: "whats-new-release-version", setup(plugin) {
    plugin.onLoad({ filter: /[/]src[/]server[/]version[.]ts$/ }, () => ({
      contents: `export const SERVICE_VERSION = ${JSON.stringify(version)};`,
    }));
  } });
}

export async function bundleDaemon(daemonBundle: string, plugin: Plugin) {
  await bundle({
    absWorkingDir: root, entryPoints: ["src/server/index.ts"], outfile: daemonBundle,
    bundle: true, platform: "node", format: "esm", target: "node22",
    mainFields: ["module", "main"], alias: { "@shared": "./src/shared" },
    banner: { js: "import{createRequire as __mcCreateRequire}from'node:module';const require=__mcCreateRequire(import.meta.url);" },
    plugins: [plugin],
  });
}

/** Real daemon and dashboard, with only registry data substituted. No product test hook. */
export async function buildFeatureFlags() {
  const webDir = tempDir("mission-flags-panel-");
  const daemonBundle = join(root, "dist/server", `e2e-flags-${process.pid}-${Date.now()}.mjs`);
  const fixture = join(root, "e2e/fixtures/feature-flag-registry.ts");
  const cleanup = () => {
    rmSync(webDir, { recursive: true, force: true });
    rmSync(daemonBundle, { force: true });
  };
  const nodeEnv = process.env.NODE_ENV;
  try {
    await bundleRegistryDaemon(daemonBundle, "feature-flag-registry");
    await buildWeb({ configFile: join(root, "vite.config.ts"), logLevel: "error",
      build: { outDir: webDir, emptyOutDir: true },
      plugins: [{ name: "feature-flag-registry", enforce: "pre", transform(source, id) {
        if (id === join(root, "src/shared/feature-flag-registry.ts")) {
          // Every export, not a named list: the substitute keeps the shipped registry's `<FLAG>_ID`
          // constants (docs/feature-flags.md), and a dashboard gate that imports one must still build.
          return `export * from ${JSON.stringify(fixture)};`;
        }
      } }],
    });
    return { webDir, daemonBundle, cleanup };
  } catch (error) { cleanup(); throw error; }
  finally {
    // Vite sets NODE_ENV globally. Playwright reuses this worker for dev-server specs.
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
  }
}
