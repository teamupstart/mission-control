import { MACOS_TERMINAL_ID } from "@shared/terminal.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  EXECUTABLE_IDS,
  type ExecutableId,
} from "@shared/executables.ts";
import { MACOS_TASKPOLICY_PATH } from "../platform/background-qos.ts";
import { executableEnvironmentFor } from "../platform/executable-environment.ts";

export interface ExecutableCandidateContext {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
}

/** One declared configurable external command. */
export interface ExecutableSpec {
  /** Built-in catalog identity, or null for an operator-authored command. */
  id: ExecutableId | null;
  label: string;
  command: string;
  /** Suffix read through MISSION_, FLEET_, then HARNESS_. */
  overrideEnv: string | null;
  /** Historical raw names retained after the prefixed chain. */
  legacyEnv: readonly string[];
  /** Absolute supported locations checked before PATH. */
  candidates: (context: ExecutableCandidateContext) => readonly string[];
  /** Whether the command name is eligible for PATH lookup after absolute candidates. */
  searchPath: boolean;
  /** Prefer the login shell's command selection after explicit operator configuration. */
  preferLoginShellPath?: boolean;
  /** Variables removed from children of this executable. */
  dropEnv: readonly string[];
}

const none = (): readonly string[] => [];
const appCandidates = (appPath: string, executablePath: string) =>
  ({ home, platform }: ExecutableCandidateContext): readonly string[] =>
    executableEnvironmentFor(platform).applicationDirectories(home)
      .map((directory) => join(directory, appPath, executablePath));

function spec(
  id: ExecutableId,
  label: string,
  command: string,
  overrideEnv: string | null,
  options: {
    legacyEnv?: readonly string[];
    candidates?: ExecutableSpec["candidates"];
    dropEnv?: readonly string[];
    searchPath?: boolean;
    preferLoginShellPath?: boolean;
  } = {},
): ExecutableSpec {
  return {
    id,
    label,
    command,
    overrideEnv,
    legacyEnv: options.legacyEnv ?? [],
    candidates: options.candidates ?? none,
    searchPath: options.searchPath ?? true,
    preferLoginShellPath: options.preferLoginShellPath,
    dropEnv: options.dropEnv ?? [],
  };
}

/**
 * The sole registry of configurable production executables.
 *
 * Fixed OS utilities are intentionally absent and declared below. Operator-authored
 * Workflow commands are resolved inside the same environment but are not built-in ids.
 */
export const EXECUTABLE_SPECS = {
  acli: spec("acli", "Atlassian CLI", "acli", "ACLI_BIN"),
  coderabbit: spec("coderabbit", "CodeRabbit", "coderabbit", "CODERABBIT_BIN", {
    candidates: ({ home }) => [join(home, ".local/bin/coderabbit"), join(home, ".coderabbit/bin/coderabbit")],
  }),
  claude: spec("claude", "Claude Code", "claude", "CLAUDE_BIN", {
    legacyEnv: ["FOREMAN_CLAUDE_BIN"],
  }),
  codex: spec("codex", "Codex", "codex", "CODEX_BIN"),
  pi: spec("pi", "Pi", "pi", "PI_BIN"),
  gemini: null, // Retired after sessions and offline jobs both moved to agy.
  // Google's Antigravity CLI. Its installer puts the binary in ~/.local/bin, which a desktop
  // launch's PATH often lacks.
  agy: spec("agy", "Antigravity CLI", "agy", "AGY_BIN", {
    candidates: ({ home }) => [join(home, ".local/bin/agy")],
  }),
  droid: spec("droid", "Factory Droid", "droid", "DROID_BIN", {
    candidates: ({ home }) => [join(home, ".local/bin/droid")],
  }),
  // A discovered shim can shadow the GitHub CLI that the operator actually uses.
  gh: spec("gh", "GitHub CLI", "gh", "GH_BIN", { preferLoginShellPath: true }),
  git: spec("git", "Git", "git", "GIT_BIN"),
  node: spec("node", "Node.js", "node", "NODE_BIN"),
  npm: spec("npm", "npm", "npm", "NPM_BIN"),
  jira: spec("jira", "Jira CLI", "jira", "JIRA_BIN"),
  conductor: spec("conductor", "ai-conductor", "conduct-ts", "CONDUCTOR_BIN"),
  tmux: spec("tmux", "tmux", "tmux", "TMUX_BIN"),
  herdr: spec("herdr", "Herdr", "herdr", "HERDR_BIN", {
    legacyEnv: ["HERDR_BIN"],
    dropEnv: [
      "HERDR_SESSION",
      "HERDR_SOCKET_PATH",
      "HERDR_WORKSPACE_ID",
      "HERDR_TAB_ID",
      "HERDR_PANE_ID",
    ],
  }),
  // Herdr Desktop's window CLI. The app links it into ~/.local/bin, which a daemon launched
  // from the Dock does not have on PATH. A daemon started inside one of its terminals inherits
  // that terminal's identity, and keeping it would make every request on that terminal's behalf.
  "herdr-app": spec("herdr-app", "Herdr Desktop", "herdr-app", "HERDR_APP_BIN", {
    candidates: (context) => [
      join(context.home, ".local/bin/herdr-app"),
      ...appCandidates("Herdr.app", "Contents/MacOS/Herdr")(context),
    ],
    dropEnv: ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE"],
  }),
  "herdr-core": spec("herdr-core", "herdr-core", "hc", "HERDR_CORE_BIN", {
    candidates: ({ home }) => [
      join(home, ".local/bin/hc"),
      join(home, ".local/share/herdr-core/current/Contents/MacOS/herdr-core"),
    ],
    dropEnv: ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE"],
  }),
  cmux: spec("cmux", "cmux", "cmux", "CMUX_BIN", {
    legacyEnv: ["CMUX_BIN"],
    candidates: appCandidates("cmux.app", "Contents/Resources/bin/cmux"),
    dropEnv: ["CMUX_WORKSPACE_ID", "CMUX_SURFACE_ID", "CMUX_TAB_ID"],
  }),
  wezterm: spec("wezterm", "WezTerm", "wezterm", "WEZTERM_BIN", {
    legacyEnv: ["WEZTERM_BIN"],
    candidates: appCandidates("WezTerm.app", "Contents/MacOS/wezterm"),
    dropEnv: ["WEZTERM_UNIX_SOCKET"],
  }),
  ghostty: spec("ghostty", "Ghostty", "ghostty", "GHOSTTY_BIN", {
    legacyEnv: ["GHOSTTY_BIN"],
    candidates: appCandidates("Ghostty.app", "Contents/MacOS/ghostty"),
    searchPath: false,
  }),
  [MACOS_TERMINAL_ID]: spec(MACOS_TERMINAL_ID, "macOS Terminal", "Terminal", "MACOS_TERMINAL_BIN", {
    candidates: ({ platform }) => platform === "darwin" ? [
      "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
      "/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
    ] : [],
    searchPath: false,
  }),
  iterm: spec("iterm", "iTerm2", "iTerm2", "ITERM_BIN", {
    legacyEnv: ["ITERM_BIN"],
    candidates: appCandidates("iTerm.app", "Contents/MacOS/iTerm2"),
    searchPath: false,
  }),
  open: spec("open", "macOS application launcher", "open", "OPEN_BIN", {
    candidates: () => ["/usr/bin/open"],
  }),
  "xdg-settings": spec("xdg-settings", "XDG settings", "xdg-settings", "XDG_SETTINGS_BIN"),
  "gtk-launch": spec("gtk-launch", "GTK application launcher", "gtk-launch", "GTK_LAUNCH_BIN"),
  "xdg-open": spec("xdg-open", "XDG application launcher", "xdg-open", "XDG_OPEN_BIN"),
  plutil: spec("plutil", "Property list utility", "plutil", "PLUTIL_BIN", {
    candidates: () => ["/usr/bin/plutil"],
  }),
  ps: spec("ps", "process status", "ps", "PS_BIN", {
    candidates: ({ platform }) => platform === "darwin" ? ["/bin/ps"] : ["/usr/bin/ps"],
  }),
  lsof: spec("lsof", "open-file inspector", "lsof", "LSOF_BIN", {
    candidates: ({ platform }) => platform === "darwin" ? ["/usr/sbin/lsof"] : [],
  }),
  du: spec("du", "disk usage", "du", "DU_BIN", {
    candidates: ({ platform }) => platform === "darwin" ? ["/usr/bin/du"] : ["/usr/bin/du"],
  }),
  treehouse: spec("treehouse", "Treehouse compatibility CLI", "treehouse", "TREEHOUSE_BIN"),
  // macOS's configuration-profile tool. Read-only here: `profiles status -type enrollment`
  // answers which device management server this Mac is enrolled in, without admin rights.
  profiles: spec("profiles", "macOS configuration profiles", "profiles", "PROFILES_BIN", {
    candidates: () => ["/usr/bin/profiles"],
  }),
} satisfies Record<ExecutableId, ExecutableSpec | null>;

/** Truly fixed OS utilities. They are never searched and must be invoked by this path. */
export const FIXED_OS_EXECUTABLES = {
  env: "/usr/bin/env",
  sh: "/bin/sh",
  // The macOS binary-install bootstrap uses the OS-provided Bash before daemon startup.
  bash: "/bin/bash",
  osascript: "/usr/bin/osascript",
  // The launcher certifies an OS-confined voice process. PATH overrides cannot supply its sandbox.
  macProcessStatus: "/bin/ps",
  sandboxExec: "/usr/bin/sandbox-exec",
  bubblewrap: "/usr/bin/bwrap",
  // Launch Services, which is the only thing that can hand a launch to an app bundle and reveal
  // an instance that is already running rather than starting a second one. Not searched, and
  // deliberately not overridable: the desktop shell uses it before `app.whenReady()`, so there
  // is no locator snapshot yet and nothing to select between.
  open: "/usr/bin/open",
  // Binary update platform checks use the OS tools, never an operator override.
  swVers: "/usr/bin/sw_vers",
  lipo: "/usr/bin/lipo",
  plistBuddy: "/usr/libexec/PlistBuddy",
  // Recursive deletes of operator trees (`util/remove-tree.ts`). Pinned because it is the
  // platform's, with no asar layer, and both platforms ship it here.
  rm: "/bin/rm",
  // `ARG_MAX`, read once so a launch-argument turn one is budgeted against the platform's
  // combined argument-and-environment limit. POSIX names the utility; both platforms ship it here.
  getconf: "/usr/bin/getconf",
  // Spotlight, asked once where a moved app is (`main/mctl-shim.ts`). Pinned because it is the OS's own
  // tool and there is nothing to select between; its absence just means no extra place is tried.
  mdfind: "/usr/bin/mdfind",
  // `mctl open` asks whether the desktop app is running, and hands a link to the default browser
  // on Linux. Both are the OS's own tools at their fixed paths; a missing one means "not running"
  // or "no way to open", and the link is printed instead.
  pgrep: "/usr/bin/pgrep",
  xdgOpen: "/usr/bin/xdg-open",
  // LaunchServices' own listing of running apps and the coalition each one started. The OS's tool at its
  // fixed path, so nothing selects between candidates; a missing or failing one means "unknown", never "empty".
  lsappinfo: "/usr/bin/lsappinfo",
  // macOS background QoS launcher (`taskpolicy -b` / `PRIO_DARWIN_BG`), keeping heavy background
  // agent/check/git subprocesses on E-cores so CPU-bound voice inference retains P-core headroom.
  taskpolicy: MACOS_TASKPOLICY_PATH,
} as const;

export type FixedOsExecutableId = keyof typeof FIXED_OS_EXECUTABLES;

export function executableSpec<Id extends ExecutableId>(id: Id): (typeof EXECUTABLE_SPECS)[Id] {
  return EXECUTABLE_SPECS[id];
}

export function executableSpecForCommand(command: string): ExecutableSpec | null {
  return EXECUTABLE_IDS.map((id) => EXECUTABLE_SPECS[id])
    .find((candidate) => candidate?.command === command) ?? null;
}

export function executableCandidateContext(
  env: NodeJS.ProcessEnv = process.env,
): ExecutableCandidateContext {
  return {
    env,
    home: env.HOME?.trim() || homedir(),
    platform: process.platform,
  };
}
