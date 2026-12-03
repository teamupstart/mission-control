import { randomBytes } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { APP_BUNDLE_NAME, LEGACY_APP_BUNDLE_NAME } from "@shared/app-naming.mjs";
import { FIXED_OS_EXECUTABLES } from "../server/executables/catalog.ts";
import { integrationRuntime, ownedInvocation } from "./integration-runtime.ts";

/**
 * The `mctl` command for the packaged app (headless mode, spec 7.14): a small shell script at
 * `~/.local/bin/mctl` that runs the app's own bundled `dist/cli/mctl.mjs` with the app binary as
 * Node. It is written only on an explicit request. Nothing calls it at app start or when the flag
 * turns on, and nothing here edits a shell profile.
 *
 * The script finds the app when it runs, not when it was written, so an app update or a move keeps
 * it working. It carries the full owned command as a comment, spelled by `integrationRuntime`, and
 * that line is how a later write proves the file is ours (the way `ownedHook` proves a hook is).
 */

export const MCTL_SHIM_MARKER = "# mission-control-mctl-shim v1";
const OWNED_COMMAND_PREFIX = "# owned-command: ";
const SEARCH_DIRS_PREFIX = "# search-dirs: ";
const MCTL_SCRIPT = join("dist", "cli", "mctl.mjs");

/** What the script prints, and exits 1 on, when no copy of the app can be found. */
export const MCTL_SHIM_MISSING_APP_MESSAGE = "Mission Control.app not found, reinstall it or remove ~/.local/bin/mctl";

export function mctlShimPath(home: string): string {
  return join(home, ".local", "bin", "mctl");
}

/** `value` as one POSIX shell word. */
function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export interface MctlShimSource {
  /** The app binary, `<bundle>/Contents/MacOS/<name>`: the Node that runs `mctl`. */
  executable: string;
  /** The app root, `<bundle>/Contents/Resources/app` when packaged. */
  appRoot: string;
  /** Folders the shim searches for a moved app, after the baked path. Tests replace the defaults. */
  searchDirs?: readonly string[];
}

interface ShimLayout {
  bundle: string;
  executableRel: string;
  scriptRel: string;
  script: string;
}

/** Where `mctl.mjs` sits in this app, or why this is not an app that can host the command. */
function layoutOf(source: MctlShimSource): ShimLayout | { problem: string } {
  const { executable, appRoot } = source;
  if (!isAbsolute(executable) || !isAbsolute(appRoot)) return { problem: "the app's own paths are not known here" };
  const bundle = dirname(dirname(dirname(executable)));
  if (!bundle.endsWith(".app") || !/\.app\/Contents\/MacOS\/[^/]+$/.test(executable)) {
    return { problem: "only the installed Mission Control app can provide the mctl command; this is not a packaged app" };
  }
  const script = join(appRoot, MCTL_SCRIPT);
  const scriptRel = relative(bundle, script);
  if (scriptRel.startsWith("..") || isAbsolute(scriptRel)) return { problem: "the app's mctl bundle is outside the app" };
  if (/[\n\r]/.test(executable + script)) return { problem: "the app's path contains a line break" };
  return { bundle, executableRel: relative(bundle, executable), scriptRel, script };
}

/** Stands for the app bundle in a command spelled once by `integrationRuntime`; the script reads it as `$app`. */
const APP_PLACEHOLDER = "/__mission_app__";

/** The shim's text for this app. Throws when `source` is not a packaged app. */
export function renderMctlShim(source: MctlShimSource): string {
  const layout = layoutOf(source);
  if ("problem" in layout) throw new Error(layout.problem);
  // The ownership comment and the line that runs both come from `integrationRuntime`'s own spelling:
  // the first for the real paths, the second for the same paths under whichever app is found at run time.
  const owned = integrationRuntime(source.executable, "electron").hookCommand(layout.script);
  const atRunTime = integrationRuntime(APP_PLACEHOLDER + "/" + layout.executableRel, "electron")
    .hookCommand(APP_PLACEHOLDER + "/" + layout.scriptRel).split(APP_PLACEHOLDER).join("$app");
  const defaultDirs = source.searchDirs === undefined;
  const dirs = source.searchDirs ?? ["/Applications", "$HOME/Applications"];
  const candidates = [
    shellQuote(layout.bundle),
    ...dirs.flatMap((dir) => [APP_BUNDLE_NAME, LEGACY_APP_BUNDLE_NAME].map((name) =>
      dir.startsWith("$HOME/") ? `"${dir}/${name}"` : shellQuote(join(dir, name)))),
  ];
  const found = [
    '  if [ -f "$app/$EXECUTABLE_REL" ] && [ -x "$app/$EXECUTABLE_REL" ] && [ -f "$app/$SCRIPT_REL" ] && [ -r "$app/$SCRIPT_REL" ]; then',
    `    exec env ${atRunTime} "$@"`,
    "  fi",
  ];
  return [
    "#!/bin/sh",
    MCTL_SHIM_MARKER,
    "# Written by Mission Control. It runs mctl from the installed app. Remove it with: rm ~/.local/bin/mctl",
    OWNED_COMMAND_PREFIX + owned,
    SEARCH_DIRS_PREFIX + (source.searchDirs === undefined ? "default" : JSON.stringify(source.searchDirs)),
    `EXECUTABLE_REL=${shellQuote(layout.executableRel)}`,
    `SCRIPT_REL=${shellQuote(layout.scriptRel)}`,
    "# The app is looked for each run, so an update or a move does not break the command.",
    `for app in ${candidates.join(" ")}; do`,
    ...found,
    "done",
    // Spotlight is the last resort, and only when the default places are in use.
    ...(defaultDirs ? [
      "found=$(mdfind \"kMDItemCFBundleIdentifier == 'com.mission-control.app'\" 2>/dev/null)",
      "OLD_IFS=$IFS",
      "IFS='",
      "'",
      "for app in $found; do",
      ...found.map((line) => (line.includes("exec env") ? "    IFS=$OLD_IFS\n" + line : line)).join("\n").split("\n"),
      "done",
      "IFS=$OLD_IFS",
    ] : []),
    `echo ${shellQuote(MCTL_SHIM_MISSING_APP_MESSAGE)} >&2`,
    "exit 1",
    "",
  ].join("\n");
}

/**
 * The app and search folders a shim's own comments name, but only when the file is exactly the text this
 * module generates for them. A file that keeps the marker and the comments but has anything added,
 * removed or changed is not verified, so it is never reported ready, never accepted as ours and never
 * replaced.
 */
export function verifiedMctlShim(content: string): { executable: string; appRoot: string; searchDirs: readonly string[] | undefined } | null {
  const lines = content.split("\n");
  if (lines[0] !== "#!/bin/sh" || lines[1] !== MCTL_SHIM_MARKER) return null;
  const owned = lines.find((l) => l.startsWith(OWNED_COMMAND_PREFIX));
  const dirsLine = lines.find((l) => l.startsWith(SEARCH_DIRS_PREFIX));
  if (!owned || dirsLine === undefined) return null;
  const invocation = ownedInvocation(owned.slice(OWNED_COMMAND_PREFIX.length));
  if (!invocation || invocation.event || !invocation.script.endsWith("/" + MCTL_SCRIPT.split("\\").join("/"))) return null;
  let searchDirs: readonly string[] | undefined;
  const rawDirs = dirsLine.slice(SEARCH_DIRS_PREFIX.length);
  if (rawDirs !== "default") {
    try {
      const parsed: unknown = JSON.parse(rawDirs);
      if (!Array.isArray(parsed) || !parsed.every((d) => typeof d === "string")) return null;
      searchDirs = parsed as string[];
    } catch {
      return null;
    }
  }
  const source = { executable: invocation.executable, appRoot: dirname(dirname(dirname(invocation.script))), searchDirs };
  try {
    return renderMctlShim(source) === content ? source : null;
  } catch {
    return null;
  }
}

/** Whether `content` is a shim this module wrote, exactly as it would write it. */
export function ownedMctlShim(content: string): boolean {
  return verifiedMctlShim(content) !== null;
}

async function readIfPresent(path: string): Promise<{ content: string } | { other: true } | null> {
  let metadata;
  try {
    metadata = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // A symlink, directory or anything else at the path is somebody else's: it is never followed or replaced.
  if (!metadata.isFile()) return { other: true };
  return { content: await readFile(path, "utf8") };
}

export type InstallMctlShimResult =
  /** `unchanged`: an owned shim was already there and was left exactly as it was. `outdated`: it differs from what would be written now. */
  | { ok: true; path: string; unchanged: boolean; outdated: boolean }
  | { ok: false; reason: "not-an-app" | "not-ours" | "failed"; message: string };

/** What a refusal says, with the file left as it was. */
function notOurs(path: string): InstallMctlShimResult {
  return { ok: false, reason: "not-ours", message: `${path} already exists and Mission Control did not write it, so it was left alone. Move it aside to use the app's mctl.` };
}

/** What is at `path`: nothing, a regular file Mission Control wrote (with its text), or anything else. */
type ShimTarget = "absent" | { owned: string } | "foreign";

async function inspectTarget(path: string): Promise<ShimTarget> {
  let metadata;
  try {
    metadata = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
  if (!metadata.isFile()) return "foreign";
  const content = await readFile(path, "utf8");
  return ownedMctlShim(content) ? { owned: content } : "foreign";
}

/**
 * Puts `sibling` at an empty `path` with a hard link, which fails if anything is there. That is
 * exclusive and atomic: the command appears whole or not at all, and a file that took the path in
 * the meantime is never touched. There is deliberately no way to replace an existing file: a rename
 * over one cannot be made conditional on what it still is, so an owned shim is left in place instead.
 */
async function publishShim(sibling: string, path: string): Promise<"published" | "occupied"> {
  try {
    await link(sibling, path);
    return "published";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "occupied";
    // Some systems answer a different code when the occupant is a directory; anything there is "occupied".
    if (await lstat(path).then(() => true, () => false)) return "occupied";
    throw error;
  }
}

/**
 * Writes `~/.local/bin/mctl` when nothing is there: a sibling file first, then an exclusive publish,
 * so a running `mctl` or a concurrent reader never sees half a script or no script. A shim Mission
 * Control already wrote is left untouched (it finds the app at run time, so an app update or move
 * needs no rewrite; `outdated` says when its text differs from what would be written now, and
 * removing it and installing again refreshes it). Anything else at the path is refused and left alone.
 * `beforePublish` runs after the check and before the publish, for tests.
 */
export async function installMctlShim(options: MctlShimSource & { home: string; beforePublish?: () => Promise<void> }): Promise<InstallMctlShimResult> {
  const layout = layoutOf(options);
  if ("problem" in layout) return { ok: false, reason: "not-an-app", message: layout.problem };
  const path = mctlShimPath(options.home);
  try {
    const text = renderMctlShim(options);
    const target = await inspectTarget(path);
    if (target === "foreign") return notOurs(path);
    if (target !== "absent") return { ok: true, path, unchanged: true, outdated: target.owned !== text };
    await mkdir(dirname(path), { recursive: true });
    const sibling = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      await writeFile(sibling, text, { mode: 0o755, flag: "wx" });
      await options.beforePublish?.();
      // Taken between the check and now: ours (a second install) is fine, anything else is refused.
      if ((await publishShim(sibling, path)) === "occupied") {
        const now = await inspectTarget(path);
        if (now === "foreign" || now === "absent") return notOurs(path);
        return { ok: true, path, unchanged: true, outdated: now.owned !== text };
      }
      return { ok: true, path, unchanged: false, outdated: false };
    } finally {
      await rm(sibling, { force: true }).catch(() => undefined);
    }
  } catch (error) {
    return { ok: false, reason: "failed", message: `could not write ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export type MctlCommandState =
  | { state: "not-installed" }
  /** Something is at the path that cannot be run: a directory, a broken symlink or a file without the execute bit. */
  | { state: "not-runnable"; path: string }
  /** The file could not be inspected (no permission, say), so nothing is known about it. */
  | { state: "unreadable"; path: string; message: string }
  /** A runnable `mctl` that Mission Control did not write comes first, so nothing shows it is the app's command. */
  | { state: "foreign"; path: string }
  /** Our shim is first on PATH, but the app it runs cannot be found, so it would only print the missing-app line. */
  | { state: "app-missing"; path: string }
  | { state: "not-on-path"; path: string; ours: boolean }
  /** Our directory is on PATH, but an earlier entry supplies a different `mctl`. */
  | { state: "shadowed"; path: string; ours: boolean; other: string }
  /** An empty or relative PATH entry comes before ours, so which `mctl` a terminal runs depends on its current folder. */
  | { state: "indeterminate"; path: string; entry: string }
  | { state: "ready"; path: string; ours: boolean };

/** Whether two paths are one file, whatever names or symlinks lead to it. */
function sameFile(a: string, b: string): boolean {
  try {
    const x = statSync(a);
    const y = statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

function runnableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether `path` is a runnable file: false when it is absent or not runnable, and a throw when it cannot be inspected at all. */
function runnableOrAbsent(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether `path` is a readable file (the shim's `-f` and `-r`): false when absent or unreadable, a throw when it cannot be inspected at all. */
function readableFileOrAbsent(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Where the app can be found, as the shim looks: the bundle it was written for, the usual folders, then Spotlight. */
export interface ShimAppSearch {
  /** Folders searched under both bundle names. Default `/Applications` and `~/Applications`. Giving them turns Spotlight off. */
  searchDirs?: readonly string[];
}

function spotlightApps(): Promise<string[]> {
  return new Promise((resolveApps) => {
    const executable = FIXED_OS_EXECUTABLES.mdfind;
    execFile(executable, ["kMDItemCFBundleIdentifier == 'com.mission-control.app'"], { timeout: 5000 }, (error, stdout) => {
      resolveApps(error ? [] : stdout.split("\n").filter((line) => line !== ""));
    });
  });
}

/**
 * Whether the app a verified shim runs can be found, answered from the shim's text and the file
 * system and never by running the shim. The same places are tried as the script tries, in the same
 * order. Throws when a place cannot be inspected (no permission, say), which is not the same as absent.
 */
async function shimFindsApp(content: string, home: string, search: ShimAppSearch): Promise<boolean> {
  const verified = verifiedMctlShim(content);
  if (!verified) return false;
  const layout = layoutOf({ executable: verified.executable, appRoot: verified.appRoot });
  if ("problem" in layout) return false;
  // A place that cannot be inspected is remembered, and the search goes on: the script would skip it and
  // run a healthy copy further along. The error is reported only if nothing works.
  let inspectionError: unknown = null;
  const works = (app: string): boolean => {
    try {
      return runnableOrAbsent(join(app, layout.executableRel)) && readableFileOrAbsent(join(app, layout.scriptRel));
    } catch (error) {
      inspectionError ??= error;
      return false;
    }
  };
  const recorded = verified.searchDirs?.map((dir) => (dir.startsWith("$HOME/") ? join(home, dir.slice("$HOME/".length)) : dir));
  const dirs = search.searchDirs ?? recorded ?? ["/Applications", join(home, "Applications")];
  const candidates = [layout.bundle, ...dirs.flatMap((dir) => [APP_BUNDLE_NAME, LEGACY_APP_BUNDLE_NAME].map((name) => join(dir, name)))];
  if (candidates.some(works)) return true;
  // Spotlight is the last resort, and only when the default places are in use, as in the script.
  if (search.searchDirs === undefined && verified.searchDirs === undefined && (await spotlightApps()).some(works)) return true;
  if (inspectionError !== null) throw inspectionError;
  return false;
}

/**
 * Whether `~/.local/bin/mctl` exists, can be run, and is the `mctl` the login shell's PATH reaches
 * first. A file that cannot run, or one an earlier PATH entry shadows, is never reported as ready.
 */
export async function mctlCommandState(options: { home: string; loginPath: string; app?: ShimAppSearch }): Promise<MctlCommandState> {
  const path = mctlShimPath(options.home);
  let found: Awaited<ReturnType<typeof readIfPresent>>;
  try {
    found = await readIfPresent(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "error";
    return { state: "unreadable", path, message: path + " could not be inspected (" + code + ")" };
  }
  if (!found) return { state: "not-installed" };
  if (!runnableFile(path)) return { state: "not-runnable", path };
  const ours = "content" in found && ownedMctlShim(found.content);
  // The first PATH entry holding a runnable `mctl` is the one a shell would run. An empty or relative
  // entry means the current folder of the terminal, which is not known here: if one comes before ours,
  // nothing can be said about which `mctl` wins.
  let unresolved: string | null = null;
  for (const entry of options.loginPath.split(delimiter)) {
    if (entry === "" || !isAbsolute(entry)) {
      unresolved ??= entry;
      continue;
    }
    const candidate = join(resolve(entry), "mctl");
    if (!runnableFile(candidate)) continue;
    // The same file reached through a different name (a symlinked folder on PATH, say) is still ours.
    if (!sameFile(candidate, path)) return { state: "shadowed", path, ours, other: candidate };
    if (!ours) return { state: "foreign", path };
    if (unresolved !== null) return { state: "indeterminate", path, entry: unresolved };
    try {
      return (await shimFindsApp("content" in found ? found.content : "", options.home, options.app ?? {})) ? { state: "ready", path, ours } : { state: "app-missing", path };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "error";
      return { state: "unreadable", path, message: `the app that ${path} runs could not be inspected (${code})` };
    }
  }
  return { state: "not-on-path", path, ours };
}

/** The line a person adds to their shell profile when `~/.local/bin` is not on PATH. This module never writes it. */
export const MCTL_PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';
