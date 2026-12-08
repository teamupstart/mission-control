import type { BinSpec } from "../types.ts";
import { executableSpec } from "../../executables/catalog.ts";

/** The `gemini` CLI. Resolved exclusively through `ExecutableLocator` (`MISSION_GEMINI_BIN`). */
const declared = executableSpec("gemini");
export const geminiBin: BinSpec = {
  env: declared.overrideEnv!,
  legacyEnv: declared.legacyEnv,
  command: declared.command,
};
