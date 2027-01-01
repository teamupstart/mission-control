import { resolve } from "node:path";
import { describeParts } from "../../shared/plugin-api/v1/manifest.ts";
import { isPluginLink, type UiPluginView } from "../../shared/ui-plugins.ts";
import { inspectPluginFolder, PluginFilesError } from "../../server/ui-plugins/files.ts";
import { parseArgs, type FlagSpec } from "../args.ts";
import { daemonCall, DaemonAnswerError } from "../daemon-call.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// Owner: P14. Checks a plugin's folder on this machine, or adds a folder or Git link for the operator to approve.

const FLAGS: readonly FlagSpec[] = [{ name: "json", takesValue: false }];
const ACTIONS = ["check", "add"] as const;

/** Adding reads, copies and reads back up to 25 MB. From a link, the daemon may spend 60 seconds downloading first. */
const ADD_TIMEOUT_MS = 120_000;

interface AddReply {
  plugin?: UiPluginView;
  waiting?: boolean;
  error?: string;
  problems?: string[];
  feature?: string;
}

const list = (lines: readonly string[]): string => lines.map((line) => `  ${line}\n`).join("");

/** The daemon's own checks, run here. Needs no running Mission Control, and changes nothing. */
async function check(io: CliIo, path: string, json: boolean): Promise<number> {
  let folder;
  try {
    folder = await inspectPluginFolder(path);
  } catch (error) {
    if (!(error instanceof PluginFilesError)) throw error;
    if (json) io.stdout(`${JSON.stringify({ ok: false, problems: error.problems, notes: [] })}\n`);
    else io.stderr(`mctl plugin: this folder cannot be added\n${list(error.problems)}`);
    return 1;
  }
  const { manifest, problems, notes } = folder.reading;
  if (json) {
    io.stdout(`${JSON.stringify({
      ok: manifest !== null, problems, notes, manifest, fingerprint: folder.fingerprint, files: folder.files.length, bytes: folder.bytes,
    })}\n`);
    return manifest ? 0 : 1;
  }
  if (!manifest) {
    io.stderr(`mctl plugin: this folder cannot be added\n${list(problems)}`);
    return 1;
  }
  io.stdout(`${manifest.displayName}${manifest.version ? ` ${manifest.version}` : ""} can be added\n`);
  io.stdout(`  Adds: ${describeParts(manifest).join(", ") || "nothing this version can use"}\n`);
  io.stdout(`  Access: ${manifest.access}\n`);
  io.stdout(`  Files: ${folder.files.length}, ${Math.max(1, Math.round(folder.bytes / 1024))} KB\n`);
  if (notes.length > 0) io.stdout(`Notes:\n${list(notes)}`);
  return 0;
}

async function add(io: CliIo, from: string, json: boolean): Promise<number> {
  const response = await daemonCall({
    env: io.env, fetch: io.fetch ?? ((url, init) => fetch(url, init)), path: "/mcp/plugins", method: "POST", body: { path: from }, timeoutMs: ADD_TIMEOUT_MS,
  });
  const reply = await response.json().catch(() => null) as AddReply | null;
  if (!response.ok || !reply?.plugin) {
    if (response.status === 404 && reply?.feature) {
      throw new DaemonAnswerError("plugins are off. Turn Plugins on in Settings > Feature flags");
    }
    const problems = reply?.problems ?? [response.status === 401 ? "the daemon refused this token" : reply?.error ?? `the daemon answered ${response.status}`];
    if (json) io.stdout(`${JSON.stringify({ ok: false, problems })}\n`);
    else io.stderr(`mctl plugin: the plugin was not added\n${list(problems)}`);
    return 1;
  }
  const { plugin, waiting } = reply;
  if (json) io.stdout(`${JSON.stringify({ ok: true, waiting: waiting === true, plugin })}\n`);
  else if (waiting) io.stdout(`Added ${plugin.name}. It does nothing until you approve it in Settings > Plugins in the desktop app.\n`);
  else io.stdout(`${plugin.name} is already approved, and these are the same files.\n`);
  return 0;
}

export const command: CommandSpec = {
  name: "plugin",
  summary: "Check a plugin's folder, or add a plugin for you to approve",
  usage: "mctl plugin <check | add> <folder | link> [--json]",
  details: [
    "check reads the folder and says whether Mission Control can use it. It runs nothing, changes nothing and needs no running Mission Control.",
    "add copies a folder, or downloads an https Git link, into Mission Control, where it waits in Settings > Plugins. Only you can approve it, with a click in the desktop app.",
    "End a link with #branch:folder to choose a branch, tag or full commit, or a folder inside the repository. Put it in quotes.",
    "add needs the Plugins preview, under Settings > Feature flags. --json prints one JSON object.",
  ].join("\n"),
  completion: { flags: FLAGS, positionals: [{ values: ACTIONS }, "file"] },
  owner: "P14",
  implemented: true,
  run: async (args, io) => {
    const usage = (message: string): number => {
      io.stderr(`mctl plugin: ${message}\nusage: ${command.usage}\n`);
      return 2;
    };
    const parsed = parseArgs(args, FLAGS);
    if (!parsed.ok) return usage(parsed.message);
    const { flags, positionals: [action, from, ...rest] } = parsed.args;
    if (action !== "check" && action !== "add") return usage(action === undefined ? "say check or add" : `unknown action ${action}`);
    if (!from) return usage(action === "check" ? "name the plugin's folder" : "name the plugin's folder or Git link");
    if (rest.length > 0) return usage(action === "check" ? "give one folder" : "give one folder or Git link");
    if (action === "check" && isPluginLink(from)) return usage("check reads a folder on this machine. Use add for a link");
    // The daemon runs somewhere else, so it is given a folder's full path.
    const path = isPluginLink(from) ? from : resolve(io.cwd, from);
    try {
      return await (action === "check" ? check : add)(io, path, flags.has("json"));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const message = `${reason}${action === "check" || error instanceof DaemonAnswerError ? "" : " (is the Mission Control daemon running?)"}`;
      if (flags.has("json")) io.stdout(`${JSON.stringify({ ok: false, problems: [message], ...(action === "check" ? { notes: [] } : {}) })}\n`);
      else io.stderr(`mctl plugin: ${message}\n`);
      return 1;
    }
  },
};
