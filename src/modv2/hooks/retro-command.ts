/**
 * `/mission-retro`: run a retro for the worker the inbox is following, or ask which task when none is.
 * It works for any task, offered or not, and lives behind the Headless mode preview like the rest of
 * the pane. Pure words only, so every line the person is told is tested without the engine.
 */
export const RETRO_COMMAND = {
  name: "mission-retro",
  description: "Run a retro for the worker you are following, or pick a task",
  // The pane is drawn at the terminal.
  isTerminalOnly: true,
} as const;

/** The flag is off: said plainly, never bypassed, with where to turn it on. */
export const RETRO_FLAG_OFF =
  "Running a retro from Claude Code is part of Headless mode, a preview that is turned off. Turn it on in Mission Control under Settings > Feature flags, or run `mctl setup`, then try again.";
/** No inbox is wired in this session (not interactive, or it ended under the command). */
export const RETRO_UNAVAILABLE = "Running a retro needs an interactive Claude Code session.";
