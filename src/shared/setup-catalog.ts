import { ENTERPRISE_PACKAGES_FLAG, type RecommendedPackageView } from "./enterprise-packages.ts";
import { MACOS_TERMINAL_ID } from "./terminal.ts";
import { z } from "zod";
import {
  ENVIRONMENT_CHECK_IDS,
  type EnvironmentCheckId,
} from "./environment-checks.ts";
import type { PipelineProviderId } from "./pipeline.ts";
import type { FeatureFlagId } from "./feature-flags.ts";
import {
  FACTORY_DROID_PREVIEW_FLAG_ID, GEMINI_INTEGRATION_FLAG_ID, HERDR_DESKTOP_FLAG_ID, REPOSITORY_CLONE_FLAG_ID, SHAPER_SIGN_IN_FLAG_ID, TASK_SHAPING_FLAG_ID,
} from "./feature-flag-registry.ts";
import { VOICE_FLAG } from "./voice.ts";

// External tooling Mission Control can explain, split from the daemon probes for the same
// reason `ENVIRONMENT_CHECK_INFO` is split from `server/environment`: the dashboard needs
// names, impact, and remedies, while only the daemon may inspect this machine.

/**
 * Every external dependency this build reports, in family order.
 *
 * **Append-only.** These ids are the natural key for later acknowledgement and install
 * actions. Add at the end, never rename or reorder, so a stored reference from a newer or
 * older build keeps naming the same tool.
 */
export const SETUP_DEPENDENCY_IDS = [
  "claude-cli",
  "codex-cli",
  "pi-cli",
  "tmux",
  "cmux",
  "wezterm",
  "ghostty",
  "gh-cli",
  "gh-auth",
  "claude-plugins",
  "claude-skills",
  "ai-conductor",
  "iterm",
  "herdr",
  "node-runtime",
  "coderabbit-cli",
  "claude-mcp-trust",
  "codex-mcp-trust",
  "acli-cli",
  "acli-auth",
  "coderabbit-auth",
  "voice-previews",
  "voice-model",
  "voice-microphone",
  MACOS_TERMINAL_ID,
  "factory-droid-cli",
  "factory-droid-key",
  "gemini-cli",
  "gemini-mcp-trust",
  "agy-cli",
  "agy-auth",
  "agy-mcp-trust",
  "herdr-app",
] as const;

export type SetupDependencyId = (typeof SETUP_DEPENDENCY_IDS)[number];

/**
 * Ids kept in `SETUP_DEPENDENCY_IDS` only because it is append-only. They have no catalog entry
 * and no probe: Setup knows only `ACTIVE_SETUP_DEPENDENCY_IDS`, so a stored reference to one
 * (an acknowledged banner row) names nothing. Retiring a dependency is appending its id here and
 * deleting its `SETUP_DEPENDENCY_INFO` entry and its probe; the types then refuse a stale use.
 */
export const RETIRED_SETUP_DEPENDENCY_IDS = ["voice-previews", "gemini-mcp-trust", "gemini-cli"] as const satisfies readonly SetupDependencyId[];

export type RetiredSetupDependencyId = (typeof RETIRED_SETUP_DEPENDENCY_IDS)[number];

/** A dependency this build still reports. Every catalog record is keyed by these alone. */
export type ActiveSetupDependencyId = Exclude<SetupDependencyId, RetiredSetupDependencyId>;

export function isActiveSetupDependencyId(id: SetupDependencyId): id is ActiveSetupDependencyId {
  return !(RETIRED_SETUP_DEPENDENCY_IDS as readonly SetupDependencyId[]).includes(id);
}

/** `SETUP_DEPENDENCY_IDS` without the retired ids, in the same order. */
export const ACTIVE_SETUP_DEPENDENCY_IDS: readonly ActiveSetupDependencyId[] =
  SETUP_DEPENDENCY_IDS.filter(isActiveSetupDependencyId);

/** The order the Setup panel teaches the machine in. */
export const SETUP_FAMILY_IDS = [
  "agents",
  "terminals",
  "github",
  "repositories",
  "jira",
  "extensions",
  "pipelines",
  "runtime",
  "voice",
  "factory-droid",
  "sign-ins",
] as const;

export type SetupFamilyId = (typeof SETUP_FAMILY_IDS)[number];

export interface SetupFamilyInfo {
  id: SetupFamilyId;
  label: string;
  description: string;
  /**
   * A preview feature flag the whole family follows. While it is off the family's rows are
   * neither probed nor listed, and the rail does not draw the family.
   */
  flag?: FeatureFlagId;
  /** A second preview flag the family also needs, so it follows both. Absent for every family but Sign-ins. */
  alsoFlag?: FeatureFlagId;
  /**
   * Opt in to a family that is drawn only while it has rows. Absent, a family always draws, so
   * Repositories still shows while its read is loading; Sign-ins has nothing to show before the
   * daemon names a connection, so it stays out of the rail until then.
   */
  hideWhenEmpty?: true;
}

export const SETUP_FAMILY_INFO: Record<SetupFamilyId, SetupFamilyInfo> = {
  agents: {
    id: "agents",
    label: "Agent CLIs",
    description: "Mission Control launches these programs to create and continue coding sessions.",
  },
  terminals: {
    id: "terminals",
    label: "Terminals",
    description: "A usable terminal path needs a window, and detached sessions may also need a multiplexer.",
  },
  github: {
    id: "github",
    label: "GitHub",
    description: "The GitHub CLI carries pull requests, reviews, issues, and repository reads.",
  },
  repositories: {
    id: "repositories",
    label: "Repositories",
    description: "The directories walked for git checkouts. Dispatch needs at least one repository to work in.",
  },
  jira: {
    id: "jira",
    label: "Jira",
    description: "Jira task sources that read through the Atlassian CLI need it installed and signed in to their site.",
  },
  extensions: {
    id: "extensions",
    label: "Agent extensions",
    description: "Extensions connect agents to Mission Control; plugins and skills add capabilities and reusable workflows.",
  },
  pipelines: {
    id: "pipelines",
    label: "Pipelines",
    description: "External SDLC engines can drive and report gated feature work.",
  },
  runtime: {
    id: "runtime",
    label: "Runtime",
    description: "The serving daemon and external runtimes for source development and independent tools.",
  },
  voice: {
    id: "voice",
    label: "Voice",
    description: "What voice addressing needs before it can listen on this machine.",
    flag: VOICE_FLAG,
  },
  "factory-droid": {
    id: "factory-droid",
    label: "Factory Droid",
    description: "Readiness preview only. Mission Control cannot dispatch Factory Droid sessions yet.",
    flag: FACTORY_DROID_PREVIEW_FLAG_ID,
  },
  "sign-ins": {
    id: "sign-ins",
    label: "Sign-ins",
    description: "Services your task shaping signs in to. Your organization's shaping file names them.",
    flag: SHAPER_SIGN_IN_FLAG_ID,
    alsoFlag: TASK_SHAPING_FLAG_ID,
    hideWhenEmpty: true,
  },
};

/**
 * Whether a family's preview flag, if it follows one, is on.
 *
 * `flagOn` is the caller's reader of the resolved flags. Without one every flag counts as on,
 * which is what a reader of the whole catalog (a test, the search index) means; the daemon's
 * probes and the Setup rail always pass the live answer.
 */
export function setupFamilyFlagOn(
  family: SetupFamilyId,
  flagOn?: (flag: FeatureFlagId) => boolean,
): boolean {
  const { flag, alsoFlag } = SETUP_FAMILY_INFO[family];
  if (flagOn === undefined) return true;
  return (flag === undefined || flagOn(flag)) && (alsoFlag === undefined || flagOn(alsoFlag));
}

export type SetupRequirement = "required" | "recommended" | "optional";

export interface SetupGuideLink {
  url: string;
  label: string;
}

/**
 * Local background services Mission Control can start on the operator's behalf.
 *
 * Not persisted, unlike `SETUP_DEPENDENCY_IDS`: nothing stores a service id, so this tuple is
 * free to change. It is a closed vocabulary all the same, because the id travels on the wire
 * as the whole of a start request - the daemon resolves how each one is started, and
 * `server/setup/service.ts` fails typecheck until a new id has exactly one starter.
 *
 * A service is not a dependency. `herdr` the CLI is either installed or not, and that is
 * what its row's install remedy answers; the server it talks to is a separate, restartable
 * fact about this machine right now, and it is the one an operator with Herdr installed is
 * far more likely to be missing.
 */
export const SETUP_SERVICE_IDS = [
  "herdr-server",
  "cmux-app",
  "cmux-socket-control",
  "claude-mcp-trust",
  "codex-mcp-trust",
  "agy-mcp-trust",
  "herdr-app-open",
] as const;

export type SetupServiceId = (typeof SETUP_SERVICE_IDS)[number];

/**
 * Each service says what its own success and failure read like, rather than being described
 * by a sentence built around its label.
 *
 * `The ${label} is running.` is true of a server and false of everything else. It produced
 * "The cmux socket control is running." for a repair that writes one value into a config
 * file and starts no process at all, which tells an operator nothing they can check.
 * `retry` is the panel's next step after a refusal, for the same reason: "start it yourself in
 * a terminal" is advice about a server, and wrong for a configuration write.
 */
export const SETUP_SERVICE_INFO: Record<
  SetupServiceId,
  { id: SetupServiceId; label: string; started: string; refused: string; retry: string; flag?: FeatureFlagId }
> = {
  "claude-mcp-trust": {
    id: "claude-mcp-trust",
    label: "Claude Code Mission Control MCP trust",
    started: "Mission Control MCP is allowed by default in Claude Code. Explicit restrictions still apply. Restart sessions to apply.",
    refused: "The Claude Code MCP trust setting could not be written.",
    retry: "Fix the file named above as described, then press Re-check.",
  },
  "codex-mcp-trust": {
    id: "codex-mcp-trust",
    label: "Codex Mission Control MCP trust",
    started: "Mission Control MCP is allowed by default in Codex. Explicit restrictions still apply. Restart sessions to apply.",
    refused: "The Codex MCP trust setting could not be written.",
    retry: "Fix the file named above as described, then press Re-check.",
  },
  "agy-mcp-trust": {
    id: "agy-mcp-trust",
    label: "Gemini (Antigravity) Mission Control MCP trust",
    started: "Mission Control MCP is allowed by default in Gemini (Antigravity). Explicit restrictions still apply. Restart Gemini sessions to apply.",
    refused: "The Gemini (Antigravity) MCP trust setting could not be written.",
    retry: "Fix the file named above as described, then press Re-check.",
    flag: GEMINI_INTEGRATION_FLAG_ID,
  },
  "herdr-server": {
    id: "herdr-server",
    label: "Herdr server",
    started: "The Herdr server is running.",
    refused: "The Herdr server could not be started.",
    retry: "Start it yourself in a terminal, then press Re-check.",
  },
  "herdr-app-open": {
    id: "herdr-app-open",
    label: "Herdr Desktop",
    started: "Herdr Desktop is open, and herdr-core is answering.",
    refused: "Herdr Desktop could not be opened.",
    retry: "Open Herdr Desktop yourself, then press Re-check.",
    flag: HERDR_DESKTOP_FLAG_ID,
  },
  "cmux-app": {
    id: "cmux-app",
    label: "cmux app",
    started: "cmux is open, and its control socket is answering.",
    refused: "cmux could not be opened.",
    retry: "Open cmux yourself, then press Re-check.",
  },
  // A configuration repair belongs in this union because it is
  // the same shape of promise: a named repair the daemon owns end to end, carrying no argv
  // and no path the browser could influence. See `CMUX_SOCKET_CONTROL_REMEDY`.
  "cmux-socket-control": {
    id: "cmux-socket-control",
    label: "cmux socket control",
    started: "cmux socket control is set to allowAll. cmux applies it without a restart.",
    refused: "The cmux configuration could not be written.",
    retry: "Fix the file named above as described, then press Re-check.",
  },
};

/**
 * Something a service start found missing that a different, named repair supplies.
 *
 * `mission-integrations`: Codex MCP trust edits the `[mcp_servers.mission-control]` table,
 * so it cannot run until the desktop app's integration install has registered that server.
 * A refusal carrying this tells the panel to offer that install instead of prose that sends
 * the operator to a terminal for something no terminal command in front of them would fix.
 */
export const SETUP_SERVICE_PREREQUISITES = ["mission-integrations"] as const;

export type SetupServicePrerequisite = (typeof SETUP_SERVICE_PREREQUISITES)[number];

/**
 * How the panel helps with one unsatisfied row.
 *
 * A remedy carries identity and prose, never an argv the browser could influence. A `command`
 * is a fixed catalog entry the daemon re-verifies against its own install grammar before it
 * opens anything; `provider-installer` and `service` name a thing and let the daemon resolve
 * how it runs. That is what keeps this union safe to widen: the wire contract grows a case,
 * not an execution surface.
 */
/**
 * What a `command` remedy does once it runs, which decides how the panel and the terminal
 * describe it. Not a grammar switch the browser controls: the daemon checks an `install`
 * against its package-manager grammar and a `sign-in` against its closed list of exact
 * sign-in commands, and refuses anything that is neither.
 */
export type SetupCommandPurpose = "install" | "sign-in";

export type SetupRemedy =
  | { kind: "link"; url: string; label: string }
  | { kind: "command"; purpose: SetupCommandPurpose; argv: readonly string[]; note: string; actionLabel?: string }
  | { kind: "provider-installer"; provider: PipelineProviderId }
  | { kind: "skill"; command: string }
  // The one remedy that is not an installation. It carries no argv for the same reason
  // `provider-installer` does not: the browser names the service, and the daemon owns how
  // that service is started.
  | { kind: "service"; service: SetupServiceId; label: string; note: string }
  // Mission Control's own Claude integrations, installed by the desktop app with one press.
  // Like `service`, the browser carries no argv to run: it names the action and the desktop
  // shell owns the installer. `fallback` is copy-only text for a dashboard opened outside
  // the desktop app, whose operator may be running Mission Control from a checkout instead.
  | { kind: "integrations"; note: string; fallback: { argv: readonly string[]; note: string } }
  // Download the speech model through `POST /api/voice/model/download`. It names nothing: the
  // daemon's manifest says what is fetched and what it must hash to, and the panel draws the
  // download's progress from the live voice state rather than from this snapshot.
  | { kind: "voice-model-download"; label: string; note: string }
  // Ask macOS requests microphone access from the desktop app. After a denial or restriction,
  // Open System Settings opens the Microphone privacy pane. Check again refreshes the reading.
  | { kind: "microphone-access"; action?: "settings" | "ask"; label: string; note: string };

/**
 * Start Herdr's default server, offered in place of the install link while the CLI is
 * installed and its server is down.
 *
 * Not on `SETUP_DEPENDENCY_INFO.herdr`, because a row's catalog remedy is its answer for
 * "this is not here at all", and telling someone who already has Herdr to read the install
 * guide is the wrong sentence. The probe hands this back for the one reading it repairs.
 */
export const HERDR_SERVER_REMEDY: SetupRemedy = {
  kind: "service",
  service: "herdr-server",
  label: "Start the Herdr server",
  note: "Start Herdr's default server now, the same way a dispatch to Herdr would.",
};

/**
 * Open cmux, offered while the CLI is installed and the app is closed.
 *
 * cmux's control socket exists only while its app is running, and the adapter degrades to an
 * empty pane list rather than saying so once a tick. Installing again repairs nothing, so
 * this stands in for the install link on that one reading - the same trade `HERDR_SERVER_REMEDY`
 * makes.
 */
export const CMUX_APP_REMEDY: SetupRemedy = {
  kind: "service",
  service: "cmux-app",
  label: "Open cmux",
  note: "Open the cmux app and wait for its control socket, which is how Mission Control reaches it.",
};

/**
 * Open Herdr Desktop, offered while both CLIs are installed and the window or its core is not
 * answering. Opening the app starts the core it shows, so one repair covers both readings.
 */
export const HERDR_DESKTOP_OPEN_REMEDY: SetupRemedy = {
  kind: "service",
  service: "herdr-app-open",
  label: "Open Herdr Desktop",
  note: "Open Herdr Desktop, or bring its window forward, and wait for it to answer.",
};

/**
 * Check the CodeRabbit CLI Mission Control selected, offered when a CodeRabbit reading was
 * inconclusive (`--version` or `auth status` failed, timed out or answered unreadably), the
 * selected binary is older than 0.9.1, or - on the sign-in row - no CLI is installed yet.
 *
 * Stands in for both catalog remedies on those readings. Installing would add a second copy
 * without changing the binary the locator selects - a per-user install wins over Homebrew - and
 * signing in is advice about a state nobody read. The row's text names the binary and what to
 * do; this links the CLI's own guide.
 */
export const CODERABBIT_CHECK_REMEDY: SetupRemedy = {
  kind: "link",
  url: "https://docs.coderabbit.ai/cli",
  label: "Open the CodeRabbit CLI guide",
};

/**
 * Let Mission Control's daemon drive cmux, offered while the socket is answering and
 * refusing.
 *
 * The one remedy here that edits an operator's own configuration, and it exists because
 * nothing else can: cmux ships `automation.socketControlMode: "cmuxOnly"`, which admits only
 * processes started inside cmux, and under it EVERY socket call is denied - including the
 * reload that would pick a repair up. So Setup used to report cmux as satisfied on the
 * strength of the binary existing while every dispatch to it failed.
 *
 * The write is one value, the previous file is copied to a timestamped `.bak` first, and a
 * file that will not parse is refused rather than replaced. See `setup/cmux-config.ts`.
 */
export const CMUX_SOCKET_CONTROL_REMEDY: SetupRemedy = {
  kind: "service",
  service: "cmux-socket-control",
  label: "Allow Mission Control to drive cmux",
  note: "Set automation.socketControlMode to allowAll in ~/.config/cmux/cmux.json, keeping a timestamped backup of the current file.",
};

export interface SetupDependencyInfo {
  id: ActiveSetupDependencyId;
  label: string;
  family: SetupFamilyId;
  requirement: SetupRequirement;
  /** What is unavailable while this row is not satisfied. */
  enables: string;
  remedy: SetupRemedy;
  /**
   * The row this one is a next step of, rendered directly beneath it.
   *
   * Exists because `SETUP_DEPENDENCY_IDS` is append-only: a sign-in added long after its
   * install would otherwise render wherever the end of its family happens to be, several rows
   * away from the install it follows. Must name a row in the same family.
   */
  after?: ActiveSetupDependencyId;
  /**
   * A preview feature flag this row follows inside an otherwise always-shown family.
   * While off, the row is neither probed nor listed.
   */
  flag?: FeatureFlagId;
}

export const FACTORY_DROID_SETUP_GUIDE_ANCHOR = "setup/factory-droid-guide";

const FACTORY_DROID_SETUP_REMEDY: SetupRemedy = {
  kind: "link",
  url: `#/settings/setup?anchor=${encodeURIComponent(FACTORY_DROID_SETUP_GUIDE_ANCHOR)}`,
  label: "Open Factory Droid setup guide",
};

/** Every reported dependency's pure metadata, exhaustively keyed by its active id. */
export const SETUP_DEPENDENCY_INFO: Record<ActiveSetupDependencyId, SetupDependencyInfo> = {
  "claude-cli": {
    id: "claude-cli",
    label: "Claude Code",
    family: "agents",
    requirement: "recommended",
    enables: "Without it, Claude sessions and Claude-backed background jobs cannot launch.",
    remedy: {
      kind: "command",
      purpose: "install",
      argv: ["npm", "install", "-g", "@anthropic-ai/claude-code"],
      note: "Install the official Claude Code npm package without sudo. This installer requires external Node and npm; native CLI installations keep their own prerequisites.",
    },
  },
  "codex-cli": {
    id: "codex-cli",
    label: "Codex CLI",
    family: "agents",
    requirement: "recommended",
    enables: "Without it, Codex sessions and Codex-backed background jobs cannot launch.",
    remedy: {
      kind: "link",
      url: "https://developers.openai.com/codex/cli",
      label: "Open Codex installation guide",
    },
  },
  "pi-cli": {
    id: "pi-cli",
    label: "Pi",
    family: "agents",
    requirement: "recommended",
    enables: "Without it, Pi sessions cannot launch or resume, and Pi's Agent SDK runtime stays unavailable.",
    remedy: {
      kind: "command",
      purpose: "install",
      argv: ["npm", "install", "-g", "@earendil-works/pi-coding-agent"],
      note: "Install the Pi coding agent package globally. This installer requires external Node and npm supported by Pi.",
    },
  },
  tmux: {
    id: "tmux",
    label: "tmux",
    family: "terminals",
    requirement: "optional",
    enables: "Adds durable detached sessions, provided an installed emulator can raise them.",
    remedy: {
      kind: "command",
      purpose: "install",
      argv: ["brew", "install", "tmux"],
      note: "Install tmux with Homebrew.",
    },
  },
  cmux: {
    id: "cmux",
    label: "cmux",
    family: "terminals",
    requirement: "optional",
    enables: "Adds visible, durable workspaces that need no second terminal to raise them.",
    remedy: {
      kind: "link",
      url: "https://cmux.com/docs/getting-started",
      label: "Open cmux installation guide",
    },
  },
  wezterm: {
    id: "wezterm",
    label: "WezTerm",
    family: "terminals",
    requirement: "optional",
    enables: "Adds scriptable terminal windows and can raise detached tmux sessions.",
    remedy: {
      kind: "command",
      purpose: "install",
      argv: ["brew", "install", "--cask", "wezterm"],
      note: "Install WezTerm with Homebrew.",
    },
  },
  ghostty: {
    id: "ghostty",
    label: "Ghostty",
    family: "terminals",
    requirement: "optional",
    enables: "Adds native terminal windows that Mission Control can discover and focus on macOS.",
    remedy: {
      kind: "command",
      purpose: "install",
      argv: ["brew", "install", "--cask", "ghostty"],
      note: "Install Ghostty with Homebrew.",
    },
  },
  "gh-cli": {
    id: "gh-cli",
    label: "GitHub CLI",
    family: "github",
    requirement: "required",
    enables: "Without it, Mission Control cannot inspect, open, review, or merge GitHub work.",
    remedy: {
      kind: "command",
      purpose: "install",
      argv: ["brew", "install", "gh"],
      note: "Install the GitHub CLI with Homebrew.",
    },
  },
  "gh-auth": {
    id: "gh-auth",
    label: "GitHub authentication",
    family: "github",
    requirement: "required",
    enables: "Without a github.com login, GitHub operations fail even when the CLI is installed.",
    remedy: {
      kind: "link",
      url: "https://cli.github.com/manual/gh_auth_login",
      label: "Open GitHub authentication guide",
    },
  },
  "claude-plugins": {
    id: "claude-plugins",
    label: "Claude Code plugins",
    family: "extensions",
    requirement: "optional",
    enables: "Without plugins, Claude sessions do not receive plugin-provided tools, hooks, or commands.",
    remedy: {
      kind: "link",
      url: "https://docs.anthropic.com/en/docs/claude-code/plugins",
      label: "Open Claude Code plugin guide",
    },
  },
  "claude-skills": {
    id: "claude-skills",
    label: "Mission Control skills",
    family: "extensions",
    requirement: "optional",
    enables: "Without them, sessions do not receive Mission Control's reusable workflow skills.",
    remedy: {
      kind: "link",
      url: "#/settings/skills",
      label: "Open Skills settings",
    },
  },
  "ai-conductor": {
    id: "ai-conductor",
    label: "ai-conductor",
    family: "pipelines",
    requirement: "optional",
    enables: "Without it, Mission Control cannot commission or observe gated ai-conductor runs. Its CLI and installer retain their own external runtime requirements.",
    remedy: { kind: "provider-installer", provider: "ai-conductor" },
  },
  iterm: {
    id: "iterm",
    label: "iTerm2",
    family: "terminals",
    requirement: "optional",
    enables: "Adds scriptable iTerm2 windows and can raise detached tmux sessions on macOS.",
    remedy: {
      kind: "command",
      purpose: "install",
      argv: ["brew", "install", "--cask", "iterm2"],
      note: "Install iTerm2 with Homebrew.",
    },
  },
  herdr: {
    id: "herdr",
    label: "Herdr",
    family: "terminals",
    requirement: "optional",
    enables: "Adds durable default-server workspaces, pane control, and full-client reattachment on macOS and Linux.",
    remedy: {
      kind: "command",
      purpose: "install",
      argv: ["brew", "install", "herdr"],
      note: "Install Herdr with Homebrew.",
    },
  },
  "node-runtime": {
    id: "node-runtime",
    label: "Node.js",
    family: "runtime",
    requirement: "optional",
    enables: "External Node.js is for source development and third-party Node tools. The installed desktop app, binary updates and Mission-owned helpers use bundled Node.",
    remedy: {
      kind: "command",
      purpose: "install",
      argv: ["brew", "install", "node"],
      note: "Install or update Node.js and npm with Homebrew, then press Re-check.",
    },
  },
  "coderabbit-cli": {
    id: "coderabbit-cli",
    label: "CodeRabbit CLI",
    family: "extensions",
    requirement: "optional",
    enables: "Local committed workflow reviews require CLI >=0.9.1. Only root YAML boolean true enables review. No review starts during detection.",
    remedy: {
      kind: "command",
      purpose: "install",
      argv: ["brew", "install", "--cask", "coderabbit"],
      note: "Install the CodeRabbit CLI with Homebrew, then press Re-check and sign in below.",
    },
  },
  "claude-mcp-trust": {
    id: "claude-mcp-trust",
    label: "Claude Code Mission Control MCP trust",
    family: "extensions",
    requirement: "recommended",
    enables: "Allows Mission Control MCP tools by default, including in auto mode. Existing explicit restrictions still apply.",
    remedy: {
      kind: "service",
      service: "claude-mcp-trust",
      label: "Trust Mission Control in Claude Code",
      note: "Add mcp__mission-control__* to permissions.allow in ~/.claude/settings.json, preserving other settings and a recovery copy. Restart Claude Code sessions to apply. Register the MCP server first with Install Claude integrations in the desktop app.",
    },
  },
  "codex-mcp-trust": {
    id: "codex-mcp-trust",
    label: "Codex Mission Control MCP trust",
    family: "extensions",
    requirement: "recommended",
    enables: "Allows Mission Control MCP tools by default, including in auto mode. Existing explicit restrictions still apply.",
    remedy: {
      kind: "service",
      service: "codex-mcp-trust",
      label: "Trust Mission Control in Codex",
      note: "Set mcp_servers.mission-control.default_tools_approval_mode to approve in ~/.codex/config.toml, preserving other settings and a recovery copy. Restart Codex sessions to apply. Needs the MCP server registered in Codex; this offers Install Claude integrations when it is not.",
    },
  },
  "acli-cli": {
    id: "acli-cli",
    label: "Atlassian CLI",
    family: "jira",
    requirement: "optional",
    enables: "Without it, Jira task sources set to read through the Atlassian CLI (acli) cannot sweep, check, or write back.",
    remedy: {
      kind: "command",
      purpose: "install",
      // The tap-qualified name taps atlassian/homebrew-acli and installs from it in one step.
      argv: ["brew", "install", "atlassian/acli/acli"],
      note: "Install the Atlassian CLI from Atlassian's Homebrew tap, then press Re-check.",
    },
  },
  "acli-auth": {
    id: "acli-auth",
    label: "Atlassian CLI sign-in",
    family: "jira",
    requirement: "optional",
    enables: "acli reads Jira only while it is signed in, and only for the site it is signed in to. A source on another site is refused until acli switches to it.",
    remedy: {
      kind: "command",
      purpose: "sign-in",
      argv: ["acli", "jira", "auth", "login", "--web"],
      note: "Sign acli in to Jira through your browser. Choose the site your Jira sources use, then press Re-check.",
    },
  },
  // The CodeRabbit CLI's sign-in, split from its install the way acli's is, so a row that
  // needs a sign-in offers the sign-in rather than an installer the operator already ran.
  "coderabbit-auth": {
    id: "coderabbit-auth",
    label: "CodeRabbit CLI sign-in",
    family: "extensions",
    requirement: "optional",
    after: "coderabbit-cli",
    enables: "Local committed workflow reviews need stored CodeRabbit authentication in the daemon's effective HOME. No sign-in starts during detection.",
    remedy: {
      kind: "command",
      purpose: "sign-in",
      argv: ["coderabbit", "auth", "login"],
      note: "Sign the CodeRabbit CLI in through your browser, then press Re-check.",
    },
  },
  "voice-model": {
    id: "voice-model",
    label: "Voice speech model",
    family: "voice",
    requirement: "optional",
    enables: "Lets Mission Control hear spoken names and messages on this machine. Speech is recognized locally.",
    remedy: {
      kind: "voice-model-download",
      label: "Download",
      note: "Download the Parakeet speech model from Hugging Face, check every file against its pinned SHA-256 checksum, and keep it in the state home.",
    },
  },
  // Read from the latest listener hello or desktop shell report; neither exists until a listener
  // or the shell is running, and the row says it has not been checked rather than guessing.
  "voice-microphone": {
    id: "voice-microphone",
    label: "Microphone access",
    family: "voice",
    requirement: "optional",
    enables: "Lets the local listener hear you. Audio never leaves this machine.",
    remedy: {
      kind: "microphone-access",
      label: "Check again",
      note: "macOS asks for the microphone when voice first listens. If it was denied, allow Mission Control in System Settings > Privacy & Security > Microphone, then check again.",
    },
  },
  [MACOS_TERMINAL_ID]: {
    id: MACOS_TERMINAL_ID,
    label: "macOS Terminal",
    family: "terminals",
    requirement: "optional",
    enables: "Opens shells and displays detached sessions in the Terminal app built into macOS.",
    remedy: {
      kind: "link",
      url: "https://support.apple.com/guide/terminal/trml1003/mac",
      label: "Terminal automation guide",
    },
  },
  "factory-droid-cli": {
    id: "factory-droid-cli",
    label: "Factory Droid CLI",
    family: "factory-droid",
    requirement: "optional",
    enables: "Checks whether the daemon can resolve an executable named droid, without launching it.",
    remedy: FACTORY_DROID_SETUP_REMEDY,
  },
  "factory-droid-key": {
    id: "factory-droid-key",
    label: "Factory Droid API key",
    family: "factory-droid",
    requirement: "optional",
    enables: "The setup guide shows where to save the private key file on the daemon host and how to re-check it.",
    remedy: FACTORY_DROID_SETUP_REMEDY,
  },
  // Google's Antigravity CLI, where Mission Control's Gemini sessions run (`agy acp`): Google
  // refuses personal accounts in the Gemini CLI.
  "agy-cli": {
    id: "agy-cli",
    label: "Antigravity CLI",
    family: "agents",
    requirement: "recommended",
    flag: GEMINI_INTEGRATION_FLAG_ID,
    enables: "Without it, Gemini sessions cannot launch or resume. Gemini sessions run on Google's Antigravity CLI (agy) 1.5.28 or newer, under your own agy sign-in.",
    remedy: { kind: "link", url: "https://antigravity.google", label: "Get Antigravity" },
  },
  "agy-auth": {
    id: "agy-auth",
    label: "Antigravity CLI sign-in",
    family: "agents",
    requirement: "recommended",
    flag: GEMINI_INTEGRATION_FLAG_ID,
    after: "agy-cli",
    enables: "Checked with agy usage --json, which reads the account's quota and sends no prompt. No sign-in starts during detection.",
    remedy: {
      kind: "command",
      purpose: "sign-in",
      argv: ["agy", "acp", "--login"],
      note: "Sign the Antigravity CLI in with your Google account in a terminal, then press Re-check.",
    },
  },
  "agy-mcp-trust": {
    id: "agy-mcp-trust",
    label: "Gemini (Antigravity) Mission Control MCP trust",
    family: "extensions",
    requirement: "recommended",
    flag: GEMINI_INTEGRATION_FLAG_ID,
    after: "codex-mcp-trust",
    enables: "Allows Mission Control MCP tools by default in Gemini (Antigravity) sessions. Existing explicit ask and deny rules still apply.",
    remedy: {
      kind: "service",
      service: "agy-mcp-trust",
      label: "Trust Mission Control in Gemini (Antigravity)",
      note: "Add mcp(mission-control/*) to permissions.allow in ~/.gemini/antigravity-cli/settings.json, preserving other settings and a recovery copy. Restart Gemini sessions to apply.",
    },
  },
  "herdr-app": {
    id: "herdr-app",
    label: "Herdr Desktop",
    family: "terminals",
    requirement: "optional",
    flag: HERDR_DESKTOP_FLAG_ID,
    after: "herdr",
    enables: "Adds Herdr Desktop spaces as an opt-in terminal backend on macOS: launch into a visible pane, type, paste, read the screen and focus the exact pane. Needs the herdr-app and hc command-line tools.",
    remedy: { kind: "link", url: "https://herdr.dev/download/", label: "Download Herdr Desktop" },
  },
};

/**
 * Whether a dependency row's own preview flag (and its family's preview flag) are on.
 * Without `flagOn`, every flag counts as on (matching `setupFamilyFlagOn`).
 */
export function setupDependencyFlagOn(
  id: ActiveSetupDependencyId,
  flagOn?: (flag: FeatureFlagId) => boolean,
): boolean {
  const info = SETUP_DEPENDENCY_INFO[id];
  if (!setupFamilyFlagOn(info.family, flagOn)) return false;
  return info.flag === undefined || flagOn === undefined || flagOn(info.flag);
}

/**
 * The `gh-auth` row's remedy while the `repository-clone` flag is on: one click opens
 * `gh auth login --web` in a visible terminal. The catalog's own remedy stays the guide link, so
 * with the flag off nothing about the row differs.
 */
export const SIGN_IN_WITH_GH_LABEL = "Sign in with gh";

export const GH_AUTH_SIGN_IN_REMEDY: SetupRemedy = {
  kind: "command",
  purpose: "sign-in",
  argv: ["gh", "auth", "login", "--web", "--hostname", "github.com"],
  // What the button is called, here and in the clone card's Sign in action (`CLONE_COPY.signIn`).
  actionLabel: SIGN_IN_WITH_GH_LABEL,
  note: "Sign the GitHub CLI in to github.com through your browser, then press Re-check.",
};

/**
 * The remedy a row offers under these flags: the catalog's, except that `gh-auth` signs in with
 * one click while `repository-clone` is on. The Setup reading and the install route both read
 * this, so the control Setup draws is the one the route will run.
 */
export function setupRemedyFor(
  id: ActiveSetupDependencyId,
  flagOn: (flag: FeatureFlagId) => boolean,
  catalog: Readonly<Record<ActiveSetupDependencyId, SetupDependencyInfo>> = SETUP_DEPENDENCY_INFO,
): SetupRemedy {
  if (id === "gh-auth" && flagOn(REPOSITORY_CLONE_FLAG_ID)) return GH_AUTH_SIGN_IN_REMEDY;
  return catalog[id].remedy;
}

/**
 * Every preview flag a Setup reading depends on: a family or dependency row that follows one. A dashboard re-reads
 * Setup when any of these changes, so a row never reports a flag as it was before the switch.
 */
export const SETUP_FLAG_INPUTS: readonly FeatureFlagId[] = [...new Set<FeatureFlagId>([
  ...Object.values(SETUP_FAMILY_INFO).flatMap((family) => [...(family.flag ? [family.flag] : []), ...(family.alsoFlag ? [family.alsoFlag] : [])]),
  ...Object.values(SETUP_DEPENDENCY_INFO).flatMap((dep) => (dep.flag ? [dep.flag] : [])),
  ENTERPRISE_PACKAGES_FLAG,
  // The `gh-auth` row's remedy follows this flag (`setupRemedyFor`).
  REPOSITORY_CLONE_FLAG_ID,
])];

/**
 * The resolved state of `SETUP_FLAG_INPUTS` as one string, one character per flag.
 */
export function setupFlagsKey(flagOn: (flag: FeatureFlagId) => boolean): string {
  return SETUP_FLAG_INPUTS.map((flag) => (flagOn(flag) ? "1" : "0")).join("");
}

/**
 * The flags a Setup reading is stamped with (`SetupChecksView.flagsKey`): `setupFlagsKey` while a
 * gated family, gated dependency row, the enterprise package preview or the `gh-auth` sign-in preview is on, and nothing otherwise. Only then does any reading depend on
 * these flags, and with every such flag off the response stays the one an install without
 * them gave. The dashboard computes the live stamp the same way and re-reads on a mismatch.
 */
export function setupReadingFlags(flagOn: (flag: FeatureFlagId) => boolean): string | undefined {
  const gatedFamily = SETUP_FAMILY_IDS.some((family) => {
    const flag = SETUP_FAMILY_INFO[family].flag;
    return flag !== undefined && flagOn(flag);
  });
  const gatedDependency = ACTIVE_SETUP_DEPENDENCY_IDS.some((id) => {
    const flag = SETUP_DEPENDENCY_INFO[id].flag;
    return flag !== undefined && flagOn(flag);
  });
  return gatedFamily || gatedDependency || flagOn(ENTERPRISE_PACKAGES_FLAG) || flagOn(REPOSITORY_CLONE_FLAG_ID)
    ? setupFlagsKey(flagOn)
    : undefined;
}

/**
 * The order rows render in: id order, except that a row naming `after` moves to directly
 * beneath that row. Persisted ids stay where they are; only the panel's reading order moves.
 */
export const SETUP_DEPENDENCY_DISPLAY_ORDER: readonly ActiveSetupDependencyId[] = (() => {
  const order: ActiveSetupDependencyId[] = ACTIVE_SETUP_DEPENDENCY_IDS.filter((id) => !SETUP_DEPENDENCY_INFO[id].after);
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    const anchor = SETUP_DEPENDENCY_INFO[id].after;
    if (!anchor) continue;
    let at = order.indexOf(anchor);
    // Keep followers of one anchor in id order.
    while (at + 1 < order.length && SETUP_DEPENDENCY_INFO[order[at + 1]!].after === anchor) at += 1;
    order.splice(at + 1, 0, id);
  }
  return order;
})();

export interface SetupRuntimeView {
  origin: "bundled" | "electron-development" | "standalone";
  executable: string;
  node: string;
  electron?: string;
}

export type SetupStatus =
  | { state: "satisfied"; evidence: string; source?: string }
  | { state: "missing" }
  | { state: "needs-setup"; why: string; evidence: string | null; source?: string }
  | { state: "unknown"; why: string; evidence: string | null; source?: string };

/** Rows the daemon derives from composed state rather than from one dependency probe. */
export const SETUP_DERIVED_ROW_IDS = ["terminal-pair", "indexed-repositories", "shaper-sign-ins"] as const;

export type SetupDerivedRowId = (typeof SETUP_DERIVED_ROW_IDS)[number];

export type SetupRowId =
  | { source: "dependency"; id: SetupDependencyId }
  | { source: "environment-check"; id: EnvironmentCheckId }
  | { source: "derived"; id: SetupDerivedRowId };

/** The persisted row identity keeps its namespace so ids from different sources cannot alias. */
export const SetupRowIdSchema: z.ZodType<SetupRowId, SetupRowId> = z.discriminatedUnion("source", [
  z.object({ source: z.literal("dependency"), id: z.enum(SETUP_DEPENDENCY_IDS) }),
  z.object({ source: z.literal("environment-check"), id: z.enum(ENVIRONMENT_CHECK_IDS) }),
  z.object({ source: z.literal("derived"), id: z.enum(SETUP_DERIVED_ROW_IDS) }),
]);

/** What this operator has acknowledged while the named rows remained unsatisfied. */
export const SetupBannerDismissalSchema = z.object({
  firstLaunchAcknowledged: z.boolean().default(false),
  acknowledged: z.array(SetupRowIdSchema).default([]),
});

export type SetupBannerDismissal = z.output<typeof SetupBannerDismissalSchema>;

export const DEFAULT_SETUP_BANNER_DISMISSAL: SetupBannerDismissal = {
  firstLaunchAcknowledged: false,
  acknowledged: [],
};

export interface SetupRowView {
  recommendations?: RecommendedPackageView[];
  rowId: SetupRowId;
  label: string;
  family: SetupFamilyId;
  requirement: SetupRequirement;
  enables: string;
  remedy: SetupRemedy;
  guide?: SetupGuideLink;
  status: SetupStatus;
  /**
   * The `shaper-sign-ins` row only: the ids of the connections the row lists, which the panel
   * draws a sub-row for from the live sign-in list. Computed by the daemon, which holds both the
   * stored config and the shapers folder scan. An older dashboard ignores it.
   */
  signInConnections?: string[];
}

export interface SetupChecksView {
  packageCatalogError?: string;
  /** Absent on older daemons. Never infer a bundled runtime from the connected UI. */
  runtime?: SetupRuntimeView;
  /** Positive readiness from Setup's Pi CLI probe; consumers do not reconstruct it from rows. */
  piCliReady?: boolean;
  /** First installation only, never a repair of an existing or enabled integration. */
  piExtensionInstallAvailable?: boolean;
  /** Positive health from the Pi extension probe; silence alone does not establish this. */
  piExtensionReady?: boolean;
  rows: SetupRowView[];
  banner: SetupBannerView;
  /**
   * This machine's home directory, so the panel can render evidence relative to it.
   *
   * It travels on the wire because only the daemon can read it. Every path the panel shows
   * begins with these same bytes, so at any width narrow enough to truncate the first thing
   * lost is the only part that differs - the binary name. Sent as the home itself rather than
   * as pre-shortened evidence, so a row can still show the absolute path on hover.
   */
  home: string;
  /**
   * The flags this reading was taken under (`setupReadingFlags`): present only while a gated family
   * or the enterprise package preview is on. The dashboard re-reads when the live stamp differs,
   * including a switch made between this read and its first snapshot.
   */
  flagsKey?: string;
}

/**
 * `evidence` with this machine's home written as `~`.
 *
 * An exact prefix match on the daemon's own `homeDir`, not a `/Users/` pattern: this build
 * runs on Linux too, and a regex over a path is how you end up rewriting `/var/Users/...`.
 * The trailing separator check is what keeps a sibling directory out - `/home/jo` must not
 * rewrite `/home/jordan/bin`. Anything not under the home is returned untouched.
 */
export function homeRelative(evidence: string, home: string): string {
  if (!home || !evidence.startsWith(home)) return evidence;
  const rest = evidence.slice(home.length);
  if (rest === "") return "~";
  return rest.startsWith("/") ? "~" + rest : evidence;
}

/** A server-issued binding between one checks observation and a later dismissal write. */
export interface SetupChecksSnapshot extends SetupChecksView {
  snapshotToken: string;
}

export interface SetupBannerView {
  visible: boolean;
  /** Required missing or unfinished rows in the fresh snapshot, whether acknowledged or not. */
  attentionRowIds: SetupRowId[];
  /** The number the banner names to the operator. */
  attentionCount: number;
}

/**
 * Reinstall Mission Control's Claude Code hooks, shared by both hook rows because the same
 * installer writes the whole current event list and a path that exists.
 */
export const HOOK_INSTALL_REMEDY = {
  kind: "integrations",
  note: "Install Mission Control's Claude Code hooks and MCP server using this app's runtime, preserving your other settings.",
  fallback: {
    argv: ["npm", "run", "install-hooks"],
    note: "Run from a durable Mission Control checkout rather than a pooled worktree.",
  },
} as const satisfies SetupRemedy;

/** Metadata the narrower environment-check contract does not carry itself. */
export const ENVIRONMENT_ROW_METADATA: Record<
  EnvironmentCheckId,
  {
    family: SetupFamilyId;
    requirement: SetupRequirement;
    enables: string;
    remedy: SetupRemedy;
    guide?: SetupGuideLink;
    /** Keep a healthy environment integration visible using this evidence sentence. */
    readyEvidence?: string;
  }
> = {
  "pi-extension": {
    family: "extensions",
    requirement: "required",
    enables: "A broken Pi extension can silently lose Mission Control integration or prevent every Pi session from starting.",
    remedy: {
      kind: "link",
      url: "https://github.com/teamupstart/mission-control/blob/main/docs/pi-extension.md",
      label: "Pi integration help",
    },
  },
  "upstartclaw-core-setup": {
    family: "extensions",
    requirement: "optional",
    enables: "Until setup finishes, UpstartClaw tools cannot authenticate reliably in dispatched sessions.",
    remedy: { kind: "skill", command: "/upstartclaw-core:setup" },
    guide: {
      url: "https://github.com/teamupstart/mission-control/blob/main/docs/upstart.md",
      label: "Open UpstartClaw setup guide",
    },
    readyEvidence: "Core plugin setup completed",
  },
  // `required`, unlike its neighbour, and the difference is what the row's presence means.
  // An environment row exists only while its check is warning (see `environmentRow`), and
  // this one warns only when hooks ARE installed and their script has gone: a state strictly
  // worse than never installing them, since every event on the machine now fails loudly
  // instead of quietly not existing. So the row cannot nag a machine that opted out, and
  // when it does appear the setup banner is exactly where it belongs.
  "mission-hook-script": {
    family: "extensions",
    requirement: "required",
    enables: "While a hook path is dead, every Claude hook event on this machine fails and terminal sessions report no state.",
    // One press in the desktop app, because the operator who hits this is most often running
    // the packaged app and has no checkout to run an npm script in. The check fires the same
    // way for this repo's `hooks/harness-hook.mjs` and the app's `dist/satellites/hook.mjs`,
    // so the checkout command stays as the fallback a browser-opened dashboard shows.
    remedy: HOOK_INSTALL_REMEDY,
  },
  // `optional`, unlike the dead-path row above it. These hooks still work: every installed event
  // reports, and the session's state is right. What is missing is an event added since they were
  // installed, which costs detail (a terminal session's background sub-agents) rather than the
  // card. That is worth a row with a fix, not the setup banner. Same remedy, because the same
  // installer writes the whole current list.
  "mission-hook-events": {
    family: "extensions",
    requirement: "optional",
    enables: "Until the hooks are reinstalled, terminal Claude sessions do not report the events they lack, such as a background sub-agent starting.",
    remedy: HOOK_INSTALL_REMEDY,
  },
};

/** The required capability row derived from terminal target composition. */
export const TERMINAL_PAIR_INFO = {
  rowId: { source: "derived", id: "terminal-pair" },
  label: "A terminal window Mission Control can open",
  family: "terminals",
  requirement: "required",
  enables: "Without a usable backend, dispatches cannot open a visible terminal window on their checkout.",
  remedy: {
    kind: "link",
    url: "https://wezterm.org/installation.html",
    label: "Open terminal installation guide",
  },
} as const satisfies Omit<SetupRowView, "status">;

/**
 * The required row derived from the repository index: at least one detected repository.
 *
 * Required because nothing Mission Control dispatches can start without a checkout to work
 * in - the repo picker offers nothing and tasks filed by repository name cannot resolve. The
 * Repositories family's pane carries the directory editor itself, so this remedy is the guide
 * rather than a link back to the page the operator is already reading.
 */
export const INDEXED_REPOSITORIES_INFO = {
  rowId: { source: "derived", id: "indexed-repositories" },
  label: "At least one detected repository",
  family: "repositories",
  requirement: "required",
  enables: "Without a detected repository, the dispatch repo picker offers nothing and tasks filed by repository name cannot resolve.",
  remedy: {
    kind: "link",
    url: "https://github.com/teamupstart/mission-control/blob/main/docs/setup.md#repositories",
    label: "Open repository setup guide",
  },
} as const satisfies Omit<SetupRowView, "status">;

/**
 * The recommended row derived from shaper sign-in: one row for every connection a switched-on
 * shaper names. Present only while `task-shaping` and `shaper-sign-in` are both on and such a
 * connection exists. Its sub-rows read the live sign-in list, so a sign-in made or ended in any
 * window moves them without a new reading.
 *
 * Recommended, never required: tasks start without it, and a shaper that is not signed in is
 * not called. Setup's banner counts required rows only, which is why a lapse has a banner of
 * its own (`ShaperSignInLapseBanner`).
 */
export const SHAPER_SIGN_INS_INFO = {
  rowId: { source: "derived", id: "shaper-sign-ins" },
  label: "Sign in to your task shaping services",
  family: "sign-ins",
  requirement: "recommended",
  enables: "A shaper whose server asks you to sign in is called only while you are signed in. Your organization's shaping file names these services.",
  remedy: { kind: "link", url: "#/settings/task-shaping", label: "Open Task shaping settings" },
} as const satisfies Omit<SetupRowView, "status">;

/**
 * Anchors inside the Repositories family's directory editor, so a deep link to one of them
 * selects that family before the page waits for the control to mount.
 */
export const SETUP_REPOSITORY_ANCHORS = {
  directories: "setup/repositories-directories",
  add: "setup/repositories-add",
  rescan: "setup/repositories-rescan",
  /** The Clone folder row (`repository-clone` flag); the settings search control points here. */
  cloneFolder: "setup/repositories-clone-folder",
} as const;

/** A collision-proof anchor slug, including the row's id namespace. */
export function setupRowAnchor(rowId: SetupRowId): string {
  return `setup/${rowId.source}-${rowId.id}`;
}

/** A stable, collision-proof key for comparing persisted discriminated row ids. */
export function setupRowKey(rowId: SetupRowId): string {
  return `${rowId.source}:${rowId.id}`;
}
