import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DAEMON_PROTOCOL_CAPABILITIES, daemonHealthCompatibility } from "@shared/daemon-protocol.ts";
import { daemonBaseUrl, tokenFileCandidates, type DaemonEnv } from "../../mod/daemon-link.ts";
import { daemonCall, readCliToken } from "../daemon-call.ts";
import { MOD_MARKETPLACE, MOD_PLUGIN_NAMES, MOD_VERSIONS, RETIRED_MOD, SHIPPED_MOD, modPluginId, type ModVersion } from "@shared/mod-plugins.ts";
import allowedCalls from "../../mod/allowed-calls.json" with { type: "json" };
import { findClaude, type ClaudeCli } from "../claude-cli.ts";
import { readModVersion } from "../../server/mod-stage.ts";
import type { SetupDeps } from "./context.ts";
import { checkKeys } from "./keys.ts";
import { checkRunPermission } from "./permission.ts";
import { checkRetroSkill } from "./skills.ts";
import { checkForemanLaunchAgent, checkModsCanLoad } from "./mods-checks.ts";
import type { DoctorCheck } from "./types.ts";

/**
 * The checks `mctl doctor` runs and `mctl setup` ends with (spec 7.14, plan 6.5). Every one
 * only reads: it runs `claude` for its listings, asks the daemon for `/api/health`, and reads
 * the staged mod. None changes a setting or spends a model token.
 */

/**
 * Whether `path` (query stripped) is on the allowlist. Written out here rather than imported from
 * `scripts/mod-calls.mjs`, which parses source with the TypeScript compiler and would put it in the
 * `mctl` bundle.
 */
function isAllowedModCall(path: string, allowed: { exact: string[]; prefixes: string[] }): boolean {
  const bare = path.split("?")[0]!;
  return allowed.exact.includes(bare) || allowed.prefixes.some((prefix) => bare.startsWith(prefix));
}

/** `path` as one shell argument: left bare when it is plainly safe, else single-quoted. */
export function shellArg(path: string): string {
  return /^[A-Za-z0-9_/.:@%+=,-]+$/.test(path) ? path : "'" + path.replace(/'/g, "'\\''") + "'";
}

/** The two commands that install the mod by hand, printed whenever setup could not. */
export function recoveryCommands(stateDir: string, claude: string = "claude"): [string, string] {
  return [`${claude} plugin marketplace add ${shellArg(join(stateDir, "mod"))}`, `${claude} plugin install ${modPluginId(SHIPPED_MOD)} --scope user`];
}

/** The command that removes a mod at user scope by hand: the one owner of that text. */
export function uninstallCommand(claude: string, version: ModVersion): string {
  return `${claude} plugin uninstall ${modPluginId(version)} --scope user`;
}

/** How to spell the discovered claude in a command a person pastes: bare when it came from `PATH`, else its quoted path. */
export function claudeCommand(claude: ClaudeCli): string {
  return claude.source === "PATH" ? "claude" : shellArg(claude.path);
}

export interface InstalledMod {
  version: string;
  scope: string;
  enabled: boolean;
  errors: string[];
  /** Where Claude Code unpacked the plugin, when the listing says. */
  installPath: string | null;
}

/** The shipped and the retired mod as one `claude plugin list` shows them. */
export interface InstalledListing {
  mods: Record<ModVersion, InstalledMod | null>;
  /** The shipped mod, `mods[SHIPPED_MOD]`: the one setup installs and doctor judges. */
  mod: InstalledMod | null;
}

/** Both mods as `claude plugin list --json` shows them, each `null` when absent, or an error string. */
export async function readInstalledMod(claude: ClaudeCli, deps: SetupDeps): Promise<InstalledListing | { error: string }> {
  const listing = await deps.exec(claude.path, ["plugin", "list", "--json"], { timeoutMs: 30_000 });
  if (listing.code !== 0) return { error: `\`claude plugin list\` failed: ${listing.stderr.trim() || `exit ${listing.code}`}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(listing.stdout);
  } catch {
    return { error: "`claude plugin list --json` printed something that is not JSON" };
  }
  // A valid JSON value that is not a list (say, an object wrapping one) is a format this check does
  // not understand, not proof that nothing is installed.
  if (!Array.isArray(parsed)) return { error: "`claude plugin list --json` printed JSON that is not a list of plugins" };
  const mods: Record<ModVersion, InstalledMod | null> = { v1: null, v2: null };
  for (const version of MOD_VERSIONS) {
    const id = modPluginId(version);
    // The same plugin may be listed at several scopes. Readiness is the user-scope entry, so it is
    // preferred wherever it sits in the list; another scope's entry is only reported when there is none.
    for (const row of parsed) {
      if (typeof row !== "object" || row === null) continue;
      const entry = row as { id?: unknown; name?: unknown; version?: unknown; scope?: unknown; enabled?: unknown; errors?: unknown; installPath?: unknown };
      if ((entry.id ?? entry.name) !== id) continue;
      // Readiness is never inferred from a missing field: an entry without its scope or enabled state
      // says nothing about either, so it is reported rather than treated as installed.
      if (typeof entry.version !== "string" || typeof entry.scope !== "string" || typeof entry.enabled !== "boolean") {
        return { error: "`claude plugin list --json` lists " + id + " without its version, scope or enabled state" };
      }
      if (entry.errors !== undefined && (!Array.isArray(entry.errors) || !entry.errors.every((error: unknown) => typeof error === "string"))) {
        return { error: "`claude plugin list --json` lists " + id + " with invalid load errors" };
      }
      const mod = { version: entry.version, scope: entry.scope, enabled: entry.enabled, errors: (entry.errors ?? []) as string[], installPath: typeof entry.installPath === "string" && entry.installPath ? entry.installPath : null };
      if (mod.scope === "user") {
        mods[version] = mod;
        break;
      }
      mods[version] ??= mod;
    }
  }
  return { mods, mod: mods[SHIPPED_MOD] };
}

/** Inspect the registered source before installing from the named marketplace. */
export async function readModMarketplace(claude: ClaudeCli, deps: SetupDeps): Promise<{ path: string | null } | { error: string }> {
  const result = await deps.exec(claude.path, ["plugin", "marketplace", "list", "--json"], { timeoutMs: 30_000 });
  if (result.code !== 0) return { error: `Could not list Claude marketplaces: ${result.stderr.trim() || `exit ${result.code}`}` };
  try {
    const rows: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(rows)) throw new Error("not a list");
    const row = rows.find((entry: unknown) => typeof entry === "object" && entry !== null && (entry as { name?: unknown }).name === MOD_MARKETPLACE) as { source?: unknown; path?: unknown } | undefined;
    if (!row) return { path: null };
    if (row.source !== "directory" || typeof row.path !== "string") return { error: "The mission-control marketplace is not registered as a local directory. Remove it before running setup." };
    return { path: row.path };
  } catch {
    return { error: "Could not parse Claude marketplace list." };
  }
}

export async function checkClaude(deps: SetupDeps): Promise<{ check: DoctorCheck; claude: ClaudeCli | null }> {
  const found = await findClaude({ env: deps.env, exec: deps.exec, home: deps.home });
  if (found.claude) {
    return { claude: found.claude, check: { name: "claude", status: "ok", message: `claude ${found.claude.version} at ${found.claude.path} (${found.claude.source})` } };
  }
  return {
    claude: null,
    check: {
      name: "claude",
      status: "fail",
      message: found.rejected.length > 0 ? `no usable claude: ${found.rejected.join("; ")}` : "the claude CLI was not found",
      fix: "Install Claude Code, or set MISSION_CLAUDE_BIN to its path, then run `mctl setup` again.",
    },
  };
}

/** What asking the daemon for `/api/health` produced: its body, or what went wrong. */
export interface HealthReading {
  body: unknown;
  /** Why there is no usable body; `null` when there is one. */
  problem: { kind: "unreachable" | "timeout" | "http" | "not-json"; detail: string } | null;
}

const HEALTH_TIMEOUT_MS = 3000;

function isTimeout(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  return name === "TimeoutError" || name === "AbortError";
}

export async function fetchHealth(deps: SetupDeps): Promise<HealthReading> {
  // One `mctl setup` run reads the daemon from three steps; with a cache they share one answer.
  if (!deps.runCache) return readHealth(deps);
  return (deps.runCache.reading ??= readHealth(deps));
}

async function readHealth(deps: SetupDeps): Promise<HealthReading> {
  let reply: Awaited<ReturnType<SetupDeps["fetch"]>>;
  try {
    reply = await deps.fetch(`${daemonBaseUrl(deps.env)}/api/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
  } catch (error) {
    if (isTimeout(error)) return { body: null, problem: { kind: "timeout", detail: `no answer within ${HEALTH_TIMEOUT_MS / 1000} s` } };
    const cause = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code ?? error.message : String(error);
    return { body: null, problem: { kind: "unreachable", detail: String(cause) } };
  }
  if (!reply.ok) return { body: null, problem: { kind: "http", detail: `HTTP ${reply.status}` } };
  try {
    return { body: await reply.json(), problem: null };
  } catch (error) {
    // The deadline also covers reading the body: a daemon that sent headers and then stalled is slow, not wrong.
    if (isTimeout(error)) return { body: null, problem: { kind: "timeout", detail: `the reply did not finish within ${HEALTH_TIMEOUT_MS / 1000} s` } };
    return { body: null, problem: { kind: "not-json", detail: "the reply was not JSON" } };
  }
}

export function checkDaemon(reading: HealthReading, deps: SetupDeps): DoctorCheck {
  const url = `${daemonBaseUrl(deps.env)}/api/health`;
  const body = reading.body;
  if (typeof body === "object" && body !== null && (body as { service?: unknown }).service === "mission-control") {
    return { name: "daemon", status: "ok", message: `Mission Control answers at ${url}` };
  }
  const problem = reading.problem;
  if (problem === null) {
    return { name: "daemon", status: "fail", message: `${url} answered, but not as Mission Control`, fix: "Another program may be using this port; check MISSION_PORT, then run `mctl doctor` again." };
  }
  if (problem.kind === "unreachable") {
    return { name: "daemon", status: "fail", message: `no Mission Control daemon answered at ${url} (${problem.detail})`, fix: "Start Mission Control (the app, or `npm run dev`), then run `mctl doctor` again." };
  }
  // The daemon is there but unwell: starting it again would not help.
  return { name: "daemon", status: "fail", message: `${url} did not give a usable answer (${problem.detail})`, fix: "Mission Control may be busy or stuck; wait, or restart it, then run `mctl doctor` again." };
}

export function checkFlag(health: unknown): DoctorCheck {
  const verdict = daemonHealthCompatibility(health, DAEMON_PROTOCOL_CAPABILITIES.homeDispatch);
  if (verdict === "compatible") return { name: "flag", status: "ok", message: "the headless-mode preview flag is on" };
  if (verdict === "unreachable") return { name: "flag", status: "fail", message: "the flag cannot be read because the daemon is not answering", fix: "Start Mission Control first." };
  return { name: "flag", status: "fail", message: "the headless-mode preview flag is off", fix: "Turn on `headless-mode` under Settings, Preview features, in Mission Control." };
}

/**
 * Whether the daemon accepts the token the mod will send. The health read is unauthenticated, so
 * a mod reading the wrong state directory passed every other check and then showed "refused the
 * token" in Claude. This asks a `/dispatch/` route, which is the one place the token is checked.
 */
export async function checkToken(health: unknown, deps: SetupDeps): Promise<DoctorCheck> {
  if (daemonHealthCompatibility(health, DAEMON_PROTOCOL_CAPABILITIES.homeDispatch) !== "compatible") {
    return { name: "token", status: "fail", message: "cannot be checked until the daemon answers with the flag on", fix: "Fix the daemon and flag checks first." };
  }
  const env: DaemonEnv = { ...deps.env, MISSION_HOME: deps.stateDir };
  const token = await readCliToken(env);
  const source = env.MISSION_API_TOKEN?.trim() ? "MISSION_API_TOKEN" : tokenFileCandidates(env).join(" or ");
  const fromEnv = Boolean(env.MISSION_API_TOKEN?.trim());
  // MISSION_API_TOKEN wins over the state directory, so pointing MISSION_HOME elsewhere would not change which token is sent.
  const pointState = "Point MISSION_HOME at the state directory the running Mission Control uses, then run `mctl doctor` again.";
  const fromFile = !fromEnv && Boolean(env.MISSION_API_TOKEN_FILE?.trim());
  // A token file override is listed before the state directory's, so it too outranks MISSION_HOME.
  const pointHere = fromEnv
    ? "Unset MISSION_API_TOKEN, or set it to the token the running Mission Control uses, then run `mctl doctor` again."
    : fromFile ? "Unset MISSION_API_TOKEN_FILE, or point it at the token file the running Mission Control uses, then run `mctl doctor` again." : pointState;
  if (!token) return { name: "token", status: "fail", message: `no daemon token in ${source}`, fix: fromFile ? pointHere : pointState };
  let reply: Awaited<ReturnType<SetupDeps["fetch"]>>;
  try {
    reply = await daemonCall({ env, fetch: deps.fetch, path: "/dispatch/inbox?repo=*", timeoutMs: HEALTH_TIMEOUT_MS, token });
  } catch (error) {
    const detail = isTimeout(error) ? `no answer within ${HEALTH_TIMEOUT_MS / 1000} s` : error instanceof Error ? error.message : String(error);
    return { name: "token", status: "fail", message: `the token could not be checked (${detail})`, fix: "Run `mctl doctor` again once Mission Control answers." };
  }
  if (reply.ok) return { name: "token", status: "ok", message: "the daemon accepts the token the mod sends" };
  if (reply.status === 401) return { name: "token", status: "fail", message: `the daemon refused the token in ${source}`, fix: pointHere };
  return { name: "token", status: "fail", message: `the token could not be checked (HTTP ${reply.status})`, fix: "Run `mctl doctor` again; if it repeats, restart Mission Control." };
}

/** `mod-enabled` and `mod-current`, from one listing and the staged `plugin.json`. */
export async function checkInstalled(claude: ClaudeCli, deps: SetupDeps, listing?: Promise<Awaited<ReturnType<typeof readInstalledMod>>>): Promise<DoctorCheck[]> {
  // Inside `mctl setup` the mod step has just read this listing after installing; reuse it.
  const listed = (await listing) ?? deps.runCache?.installed ?? (await readInstalledMod(claude, deps));
  // Replacing an installed build is uninstall then install (a plain install does not replace it), so
  // the by-hand fix for a stale mod starts with the uninstall that `mctl setup` itself runs.
  const bin = claudeCommand(claude);
  const pluginId = modPluginId(SHIPPED_MOD);
  const reinstall = [uninstallCommand(bin, SHIPPED_MOD), ...recoveryCommands(deps.stateDir, bin)].join(" && ");
  // Every outcome reports both mod checks, so a person always sees the same six lines and the
  // "X of N" summary counts the whole set; a check that cannot run says so and fails.
  const cannotCheck = (why: string): DoctorCheck => ({ name: "mod-current", status: "fail", message: "cannot be checked: " + why, fix: "Fix the mod-enabled check first." });
  if ("error" in listed) return [{ name: "mod-enabled", status: "fail", message: listed.error, fix: "Run `mctl setup`." }, cannotCheck("the installed mods could not be listed")];
  const mod = listed.mod;
  if (!mod) return [{ name: "mod-enabled", status: "fail", message: `${pluginId} is not installed`, fix: "Run `mctl setup`." }, cannotCheck("the mod is not installed")];
  const checks: DoctorCheck[] = [];
  const retired = listed.mods[RETIRED_MOD];
  if (retired?.scope === "user") {
    // Both at once run two banners, launchers and dispatch tools; setup uninstalls the retired one.
    const retiredId = modPluginId(RETIRED_MOD);
    checks.push({ name: "mod-enabled", status: "fail", message: `the retired v1 mod ${retiredId} is still installed at user scope beside ${pluginId}`, fix: `Run \`mctl setup\`, which uninstalls it, or by hand: ${uninstallCommand(bin, RETIRED_MOD)}` });
  } else if (mod.enabled && mod.scope === "user" && mod.errors.length > 0) {
    checks.push({ name: "mod-enabled", status: "fail", message: `${pluginId} failed to load: ${mod.errors.join("; ")}`, fix: "Run `mctl setup`." });
  } else if (mod.enabled && mod.scope === "user") {
    checks.push({ name: "mod-enabled", status: "ok", message: `${pluginId} is installed and enabled at user scope` });
  } else {
    checks.push({ name: "mod-enabled", status: "fail", message: `${pluginId} is ${mod.enabled ? "enabled" : "disabled"} at ${mod.scope} scope, not enabled at user scope`, fix: "Run `mctl setup` (disabling the mod in /plugin lasts only until then)." });
  }
  let staged: string;
  try {
    staged = await readModVersion(join(deps.stateDir, "mod"));
  } catch {
    return [...checks, { name: "mod-current", status: "fail", message: `no staged mod at ${join(deps.stateDir, "mod")}`, fix: "Run `mctl setup`." }];
  }
  const marketplace = await readModMarketplace(claude, deps);
  if ("error" in marketplace || marketplace.path !== join(deps.stateDir, "mod")) {
    const detail = "error" in marketplace ? marketplace.error : `the registered marketplace source is ${marketplace.path ?? "missing"}`;
    return [...checks, { name: "mod-current", status: "fail", message: detail, fix: "Run `mctl setup` after correcting the marketplace registration." }];
  }
  checks.push(
    mod.version === staged
      ? { name: "mod-current", status: "ok", message: `the installed mod is ${mod.version}, the staged build` }
      : { name: "mod-current", status: "fail", message: `the installed mod is ${mod.version} but the staged build is ${staged}`, fix: `Run \`mctl setup\`, or by hand: ${reinstall}` },
  );
  return checks;
}

/** The daemon paths a bundle names: string literals that start a `/api/` or `/dispatch/` route. */
export function calledPaths(bundle: string): string[] {
  const found = new Set<string>();
  for (const match of bundle.matchAll(/["'`](\/(?:api|dispatch)\/[^"'`\s${}]*)/g)) found.add(match[1]!);
  return [...found].sort();
}

/**
 * `mod-calls`: the staged bundle reaches only the daemon paths in `src/mod/allowed-calls.json`,
 * and `claude plugin validate` accepts the plugin.
 */
export async function checkModCalls(claude: ClaudeCli | null, deps: SetupDeps): Promise<DoctorCheck> {
  // Inside `mctl setup` the same bytes were just certified before they were published; reuse that verdict.
  if (deps.runCache?.modCalls) return deps.runCache.modCalls;
  return checkModCallsAt(claude, deps, join(deps.stateDir, "mod", MOD_PLUGIN_NAMES[SHIPPED_MOD]));
}

/** The `mod-calls` check for the plugin folder at `pluginDir`: the staged mod, or a copy about to be published. */
export async function checkModCallsAt(claude: ClaudeCli | null, deps: SetupDeps, pluginDir: string): Promise<DoctorCheck> {
  let bundle: string;
  try {
    bundle = await readFile(join(pluginDir, "hooks", "register.js"), "utf8");
  } catch {
    return { name: "mod-calls", status: "fail", message: `no mod bundle at ${pluginDir}`, fix: "Run `mctl setup`." };
  }
  // The literal scan below cannot see a route built at run time, so the build's source-aware check
  // is the proof: the bundle must be exactly the one it passed. Without that record the calls
  // cannot be established, and the check fails rather than pass.
  let record: { checked?: unknown; bundleSha256?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(join(pluginDir, "hooks", "mod-calls.json"), "utf8"));
    // `null`, an array or a scalar parses fine but is no record.
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) record = parsed as typeof record;
  } catch {
    // handled below: no readable record
  }
  const actual = createHash("sha256").update(bundle).digest("hex");
  if (record.checked !== true || record.bundleSha256 !== actual) {
    const why = record.checked === true ? "the staged bundle is not the one the build checked" : "the staged mod has no build-time mod-calls record";
    return { name: "mod-calls", status: "fail", message: why + ", so its daemon calls cannot be established", fix: "Rebuild with `npm run build`, then run `mctl setup`." };
  }
  const paths = calledPaths(bundle);
  const refused = paths.filter((path) => !isAllowedModCall(path, allowedCalls));
  if (refused.length > 0) {
    return { name: "mod-calls", status: "fail", message: `the staged mod calls daemon paths that are not allowed: ${refused.join(", ")}`, fix: "Rebuild with `npm run build`, then run `mctl setup`." };
  }
  if (!claude) {
    return { name: "mod-calls", status: "fail", message: "`claude plugin validate` could not be run because no usable claude was found, so the staged mod was not validated", fix: "Fix the claude check first, then run `mctl doctor` again." };
  }
  {
    const validated = await deps.exec(claude.path, ["plugin", "validate", pluginDir], { timeoutMs: 30_000 });
    if (validated.code !== 0) {
      return { name: "mod-calls", status: "fail", message: `\`claude plugin validate\` refused the staged mod: ${(validated.stderr || validated.stdout).trim()}`, fix: "Rebuild with `npm run build`, then run `mctl setup`." };
    }
  }
  return { name: "mod-calls", status: "ok", message: paths.length > 0 ? `the staged mod calls only these daemon paths, all allowed: ${paths.join(", ")}` : "the staged mod names no daemon paths" };
}

/**
 * Whether a built hooks module exports `register`, the name Claude Code calls: `export { x as register }`
 * counts, `export { register as x }` does not, and an export that only appears in a comment does not.
 * This reads the text rather than parsing it: the CLI bundle carries no JavaScript parser, and the
 * module is the output of `build:modv2`, so the check is for a missing or stale build, not hostile source.
 */
export function exportsRegister(source: string): boolean {
  // Block comments, and line comments that start a line or follow whitespace or a statement end (a
  // `//` inside a URL string follows a colon, so a minified bundle's code is never cut off).
  const code = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[\s;{}])\/\/.*$/gm, "$1");
  if (/\bexport\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+register\b/.test(code)) return true;
  for (const [, list] of code.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const specifier of list!.split(",")) {
      if (specifier.trim().split(/\s+as\s+/).pop() === "register") return true;
    }
  }
  return false;
}

/**
 * `mod-dev`: the folder Claude loads the mod from with `--plugin-dir` holds a plugin whose
 * hooks.json names modules that exist and export `register`. It stands in for the installed-mod checks while
 * `devPluginDir` is set, because nothing is installed then.
 */
export async function checkDevPlugin(pluginDir: string): Promise<DoctorCheck> {
  const fix = "Build the mod (`npm run build:modv2`), then run `mctl setup` again.";
  try {
    await readFile(join(pluginDir, ".claude-plugin", "plugin.json"), "utf8");
    const { modules } = JSON.parse(await readFile(join(pluginDir, "hooks", "hooks.json"), "utf8")) as { modules?: unknown };
    if (!Array.isArray(modules) || modules.length === 0) return { name: "mod-dev", status: "fail", message: `${pluginDir} names no hooks module`, fix };
    for (const name of modules) {
      if (typeof name !== "string" || name === "") return { name: "mod-dev", status: "fail", message: `${pluginDir} names a hooks module that is not a path`, fix };
      const source = await readFile(join(pluginDir, "hooks", name), "utf8");
      if (!exportsRegister(source)) return { name: "mod-dev", status: "fail", message: `${join(pluginDir, "hooks", name)} does not export register`, fix };
    }
  } catch {
    return { name: "mod-dev", status: "fail", message: `no built mod at ${pluginDir}`, fix };
  }
  return { name: "mod-dev", status: "ok", message: `Claude loads the mod from ${pluginDir} with --plugin-dir; the installed mod is left as it is` };
}

/**
 * The checks every doctor run starts with, in order: claude, the daemon, the flag, the token and the
 * mods-can-load family. `modsListing` is the installed-mod listing those last checks read; a run with
 * nothing installed passes `null`. `claude` is returned for the checks that follow.
 */
async function baselineChecks(deps: SetupDeps, modsListing: (claude: ClaudeCli | null) => Parameters<typeof checkModsCanLoad>[2]): Promise<{ checks: DoctorCheck[]; claude: ClaudeCli | null; listing: Parameters<typeof checkModsCanLoad>[2] }> {
  const { check, claude } = await checkClaude(deps);
  const health = await fetchHealth(deps);
  const listing = modsListing(claude);
  return { claude, listing, checks: [check, checkDaemon(health, deps), checkFlag(health.body), await checkToken(health.body, deps), ...(await checkModsCanLoad(claude, deps, listing))] };
}

/** Every kept check, in the order `mctl doctor` prints them. */
export async function runChecks(deps: SetupDeps): Promise<DoctorCheck[]> {
  if (deps.devPluginDir) return runDevChecks(deps, deps.devPluginDir);
  // mods-can-load and mod-enabled need the same installed-mod listing, so it is read once per run.
  // Inside `mctl setup` the mod step's own reading is already in runCache and is used instead.
  // A listing that cannot run (the spawn fails or times out) is an error answer both checks report, never a thrown read.
  const { checks, claude, listing } = await baselineChecks(deps, (found) =>
    found
      ? deps.runCache?.installed
        ? Promise.resolve(deps.runCache.installed)
        : readInstalledMod(found, deps).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
      : null);
  if (claude) checks.push(...(await checkInstalled(claude, deps, listing!)));
  else {
    checks.push({ name: "mod-enabled", status: "fail", message: "cannot be checked without claude", fix: "Fix the claude check first." });
    checks.push({ name: "mod-current", status: "fail", message: "cannot be checked without claude", fix: "Fix the claude check first." });
  }
  checks.push(await checkModCalls(claude, deps));
  checks.push(await checkKeys(deps));
  checks.push(await checkRunPermission(deps, listing ? await listing : undefined));
  checks.push(await checkRetroSkill(deps));
  checks.push(await checkForemanLaunchAgent(deps));
  return checks;
}

/**
 * The checks for a mod loaded with `--plugin-dir`: the same baseline as `runChecks`, minus
 * `mods-can-load` (nothing is installed to load), with `mod-dev` in place of the installed and staged mod checks.
 */
async function runDevChecks(deps: SetupDeps, pluginDir: string): Promise<DoctorCheck[]> {
  // Nothing is installed in dev mode, and the `mods-can-load` row is dropped below, so hand it an
  // answer rather than let it run `claude plugin list` to produce a row nobody reads.
  const { checks } = await baselineChecks(deps, () => Promise.resolve({ mods: { v1: null, v2: null }, mod: null }));
  return [...checks.filter((c) => c.name !== "mods-can-load"), await checkDevPlugin(pluginDir), await checkKeys(deps), await checkRunPermission(deps), await checkRetroSkill(deps), await checkForemanLaunchAgent(deps)];
}
