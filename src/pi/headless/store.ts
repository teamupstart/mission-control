import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolveStateDir } from "@shared/harness-runtime.mjs";
import { parseOverrides, type VisibilityOverrides } from "../../modv2/hooks/visibility.ts";

/**
 * Where the Pi extension keeps the person's `/mission-control` choices across sessions, as modv2
 * keeps them in Claude Code's plugin store: one small JSON file in the Mission Control state
 * directory, so a dev stack (`MISSION_HOME=.dev-state`) keeps its own. Pi has no store for
 * extensions, and the daemon is not asked: a preference is the client's.
 */
export interface OverridesStore {
  read(): VisibilityOverrides;
  write(overrides: VisibilityOverrides): void;
}

export function overridesPath(env: Readonly<Record<string, string | undefined>>): string {
  return join(resolveStateDir(env, env.HOME ?? homedir()), "pi", "headless-visibility.json");
}

export function fileOverridesStore(path: string): OverridesStore {
  return {
    read() {
      try {
        return parseOverrides(JSON.parse(readFileSync(path, "utf8")));
      } catch {
        return {};
      }
    },
    write(overrides) {
      mkdirSync(dirname(path), { recursive: true });
      const staged = `${path}.${process.pid}.tmp`;
      writeFileSync(staged, `${JSON.stringify(overrides)}\n`);
      renameSync(staged, path);
    },
  };
}
