import { join } from "node:path";

// Executable environment: where the executable resolver looks, and how it reads PATH from the
// operator's login shell.
//
// The locator owns the ladder's ORDER and provenance (`src/server/executables/locator.ts`); this
// table owns only the platform's LOCATIONS and its PATH read, so a platform whose tools live
// elsewhere, or whose PATH does not come from a POSIX login shell, has one row to fill.
//
// Like `process-lifetime.ts`, this stays a leaf: Node builtins only.
// `test/executable-environment.test.ts` pins the POSIX row.

/** Brackets the PATH a login shell prints, so startup-file output around it is ignored. */
export const LOGIN_SHELL_PATH_MARKER = "__MISSION_PATH__";

/**
 * Brackets one named variable's value in the same read. The name sits between colons, which
 * no variable name contains, so one name's marker is never a prefix of another's (`A` and
 * `A__B` would otherwise collide).
 */
export function loginShellVariableMarker(name: string): string {
  return `__MISSION_VAR:${name}:__`;
}

/**
 * Only plain identifiers reach the shell command, so a name can never be shell syntax. The
 * worktree claim schema already refuses anything else; this is the leaf's own guard.
 */
const SHELL_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface LoginShellPathRead {
  command: string;
  args: readonly string[];
}

export interface ExecutableEnvironmentPlatform {
  /** Roots holding application bundles, whose supported locations are checked before PATH. */
  applicationDirectories(home: string): readonly string[];
  /** Per-user tool and version-manager directories, ranked ahead of every inherited PATH. */
  userToolDirectories(home: string, env: NodeJS.ProcessEnv): readonly string[];
  /** The OS defaults, the ladder's last installed rung. */
  readonly osDefaultDirectories: readonly string[];
  /**
   * The command whose stdout carries the login shell's PATH between two markers, and each
   * requested variable's value between its own pair. With no variables the command is exactly
   * the PATH read, byte for byte.
   */
  loginShellPathRead(env: NodeJS.ProcessEnv, variables?: readonly string[]): LoginShellPathRead;
}

const LOGIN_SHELL_PATH_ARGS = Object.freeze([
  "-ilc",
  `printf '${LOGIN_SHELL_PATH_MARKER}%s${LOGIN_SHELL_PATH_MARKER}' "$PATH"`,
]);

/**
 * The same read with variables appended. Each value is printed with `"$NAME"`, the one
 * spelling fish and POSIX shells share, so asking for a variable cannot turn a login shell
 * that reads PATH today into one that fails to parse. The price is that an empty value and an
 * unset one look the same, and both are reported missing.
 */
function loginShellReadArgs(variables: readonly string[] = []): readonly string[] {
  const names = variables.filter((name) => SHELL_VARIABLE_NAME.test(name));
  if (names.length === 0) return LOGIN_SHELL_PATH_ARGS;
  const reads = names.map((name) => {
    const marker = loginShellVariableMarker(name);
    return `printf '${marker}%s${marker}' "$${name}"`;
  });
  return Object.freeze(["-ilc", [LOGIN_SHELL_PATH_ARGS[1]!, ...reads].join("; ")]);
}

/** The POSIX row: the macOS app roots, Unix version managers, and an interactive login shell. */
export const posixExecutableEnvironment: ExecutableEnvironmentPlatform = {
  applicationDirectories: (home) => ["/Applications", join(home, "Applications")],
  userToolDirectories(home, env) {
    const dataHome = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
    const miseData = env.MISE_DATA_DIR?.trim() || join(dataHome, "mise");
    const miseShims = env.MISE_SHIMS_DIR?.trim() || join(miseData, "shims");
    const asdfData = env.ASDF_DATA_DIR?.trim() || join(home, ".asdf");
    const voltaHome = env.VOLTA_HOME?.trim() || join(home, ".volta");
    return [
      join(home, ".local", "bin"),
      miseShims,
      join(asdfData, "shims"),
      join(voltaHome, "bin"),
      join(home, "go", "bin"),
    ];
  },
  osDefaultDirectories: Object.freeze([
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ]),
  loginShellPathRead: (env, variables) => ({
    command: env.SHELL?.trim() || "/bin/zsh",
    args: loginShellReadArgs(variables),
  }),
};

/**
 * The platform-selection point. A platform whose tools live elsewhere registers its own row
 * here. None does yet, so every platform resolves to the POSIX row.
 */
const byPlatform: Partial<Record<NodeJS.Platform, ExecutableEnvironmentPlatform>> = {};

export function executableEnvironmentFor(platform: NodeJS.Platform): ExecutableEnvironmentPlatform {
  return byPlatform[platform] ?? posixExecutableEnvironment;
}
