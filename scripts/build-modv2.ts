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
import { build, context, type BuildOptions, type Metafile, type Plugin } from "esbuild";
import ts from "typescript";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { watchFile } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MOD_API } from "../src/mod/constants.ts";
import { findDisallowedModCallsIn } from "./mod-calls.mjs";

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

const SOURCE_FILE = /\.tsx?$/;
const stateContract = join(source, "types/index.d.ts");

/** Claude validates the manifest's types file on its own. Expand the imported object shapes
 * with the same strict nullability as the hooks, without copying the schema into the plugin. */
export function renderPluginState(path: string): string {
  const program = ts.createProgram([path], {
    strict: true, types: [], lib: ["lib.es2023.d.ts"], target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  });
  const file = program.getSourceFile(path);
  if (!file) throw new Error(`Missing plugin state contract: ${path}`);
  const checker = program.getTypeChecker();
  const result = ts.transform(file, [context => {
    const expand = (node: ts.Node): ts.Node => {
      if (!ts.isImportTypeNode(node)) return ts.visitEachChild(node, expand, context);
      const shape = checker.typeToTypeNode(checker.getTypeAtLocation(node), undefined,
        ts.NodeBuilderFlags.InTypeAlias | ts.NodeBuilderFlags.NoTruncation);
      if (!shape || !ts.isTypeLiteralNode(shape)) {
        throw new Error(`Cannot inline plugin state type ${node.getText(file)}`);
      }
      return shape;
    };
    return sourceFile => ts.visitEachChild(sourceFile, expand, context);
  }]);
  try {
    return ts.createPrinter().printFile(result.transformed[0]!);
  } finally {
    result.dispose();
  }
}

/** Writes the manifest, the `$.state` contract and `hooks.json`: everything in the plugin that is not a bundle. */
async function stagePlugin(pluginDir: string, version: string): Promise<void> {
  const manifest = JSON.parse(await readFile(join(source, ".claude-plugin/plugin.json"), "utf8")) as Record<string, unknown>;
  await mkdir(join(pluginDir, ".claude-plugin"), { recursive: true });
  await mkdir(join(pluginDir, "hooks"), { recursive: true });
  await mkdir(join(pluginDir, "types"), { recursive: true });
  // The app's version and mod API, as v1's manifest carries them, so setup and doctor read both alike.
  await writeFile(join(pluginDir, ".claude-plugin/plugin.json"), `${JSON.stringify({ ...manifest, name: MODV2_PLUGIN_NAME, version, modApi: MOD_API }, null, 2)}\n`);
  await writeFile(join(pluginDir, "types/index.d.ts"), renderPluginState(stateContract));
  await writeFile(join(pluginDir, "hooks/hooks.json"), `${JSON.stringify({ modules: ["./register.js"] }, null, 2)}\n`);
}

/**
 * Judges the bundle that was just built and writes its verdict beside it. The route check runs over
 * every first-party file esbuild bundled (`src/mod/client.ts` and `src/shared` as well as `src/modv2`),
 * because the bundle is what calls the daemon, wherever a call was written. Throws on a refusal or an
 * oversize bundle; the standalone build and each rebuild of watch mode both end here.
 */
async function verifyBundle(pluginDir: string, metafile: Metafile): Promise<void> {
  const bundled = Object.keys(metafile.inputs)
    .map((input) => resolve(root, input))
    .filter((file) => SOURCE_FILE.test(file) && !file.includes(`${sep}node_modules${sep}`) && file.startsWith(`${root}${sep}`));
  const refused = findDisallowedModCallsIn(root, bundled);
  if (refused.length > 0) {
    throw new Error(`modv2 calls daemon paths outside src/mod/allowed-calls.json: ${refused.map((r) => `${r.path} (${r.file})`).join(", ")}`);
  }
  const bundle = await readFile(join(pluginDir, "hooks/register.js"));
  if (bundle.length > MODV2_BUNDLE_MAX_BYTES) {
    throw new Error(`modv2's hooks/register.js is ${bundle.length} bytes, over the ${MODV2_BUNDLE_MAX_BYTES} it may weigh; Claude Code does not load a hooks module over 1 MiB. Shrink what the mod imports before adding to it.`);
  }
  // The source-aware check above is the proof doctor cannot redo; its verdict travels with the bundle.
  const bundleSha256 = createHash("sha256").update(bundle).digest("hex");
  await writeFile(join(pluginDir, "hooks/mod-calls.json"), `${JSON.stringify({ checked: true, bundleSha256 }, null, 2)}\n`);
}

/** Copies the verified bundle, and the verdict that names it, from the build folder into the plugin the mod loads. */
async function publishBundle(buildDir: string, pluginDir: string): Promise<void> {
  await mkdir(join(pluginDir, "hooks"), { recursive: true });
  await cp(join(buildDir, "hooks"), join(pluginDir, "hooks"), { recursive: true });
}

/**
 * Zod re-exports every locale (`export * as locales`), and a bundle that keeps the `z` namespace keeps
 * all of them: about 290 KB for translations of messages the mod never prints. English is wired in by
 * `locales/en.js` directly, so the namespace is the only thing this empties.
 */
const dropZodLocales: Plugin = {
  name: "drop-zod-locales",
  setup(b) {
    b.onResolve({ filter: /locales\/index\.js$/ }, (args) => (args.importer.includes(`${sep}node_modules${sep}zod${sep}`) ? { path: "zod-locales", namespace: "drop-zod-locales" } : null));
    b.onLoad({ filter: /.*/, namespace: "drop-zod-locales" }, () => ({ contents: "export {};", loader: "js" }));
  },
};

/** Builds the v2 plugin into `pluginDir`, replacing it; with `watch`, keeps rebuilding and re-verifying it on every save. */
export async function buildModV2(pluginDir: string, { watch = false }: { watch?: boolean } = {}): Promise<void> {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };
  await rm(pluginDir, { recursive: true, force: true });
  await stagePlugin(pluginDir, pkg.version);
  // esbuild writes into a folder of its own and the plugin only receives a bundle that passed, so a
  // rejected rebuild in watch mode never replaces the last good `register.js` a session is loading.
  const buildDir = await mkdtemp(join(tmpdir(), "modv2-build-"));

  const options: BuildOptions = {
    absWorkingDir: root,
    entryPoints: {
      register: join(source, "hooks/register.ts"),
      "pulse-dot": join(source, "hooks/pulse-dot.ts"),
      "working-glyph": join(source, "hooks/working-glyph.ts"),
    },
    outdir: join(buildDir, "hooks"),
    bundle: true,
    metafile: true,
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
    plugins: [dropZodLocales],
  };

  if (watch) {
    // Every rebuild is judged as the standalone build is. A refusal is reported and the plugin keeps the
    // last bundle that passed, with the verdict that matches it.
    options.plugins = [dropZodLocales, {
      name: "verify-modv2",
      setup(b) {
        b.onEnd(async (result) => {
          if (result.errors.length > 0 || !result.metafile) return;
          try {
            await verifyBundle(buildDir, result.metafile);
            await publishBundle(buildDir, pluginDir);
            console.log("[dev:modv2] bundle verified");
          } catch (error) {
            console.error(`[dev:modv2] ${error instanceof Error ? error.message : String(error)}`);
          }
        });
      },
    }];
    const ctx = await context(options);
    await ctx.watch();
    // The manifest, the state contract and package.json's version are staged, not bundled, so a change
    // to one restages them.
    const restage = (): void => void stagePlugin(pluginDir, pkg.version).catch((error: unknown) => console.error(`[dev:modv2] restaging failed: ${String(error)}`));
    for (const input of [join(source, ".claude-plugin/plugin.json"), stateContract, join(root, "src/shared/home-dispatch.ts")]) {
      watchFile(input, { interval: 500 }, restage);
    }
    console.log(`[dev:modv2] watching src/modv2; load it with: claude --plugin-dir ${pluginDir}`);
    return;
  }
  const result = await build(options);
  if (!result.metafile) throw new Error("esbuild returned no metafile to judge the bundle by");
  try {
    await verifyBundle(buildDir, result.metafile);
    await publishBundle(buildDir, pluginDir);
  } finally {
    await rm(buildDir, { recursive: true, force: true });
  }
  console.log(`[build:modv2] wrote ${pluginDir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildModV2(DEV_PLUGIN_DIR, { watch: process.argv.includes("--watch") });
}
