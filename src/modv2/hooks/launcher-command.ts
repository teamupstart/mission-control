import { HOME_DISPATCH_OFFERED_KINDS } from "@shared/dispatch-options.ts";
import type { TaskKind } from "@shared/types.ts";
import type { DaemonResult } from "../../mod/client.ts";
import { DISPATCH_COMMAND } from "../../mod/constants.ts";
import { unreachableLine } from "../../mod/flows/dispatch.ts";
import { kindFor } from "./launcher-tool.ts";

/**
 * `/mission-dispatch` for modv2: the same name and arguments as v1's command, opening v2's launcher
 * (the menu or the steps) at any point in the session instead of v1's dialogs. Pure, so the
 * parsing and every line the person is told are tested without the engine.
 *
 * | Arguments              | Does                                                            |
 * | none                   | The launcher's menu                                             |
 * | `{kind}`               | That kind's steps; the prompt is the description                |
 * | `{kind} {text}`        | That kind's steps, with the text in the prompt to send          |
 * | `inbox`, `check`       | Opens and focuses the inbox pane                                |
 * | `pane`                 | Shows or hides the inbox pane                                   |
 * | any other text         | A brief: the recommended kind's steps, with the text in the prompt |
 *
 * A pane word counts only when it is the whole argument, so `check the flaky logs` is a brief.
 * The menu and the steps belong to the Headless mode preview flag; the inbox words do not.
 */

export const LAUNCHER_COMMAND = {
  name: DISPATCH_COMMAND,
  description: "Dispatch a task to Mission Control, or open its inbox",
  argumentHint: "[kind] [what to do] | inbox | check | pane",
  // The menu, the steps and the inbox are all drawn at the terminal.
  isTerminalOnly: true,
} as const;

/**
 * `/mission-control-dispatch`: the same launcher, named like the other `/mission-control-*` commands.
 * Both names ride on Headless mode alone: the daemon refuses the registration with that flag off,
 * so either works as soon as setup has installed the mod. It takes the same arguments.
 */
export const CONTROL_DISPATCH_COMMAND = {
  name: "mission-control-dispatch",
  description: "Open the Mission Control task launcher, or dispatch a task",
  argumentHint: LAUNCHER_COMMAND.argumentHint,
  isTerminalOnly: true,
} as const;

export type LauncherCommand =
  | { type: "launcher"; kind?: TaskKind; words?: string }
  | { type: "inbox" }
  | { type: "pane" };

function kindNamed(word: string): TaskKind | undefined {
  const wanted = word.toLowerCase();
  return HOME_DISPATCH_OFFERED_KINDS.find((kind) => kind === wanted);
}

export function parseLauncherCommand(args: string): LauncherCommand {
  const text = args.trim();
  if (text === "") return { type: "launcher" };
  const words = text.split(/\s+/);
  const first = words[0]!;
  if (words.length === 1) {
    const lowered = first.toLowerCase();
    if (lowered === "inbox" || lowered === "check") return { type: "inbox" };
    if (lowered === "pane") return { type: "pane" };
  }
  const kind = kindNamed(first);
  if (kind) {
    const rest = text.slice(first.length).trim();
    return rest === "" ? { type: "launcher", kind } : { type: "launcher", kind, words: rest };
  }
  return { type: "launcher", kind: kindFor(undefined, text), words: text };
}

/**
 * The flag is off: said plainly, never bypassed, with where to turn it on. The retry names no one way
 * in, because `/mission-dispatch` and the `ctrl+x d` shortcut both answer with it.
 */
export const LAUNCHER_FLAG_OFF = "The Mission Control launcher is a preview that is turned off. Turn on Headless mode in Mission Control under Settings > Feature flags (or, if it is already on, this daemon is older than the mod, so use `/mission-control-dispatch`), then try again.";
/** The steps or a start under way already hold the keys. Worded for the command and the shortcut alike. */
export const LAUNCHER_BUSY = "A Mission Control task is already open above the prompt. Press Enter to send it or Esc to drop it, then try again.";
/** No launcher is wired in this session (not interactive, or the session ended under the command). */
export const LAUNCHER_UNAVAILABLE = "The Mission Control launcher is not available in this session.";

/** The line for a registration that did not answer, in v1's words for the same failures. */
export function registrationFailedLine(result: Exclude<DaemonResult<unknown>, { kind: "ok" }>): string {
  if (result.kind === "error") return result.message ?? `Mission Control could not open the launcher (HTTP ${result.status}).`;
  return unreachableLine({ ok: false, kind: result.kind });
}
