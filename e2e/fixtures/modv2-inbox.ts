import { build } from "esbuild";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { tempDir } from "../../test/temp-root.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * The v2 inbox pane's real modules, bundled the way the mod's own build bundles them (`@shared`
 * inlined) so a browser spec can run them. Nothing here is a copy: it is `src/modv2/hooks` itself.
 */
export async function loadModv2Inbox(): Promise<typeof import("./modv2-inbox-entry.ts")> {
  const outfile = join(tempDir("mission-e2e-modv2-"), "inbox.mjs");
  await build({
    entryPoints: [join(root, "e2e/fixtures/modv2-inbox-entry.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    alias: { "@shared": join(root, "src/shared") },
    logLevel: "silent",
  });
  return (await import(pathToFileURL(outfile).href)) as typeof import("./modv2-inbox-entry.ts");
}
