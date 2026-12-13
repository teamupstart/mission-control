import type { BinSpec } from "../types.ts";
import { executableSpec } from "../../executables/catalog.ts";

/**
 * The Antigravity CLI (`agy`), which every Gemini session runs on. Resolved exclusively through
 * `ExecutableLocator` (`MISSION_AGY_BIN`, then `~/.local/bin/agy`). The retired `gemini`
 * executable id stays in the catalog for the offline runner until it moves to agy.
 */
const declared = executableSpec("agy");
export const geminiBin: BinSpec = {
  env: declared.overrideEnv!,
  legacyEnv: declared.legacyEnv,
  command: declared.command,
};
