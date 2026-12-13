import type { DetectSpec } from "../types.ts";

/**
 * The Antigravity CLI (`agy`) on the process table.
 *
 * Mission Control runs Gemini sessions on `agy acp` only (decision D5), and those processes are
 * the daemon's own (`daemonOwnedPids`). An `agy` the operator starts in a terminal is still
 * recognised as Gemini, so it is never mistaken for another harness. agy's own subcommands -
 * the ACP server, the model list, the quota read, the login and the updater - are background
 * roles, never sessions.
 */
export const geminiDetect: DetectSpec = {
  commands: ["agy"],
  argvSignatures: [],
  background: {
    subcommands: ["acp", "models", "usage", "login", "update", "changelog", "mcp"],
    flags: [],
  },
};
