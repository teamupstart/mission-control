import { execFile, spawn } from "node:child_process";
import { APP_EXECUTABLE_NAME } from "../../shared/app-naming.mjs";
import { FIXED_OS_EXECUTABLES } from "../../server/executables/catalog.ts";
import type { CliIo, LinkOpener } from "../commands/types.ts";

/**
 * The real `LinkOpener`: what this machine can do with a link. The desktop app is macOS only, so
 * elsewhere it is never "running". Only macOS and Linux open a browser; on any other platform the
 * link is printed. A remote shell, or a Linux session with no display, has nothing that could show
 * a page to the person typing, so it opens nothing and the command prints the link. Every process
 * is started without a shell, with the link as one argument.
 */

type Run = (executable: string, args: readonly string[]) => Promise<{ ok: boolean; stdout: string }>;

/** A short query whose answer is its output: it must finish, and is killed if it does not. */
const run: Run = (executable, args) =>
  new Promise((resolve) => {
    execFile(executable, [...args], { timeout: 5000 }, (error, stdout) => resolve({ ok: error === null, stdout: String(stdout) }));
  });

/**
 * How long a launcher may run before it counts as having handed the link over. `xdg-open` can stay
 * alive until the browser it started exits, so waiting for it to finish would kill it and report a
 * failure for a page that is already open. A launcher that fails does so at once.
 */
export const LAUNCH_HANDOFF_MS = 1500;

/** Starts a launcher and answers whether it took the link, without waiting for the program it started. */
export const launchLink: Run = (executable, args) =>
  new Promise((resolve) => {
    const child = spawn(executable, [...args], { stdio: "ignore", detached: true });
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      child.unref();
      resolve({ ok, stdout: "" });
    };
    const timer = setTimeout(() => done(true), LAUNCH_HANDOFF_MS);
    child.once("error", () => done(false));
    child.once("exit", (code) => done(code === 0));
  });

/**
 * The app's own executable, with or without arguments after it (`--enable-logging`), and not its
 * helper processes (`Mission Control Helper`), whose name continues past the executable's.
 */
const APP_PROCESS = `/Contents/MacOS/${APP_EXECUTABLE_NAME}( -|$)`;

/** The app bundle of a `pgrep -fl` line, such as `/Applications/Agent Mission Control.app`. */
export function bundleOf(pgrepLine: string): string | null {
  const match = new RegExp(`^\\d+\\s+(.*?\\.app)${APP_PROCESS}`).exec(pgrepLine.trim());
  return match ? match[1]! : null;
}

/** True in a shell reached over SSH, whose browser or app would open on the other machine. */
export function isRemoteShell(env: CliIo["env"]): boolean {
  return [env.SSH_CONNECTION, env.SSH_CLIENT, env.SSH_TTY].some((value) => (value ?? "") !== "");
}

/** Whether a graphical session exists on this platform, as far as the environment says. */
export function hasDisplay(env: CliIo["env"], platform: NodeJS.Platform): boolean {
  if (platform === "darwin") return true;
  if (platform !== "linux") return false;
  return (env.DISPLAY ?? "") !== "" || (env.WAYLAND_DISPLAY ?? "") !== "";
}

export function systemOpener(
  env: CliIo["env"],
  platform: NodeJS.Platform = process.platform,
  exec: Run = run,
  start: Run = launchLink,
): LinkOpener {
  const remote = isRemoteShell(env);
  const bundleRunning = async (): Promise<string | null> => {
    if (platform !== "darwin" || remote) return null;
    const found = await exec(FIXED_OS_EXECUTABLES.pgrep, ["-fl", APP_PROCESS]);
    if (!found.ok) return null;
    for (const line of found.stdout.split("\n")) {
      const bundle = bundleOf(line);
      if (bundle !== null) return bundle;
    }
    return null;
  };
  const canBrowse = !remote && hasDisplay(env, platform);
  return {
    desktopRunning: async () => (await bundleRunning()) !== null,
    openInDesktop: async (link, ack) => {
      const bundle = await bundleRunning();
      if (bundle === null) return false;
      // The word rides in the query, before the hash the dashboard routes on.
      const carried = new URL(link);
      carried.searchParams.set("ack", ack);
      return (await start(FIXED_OS_EXECUTABLES.open, ["-a", bundle, carried.toString()])).ok;
    },
    canOpenBrowser: () => canBrowse,
    openInBrowser: async (link) => {
      if (!canBrowse) return false;
      if (platform === "darwin") return (await start(FIXED_OS_EXECUTABLES.open, [link])).ok;
      if (platform === "linux") return (await start(FIXED_OS_EXECUTABLES.xdgOpen, [link])).ok;
      return false;
    },
  };
}
