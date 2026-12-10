import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  SHAPING_LIMITS, ShaperManifestSchema, ShaperSchema, shapingViewRevision, stripManifestFields,
  type Shaper,
} from "../../shared/shaping.ts";
import { dryRunShaper, readShaping, sendsCallerUser, writeShaping, type ShapingDeps } from "../shaping.ts";
import { resolveRepoRoot } from "../trust.ts";
import { resolveDeps } from "./context.ts";
import type { SetupStepOptions, SetupStepResult } from "./types.ts";

export const id = "shapers" as const;
export const owner = "P14" as const;
export const implemented = true;

/** The prompt a setup dry run sends, so a server that logs calls can tell this one from a task. */
export const DRY_RUN_PROMPT = "Mission Control setup check: answer as you would for a task in this repository.";

/** One manifest read from `--shapers`, as the shaper it registers, with the file it came from for messages. */
export interface LoadedManifest {
  file: string;
  shaper: Shaper;
}

/** What became of one manifest. `on` is the only outcome that leaves the shaper running. */
export interface ShaperInstall {
  id: string;
  on: boolean;
  detail: string;
}

/**
 * `mctl setup --shapers <path>`: registers every shaper manifest at the path, dry-runs each against
 * the repository setup was run from, and switches on each one whose dry run is `ok`. A replacement
 * is always written, and the daemon stores every replacement off, so a shaper that fails its dry
 * run is left registered and off and the step fails with what to do. Without `--shapers` there is
 * nothing to register, which is a skip: the flag step has already turned task shaping on.
 */
export async function run(options: SetupStepOptions): Promise<SetupStepResult> {
  if (options.shapers === undefined) {
    return { id, status: "skipped", message: "no shapers to register; `mctl setup --shapers <path>` adds them" };
  }
  if (!options.cwd) return { id, status: "failed", message: "run `mctl setup --shapers <path>` from a terminal, inside a repository" };
  const deps = resolveDeps(options.deps);
  const repoRoot = await resolveRepoRoot(deps.exec, options.cwd);
  if (!repoRoot) {
    return { id, status: "failed", message: `${options.cwd} is not in a git repository, and each shaper is dry-run against one; run \`mctl setup --shapers <path>\` from inside a repository` };
  }
  const loaded = await loadManifests(resolve(options.cwd, options.shapers));
  if (!loaded.ok) return { id, status: "failed", message: loaded.message };

  // The daemon's own state directory decides which token and port apply, as the flag step does.
  const api: ShapingDeps = { env: { ...deps.env, MISSION_HOME: deps.stateDir }, fetch: deps.fetch };
  try {
    const caller = await declareCaller(api, loaded.manifests, options.caller);
    if (!caller.ok) return { id, status: "failed", message: caller.message };
    const installs: ShaperInstall[] = [];
    for (const { shaper } of loaded.manifests) installs.push(await install(api, shaper, repoRoot, caller.wasOn));
    const off = installs.filter((entry) => !entry.on);
    const lines = [...(caller.note ? [caller.note] : []), ...installs.map((entry) => `${entry.id} ${entry.detail}`)];
    if (off.length === 0) return { id, status: "ok", message: lines.join("; ") };
    return {
      id, status: "failed",
      message: `${lines.join("; ")}. Fix what the dry run reports (a remote server may need its VPN), then run \`mctl setup --shapers ${options.shapers}\` again`,
    };
  } catch (error) {
    return { id, status: "failed", message: `could not register shapers: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * The manifests at `path`: the file itself, or in a folder every `*.json` file and every
 * subfolder's `shaper.json` (the layout of the shapers folder), in name order. All of them parse,
 * with distinct ids, or none is used, so a typo never registers half a set.
 */
export async function loadManifests(path: string): Promise<{ ok: true; manifests: LoadedManifest[] } | { ok: false; message: string }> {
  let files: string[];
  try {
    files = (await stat(path)).isDirectory() ? await manifestFiles(path) : [path];
  } catch {
    return { ok: false, message: `${path} is not a file or folder on this machine` };
  }
  if (files.length === 0) return { ok: false, message: `${path} holds no shaper manifest (a *.json file, or a folder with shaper.json)` };
  if (files.length > SHAPING_LIMITS.shapers) return { ok: false, message: `${path} holds ${files.length} manifests; at most ${SHAPING_LIMITS.shapers} shapers can be registered` };
  const manifests: LoadedManifest[] = [];
  for (const file of files) {
    const parsed = await readManifest(file);
    if (!parsed.ok) return { ok: false, message: `${file}: ${parsed.message}` };
    const twin = manifests.find((entry) => entry.shaper.id === parsed.shaper.id);
    if (twin) return { ok: false, message: `${file} and ${twin.file} both declare the shaper id ${parsed.shaper.id}` };
    manifests.push({ file, shaper: parsed.shaper });
  }
  return { ok: true, manifests };
}

async function manifestFiles(folder: string): Promise<string[]> {
  const entries = (await readdir(folder, { withFileTypes: true }))
    .filter((entry) => !entry.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name));
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".json")) files.push(join(folder, entry.name));
    else if (entry.isDirectory()) {
      const inner = join(folder, entry.name, "shaper.json");
      if (await stat(inner).then((s) => s.isFile(), () => false)) files.push(inner);
    }
  }
  return files;
}

/**
 * One manifest, checked twice: as a manifest, then, without the fields only a folder manifest may
 * carry, as a registered shaper. The second check refuses what registration would (a `./` command,
 * which only resolves inside a shapers-folder entry) before anything is sent.
 */
async function readManifest(file: string): Promise<{ ok: true; shaper: Shaper } | { ok: false; message: string }> {
  let text: string;
  try {
    if ((await stat(file)).size > SHAPING_LIMITS.entryJsonBytes) return { ok: false, message: `over ${SHAPING_LIMITS.entryJsonBytes / 1024} KiB` };
    text = await readFile(file, "utf8");
  } catch (error) {
    return { ok: false, message: `cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  }
  let json: unknown;
  try { json = JSON.parse(text); } catch { return { ok: false, message: "is not JSON" }; }
  const manifest = ShaperManifestSchema.safeParse(json);
  if (!manifest.success) return { ok: false, message: `is not a shaper manifest: ${firstIssue(manifest.error.issues)}` };
  const shaper = ShaperSchema.safeParse(stripManifestFields(manifest.data));
  if (!shaper.success) return { ok: false, message: `cannot be registered: ${firstIssue(shaper.error.issues)}` };
  return { ok: true, shaper: shaper.data };
}

/** The first issue's path and message only: the schemas name a refused header, never its value. */
function firstIssue(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): string {
  const issue = issues[0]!;
  return `${issue.path.length ? issue.path.map(String).join(".") + ": " : ""}${issue.message}`;
}

/**
 * Keeps a declared caller identity, else declares `--caller`. With neither, a manifest that sends
 * `{caller.user}` would fail every call, so the step stops and names the flag rather than guess.
 * Also answers which ids were switched on before this run, so a replacement that leaves one off
 * can say so.
 */
async function declareCaller(
  api: ShapingDeps,
  manifests: readonly LoadedManifest[],
  requested: string | undefined,
): Promise<{ ok: true; note: string | null; wasOn: ReadonlySet<string> } | { ok: false; message: string }> {
  const { config } = await readShaping(api);
  const wasOn = new Set(Object.entries(config.overrides).filter(([, on]) => on).map(([shaperId]) => shaperId));
  const declared = config.caller.user.trim();
  const wanted = requested?.trim() ?? "";
  if (declared) {
    const note = wanted && wanted !== declared
      ? `kept the declared caller ${declared}; change it in Settings > Task shaping to use ${wanted}`
      : null;
    return { ok: true, note, wasOn };
  }
  if (wanted) {
    await writeShaping(api, { kind: "settings", caller: { user: wanted } });
    return { ok: true, note: `declared the caller ${wanted}`, wasOn };
  }
  const needing = manifests.filter(({ shaper }) => sendsCallerUser(shaper)).map(({ shaper }) => shaper.id);
  if (needing.length > 0) {
    return { ok: false, message: `${needing.join(", ")} send {caller.user}, and no caller identity is declared; run \`mctl setup --shapers <path> --caller <your username>\`` };
  }
  return { ok: true, note: null, wasOn };
}

/**
 * Replace, dry-run, then switch on, each step bound to the revision the replacement produced, so a
 * definition another window writes meanwhile is never run or switched on under this one's name.
 */
async function install(api: ShapingDeps, shaper: Shaper, repository: string, wasOn: ReadonlySet<string>): Promise<ShaperInstall> {
  const shaperId = shaper.id;
  const switchedOff = wasOn.has(shaperId) ? " (it was on; replacing it switched it off)" : "";
  let expect: string | null;
  try {
    const written = await writeShaping(api, { kind: "upsert", shaper });
    expect = shapingViewRevision(written.config, shaperId);
  } catch (error) {
    return { id: shaperId, on: false, detail: `was refused: ${error instanceof Error ? error.message : String(error)}` };
  }
  const bound = expect === null ? {} : { expect };
  const run = await dryRunShaper(api, { id: shaperId, repository, prompt: DRY_RUN_PROMPT, ...bound });
  const own = run.summary.shapers.find((entry) => entry.id === shaperId);
  if (!own || own.outcome !== "ok") {
    const outcome = own ? `${own.outcome}${own.reason ? `: ${own.reason}` : ""}` : "gave no outcome";
    return { id: shaperId, on: false, detail: `is registered and off: its dry run in ${basename(repository)} was ${outcome}${switchedOff}` };
  }
  await writeShaping(api, { kind: "enable", id: shaperId, enabled: true, ...bound });
  return { id: shaperId, on: true, detail: `is on (dry run ok, ${own.entries} ${own.entries === 1 ? "entry" : "entries"})` };
}
