import * as agents from "./agents.ts";
import * as codex from "./codex.ts";
import * as daemon from "./daemon.ts";
import * as doctor from "./doctor.ts";
import * as flag from "./flag.ts";
import * as keys from "./keys.ts";
import * as mod from "./mod.ts";
import * as permission from "./permission.ts";
import * as repositories from "./repositories.ts";
import * as skills from "./skills.ts";
import * as trust from "./trust.ts";
import type { SetupStep } from "./types.ts";

export type { SetupStep, SetupStepId, SetupStepOptions, SetupStepOwner, SetupStepResult } from "./types.ts";

/**
 * The ordered steps of `mctl setup` (spec 7.14), one file each. After P2 only P14 edits this
 * file; P7 replaces `codex.ts` and P15 replaces `agents.ts`. A stub has `implemented: false`
 * and the runner skips it.
 */
export const SETUP_STEPS: readonly SetupStep[] = [daemon, flag, trust, repositories, skills, mod, keys, permission, agents, codex, doctor];
