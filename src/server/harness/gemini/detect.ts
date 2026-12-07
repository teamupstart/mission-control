import type { DetectSpec } from "../types.ts";

/**
 * Google Gemini CLI (`@google/gemini-cli`) on the process table.
 *
 * Interactive terminal sessions show up as `gemini` or a `node` invocation running
 * `@google/gemini-cli`. Background ACP servers (`--acp` / `--experimental-acp`)
 * and MCP subcommands (`mcp`) are excluded so they never appear as phantom terminal
 * cards. One-shot headless invocations (`gemini -p`) spawned by the daemon are
 * excluded by daemon descent (`daemonOwnedPids`) and detached TTY-less execution,
 * matching Claude Code and Pi rather than listing foreground prompt flags as
 * background roles.
 */
export const geminiDetect: DetectSpec = {
  commands: ["gemini"],
  argvSignatures: ["@google/gemini-cli", "gemini-cli/dist/index.js"],
  background: {
    subcommands: ["mcp"],
    flags: ["--acp", "--experimental-acp"],
  },
};
