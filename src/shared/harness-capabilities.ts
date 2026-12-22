import { AGENT_TYPES, SESSION_RUNTIMES } from "./types.ts";
import { ADVISOR_CHOICES, THINKING_LEVELS } from "./types.ts";
import type {
  AdvisorChoice,
  AgentType,
  PermissionMode,
  Session,
  SessionRuntime,
  ThinkingLevel,
} from "./types.ts";
// By value, because `workQueueUnsupportedWhy` composes prose from it. Naming stays
// `AGENT_IDENTITY`'s job - a second register on a capability object is the exact defect
// Phase 0 collapsed.
import { AGENT_IDENTITY } from "./agent.ts";
import { FACTORY_DROID_PREVIEW_FLAG_ID, GEMINI_INTEGRATION_FLAG_ID } from "./feature-flag-registry.ts";
import { splitAgyModelId } from "./model.ts";
import type { FeatureFlagId } from "./feature-flags.ts";
import type { StandingInstructionsMechanism } from "./standing-instructions.ts";

// The Harness axis' PURE half: what an agent can do, spelled as data, with no `node:`
// imports and no filesystem.
//
// Why this is not simply more fields on `Harness` (`server/harness/types.ts`): most of
// these capabilities are answered in the BROWSER. The dashboard decides whether to draw a
// mode picker, whether a work-queue box can exist, and what sentence to show when it
// can't - and it cannot import a spec whose `locate` calls `statSync`. Splitting by
// PURITY rather than by capability keeps that from becoming a second vocabulary: `Harness
// extends HarnessCapabilities`, so a server call site holding a harness still sees every
// slot on one object, and the two records ask disjoint questions (this one asks the pure
// ones, `HARNESSES` asks only for `transcript`).
//
// `Record<AgentType, HarnessCapabilities>` is the enforcement, the same one `HARNESSES`
// and `SESSION_FIELD_COMPARATORS` use: a new id in `AGENT_TYPES` does not compile until
// every capability below is either implemented or explicitly declared `null`.
//
// `null` is a first-class answer meaning "this harness genuinely does not have this",
// never a stub. The point of the migration is that `if (!harness.permissionModes)` states
// WHY a branch is skipped, where `if (agent !== "claude")` only ever stated WHO - so a new
// harness that genuinely lacks a capability takes the existing, already-tested degradation
// path instead of needing a code change.
//
// Test: `harness-capabilities.test.ts` pins the degradations; `session-contracts.test.ts`
// pins that the record cannot have a hole.

/**
 * Driving the agent's permission mode - what it will do without asking.
 *
 * Null for a harness with no such concept at all. That is not the same as "we can't read
 * it right now": the routes refuse with a 400 rather than attempting a walk, the card
 * draws no chip, and the dispatcher does not try to arm a mode that does not exist.
 */
export interface PermissionModeSpec {
  /**
   * The modes a picker offers, in the agent's native control order.
   *
   * Not every listed mode is reachable in every session - some are gated behind a launch
   * flag, feature, or account support the daemon cannot see. The live-control path verifies
   * the option exists and reports a refusal instead of claiming it changed.
   */
  pickable: readonly PermissionMode[];
  /**
   * How a live terminal session changes modes, or null when the harness only supports
   * launch-time mode flags (or SDK driver changes) without verified live TUI control.
   *
   * Claude exposes a one-way Shift+Tab cycle with a readable footer. Codex exposes a
   * numbered `/permissions` menu instead. Keeping the mechanism here lets the shared
   * card picker ask the harness rather than smuggling an agent-id check into each layout.
   */
  liveControl:
    | { kind: "cycle" }
    | {
        kind: "menu";
        command: string;
        composerReady(paneText: string): boolean;
        labels: Partial<Record<PermissionMode, string>>;
        confirmations?: Partial<Record<PermissionMode, string>>;
      }
    | null;
  /**
   * The mode a freshly dispatched session is driven to when "auto mode on dispatch" is
   * on, or null when this harness has modes but none that mean "proceed autonomously".
   *
   * Separate from `pickable` because the two answer different questions: `pickable` is
   * what a human may choose, this is what the setting promises on the operator's behalf.
   */
  onDispatch: PermissionMode | null;
  /**
   * How to start a session already in `mode`, as launch argv - or null when this harness
   * can only reach a mode by walking its TUI after launch.
   *
   * This is what "auto mode on dispatch" uses now, instead of the post-launch Shift+Tab
   * walk (`setPermissionMode`): a flag on the argv sets the mode declaratively, so it no
   * longer depends on a readable mode-line footer. A freshly launched session's
   * folder-trust dialog HIDES that footer, and the walk read it as "can't see the mode"
   * and gave up - silently leaving the session in its default mode. A flag is also
   * scoped to sessions WE launch by construction: it can only ride an argv we build.
   *
   * The walk stays the mechanism for a human swapping a LIVE session's mode from the
   * card, where there is no relaunch to carry a flag. Null here says exactly that: this
   * harness has modes, but the only lever is the walk.
   *
   * Note the token can differ from the `PermissionMode` name: the name is what Claude
   * reports on hooks and prints in its footer, the arg is what its CLI accepts, and the
   * renderer bridges the two (see Claude's spec).
   */
  launchArgs: ((mode: PermissionMode) => readonly string[]) | null;
}

/** A measured launch control that loads exactly an immutable skill snapshot on every start. */
export interface SkillSelectionSpec {
  mechanism: "config-overlay" | "native-discovery-disabled";
}

/**
 * A measured launch control that starts exactly a resident run's MCP snapshot, plus Mission
 * Control's own server, on every start and resume (`scripts/probe-resident-mcp.ts`).
 *
 * - `strict-mcp-config`: the SDK's `strictMcpConfig` with the snapshot in `mcpServers`, so no
 *   user, local, project or plugin configuration is read for the run.
 * - `codex-home-overlay`: a per-run `CODEX_HOME` whose generated `config.toml` holds only the
 *   snapshot, verified before every thread start against every other configuration layer.
 * - `agy-gemini-dir`: a launch-private `--gemini-dir` for `agy acp` whose `config` folder holds
 *   no `mcp_config.json`, so none of the operator's own agy servers start, and the snapshot in
 *   ACP `session/new` `mcpServers` beside Mission's server (`spike-findings.md` answer 18).
 *
 * `secrets` is how a secret-bearing or global server reaches only its own process: Mission's
 * scoped launcher, which redeems a single-use ticket for that one server's definition.
 */
export interface McpSelectionSpec {
  mechanism: "strict-mcp-config" | "codex-home-overlay" | "agy-gemini-dir";
  secrets: "scoped-launcher";
  /**
   * Whether a profile may give the pinned set up for everything the harness loads natively
   * (`ResidentMcpSection.nativeSources: "all"`). Null where only the pinned set is offered: the
   * editor does not show the choice and a profile that makes it is refused at save and launch.
   */
  allNativeSources: AllNativeMcpSourcesSpec | null;
}

/**
 * How a harness starts a resident on all of its native MCP sources instead of a pinned set.
 *
 * - `lift-strict-mcp-config`: the launch leaves out `strictMcpConfig` and
 *   `disableClaudeAiConnectors`, so Claude Code loads its own configuration and connectors at
 *   every start, as a terminal session does, beside Mission's server and the snapshot of the
 *   profile's custom servers in `mcpServers`. A profile may opt out of cloud connectors with
 *   a launch-scoped environment setting while retaining these native sources.
 * - `codex-native-home`: the app-server uses the normal Codex home and adds the
 *   profile's custom servers through launch overrides.
 */
export interface AllNativeMcpSourcesSpec {
  mechanism: "lift-strict-mcp-config" | "codex-native-home";
  /** What the harness then loads on its own, as the editor and its confirmation name it. */
  sources: string;
}

/**
 * Installing skills for a harness and invoking them in a live session.
 *
 * Null means the harness does not load Mission Control-managed skills. Within a
 * non-null spec, reload and typed invocation are independent capabilities: a harness
 * may watch its directory without a reload command, or load skills without exposing a
 * composer syntax that runs one by name.
 */
export interface SkillsSpec {
  /**
   * The command that makes a live session re-read its skills directory without being
   * restarted. Verified against claude 2.1.211: a directory symlinked in AFTER a session
   * reached its prompt is picked up by this and nothing else - there is no watcher on the
   * skills directory.
   *
   * Spelled once here because it is typed into a live pane, so the bytes must have
   * exactly one definition. It must also stay a SINGLE LINE - a slash command carrying
   * a newline is two submissions.
   *
   * Do NOT parse what comes back. On a REMOVAL the count correctly dropped (the skill
   * really did unload) while the label still read "(no changes)". The unload is real; the
   * message is not trustworthy. Treat delivery as fire-and-forget.
   */
  reloadCommand: string | null;
  reloadIdleSource: "hooks" | "transcript" | null;
  /**
   * The runtimes `reloadCommand` means anything on, when not all of them. Absent means every
   * runtime the harness has. A runtime left out is owed no reload: a session there picks a
   * change up at its next launch, and is neither counted nor sent the command - which, on a
   * runtime that does not know it, would arrive as a prompt for the model to read.
   */
  reloadRuntimes?: readonly SessionRuntime[];
  /**
   * Set when the harness neither takes a reload command nor watches its directory: a change
   * reaches a running session only when it next launches or resumes. The skills panel says
   * so rather than counting the harness among those that pick changes up by themselves.
   */
  loadsAtLaunchOnly?: true;
  /**
   * How a skill's NAME becomes the ONE line typed into this harness's composer to run
   * it, or null when the harness loads skills but offers no typed invocation at all.
   *
   * The three shipped harnesses spell the same act three different ways, and the whole
   * point of this slot is that no caller has to know which is which. A harness-specific
   * invocation sent to a different TUI is just literal text it cannot execute.
   *
   * A line, not a token, because the invocation is not the only thing that has to be
   * true: it must also SUBMIT. Measured against codex-cli 0.145.0, over the daemon's own
   * delivery (tmux bracketed paste, then one Enter):
   *
   *  - `$name` at the end of the composer opens Codex's skill-mention popup ("Press enter
   *    to insert or esc to close"). That popup EATS the first Enter to insert the
   *    mention, so the message is still sitting unsubmitted afterwards - and Codex
   *    declares `pastePlaceholder: null`, so delivery spends exactly one Enter and has no
   *    evidence to retry on. The wrap-up would silently never be sent.
   *  - Worse when the name matches nothing: the popup says "no matches" and Enter does
   *    nothing AT ALL, so the composer can never be submitted without an Esc first.
   *  - A SPACE (and only whitespace - a trailing `.` is read as part of the name and
   *    lands back in "no matches") closes the popup. The token then stays plain text
   *    rather than becoming a mention token, and one Enter submits it - and the skill is
   *    still loaded and followed, because every skill's name and description are already
   *    in Codex's system prompt.
   *
   * So Codex's line carries a trailing clause. It is not decoration: it is what keeps the
   * line submittable by the one Enter this harness gets.
   *
   * Keep it a SINGLE LINE for `reloadCommand`'s reason - `sendText` submits on every
   * embedded newline, so a wrapped invocation is two half-instructions.
   *
   * Changing what a harness returns here RETIRES a payload: `isWrapupPayload` recognises
   * Foreman's own instruction coming back as a session's goal by composing this, so an
   * older spelling still sitting in someone's DB has to be moved to
   * `RETIRED_WRAPUP_PAYLOADS` (`@shared/queue.ts`) rather than dropped.
   */
  invoke: ((name: string) => string) | null;
  /**
   * How prose NAMES a skill for this harness, as opposed to `invoke`, the line that is typed to
   * run it: the sigil and the name, with nothing after them. Turn one's "Skills for this task"
   * section says which skill to use and when, and Codex's invocation clause ("run this skill
   * now") would contradict a line that says not to run it yet. Null exactly when `invoke` is.
   */
  reference: ((name: string) => string) | null;
  /**
   * Env var naming the skills directory outright, overriding both paths below. A test (or
   * an operator) that wants a specific directory names it and gets it.
   */
  dirEnvVar: string;
  /**
   * Path segments under the operator's REAL home - the machine-wide install, which is the
   * whole point of the feature.
   */
  homeDir: readonly string[];
  /**
   * Env var that moves the home `homeDir` is under, as the harness itself reads it. Absent
   * means the harness always uses the account's home.
   */
  homeVariable?: string;
  /**
   * The single directory name used when the daemon runs on an explicit home override that is
   * not the default state dir. An isolated daemon has its own, usually empty, config and no
   * business reconciling the real install's symlinks against it - see `skillsDirFor`, which
   * records the data loss that rule exists to prevent, and why an explicit home that IS the
   * default state dir (the packaged app's) still reconciles the real directory.
   */
  isolatedDirName: string;
}

/**
 * How one runtime receives a session skill bundle (`src/server/skills/session-bundle.ts`).
 *
 * `liveReload` says whether a running session on this runtime picks up a change to its bundle
 * (by the harness's own watcher or `SkillsSpec.reloadCommand`). False means a toggle reaches
 * that session at its next launch. The reload itself is still `SkillsSpec`'s; this only states
 * whether the bundle's folder is one the reload re-reads.
 */
export type SessionSkillsDelivery =
  | {
      /** Launch argv naming the bundle root. Rendered on fresh launch and on resume. */
      kind: "launch-args";
      args: (root: string) => readonly string[];
      liveReload: boolean;
      /**
       * A one-time trust record the harness needs before it loads a launch-named folder
       * without asking, or null when it asks nothing. Named here, run by the daemon
       * (`src/server/skills/delivery.ts`).
       */
      folderTrust: "claude-project-trust" | null;
    }
  | {
      /**
       * The embedded driver passes the bundle root through a launch option of its SDK: Claude's
       * `additionalDirectories` (a folder whose `.claude/skills` loads), Pi's resource-loader
       * `additionalSkillPaths` (a folder whose skills load).
       */
      kind: "sdk-option";
      option: "additionalDirectories" | "additionalSkillPaths";
      liveReload: boolean;
    }
  | {
      /**
       * The embedded driver hands its app-server the bundle's skills folder as an extra skill
       * root (`skills/extraRoots/set`) after `initialize` and before it opens a thread.
       */
      kind: "app-server-roots";
      liveReload: boolean;
    }
  | {
      /**
       * The launch runs from a private copy of the harness's home, whose skills folder is a real
       * folder: a link to each of the operator's own entries plus the bundle's skills. `overlay`
       * names the home (`src/server/skills/delivery.ts` resolves it). `codex-home` is the bundle
       * root itself, linking back to every entry of the operator's Codex home and holding the
       * copies in its skills folder; `agy-gemini-dir` is the private `--gemini-dir` an `agy acp`
       * launch runs from, whose `skills` folder links the operator's own and the bundle's skills.
       */
      kind: "home-overlay";
      overlay: "codex-home" | "agy-gemini-dir";
      liveReload: boolean;
    };

/**
 * Per-session skill delivery: the enabled catalog skills copied into a private folder for one
 * session, instead of (or, during the rollout, beside) the machine-wide links `SkillsSpec`
 * describes. Behind the `session-scoped-skills` preview flag.
 *
 * Declared only when EVERY runtime in `runtimes` has a delivery, so "this harness gets
 * session skills" is one answer per harness rather than per launch. Launchers read this slot;
 * none of them compares agent names.
 */
export interface SessionSkillsSpec {
  /** One delivery per runtime the harness has. */
  delivery: Readonly<Partial<Record<SessionRuntime, SessionSkillsDelivery>>>;
  /**
   * The bundle's folder layout for this harness: `root` is the folder the session is pointed
   * at, relative to the bundle; `skills` is where `mission-<id>/` copies sit, relative to `root`.
   */
  layout: { root: readonly string[]; skills: readonly string[] };
  /**
   * The harnesses whose machine-wide skills folder (their `SkillsSpec`) this harness also
   * reads. The duplicate rule leaves a skill out of the bundle while one of our links for it
   * exists in any of these folders, so nothing loads twice.
   */
  readsGlobalSkillsOf: readonly AgentType[];
}

/** Machine-wide file extension loader; directory resolution is shared with skills. */
export interface ExtensionsSpec extends Pick<SkillsSpec, "dirEnvVar" | "homeDir" | "isolatedDirName"> {
  /** Pi discovers the entry name, so this must end in .js. */
  linkName: string;
}

/**
 * Running a Foreman work queue against this harness.
 *
 * Two things have to be true to queue work: the agent must report when it picks an item
 * up and finishes it (hooks), and its transcript must be readable back to check that it
 * did. Claude and Codex can do both and use the harness-neutral pane delivery path. Codex
 * hooks are attached only to Mission Control launches, so a discovery-only session still
 * takes the per-session refusal until one reports a hook. Pi has readable turns and lifecycle
 * events, but its Mission integration has not shipped yet, so its per-session refusal states
 * that current gap.
 *
 * Whatever the reason, the consequence of a null is the same and is why it is not a
 * detail: a queue on a session the worker skips is a one-way trip to nowhere. Because the
 * session is LIVE its key is live, so neither the cwd re-attach hint nor the orphan sweep
 * would ever offer the batch to anyone.
 */
export interface WorkQueueSpec {
  /** Omitted preserves both runtimes for existing harnesses. */
  runtimes?: readonly SessionRuntime[];
  /**
   * What to tell the operator when the harness CAN hold a queue but this particular
   * session has never reported a hook - a fixable install problem, as distinct from the
   * permanent incapacity `null` describes.
   */
  uninstrumentedWhy: string;
}

/**
 * Clearing the agent's conversation context in place, without restarting it.
 *
 * Null means there is no such command, and the reset path degrades to `cleared: false` -
 * the identical answer a session with no pane has always produced, which every caller
 * already handles. `resetToOrigin` used to send Claude's `/clear` to EVERY agent type
 * ungated, which for a harness that does not speak Claude's slash commands typed a
 * literal `/clear` into the composer as a prompt.
 */
export interface ClearContextSpec {
  /**
   * The command typed into the pane. Single-line, for `reloadCommand`'s reason: a newline
   * is a second submission.
   */
  command: string;
}

/**
 * Registering our MCP server with the agent's own client.
 *
 * Null means the agent has no MCP client to register with, so the installer says so
 * rather than shelling out to a CLI that was never going to exist.
 */
export interface McpSpec {
  /** The CLI that owns the registration, resolved on PATH. */
  cli: string;
  /** Where the registration is written (`claude mcp add -s <scope>`). */
  scope: string | null;
  /** Flag used for each environment assignment by this CLI. */
  envFlag: "-e" | "--env";
  /** The name we register under - also the name an uninstall removes. */
  serverName: string;
  /** Read-back contract used to retarget an existing registration during an app move. */
  /**
   * `homeVariable`, when the CLI honours one, names the variable that moves its configuration
   * home. A set value that resolves elsewhere is refused rather than checked in the default file:
   * the CLI wrote the registration there, so the default file cannot prove ownership.
   */
  migration: { kind: "jsonc"; homeFile: string; key: string; homeVariable?: string } | { kind: "cli-json"; homeFile: string; homeVariable: string };
  /**
   * Where `mcp add` takes the `--` that ends its own options. `"before-command"` is
   * `<name> <env flags> -- <command> <args>` (Claude, Codex). `"after-command"` is
   * `<name> <env flags> <command> -- <args>`: measured against Gemini CLI 0.72.1, a `--` ahead
   * of the command leaves `gemini mcp add` with one positional ("Not enough non-option
   * arguments: got 1, need at least 2") and it registers nothing. Omitted means
   * `"before-command"`.
   */
  commandSeparator?: "before-command" | "after-command";
}

/**
 * How Mission Control's own tools reach the model, distinct from the vendor MCP client.
 * The mechanism describes the route, not whether it is currently installed. Launch scope
 * is reported by the argv builder; machine scope needs an installation probe.
 */
export interface MissionToolsSpec {
  mechanism: "mcp-client" | "installed-extension";
  scope: "launch" | "machine";
}

/** Selecting and applying reasoning effort at launch and in a live session. */
export interface EffortSpec {
  /** Values the harness accepts, in increasing order of reasoning spend. */
  levels: readonly ThinkingLevel[];
  /**
   * Values the model currently selected in a session accepts. A harness-level list is
   * still needed for launch settings, where no session model exists yet; the live
   * picker must ask the model because providers can expose different ceilings.
   */
  levelsFor(modelId: string | null): readonly ThinkingLevel[];
  /** Exact argv fragment that applies one level to a newly launched session. */
  launchArgs(level: ThinkingLevel): readonly string[];
  /**
   * WHEN an embedded driver's accepted level actually takes effect.
   *
   * `"now"` means the driver moves the conversation it is already running, so the change
   * is observable as soon as the call returns. `"next-turn"` means the level rides the
   * next turn the driver starts and the running one keeps its old value - the card must
   * say the selection is pending rather than claim it applied. `null` is a harness with
   * no embedded effort control at all.
   *
   * Declared here, and read by the route, so "does this accepted change need a pending
   * projection" is a fact about the harness rather than a branch on an agent name.
   */
  driverApplies: "now" | "next-turn" | null;
  /** The SDK driver owns the live level and accepts an absolute choice even before reporting one. */
  driverOwnsEffort?: boolean;
  /**
   * Split a legacy effort-suffixed model id into its base model id and separate effort when
   * this harness's older builds stored effort inside the model id.
   */
  normalizeModelSelection?: (
    model: string,
    effort: ThinkingLevel | null,
  ) => { model: string; effort: ThinkingLevel | null };
  /** The harness's own session-scoped effort control, or null when it has none. */
  sessionPicker:
    | {
        kind: "horizontal";
        command: string;
        composerReady(paneText: string): boolean;
        visible: RegExp;
        selected(paneText: string, model: string): ThinkingLevel | null;
        commit: string;
      }
    | {
        kind: "shortcuts";
        composerReady(paneText: string): boolean;
        selected(paneText: string, modelId: string): ThinkingLevel | null;
        lower: "shift-down";
        raise: "shift-up";
      }
    | null;
}

/**
 * Pinning a launch's advisor (a stronger model the executor may consult) without touching
 * the operator's settings files.
 *
 * Every helper takes a NON-NULL choice. Inherit is `null` on the task and never reaches
 * them: a caller holding `null` renders no argv, no env and no settings, which is what
 * keeps an Inherit launch byte-identical to one from before this capability existed.
 */
export interface AdvisorSpec {
  /** The choices a dispatch may pin, besides Inherit. */
  values: readonly AdvisorChoice[];
  /** Terminal argv for one choice. Empty when the choice is carried by env alone. */
  launchArgs(choice: AdvisorChoice): readonly string[];
  /** Extra environment for one choice, on either runtime. */
  launchEnv(choice: AdvisorChoice): Readonly<Record<string, string>>;
  /** Keys merged into the SDK's flag-layer `Options.settings` for one choice. */
  sdkSettings(choice: AdvisorChoice): Readonly<Record<string, string>>;
  /**
   * Whether an advisor named by `advisor` (a choice alias or a raw id read from a settings
   * file) is less capable than the session model `executor`, which the CLI's pairing rule
   * says it will not consult on the main conversation. False when either side is unknown:
   * a guess here would print a warning about a pairing nobody can judge.
   */
  weakerThan(advisor: string, executor: string): boolean;
}

/**
 * A Claude model family's place in the capability order the advisor pairing rule compares,
 * read from an alias (`opus`) or an id (`claude-opus-5-5[1m]`). Null for anything else.
 * Family, not version: the `opus` alias names the newest Opus, so an Opus advisor is never
 * weaker than an Opus session, whichever generation the session runs.
 */
const CLAUDE_FAMILY_ORDER = ["haiku", "sonnet", "opus", "fable"] as const;
function claudeFamilyRank(model: string): number | null {
  const m = /^(?:claude-)?(haiku|sonnet|opus|fable)(?:\b|-)/i.exec(model.trim());
  return m ? CLAUDE_FAMILY_ORDER.indexOf(m[1]!.toLowerCase() as (typeof CLAUDE_FAMILY_ORDER)[number]) : null;
}

const CLAUDE_PICKER_VISIBLE = /◉\s+(?:xhigh|medium|high|max|low)\s+effort[\s\S]*use this session only/i;

function claudeComposerReady(paneText: string): boolean {
  const prompt = paneText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("❯"))
    .at(-1);
  return prompt === "❯";
}

function claudePickerSelection(paneText: string, _model: string): ThinkingLevel | null {
  if (!CLAUDE_PICKER_VISIBLE.test(paneText)) return null;
  const match = /^\s*◉\s+(xhigh|medium|high|max|low)\s+effort\b/im.exec(paneText);
  return match ? (match[1]!.toLowerCase() as ThinkingLevel) : null;
}

function codexComposerReady(paneText: string): boolean {
  const prompt = paneText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("›"))
    .at(-1);
  return prompt === "›" || prompt === "› Ask Codex to do anything" || prompt === "› Use /skills to list available skills";
}

function codexStatusSelection(paneText: string, modelId: string): ThinkingLevel | null {
  const escaped = modelId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^\\s*${escaped}\\s+(low|medium|high|xhigh|max|ultra)(?:\\s|·)`, "im").exec(paneText);
  if (!match) return null;
  const level = match[1]!.toLowerCase();
  return level === "ultra" ? "max" : level as ThinkingLevel;
}

/**
 * Can one dispatched session hold WRITE access to checkouts outside its own cwd?
 *
 * The capability behind multi-repo tasks. A session's cwd is always the primary repo's
 * worktree; a secondary repo is a second worktree the same session is granted access to,
 * and a harness that cannot express that grant at launch cannot run one of these tasks.
 *
 * A spec rather than a boolean, for the reason `permissionModes` is one: the answer the
 * dispatcher needs is which flags grant access, or why no grant is needed. Keeping that beside
 * the measurement is what stops a launch path from re-deriving it per harness. Null is a
 * MEASURED unsupported, never a placeholder.
 */
export type MultiRepoDispatchSpec =
  | {
      kind: "flags";
      /** Launch argv granting every directory; called only with a non-empty list. */
      launchArgs: (dirs: readonly string[]) => string[];
      /** Whether the embedded driver also carries the grant. */
      sdk: boolean;
    }
  | {
      kind: "no-boundary";
      /** Measured reason no directory grant is needed. */
      why: string;
      sdk: boolean;
    }
  | {
      /**
       * The embedded driver grants every directory through a protocol field when it opens the
       * session (ACP `session/new` `additionalDirectories`), with no launch argv. Only an
       * embedded runtime carries it, so `sdk` is always true.
       */
      kind: "session-field";
      field: "additionalDirectories";
      sdk: true;
    };

/**
 * Stopping the turn this session is running right now, without ending the session.
 *
 * The gesture is one key (Ctrl+C on the dashboard) and the mechanism is per-runtime, which
 * is the whole reason this is a spec rather than a boolean: an embedded session is stopped
 * through its driver's own interrupt primitive, and a pane-backed one by writing `Escape`
 * into the terminal - never by forwarding the operator's literal Ctrl+C, which both shipped
 * TUIs read as "clear the input line" and, pressed twice, as "quit".
 *
 * It carries the RUNTIMES and nothing else, because that is the only part of the answer the
 * browser needs: whether to offer the control on this card, and what to say in the tooltip
 * when it cannot. The concrete keystroke is a terminal `Key`, which lives in
 * `src/server/terminal/` and cannot be named from a browser-safe module - the same split
 * `runtimes`/`sdk` and `resumes`/`resume` already use.
 *
 * Null means this harness cannot be interrupted on any runtime at all. That is a permanent
 * incapacity rather than a gap in the plumbing, and the consequence is stated rather than
 * hidden: the card draws the control disabled with the sentence
 * `interruptUnsupportedWhy` composes, so an operator learns the turn has to finish or the
 * session has to be killed instead of pressing a key that silently does nothing.
 */
export interface InterruptSpec {
  /** Runtimes on which this harness's current turn can be stopped. */
  runtimes: readonly SessionRuntime[];
}

/**
 * How the operator reaches this harness's sessions from claude.ai/code and the phone (Remote
 * Control), per runtime. Behind the `remote-control` preview flag.
 *
 * - `sdk`: the Agent SDK driver can turn Remote Control on and off on its own live query
 *   (`SdkSessionHandle.setRemoteControl`). The live handle still decides: a driver whose installed
 *   SDK lacks the method is refused with `REMOTE_CONTROL_SDK_MISSING`.
 * - `terminalCommand`: the slash command a terminal session takes to start Remote Control itself,
 *   typed by Send /remote-control only while the terminal is at its prompt. Mission Control does
 *   not track a terminal session's Remote Control state.
 */
export interface RemoteControlSpec {
  sdk: boolean;
  terminalCommand: string | null;
}

/**
 * How this harness carries the operator's REPOSITORY STANDING INSTRUCTIONS - text that is
 * not a conversation turn - per runtime.
 *
 * A spec rather than a boolean for the reason `permissionModes` is one: the answer the
 * composer needs is not "yes" but "which channel", and the channel differs by RUNTIME
 * within a single harness. Claude carries it as a system-prompt append on both of its
 * runtimes, by two different spellings; Codex has a channel on its embedded driver and
 * none in a terminal; Pi has one system-prompt append that both of its runtimes reach, by
 * a flag in a terminal and by the same resource-loader option in its driver.
 *
 * A runtime ABSENT from the record has no such channel, and the text is composed into turn
 * one instead. That is not a degradation - it is the other half of the same contract, and
 * it is why this is a record of what EXISTS rather than a nullable capability: a pair with
 * no entry still receives the instruction.
 *
 * Read ONCE, here, by everything that needs the answer - the launch composer, the resolved
 * route's preview, and the snapshot. Two independent readings of "does this pair have a
 * channel" are exactly how a future harness ends up either double-delivered (the agent
 * reads the same rule twice in its first turn) or silently undelivered.
 */
export interface StandingInstructionsSpec {
  outOfBand: Partial<Record<SessionRuntime, StandingInstructionsMechanism>>;
}

/**
 * Can this harness publish a checkout file as a hosted, shareable page - and if not, why not.
 *
 * A union rather than a nullable spec for `ModelDiscoverySpec`'s reason: the Files tab draws
 * the Publish control on every harness and needs a sentence for the ones that cannot, so a
 * harness that does not publish has to say why rather than leave the browser to invent it.
 *
 * `prompt` is the whole mechanism. Mission Control does not upload anything itself; it sends
 * the session one ordinary turn asking the agent to publish the file with its own tool, so
 * the publish happens under the agent's own sign-in and permission rules. The prompt names
 * the file and forbids rewriting it, because the operator's contract is that the page shared
 * is the page on disk.
 *
 * `sourceExtensions` is the vendor's own list of publishable source files, lowercase with
 * the dot, so the control is not offered on a file the tool would refuse.
 */
export type ArtifactPublishingSpec =
  | {
      publishes: true;
      /** What the published page is called, as a person reads it: "Claude artifact". */
      label: string;
      sourceExtensions: readonly string[];
      prompt: (path: string) => string;
    }
  | { publishes: false; unavailable: string };

/**
 * Live model discovery, and the sign-in that makes it answer anything.
 *
 * A UNION rather than two independent fields, because only two of the four combinations
 * are real and the other two are nonsense a registry entry could otherwise ship:
 * a harness that discovers but cannot say how to sign in renders a signed-out notice with
 * no remedy - the exact defect this pair was added to fix - and a harness on shipped rows
 * carrying a sign-in sentence advertises an account for a catalog it never asks about.
 * `discoversModels` discriminates, so the compiler refuses both, and a consumer that has
 * checked the flag gets `modelProviderSignIn` as `string` with no null to re-handle.
 *
 * `discoversModels` - does this harness answer a live model catalog, rather than only its
 * shipped rows? The pure half of `Harness.models.discover`
 * (`src/server/harness/types.ts`), and here for the reason `runtimes` and `resumes` are:
 * the BROWSER asks it. The catalog notice beside every picker - "checking", "showing
 * built-in rows", and the retry button - is meaningful only for a harness that has
 * something to check, and the browser cannot import a spec that spawns a subprocess to
 * find out.
 *
 * ONE FACT IN TWO FILES with `HARNESSES[a].models.discover !== null`, the treatment
 * `runtimes` / `resumes` get: `harness-model-catalog.test.ts` fails until they agree, so a
 * probe cannot ship with no way to report its failure and the browser cannot offer to
 * retry a discovery that does not exist. That flag replaced a proxy that asked whether any
 * row reported a provider - true for Pi, false for everything else, so it read correctly
 * while Pi was the only harness that discovered, and then silently hid Codex's degraded
 * state, because Codex reports no provider per row and discovers anyway.
 *
 * `modelProviderSignIn` - how a human signs this harness in to those providers, as one
 * sentence the catalog notice appends when the probe says there are none. A discovering
 * harness answers with the models its SIGNED-IN accounts offer, so "no rows" and "no
 * account" are one state seen from two sides. Measured against pi 0.84.2: an installation
 * with no provider credentials answers `get_available_models` with `{"models":[]}` and
 * exits 0, which the probe reports as `unavailable`. The notice used to render that as
 * "Pi did not report any available provider models" - true, and no help at all to the one
 * person who could fix it by signing in. Per harness rather than one shared sentence,
 * because the act genuinely differs: Pi is signed in from inside a session with `/login`,
 * Codex from a terminal with `codex login`. Plain text, not markup - the notice renders it
 * as a sentence a person reads.
 */
export type ModelDiscoverySpec =
  | { discoversModels: true; modelProviderSignIn: string }
  | { discoversModels: false; modelProviderSignIn: null };

/**
 * The slots every harness answers the same way, whatever it decides about discovery.
 *
 * Not exported: `HarnessCapabilities` below is the type callers hold, and splitting the
 * base out is a mechanism for intersecting `ModelDiscoverySpec` in rather than a second
 * vocabulary to learn.
 */
interface HarnessCapabilitiesBase {
  /**
   * How an image the operator pastes reaches this harness, per session runtime.
   * `"blocks"`: the driver sends the pixels as native image content, so the agent needs no file
   * access (`SdkTurn.images`). `"path"`: the image is saved and its absolute path goes into the
   * prompt for the agent to open with its own file tools. `"none"`: the harness takes neither, and
   * a composer refuses the attachment before it is sent.
   */
  imageInput: Record<SessionRuntime, ImageInputMode>;
  /**
   * Whether this harness's Agent SDK driver is a process of its own that a pause can stop
   * (`src/server/pause/freezer.ts` freezes the daemon's child). False for a driver that runs
   * inside the daemon, which has nothing to stop: pausing it holds the session - nothing new is
   * sent and its current turn finishes - but freezes nothing, and its network stays in use
   * until that turn ends. Only the `sdk` runtime is asked; a terminal agent is always a process.
   */
  sdkDriverStoppable: boolean;
  /** Measured resident maintenance layers. Claude native threshold failed the 2.1.310 probe. */
  residentCompaction: { betweenIterations: boolean; nativeBackstop: boolean } | null;
  /**
   * Whether an Agent SDK launch can be limited to a named list of the harness's own built-in
   * tools (shell, file edits and the rest), with every other built-in removed from the model.
   * A system resident (Copilot) runs only on a harness that declares it, because its read-only
   * boundary covers those tools as well as Mission MCP calls (`residentSystemBoundaryForTask`).
   * Null for a harness whose native tools cannot be withheld at launch.
   *
   * `toolSearch` names the built-in that loads MCP tool definitions on demand. Every limited
   * launch keeps it, because without it the harness sends every connector's full definition on
   * every request: a resident with the operator's native connectors then overflows its context
   * window before its first word. It is a search over tool schemas, not a way to act.
   */
  builtinToolAllowlist: { mechanism: "sdk-tools-option"; toolSearch: string } | null;
  /**
   * Whether an Agent SDK launch can hold the harness's own built-in tools inside a read-only
   * sandbox with no network, and report the sandbox it applied so the launch can check it. The
   * tools stay offered: a shell can read files, but cannot write or reach the daemon. Only a
   * system resident's fallback may run on such a harness, by the operator's choice for Copilot
   * (Phase 5): its primary runs where `builtinToolAllowlist` removes the tools instead.
   */
  systemResidentSandbox: { mechanism: "app-server-read-only" } | null;
  /**
   * How a resident's start preflight measures its first request against the model's context
   * window (`docs/residents.md#when-a-launch-would-not-fit`).
   *
   * - `harness`: the harness reports its own request before any turn (`sdk-context-usage`: Claude
   *   Code's `getContextUsage`), per MCP server, so the preflight can name what is large. When it
   *   cannot (an older CLI, a transport without the control, a failed read), the preflight falls
   *   back to the same estimate an `estimate` harness uses, from this entry's numbers.
   * - `estimate`: nothing is reported before a turn, so Mission Control estimates the request:
   *   `baseTokens` for the harness's own system prompt and built-in tool definitions, measured
   *   from its first turns; the standing instructions at three bytes a token; and
   *   `perServerTokens` for each MCP server the launch names, the entry a harness that sends no
   *   tool definitions up front still lists. Neither estimating harness sends per-tool MCP
   *   definitions before a tool is used: Codex lists each server's name, and agy reaches every MCP
   *   tool through its one `call_mcp_tool` tool.
   *
   * `alwaysLoad`: whether the harness's MCP configuration has an `alwaysLoad` setting that sends a
   * server's tools on every request, so the fix a message gives may say to turn it off.
   *
   * Null for a harness that runs no resident.
   */
  contextReport:
    | { source: "harness"; mechanism: "sdk-context-usage"; baseTokens: number; perServerTokens: number; alwaysLoad: boolean }
    | { source: "estimate"; baseTokens: number; perServerTokens: number; alwaysLoad: boolean }
    | null;
  /** Matches this entry's key in `HARNESS_CAPABILITIES`. */
  id: AgentType;
  /** Preview flag gating visibility and new dispatches for this harness, or null when generally available. */
  previewFlag: FeatureFlagId | null;
  /** Outside the ordinary harness pickers: supports only a plain-text interactive launch. */
  interactiveDispatchOnly?: true;
  /**
   * Mission MCP calls registered for this harness's own launch and resume, and only those. Distinct
   * from `missionTools`: a harness that declares this carries no Mission tool vocabulary, so task
   * kinds, ensembles, pipelines and residents that require `missionTools` stay unavailable on it.
   */
  scopedMissionMcp?: { calls: readonly string[] };
  /**
   * The runtimes this harness can be driven over, in preference order.
   *
   * Pure data, and here rather than beside the driver, because the BROWSER asks it: the
   * Harnesses panel uses this list to describe runtime availability. The first runtime
   * is the fallback for missing or unusable stored choices.
   *
   * `"sdk"` here and `HARNESSES[a].sdk !== null` are ONE FACT IN TWO FILES, the treatment
   * `GOAL_UNSUPPORTED` gets: `harness-sdk.test.ts` fails until they agree, so a capability
   * cannot advertise a driver that does not exist and a driver cannot ship invisible.
   */
  runtimes: readonly [SessionRuntime, ...SessionRuntime[]];
  /**
   * Can this harness's CLI reopen a conversation it already holds?
   *
   * The pure half of `Harness.resume` (`src/server/harness/types.ts`), and here for the
   * same reason `runtimes` is: the BROWSER asks it. The conversation pane shapes its
   * agent launcher from this - a harness that answers `false` gets a disabled control
   * carrying a sentence rather than one that spawns a command line the CLI will reject -
   * and it cannot import a spec that resolves a binary off the filesystem.
   *
   * ONE FACT IN TWO FILES with `HARNESSES[a].resume !== null`, the treatment `runtimes` /
   * `sdk` gets: `harness-resume.test.ts` fails until they agree, so a capability cannot
   * advertise a resume that does not exist and a spec cannot ship unreachable.
   *
   * Gemini answers `false`: agy reopens a conversation only through its own ACP
   * `session/resume`, which the embedded driver uses on restart and on a hibernated task's
   * Resume, and has no command line to hand one to. The others answer `true`, each measured
   * against a real install rather than assumed.
   */
  resumes: boolean;
  permissionModes: PermissionModeSpec | null;
  skills: SkillsSpec | null;
  /** Null until every runtime of this harness can receive a session skill bundle. */
  sessionSkills: SessionSkillsSpec | null;
  /** Null until exact isolation, including native additions on resume, has passed a real probe. */
  skillSelection: SkillSelectionSpec | null;
  /** Null until a real probe shows a launch starts exactly a run's MCP snapshot. */
  mcpSelection: McpSelectionSpec | null;
  extensions: ExtensionsSpec | null;
  workQueue: WorkQueueSpec | null;
  clearContext: ClearContextSpec | null;
  mcp: McpSpec | null;
  missionTools: MissionToolsSpec | null;
  /** Null only for a harness with no launch-time reasoning-effort control. */
  effort: EffortSpec | null;
  /** Null for a harness with no advisor tool to pin at launch. */
  advisor: AdvisorSpec | null;
  /** Null for a harness whose write scope could not be widened past cwd at launch. */
  multiRepoDispatch: MultiRepoDispatchSpec | null;
  /** Null for a harness whose running turn cannot be stopped on any runtime. */
  interrupt: InterruptSpec | null;
  /** Verified mid-turn delivery, distinct from typing into a terminal composer. */
  steering: InterruptSpec | null;
  /** Null for a harness with no Remote Control on any runtime. See `RemoteControlSpec`. */
  remoteControl: RemoteControlSpec | null;
  /**
   * Which channel carries repository standing instructions, per runtime. Never null: a
   * harness with no out-of-band channel declares an empty record and is prefixed instead.
   */
  standingInstructions: StandingInstructionsSpec;
  /** Never null: a harness that cannot publish names the reason the Files tab shows. */
  artifactPublishing: ArtifactPublishingSpec;
}

const EFFORT_LEVELS_THROUGH_XHIGH = THINKING_LEVELS.filter((level) => level !== "max");

/**
 * Claude Code's skills capability, named so `claudeSkillsDir` can reach it without a
 * null check.
 *
 * The reconciler folds over EVERY declaring harness now (`skillsDirs()`), which is what
 * this comment used to predict - except that it named `skillsAgents()` as the selector,
 * and that turned out to be the wrong one: it filters on `reloadCommand`, so a harness
 * that loads skills without needing a nudge (Codex) would have been left out of the very
 * loop that installs them. Install and nudge are two capabilities.
 */
/**
 * One agent's capabilities, as far as they can be stated without touching a disk.
 *
 * An intersection rather than one interface because `ModelDiscoverySpec` is a union, and
 * an interface cannot extend one. Every call site still sees one flat object: `runtimes`,
 * `discoversModels` and `modelProviderSignIn` read the same way they always did.
 */
export type HarnessCapabilities = HarnessCapabilitiesBase & ModelDiscoverySpec;

export const CLAUDE_SKILLS: SkillsSpec & { reloadCommand: string } = {
  reloadCommand: "/reload-skills",
  reloadIdleSource: "hooks",
  // Terminal sessions take `/reload-skills` via the pane reloader. Embedded SDK sessions watch
  // their `--add-dir` / skills folders live (measured on Claude Code 2.1.341+) and never receive
  // keystroke or turn-injected `/reload-skills` commands.
  reloadRuntimes: ["terminal"],
  // The shipped spelling, unchanged: a skill is a slash command, and the bare command
  // submits. Claude also verifies its own submits (`pastePlaceholder` is non-null here),
  // so this line does not have to survive a single unverified Enter the way Codex's does.
  invoke: (name) => `/${name}`,
  reference: (name) => `/${name}`,
  dirEnvVar: "CLAUDE_SKILLS_DIR",
  homeDir: [".claude", "skills"],
  isolatedDirName: "claude-skills",
};

export const HARNESS_CAPABILITIES: Record<AgentType, HarnessCapabilities> = {
  claude: {
    id: "claude",
    previewFlag: null,
    sdkDriverStoppable: true,
    imageInput: { terminal: "path", sdk: "blocks" },
    // The list declares what the harness supports; dispatch takes the configured runtime.
    // `"sdk"` here and `HARNESSES.claude.sdk` are one fact in two files
    // (`harness-sdk.test.ts`).
    runtimes: ["terminal", "sdk"],
    // `claude --resume <id>`. Already shipping - this is the argv the embedded handoff
    // has spawned since the first driver landed.
    resumes: true,
    // The SDK's account-shaped rows are mapped to safe resolved model ids by the
    // Claude harness probe. Modes and moving aliases never become persisted choices.
    discoversModels: true,
    modelProviderSignIn:
      "Claude only lists models available to its signed-in account. If you are signed out, run claude auth login in a terminal and try again.",
    permissionModes: {
      // `dontAsk` is deliberately absent: it is settable only at startup and Shift+Tab
      // never reaches it, so offering it would promise a walk that cannot arrive. It
      // still renders on the chip when a session was started in it.
      pickable: ["default", "acceptEdits", "plan", "bypassPermissions", "auto"],
      liveControl: { kind: "cycle" },
      onDispatch: "auto",
      // `--permission-mode <mode>` starts Claude in that mode (verified against 2.1.219;
      // choices: acceptEdits, auto, bypassPermissions, manual, dontAsk, plan). One token
      // differs from our `PermissionMode`: the default mode is `default` on Claude's hooks
      // and `manual mode on` in its footer, but the CLI spells it `manual` - the mirror of
      // `FOOTER_MODES` mapping `manual mode on` back to `default` on the reading side. The
      // flag does NOT skip the folder-trust dialog (that is only waived for `-p`/non-TTY
      // runs), but it no longer needs to: the mode is set whether or not the footer is
      // readable, and the dialog just delays the first prompt, not the mode.
      launchArgs: (mode) => ["--permission-mode", mode === "default" ? "manual" : mode],
    },
    extensions: null,
    skills: CLAUDE_SKILLS,
    // Measured against Claude Code 2.1.341 on a real terminal, with no prompt sent: a folder
    // named by `--add-dir` has its `.claude/skills` loaded under the skills' own names, a skill
    // added to or removed from it while the session runs is picked up live, and
    // `/reload-skills` re-reads it too (its count dropped after a removal). The SDK's
    // `additionalDirectories` renders the same `--add-dir`. Repeated, not variadic, for the
    // reason `multiRepoDispatch` gives below.
    //
    // The terminal asks "Adding a new directory ... Is this a directory you created or one you
    // trust?" for every `--add-dir` folder a session has not worked in, with "No, start without
    // it" preselected, and the answer lasts for that session only. It does not ask when an
    // ancestor is a trusted project, so the daemon records that trust once for the bundle root
    // (`claude-project-trust`; approved by the operator). The SDK runs without a TTY, where
    // Claude Code skips trust dialogs.
    sessionSkills: {
      delivery: {
        terminal: { kind: "launch-args", args: (root) => ["--add-dir", root], liveReload: true, folderTrust: "claude-project-trust" },
        sdk: { kind: "sdk-option", option: "additionalDirectories", liveReload: true },
      },
      layout: { root: ["claude"], skills: [".claude", "skills"] },
      readsGlobalSkillsOf: ["claude"],
    },
    skillSelection: null, // 2.1.310: overlay and launch settings still expose project skills.
    // 2.1.310 and SDK 0.3.310: `strictMcpConfig` excluded user, local, project and plugin
    // fixtures; only the passed servers started, each with exactly its passed definition.
    mcpSelection: {
      mechanism: "strict-mcp-config",
      secrets: "scoped-launcher",
      allNativeSources: {
        mechanism: "lift-strict-mcp-config",
        sources: "user, local, project and plugin MCP servers and claude.ai connectors",
      },
    },
    workQueue: {
      uninstrumentedWhy:
        "This session has no hooks reporting, so Foreman can't tell when it picks work up or finishes it. Install the Claude integrations to queue work here.",
    },
    clearContext: { command: "/clear" },
    residentCompaction: { betweenIterations: true, nativeBackstop: false },
    // The Agent SDK `tools` option (`--tools`): a list names every built-in the session keeps.
    // An empty list also removes ToolSearch, which turns Claude Code's tool search off.
    builtinToolAllowlist: { mechanism: "sdk-tools-option", toolSearch: "ToolSearch" },
    systemResidentSandbox: null,
    // Its fallback base: Claude Code 2.1.346's own breakdown of a resident's preset system prompt
    // with every built-in tool and its bundled skills, about 13,000 tokens (3,200 with tool search
    // alone, as Copilot launches).
    contextReport: { source: "harness", mechanism: "sdk-context-usage", baseTokens: 13_000, perServerTokens: 100, alwaysLoad: true },
    mcp: { cli: "claude", scope: "user", envFlag: "-e", serverName: "mission-control", migration: { kind: "jsonc", homeFile: ".claude.json", key: "mcpServers" } },
    missionTools: { mechanism: "mcp-client", scope: "launch" },
    effort: {
      levels: THINKING_LEVELS,
      levelsFor: () => THINKING_LEVELS,
      launchArgs: (level) => ["--effort", level],
      // `applyFlagSettings({ effortLevel })` on the live query object: the SDK moves the
      // conversation it is already running, so the route observes the change immediately.
      driverApplies: "now",
      sessionPicker: {
        kind: "horizontal",
        command: "/model",
        composerReady: claudeComposerReady,
        visible: CLAUDE_PICKER_VISIBLE,
        selected: claudePickerSelection,
        commit: "s",
      },
    },
    // Measured against Claude Code 2.1.317 with `--model sonnet`: `--settings
    // '{"advisorModel":"opus"}'` made `/advisor` mark Opus 5.5 as the current choice,
    // where the same launch without it marked "No advisor", and `~/.claude/settings.json`
    // was byte-identical afterwards. `--settings` is the session-scoped flag layer, which
    // sits above user, project and local settings - the hidden `--advisor` flag is not
    // used. With `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` the same launch answered "Unknown
    // command: /advisor", so Off is the env variable, the one switch that also beats an
    // inherited user setting. The SDK takes the same key through `Options.settings`.
    //
    // Pairing (the advisor must be at least as capable as the executor) and account
    // availability are the CLI's to enforce; Mission Control never refuses a pin over them.
    // `weakerThan` only lets the Harnesses panel warn about a pairing the CLI documents it
    // will not consult.
    advisor: {
      values: ADVISOR_CHOICES,
      launchArgs: (choice) => (choice === "off" ? [] : ["--settings", JSON.stringify({ advisorModel: choice })]),
      launchEnv: (choice): Readonly<Record<string, string>> =>
        choice === "off" ? { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1" } : {},
      sdkSettings: (choice): Readonly<Record<string, string>> => (choice === "off" ? {} : { advisorModel: choice }),
      weakerThan: (advisor, executor) => {
        const a = claudeFamilyRank(advisor);
        const e = claudeFamilyRank(executor);
        return a !== null && e !== null && a < e;
      },
    },
    // Verified against the pinned `@anthropic-ai/claude-agent-sdk@0.3.220` and the shipped
    // CLI, whose flag is declared `--add-dir <directories...>`.
    //
    // REPEATED rather than variadic - `--add-dir a --add-dir b`, not `--add-dir a b` -
    // because that is what the vendor's own SDK emits when it renders
    // `Options.additionalDirectories` for this same CLI (`for (let d of dirs)
    // args.push("--add-dir", d)` in `sdk.mjs`). Both spellings are accepted, and this one
    // is the measured one; it also cannot swallow a following flag, which the variadic form
    // would, so the argv stays order-independent.
    //
    // It has to be a LAUNCH-time grant on both paths. The SDK's runtime `addDirectories`
    // control request requires its argument to be a strict subdirectory of cwd or of a
    // directory passed at launch (`sdk.d.ts`), so a sibling repository is reachable only
    // by naming it here.
    multiRepoDispatch: { kind: "flags", launchArgs: (dirs) => dirs.flatMap((dir) => ["--add-dir", dir]), sdk: true },
    // The embedded driver calls the vendor SDK's own `query.interrupt()`
    // (`harness/claude/sdk.ts`), which aborts the running turn and leaves the conversation
    // open. `terminal` is `Escape` into the bound pane, measured live against the TUI: a
    // streaming turn stops and the session takes a next prompt.
    interrupt: { runtimes: ["terminal", "sdk"] },
    steering: { runtimes: ["sdk"] },
    // `Query.enableRemoteControl` on the SDK runtime; Claude Code's own `/remote-control` slash
    // command in a terminal. Behind the `remote-control` preview flag.
    remoteControl: { sdk: true, terminalCommand: "/remote-control" },
    // Claude carries operator text that is not a turn on BOTH runtimes, by two different
    // spellings. `--append-system-prompt` is single-valued and the CLI carries no guard
    // against the flag being repeated against itself, so a second flag silently discards
    // the first - measured against 2.1.239. The terminal launch therefore composes ONE
    // value from every contributor (the ask-channel redirect and this), which is why the
    // mechanism names the flag rather than the contributor.
    standingInstructions: {
      outOfBand: {
        terminal: "claude-append-system-prompt",
        sdk: "claude-sdk-system-prompt-append",
      },
    },
    // A Claude session can create a Claude artifact from a local file through more than one
    // tool: Claude Code's built-in `Artifact` tool, or an artifacts MCP server's publish-from-
    // file tool. The prompt therefore names none of them. It asks for the capability, so a
    // session with an equivalent tool under another name does not read "no tool called
    // Artifact" as "cannot publish" and stop (2026-12-18, a delivery-statistics report.html).
    //
    // The byte-for-byte guarantee lives in the prompt, not in a tool schema. The built-in
    // tool takes its content only from `file_path` (the vendor schema has no inline-content
    // parameter, `ArtifactInput`, `sdk-tools.d.ts`), but an artifacts MCP server also exposes
    // a tool that takes the page's text as an argument, which would route the file through
    // the model. So the prompt names the file, asks for a tool that reads it from its path,
    // and forbids pasting or copying it. The stop rule fires only for a session with no way
    // at all to create a Claude artifact. The extensions are the built-in tool's documented
    // source types. The SDK driver lifts the CLI's SDK default-off for that tool
    // (`withArtifactTool`, `claude/sdk.ts`); past that, whether it is enabled is the
    // account's and settings' decision, which a session can only find out by asking.
    artifactPublishing: {
      publishes: true,
      label: "Claude artifact",
      sourceExtensions: [".html", ".htm", ".md"],
      prompt: (path) => [
        `Publish ${path} as a Claude artifact.`,
        "",
        "Create the Claude artifact from the file at exactly that path, using whichever of " +
          "your available tools creates a Claude artifact from a local file. Choose a tool " +
          "that reads the file from its path, not one that takes the page's text as an " +
          "argument, and never create the artifact by pasting, retyping or copying the " +
          "file's content. Publish it as it is: do not edit, rewrite, reformat, regenerate " +
          "or copy it first, and do not add or change any content. If this session has no " +
          "way at all to create a Claude artifact, say so and stop without publishing " +
          "anything else.",
        "",
        "Reply with the artifact's claude.ai link.",
      ].join("\n"),
    },
  },
  codex: {
    id: "codex",
    previewFlag: null,
    sdkDriverStoppable: true,
    imageInput: { terminal: "path", sdk: "path" },
    // `codex app-server` JSON-RPC, behind `HARNESSES.codex.sdk` - one fact in two files
    // (`harness-sdk.test.ts`). This list declares support, not a preference order.
    runtimes: ["terminal", "sdk"],
    // `codex resume <uuid>`. Measured against `codex resume --help`, which documents the
    // positional as "Session id (UUID) or session name". Resuming and being drivable
    // programmatically remain different capabilities: Codex supports both, while Pi's
    // non-null resume beside a terminal-only runtime demonstrates why this flag could not
    // stay on `SdkSpec`.
    resumes: true,
    // `model/list` over `codex app-server`, behind `HARNESSES.codex.models.discover`.
    discoversModels: true,
    modelProviderSignIn:
      "Codex only lists models the account it is signed in to can use. If you are signed out, run codex login in a terminal and try again.",
    // Measured against codex-cli 0.145.0. Codex has no Shift+Tab footer cycle, but
    // `/permissions` opens a numbered picker and applies the selected profile to the
    // current conversation. The rollout's turn_context records the matching sandbox,
    // approval policy and reviewer, so the card can also read the current value back.
    permissionModes: {
      pickable: ["askForApproval", "approveForMe", "fullAccess", "readOnly"],
      liveControl: {
        kind: "menu",
        command: "/permissions",
        composerReady: codexComposerReady,
        labels: {
          askForApproval: "Ask for approval",
          approveForMe: "Approve for me",
          fullAccess: "Full Access",
          readOnly: "Read Only",
        },
        // Codex deliberately puts its most permissive profile behind a second menu.
        confirmations: { fullAccess: "Yes, continue anyway" },
      },
      // The mode an auto dispatch arms, and it costs the TERMINAL path nothing: with
      // `launchArgs` null, `dispatchPermissionModeArgs` still renders no flags for Codex,
      // so a dispatched pane is byte-identical - `prepareCodexLaunch` goes on owning its
      // launch-time sandbox flags, and the live `/permissions` menu is still reserved for a
      // human. It is the EMBEDDED runtime that needed a mode named here: it sets its
      // posture through the app-server's own turn parameters rather than through argv,
      // which is the case `dispatchPermissionModeArgs` documents itself as not holding
      // back. `approveForMe` keeps the same `workspace-write` + `on-request` boundary as
      // the auto flags while routing eligible approvals through Codex's native auto
      // reviewer. That is the autonomous posture this setting promises; a request the
      // reviewer declines to approve still reaches the card.
      onDispatch: "approveForMe",
      launchArgs: null,
    },
    // A skills directory of its own (`~/.agents/skills`), and no reload command: Codex
    // watches that directory itself, so the set it offers changes without anything being
    // typed at a running session. `skillsAgents()` therefore excludes it from the pane
    // broadcast.
    extensions: null,
    skillSelection: null, // 0.160.0: native sources admit additions beyond a path-disable list.
    // 0.160.0: an overlay alone still loads a trusted project's servers and merges its fields,
    // so every start also verifies the layers and disables foreign servers before they load.
    mcpSelection: {
      mechanism: "codex-home-overlay",
      secrets: "scoped-launcher",
      allNativeSources: {
        mechanism: "codex-native-home",
        sources: "user, trusted workspace, system, managed and enabled plugin MCP servers",
      },
    },
    // Measured against codex-cli 0.172.0 and 0.174.0 with no prompt sent. The bundle's
    // `codex/skills` folder holds the copies under their frontmatter names, so `$name` is
    // unchanged.
    //
    // - Embedded: `skills/extraRoots/set` adds that folder beside the default roots;
    //   `skills/list` then lists its skills, and adding or removing one fires `skills/changed`.
    // - Terminal: no flag or config key adds a root, so the launch runs with the bundle's
    //   `codex` folder as its `CODEX_HOME`. It links every entry of the operator's home -
    //   `config.toml`, `auth.json` and `sessions` included - and its `skills` is a real folder
    //   of links to the operator's own skills plus the copies. A symlinked skill loads. With a
    //   thread open, adding a skill fires `skills/changed`; a removal was not reported within
    //   four seconds, though a re-scan no longer lists it.
    //
    // Both reload by Codex's own watcher, so neither needs a reload command.
    sessionSkills: {
      delivery: {
        terminal: { kind: "home-overlay", overlay: "codex-home", liveReload: true },
        sdk: { kind: "app-server-roots", liveReload: true },
      },
      layout: { root: ["codex"], skills: ["skills"] },
      readsGlobalSkillsOf: ["codex"],
    },
    skills: {
      reloadCommand: null,
      reloadIdleSource: null,
      // `$name`, and then a clause, because the sigil alone does not submit here - see
      // `SkillsSpec.invoke` for the capture this is read off. The clause is generic on
      // purpose: it has to read correctly for whatever skill a caller names, and its job
      // is the space in front of it.
      invoke: (name) => `$${name} - run this skill now.`,
      reference: (name) => `$${name}`,
      dirEnvVar: "CODEX_SKILLS_DIR",
      homeDir: [".agents", "skills"],
      isolatedDirName: "codex-skills",
    },
    // Codex reports pickup/completion through its launch-scoped hooks, its rollout parses
    // back into turns, and its keystroke control spec drives the same generic delivery
    // path as Claude. A manually-started Codex without those hooks still takes the
    // per-session refusal below rather than accepting a queue it cannot verify.
    workQueue: {
      uninstrumentedWhy:
        "This session has no hooks reporting, so Foreman can't tell when it picks work up or finishes it. Start Codex through Mission Control so its launch-scoped hooks are attached before queuing work here.",
    },
    // Measured against 0.144.x, where `/clear` is Codex's own slash command and not, as
    // this said while the value was null, a line that would land in the prompt as text.
    clearContext: { command: "/clear" },
    residentCompaction: { betweenIterations: true, nativeBackstop: true },
    builtinToolAllowlist: null,
    // A system resident's thread starts `read-only` with approvals `never`, and the launch refuses
    // a thread that reports any sandbox but `{ type: "readOnly", networkAccess: false }`.
    systemResidentSandbox: { mechanism: "app-server-read-only" },
    // Codex sends each MCP server's name up front and loads a tool's definition when it is used.
    // Its base: the first-turn input of 15 local Codex rollouts, fitted against the size of their
    // messages, comes to about 8,000 tokens before any message.
    contextReport: { source: "estimate", baseTokens: 8_000, perServerTokens: 100, alwaysLoad: false },
    // `codex mcp add <name> --env K=V -- <cmd>`: a different CLI and a different config
    // file from Claude's, which is what `cli` and `envFlag` carry. `scope: null` is the
    // real difference - Codex writes one registration and has no `-s user|project` to
    // choose between.
    mcp: { cli: "codex", scope: null, envFlag: "--env", serverName: "mission-control", migration: { kind: "cli-json", homeFile: ".codex/config.toml", homeVariable: "CODEX_HOME" } },
    missionTools: { mechanism: "mcp-client", scope: "launch" },
    effort: {
      levels: EFFORT_LEVELS_THROUGH_XHIGH,
      levelsFor: (modelId) => {
        const id = modelId?.toLowerCase() ?? "";
        return id.startsWith("gpt-6.2-astra") ||
          id.startsWith("gpt-6.2-sol") ||
          id.startsWith("gpt-6-astra") ||
          id.startsWith("gpt-6-sol") ||
          id.startsWith("gpt-6-luna") ||
          id.startsWith("gpt-5.6-sol") ||
          id.startsWith("gpt-5.6-terra")
          ? THINKING_LEVELS
          : EFFORT_LEVELS_THROUGH_XHIGH;
      },
      // `-c` parses its value as TOML, falling back to a raw string. The level is a
      // closed enum, so every value rendered here is valid for that parser.
      launchArgs: (level) => ["-c", `model_reasoning_effort=${level}`],
      // `effort` is a `turn/start` parameter. `turn/steer` has no such field, so a level
      // chosen while a turn is running - and a level chosen while none is - both land on
      // the NEXT turn this driver starts, and the rollout's next `turn_context` is what
      // confirms it.
      driverApplies: "next-turn",
      sessionPicker: {
        kind: "shortcuts",
        composerReady: codexComposerReady,
        selected: codexStatusSelection,
        lower: "shift-down",
        raise: "shift-up",
      },
    },
    advisor: null,
    // Measured against codex-cli 0.145.0 rather than read off documentation, because the
    // answer is not the obvious one. `sandbox_workspace_write.writable_roots` is the key,
    // and it rides as a `-c` TOML override, which is the one grammar BOTH Codex runtimes
    // accept: the terminal launch already speaks it, and `codex app-server` documents the
    // same `-c <key=value>` flag, so the embedded driver carries the identical grant.
    //
    // What was measured, with a two-repo probe (cwd in repo A's worktree, repo B's
    // worktree granted):
    //
    //   plain `--sandbox workspace-write`          write into B  -> denied
    //   + writable_roots = [B]                     write into B  -> allowed
    //
    // And the part worth stating because it looks like a gap and is not: Codex protects
    // the git metadata of every writable root, so `git commit` inside a LINKED worktree is
    // refused in-sandbox and escalates through `--ask-for-approval on-request`. That is
    // not a shortfall of this grant - the primary worktree, which is the session's own
    // cwd, was measured to behave identically today. A granted secondary lands in exactly
    // the posture the primary is already in, which is the parity this capability promises.
    multiRepoDispatch: {
      kind: "flags",
      launchArgs: (dirs) => ["-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(dirs)}`],
      sdk: true,
    },
    // `turn/interrupt` over the app-server RPC (`harness/codex/sdk.ts`), which the driver
    // already tolerates being sent a moment late. `terminal` is `Escape`, measured live: the
    // TUI's own footer advertises "esc to interrupt", and it answers with
    // "Conversation interrupted" while the session stays open.
    interrupt: { runtimes: ["terminal", "sdk"] },
    steering: { runtimes: ["sdk"] },
    remoteControl: null,
    // Only the embedded driver. `thread/start` takes `developerInstructions`; a terminal
    // Codex has no equivalent, so that pair is prefixed into turn one instead.
    standingInstructions: { outOfBand: { sdk: "codex-developer-instructions" } },
    // OpenAI's nearest equivalent, Sites, is managed only from ChatGPT on the web or the
    // desktop app; its documentation says the Codex CLI has no Sites management, and a Sites
    // deploy may change a project to make it deployable. Neither reaches a session here.
    artifactPublishing: {
      publishes: false,
      unavailable: "Codex cannot publish files from a session. OpenAI Sites is managed only in ChatGPT.",
    },
  },
  pi: {
    id: "pi",
    previewFlag: null,
    // Pi's `AgentSessionRuntime` runs inside the daemon (`SdkSupervisor.driverProcessId` is null).
    sdkDriverStoppable: false,
    imageInput: { terminal: "path", sdk: "blocks" },
    // Both, since Pi's own SDK landed behind `HARNESSES.pi.sdk`. ONE fact in two files
    // (`harness-sdk.test.ts`), and the driver is the package's `AgentSessionRuntime` rather
    // than the `--mode rpc` transport an older phase proposed - see the note on that slot.
    runtimes: ["terminal", "sdk"],
    // `pi --session <id>`. Measured against `pi --help`: "--session <path|id>  Use specific
    // session file or partial UUID". Deliberately NOT `--resume`, which on pi opens an
    // interactive PICKER rather than taking an id, and not `--fork`, which would branch the
    // conversation instead of continuing it - three neighbouring flags, one right answer.
    resumes: true,
    // `get_available_models` over pi's RPC mode, behind `HARNESSES.pi.models.discover`.
    discoversModels: true,
    // Provider-NEUTRAL, because Pi's catalog is: it lists whatever provider the operator
    // has configured, and naming only Anthropic told an operator signed in to Bedrock,
    // OpenAI or a local endpoint that their own provider did not count. `/login
    // amazon-bedrock` is spelled out because it is the one this sentence was rewritten
    // for and because Bedrock's own console gives no hint that Pi is where the credential
    // goes. Mission Control never asks for the secret itself - there is no form here to
    // paste one into, by design.
    modelProviderSignIn:
      "Pi only lists models a signed-in provider offers. If you are signed out, open a Pi session and run /login <provider> - /login amazon-bedrock for Amazon Bedrock - or set that provider's API key, and try again. Pi keeps the credential; Mission Control never stores it.",
    // FINDING (see `todo/pi-harness.md`): pi HAS an approval mode - `manual`/`auto`/`readonly`,
    // with a `cycleMode` - so this is not quite "no such concept at all". But the app's
    // `PermissionMode` is a CLOSED union of Claude's own mode strings, and pi's vocabulary does
    // not map onto it, nor is it a Shift+Tab footer cycle (Shift+Tab on pi cycles the THINKING
    // level). Supporting it would mean widening a shared union with pi's words - a change the
    // acceptance criterion forbids quietly - so this is null: no chip, routes 400, dispatcher
    // arms nothing. The one place the harness axis still bakes in a Claude assumption.
    permissionModes: null,
    // Verified: pi loads SKILL.md skills (agentskills.io standard) from its own
    // `~/.pi/agent/skills` (probed live) as well as the shared `~/.agents/skills`. Declared
    // with pi's OWN dir so `skillsDirs()` does not have to reconcile a directory it shares with
    // Codex. pi has no skills-dir watcher. A dispatched session's exact launch identity
    // makes its transcript an attributable idle source for the verified command.
    skillSelection: null,
    mcpSelection: null, // No MCP client.
    // The terminal (0.85.1) takes a repeatable `--skill <path>`, and a folder loads every skill
    // beneath it (`dist/core/skills.js` `loadSkills`); `/reload` re-runs the loader with the
    // same paths. The SDK (pinned 1.8.0) takes the same folders as the resource loader's
    // `additionalSkillPaths`, which `AgentSession.reload()` re-merges - but Mission Control's
    // driver has no reload to call: the reload loop delivers `/reload` as a turn, and an SDK
    // `prompt()` runs only extension commands. So an embedded Pi session reads its folder at
    // launch, relaunch and restore. Pi also reads `~/.agents/skills`, Codex's folder.
    sessionSkills: {
      delivery: {
        terminal: { kind: "launch-args", args: (root) => ["--skill", root], liveReload: true, folderTrust: null },
        sdk: { kind: "sdk-option", option: "additionalSkillPaths", liveReload: false },
      },
      layout: { root: ["pi"], skills: [] },
      readsGlobalSkillsOf: ["pi", "codex"],
    },
    skills: {
      reloadCommand: "/reload",
      reloadIdleSource: "transcript",
      // Embedded Pi's SDK `prompt()` runs only extension commands, not `/reload`, so only
      // terminal Pi sessions receive the reload nudge (`sessionSkills.delivery.sdk.liveReload: false`).
      reloadRuntimes: ["terminal"],
      // Verified against pi 0.81.0: a skill is a NAMESPACED slash command, `/skill:<name>`
      // (its own completion menu offers `skill:probe-echo` for a skill named
      // `probe-echo`), and the bare command submits - pi's completion menu opens on typed
      // keys, not on a bracketed paste, so nothing intercepts the Enter. Pasting
      // `/skill:<name>` and pressing Enter once loaded the skill and ran it.
      //
      // Foreman never types this today (pi has no Mission lifecycle hooks, so it holds no
      // queue and raises no wrap-up), but the answer is measured rather than left out:
      // a null here would claim pi cannot run a skill by name, which is false.
      invoke: (name) => `/skill:${name}`,
      reference: (name) => `/skill:${name}`,
      dirEnvVar: "PI_SKILLS_DIR",
      homeDir: [".pi", "agent", "skills"],
      isolatedDirName: "pi-skills",
    },
    extensions: {
      dirEnvVar: "PI_EXTENSIONS_DIR",
      homeDir: [".pi", "agent", "extensions"],
      isolatedDirName: "pi-extensions",
      linkName: "mission-control.js",
    },
    workQueue: {
      runtimes: ["sdk"],
      uninstrumentedWhy:
        "This Pi session has not loaded the Mission Control extension's lifecycle hooks, so Foreman cannot tell when work starts or finishes. Open Settings > Setup > Agent extensions to install the Pi integration or follow the Pi extension warning, then start a fresh Pi session.",
    },
    // Verified: `/new` starts a fresh session in-place ("New session started", no prompt),
    // pi's equivalent of Claude's `/clear`. There is no `/clear` (pi has `/compact`, which
    // summarises rather than clears). Hookless sessions have no attributable transcript path.
    clearContext: { command: "/new" },
    residentCompaction: null,
    builtinToolAllowlist: null,
    systemResidentSandbox: null,
    contextReport: null,
    // Null: pi has no MCP client at all - it extends via in-process TS extensions, not MCP - so
    // the installer says so rather than shelling out to a registration CLI that does not exist.
    mcp: null,
    missionTools: { mechanism: "installed-extension", scope: "machine" },
    // pi's `--thinking` accepts `off|minimal|low|medium|high|xhigh|max`; the app's
    // THINKING_LEVELS (`low..max`) are a subset it accepts verbatim.
    effort: {
      levels: THINKING_LEVELS,
      levelsFor: () => THINKING_LEVELS,
      launchArgs: (level) => ["--thinking", level],
      // `AgentSession.setThinkingLevel` writes the agent's state, and Pi clamps it to what
      // the model supports - but the request that is already in flight was built with the
      // old level, so the change is observable from the next one. Same answer as Codex,
      // for the same reason, and the card says the selection is pending rather than
      // claiming the running turn moved.
      driverApplies: "next-turn",
      // Pi's Shift+Tab walks one direction through seven values, including `off` and
      // `minimal`, so neither existing live-picker shape can drive it faithfully.
      sessionPicker: null,
    },
    advisor: null,
    multiRepoDispatch: {
      kind: "no-boundary",
      why: "Pi has no sandbox or directory write boundary: measured against 0.85.1, its write tool wrote an absolute path in a sibling directory without a flag, grant or refusal.",
      // `false` even though the managed runtime uses those same unbounded tools, because
      // the measurement above was taken against the TERMINAL one and this axis does not
      // accept an inherited answer. The driver refuses `extraDirs` to match, so the two
      // cannot disagree; measuring the managed path is a one-line change with its own
      // evidence, exactly as this slot's previous null said.
      sdk: false,
    },
    // Both interrupt mechanisms, and each was measured on its own runtime rather than
    // inherited.
    //
    // TERMINAL: nothing in pi's docs says which key aborts a turn. Escape into a running pi
    // turn prints "Operation aborted" and writes `stopReason: "aborted"` into the transcript
    // - the exact record `pi/meta.ts` already reads - and the session then answers a
    // follow-up prompt normally.
    //
    // SDK: `AgentSession.abort()` stops the run and WAITS for the agent to be idle, so the
    // driver's `interrupt` returns on a session that has genuinely stopped rather than one
    // that has been asked to. `harness-sdk.test.ts` fails if this outruns the driver.
    //
    // This is the declaration that took `interrupt` off `harness-capabilities.test.ts`'s
    // real-null-declarer list; the slot's null path is a named fixture there now.
    interrupt: { runtimes: ["terminal", "sdk"] },
    steering: { runtimes: ["sdk"] },
    remoteControl: null,
    // BOTH runtimes, by the same mechanism, because it is the same mechanism: `pi
    // --append-system-prompt <value>` is the CLI spelling of the resource loader's
    // `appendSystemPrompt`, which the managed driver hands to `createAgentSessionServices`
    // directly. Verified against the pinned 0.85.1 - `main.js` routes the flag into exactly
    // that option.
    //
    // Declaring only `terminal` would be worse than declaring neither: the composer reads
    // this to decide whether to prefix, so a managed Pi session would have taken its rules
    // as turn-one prose while a terminal one took them out of band - the same operator
    // instruction delivered two different ways depending on a toggle. Codex terminal remains
    // the live prover for the prompt-prefix fallback.
    standingInstructions: {
      outOfBand: { terminal: "pi-append-system-prompt", sdk: "pi-append-system-prompt" },
    },
    artifactPublishing: { publishes: false, unavailable: "Pi has no tool for publishing a file as a shareable page." },
  },
  gemini: {
    id: "gemini",
    previewFlag: GEMINI_INTEGRATION_FLAG_ID,
    // The embedded driver is `agy acp --disable-telemetry`, a daemon-owned child process.
    sdkDriverStoppable: true,
    imageInput: { terminal: "none", sdk: "blocks" },
    // ACP has no compaction request, so between iterations the driver asks for a summary and
    // continues in a new session seeded with it (`GeminiSdkSession.compact`). No native backstop:
    // agy's own threshold lives in its settings, which Mission Control never writes (D4).
    residentCompaction: { betweenIterations: true, nativeBackstop: false },
    builtinToolAllowlist: null,
    systemResidentSandbox: null,
    // agy reaches MCP tools through its own `call_mcp_tool` (spike answer 19). Its base: the first
    // turn of the recorded agy 1.5.28 probe, a one-line prompt, used about 17,500 input tokens.
    contextReport: { source: "estimate", baseTokens: 17_500, perServerTokens: 100, alwaysLoad: false },
    // SDK only (D5, D12): `geminiSdk` (`HARNESSES.gemini.sdk`), the Agent Client Protocol over
    // stdio. A saved `terminal` runtime choice is read as `sdk` (`resolveSessionRuntime`).
    runtimes: ["sdk"],
    // No command-line resume (`HARNESSES.gemini.resume` is null): agy acp reopens a saved
    // conversation itself (`session/resume`, or `session/load`) on a restart, but there is no
    // terminal to hand one to, so Continue in terminal is unavailable.
    resumes: false,
    discoversModels: true,
    // Never "run gemini to sign in": Google refuses every personal account in the Gemini CLI.
    // agy accepts one, through its own login.
    modelProviderSignIn:
      `The Antigravity CLI lists the models your agy sign-in can use. Run ${"`agy acp --login`"} in a terminal, then try again.`,
    permissionModes: {
      // agy 1.5.28 advertises default, accept-edits, plan and auto (`spike-findings.md`).
      // Bypass is the launch-time `--dangerously-skip-permissions` flag, not an ACP mode.
      pickable: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"],
      // An embedded session changes mode live through ACP's `session/set_mode`, which the
      // picker reaches through the driver, not this field.
      liveControl: null,
      onDispatch: "auto",
      // No terminal launch: the driver renders the mode itself.
      launchArgs: null,
    },
    // agy's user skills directory is `~/.gemini/skills` (`spike-findings.md` answer 20), the same
    // folder Gemini CLI read, and agy lists the owned links there. Gemini has no typed command
    // that runs a skill - the model activates one from the names and descriptions already in its
    // prompt - so `invoke` is a plain sentence naming the skill, and `reference` the bare name.
    //
    // Session skills ride the launch's private `--gemini-dir` (`agy-home.ts`), whose `skills`
    // folder is a real folder: a link to each of the operator's entries and one to each of the
    // bundle's skills. ACP has no reload command, so a session reads it at its next launch.
    sessionSkills: {
      delivery: {
        sdk: { kind: "home-overlay", overlay: "agy-gemini-dir", liveReload: false },
      },
      layout: { root: ["gemini"], skills: [] },
      readsGlobalSkillsOf: ["gemini", "codex"],
    },
    skills: {
      // No reload command: agy acp has none, and reads the directory only when a session
      // opens, so a change reaches a running session at its next launch or resume.
      reloadCommand: null,
      reloadIdleSource: null,
      loadsAtLaunchOnly: true,
      invoke: (name) => `Activate the ${name} skill and follow it now.`,
      reference: (name) => name,
      dirEnvVar: "GEMINI_SKILLS_DIR",
      homeDir: [".gemini", "skills"],
      homeVariable: "GEMINI_CLI_HOME",
      isolatedDirName: "gemini-skills",
    },
    skillSelection: null,
    // agy loads the operator's own `~/.gemini/config/mcp_config.json` servers into every ACP
    // session, and only a private `--gemini-dir` keeps them out (`spike-findings.md` answer 18):
    // a Resident launch runs from one whose `config` holds no server file. Pinned only.
    mcpSelection: { mechanism: "agy-gemini-dir", secrets: "scoped-launcher", allNativeSources: null },
    extensions: null,
    // The embedded driver reports turn ends and approvals itself.
    workQueue: {
      uninstrumentedWhy:
        "This Gemini session has not reported its turns, so Foreman cannot tell when work starts or finishes. Start Gemini through Mission Control, then queue work here.",
    },
    clearContext: { command: "/clear" },
    // No machine-wide registration: agy takes Mission's server per session in `session/new`,
    // and Mission Control never writes agy's config (D4). An existing `mission-control` entry
    // in `~/.gemini/settings.json`, from the Gemini CLI era, is left untouched.
    mcp: null,
    // Per session: ACP `session/new` and `session/resume` take `mcpServers`, so the driver
    // registers Mission's server for that one session, beside a Resident's pinned servers.
    missionTools: { mechanism: "mcp-client", scope: "launch" },
    // agy acp has no --effort flag. Select the model first, then set thought_level over ACP.
    effort: {
      levels: EFFORT_LEVELS_THROUGH_XHIGH,
      levelsFor: (model) => {
        if (model && /^gemini-pro-orchestrator(?:-|$)/.test(model)) return [];
        return /^gemini-4-(?:neon|hydrogen)(?:-|$)/.test(model ?? "")
          ? EFFORT_LEVELS_THROUGH_XHIGH : ["low", "medium", "high"];
      },
      launchArgs: () => [],
      driverApplies: "now",
      driverOwnsEffort: true,
      normalizeModelSelection: (model, effort) => {
        const { baseId, effort: suffixEffort } = splitAgyModelId(model);
        if (!suffixEffort) return { model, effort };
        const offered = HARNESS_CAPABILITIES.gemini.effort?.levelsFor(baseId) ?? [];
        return {
          model: baseId,
          effort: effort ?? (offered.includes(suffixEffort) ? suffixEffort : null),
        };
      },
      sessionPicker: null,
    },
    advisor: null,
    // ACP `session/new` `additionalDirectories`, advertised by agy 1.5.28's session capabilities.
    multiRepoDispatch: { kind: "session-field", field: "additionalDirectories", sdk: true },
    // ACP's `session/cancel`.
    interrupt: { runtimes: ["sdk"] },
    steering: null,
    remoteControl: null,
    // `_meta.antigravity.systemPrompt.append` on `session/new`, which agy 1.5.28 advertises in
    // `initialize`. A build that stops advertising it falls back to the prompt prefix.
    standingInstructions: { outOfBand: { sdk: "agy-system-prompt-append" } },
    artifactPublishing: {
      publishes: false,
      unavailable: "Gemini has no tool for publishing a file as a shareable page.",
    },
  },
  factory: {
    id: "factory",
    previewFlag: FACTORY_DROID_PREVIEW_FLAG_ID,
    interactiveDispatchOnly: true,
    // Attributed reporting only: none of these reads another session or changes a task, and Document
    // dispatch needs none of them. Droid asks the operator before each call (autonomy "off").
    scopedMissionMcp: { calls: ["report_status", "report_blocker", "clear_blocker"] },
    sdkDriverStoppable: true,
    imageInput: { terminal: "none", sdk: "path" },
    residentCompaction: null,
    builtinToolAllowlist: null,
    systemResidentSandbox: null,
    contextReport: null,
    runtimes: ["sdk"],
    resumes: false,
    discoversModels: true,
    modelProviderSignIn: "Factory Droid uses the daemon's private FACTORY_API_KEY file.",
    permissionModes: null,
    sessionSkills: null,
    skills: null,
    skillSelection: null,
    mcpSelection: null,
    extensions: null,
    workQueue: null,
    clearContext: null,
    mcp: null,
    missionTools: null,
    effort: {
      levels: THINKING_LEVELS,
      // The account catalog, not the model's spelling, narrows launch choices.
      levelsFor: () => THINKING_LEVELS,
      launchArgs: () => [],
      driverApplies: "now",
      driverOwnsEffort: true,
      sessionPicker: null,
    },
    advisor: null,
    multiRepoDispatch: null,
    interrupt: { runtimes: ["sdk"] },
    steering: null,
    remoteControl: null,
    standingInstructions: { outOfBand: {} },
    artifactPublishing: { publishes: false, unavailable: "Factory Droid does not publish shareable pages." },
  },
};

/** Chat requires scheduling and dispatch tools; Document can run without orchestration. */
export function plainInteractiveDispatch(input: {
  kind: string;
  repoRoot: string;
  extraCount: number;
  requiresLaunchOptions: boolean;
}): boolean {
  return input.kind === "document" && !!input.repoRoot.trim() && input.extraCount === 0 && !input.requiresLaunchOptions;
}

type HarnessFlags = (flag: FeatureFlagId) => boolean;

/** A preview is positively enabled by its own flag; scoped harnesses need an explicit surface. */
export function harnessAvailable(
  agent: AgentType, flags: HarnessFlags | boolean, interactiveDispatchReady = false,
): boolean {
  const { previewFlag, interactiveDispatchOnly } = HARNESS_CAPABILITIES[agent];
  if (interactiveDispatchOnly && !interactiveDispatchReady) return false;
  // Older callers supply only Gemini's value. It cannot activate another preview.
  return previewFlag === null || (typeof flags === "function"
    ? flags(previewFlag)
    : previewFlag === GEMINI_INTEGRATION_FLAG_ID && flags);
}

/** Harnesses offered for fresh selection, hiding preview harnesses while their flag is off. */
export function visibleAgentTypes(geminiEnabled: boolean): readonly AgentType[] {
  return AGENT_TYPES.filter((agent) => harnessAvailable(agent, geminiEnabled));
}

/**
 * Harnesses selectable in a picker that may already hold a saved choice.
 * Keeps `current` retained in declaration order even while its preview flag is off so editing
 * unrelated fields never silently overwrites a stored agent choice.
 */
export function pickableAgentTypes(
  geminiEnabled: boolean,
  current?: AgentType | null,
): readonly AgentType[] {
  return AGENT_TYPES.filter((agent) => harnessAvailable(agent, geminiEnabled) ||
    (agent === current && !HARNESS_CAPABILITIES[agent].interactiveDispatchOnly));
}

/** Refusal sentence when a preview harness is requested while its feature flag is off, or null. */
export function harnessUnavailableWhy(agent: AgentType, flags: HarnessFlags | boolean, interactiveDispatchReady = false): string | null {
  if (harnessAvailable(agent, flags, interactiveDispatchReady)) return null;
  if (HARNESS_CAPABILITIES[agent].interactiveDispatchOnly && !interactiveDispatchReady) {
    return `${AGENT_IDENTITY[agent].label} is unavailable for this launch. Its preview is limited to verified plain-text Document sessions.`;
  }
  const flag = HARNESS_CAPABILITIES[agent].previewFlag;
  return `${AGENT_IDENTITY[agent].label} is currently behind the ${flag} preview feature flag. Enable it in Settings > Feature flags first.`;
}

/**
 * One agent's capabilities. Total by construction - the record cannot have a hole.
 *
 * The browser-safe door to the fields below. Server code holding a `Harness`
 * (`harnessFor`) reads the same slots off that object; the two are the same values,
 * because `HARNESSES` is built by spreading this record.
 */
export function capabilitiesFor(agent: "claude"): HarnessCapabilities & { skills: typeof CLAUDE_SKILLS };
export function capabilitiesFor(agent: AgentType): HarnessCapabilities;
export function capabilitiesFor(agent: AgentType): HarnessCapabilities {
  return HARNESS_CAPABILITIES[agent];
}

/**
 * The effort levels this harness offers AT LAUNCH for a given model.
 *
 * The launch-time twin of `sessionEffortLevels`, and separate from it for the reason
 * `EffortSpec.levelsFor` already gives: the live picker also has to answer where the
 * session's CURRENT level sits and which neighbours it may step to, none of which exists
 * before a session does. A launch has only two facts - the harness and the model - and both
 * are known here.
 *
 * Empty for a harness with no launch-time effort control at all, which is the honest answer
 * and the one every caller wants: nothing is offered, so nothing may be passed.
 */
export function launchEffortLevels(
  agent: AgentType,
  modelId: string | null,
): readonly ThinkingLevel[] {
  return HARNESS_CAPABILITIES[agent].effort?.levelsFor(modelId) ?? [];
}

/** A driver with model-specific effort controls can only confirm a level offered by that model. */
export function effortPickerLevels(agent: AgentType, model: string | null): readonly ThinkingLevel[] {
  const effort = HARNESS_CAPABILITIES[agent].effort;
  return effort?.driverOwnsEffort ? effort.levelsFor(model) : effort?.levels ?? [];
}

/**
 * Normalize a harness's stored or requested `(model, effort)` pair so legacy effort-suffixed
 * Gemini (Antigravity) model ids become a base model plus a separate effort.
 */
export function normalizeHarnessModelSelection(
  agent: AgentType,
  model: string | null,
  effort: ThinkingLevel | null,
): { model: string | null; effort: ThinkingLevel | null } {
  if (!model) return { model: null, effort };
  const normalize = HARNESS_CAPABILITIES[agent].effort?.normalizeModelSelection;
  return normalize ? normalize(model, effort) : { model, effort };
}

/**
 * The effort levels EVERY harness offers at launch, for a caller that does not yet know
 * which one it will get.
 *
 * A recurring mission or a task source may inherit its agent from the task kind, and the kind
 * can be repointed after the mission is written - so the harness is genuinely unknown until
 * the run fires. Offering one harness's levels there would offer a level that silently falls
 * back on another, and offering the whole vocabulary would do it more often. The intersection
 * is the set that survives whichever harness the kind resolves to.
 */
export function portableEffortLevels(
  agents: readonly AgentType[] = visibleAgentTypes(false),
): readonly ThinkingLevel[] {
  const [first, ...rest] = agents;
  if (!first) return [];
  return launchEffortLevels(first, null).filter((level) =>
    rest.every((agent) => launchEffortLevels(agent, null).includes(level)),
  );
}

export function supportsEffort(agent: AgentType, level: ThinkingLevel): boolean {
  return HARNESS_CAPABILITIES[agent].effort?.levels.includes(level) ?? false;
}

/** Whether a harness can pin this advisor choice at launch. Inherit (`null`) never asks. */
export function supportsAdvisor(agent: AgentType, choice: AdvisorChoice): boolean {
  return HARNESS_CAPABILITIES[agent].advisor?.values.includes(choice) ?? false;
}

/** Whether an effort is selectable for one live session's currently selected model. */
export function supportsSessionEffort(
  agent: AgentType,
  modelId: string | null,
  current: ThinkingLevel | null,
  level: ThinkingLevel,
): boolean {
  return sessionEffortLevels(agent, modelId, current).includes(level);
}

export function sessionEffortLevels(
  agent: AgentType,
  modelId: string | null,
  current: ThinkingLevel | null,
): readonly ThinkingLevel[] {
  const effort = HARNESS_CAPABILITIES[agent].effort;
  const picker = effort?.sessionPicker;
  if (effort?.driverOwnsEffort) return effort.levelsFor(modelId);
  if (!effort || !picker || !current) return [];
  const levels = effort.levelsFor(modelId);
  const currentIndex = levels.indexOf(current);
  if (currentIndex < 0) return [];
  if (picker.kind === "horizontal") return levels;
  return levels.filter((level, index) =>
    level === current || (Math.abs(index - currentIndex) === 1 && level !== "max")
  );
}

/**
 * A stored runtime choice, resolved against what this build and this harness can actually
 * do - and carrying whatever it had to drop.
 *
 * The `ResolvedLlmRunner.unknown` shape, for the same reason: swallowed, a stored value
 * from a newer build is indistinguishable from an unset one, and the panel would render
 * the fallback as the operator's own choice. Two different drops, kept apart because they
 * are two different sentences for a human - "this build has never heard of that" and "this
 * harness has no driver behind that".
 */
export interface ResolvedSessionRuntime {
  runtime: SessionRuntime;
  /** The stored string this build could not read at all, if that is what happened. */
  unknown: string | null;
  /** A runtime this build knows that this harness does not offer, if that is what happened. */
  unsupported: SessionRuntime | null;
}

/**
 * The out-of-band channel this harness · runtime pair carries standing instructions on, or
 * null when it has none and the text belongs in turn one instead.
 *
 * The ONE reading of that question. The launch composer asks it to decide whether to
 * prefix, the resolved route asks it to label a preview, and the snapshot records what it
 * answered - so a marker and a delivery cannot disagree about the mechanism, and adding a
 * harness cannot silently double-deliver or silently drop.
 */
export function standingInstructionsChannel(
  agent: AgentType,
  runtime: SessionRuntime,
): StandingInstructionsMechanism | null {
  return HARNESS_CAPABILITIES[agent].standingInstructions.outOfBand[runtime] ?? null;
}

/** Whether this harness can be driven over `runtime` at all. */
export function harnessOffersRuntime(agent: AgentType, runtime: SessionRuntime): boolean {
  return HARNESS_CAPABILITIES[agent].runtimes.includes(runtime);
}

/** How a runtime is named to a person, so the refusal below reads as English. */
const RUNTIME_PROSE: Record<SessionRuntime, string> = {
  terminal: "a terminal",
  sdk: "the Agent SDK",
};

/**
 * Whether this harness's current turn can be stopped while it is running over `runtime`.
 *
 * The ONE gate the whole gesture asks - the keydown handler, the action-bar button, the
 * board overview's in-place arm and the daemon's own route - so a card cannot offer a stop
 * the route would refuse, and the route cannot accept one no mechanism exists for. Beside
 * `harnessOffersRuntime` because it is the same shape of question about the same axis.
 */
export function canInterrupt(agent: AgentType, runtime: SessionRuntime): boolean {
  return HARNESS_CAPABILITIES[agent].interrupt?.runtimes.includes(runtime) ?? false;
}

/** One answer to "how does a pasted image reach this session?". See `HarnessCapabilitiesBase.imageInput`. */
export type ImageInputMode = "blocks" | "path" | "none";

export function imageInputFor(agent: AgentType, runtime: SessionRuntime): ImageInputMode {
  return HARNESS_CAPABILITIES[agent].imageInput[runtime];
}

/**
 * Whether this harness's Agent SDK driver can turn Remote Control on for a running session. The
 * one gate the header switch and `POST /api/sessions/:id/remote-control` both ask.
 */
export function offersSdkRemoteControl(agent: AgentType, runtime: SessionRuntime): boolean {
  return runtime === "sdk" && HARNESS_CAPABILITIES[agent].remoteControl?.sdk === true;
}

/**
 * The slash command Send /remote-control types into this terminal session, or null when the
 * harness has none or the session is not a terminal one.
 */
export function remoteControlTerminalCommand(agent: AgentType, runtime: SessionRuntime): string | null {
  return runtime === "terminal" ? HARNESS_CAPABILITIES[agent].remoteControl?.terminalCommand ?? null : null;
}

/**
 * Why this harness/runtime pair cannot be interrupted, or null when it can.
 *
 * Two absences, worded differently because they are different facts and lead different
 * places. A harness with no `interrupt` capability at all can never be stopped mid-turn -
 * the only ways out are waiting and Kill. A harness that CAN be interrupted, but not on the
 * runtime this session happens to be running over, is a mechanism that has not been built
 * yet, and naming the runtime is what tells the operator that the same session dispatched
 * the other way would answer to the key.
 *
 * Composed here rather than typed at each refusing surface, for the reason
 * `workQueueUnsupportedWhy` gives: the disabled button's tooltip and the daemon's 400 have
 * to give the same answer, and a sentence written twice is how they stop.
 */
export function interruptUnsupportedWhy(
  agent: AgentType,
  runtime: SessionRuntime,
): string | null {
  const spec = HARNESS_CAPABILITIES[agent].interrupt;
  const who = AGENT_IDENTITY[agent].label;
  if (!spec) {
    return `Mission Control can't stop a ${who} turn once it has started, so this one has to finish or the session has to be killed.`;
  }
  if (!spec.runtimes.includes(runtime)) {
    return `Mission Control can't yet stop a ${who} turn running in ${RUNTIME_PROSE[runtime]}, so this one has to finish or the session has to be killed.`;
  }
  return null;
}

/**
 * The runtime a dispatch of `agent` should actually use, given what was stored.
 *
 * The ONE narrowing gate for the persisted choice, shared by the dispatcher and the
 * settings panel so the daemon and the card cannot disagree about which runtime is in
 * force. A missing, unknown, or unsupported choice falls back to the first runtime the
 * harness supports. Retain unknown and unsupported choices so callers can explain the fallback.
 */
export function resolveSessionRuntime(
  agent: AgentType,
  stored: string | null | undefined,
): ResolvedSessionRuntime {
  const fallback = HARNESS_CAPABILITIES[agent].runtimes[0];
  const known = SESSION_RUNTIMES.find((r) => r === stored);
  if (!known) {
    return { runtime: fallback, unknown: stored ? stored : null, unsupported: null };
  }
  if (!harnessOffersRuntime(agent, known)) {
    return { runtime: fallback, unknown: null, unsupported: known };
  }
  return { runtime: known, unknown: null, unsupported: null };
}

/**
 * Why this harness cannot be driven over the Agent SDK, or null when it can.
 *
 * Composed from the capability and `AGENT_IDENTITY`, never typed at the panel, for the
 * reason `workQueueUnsupportedWhy` gives: a fourth harness gets a correct sentence for
 * free instead of inheriting the third one's.
 */
export function sdkRuntimeUnsupportedWhy(agent: AgentType): string | null {
  if (harnessOffersRuntime(agent, "sdk")) return null;
  return `Mission Control has no embedded driver for ${AGENT_IDENTITY[agent].label} yet, so its dispatched sessions run in a terminal.`;
}

/**
 * Why Foreman cannot run a work queue on this harness at all, or null when it can.
 *
 * Composed from the capability rather than written out at each refusing surface: the
 * panel hiding its add box, the daemon refusing the write, and the re-attach button all
 * have to give the same answer, and a sentence typed three times is how they stop.
 * Derived from `AGENT_IDENTITY` so a fourth harness gets a correct sentence for free instead
 * of inheriting Codex's.
 */
export function workQueueUnsupportedWhy(agent: AgentType): string | null {
  if (HARNESS_CAPABILITIES[agent].workQueue) return null;
  return `Foreman doesn't drive ${AGENT_IDENTITY[agent].label} sessions, so anything queued here would never be picked up.`;
}

/** Shared refusal copy; callers with a machine probe use it only when that probe fails. */
export function missionToolsUnavailableWhy(agent: AgentType): string | null {
  const spec = capabilitiesFor(agent).missionTools;
  const label = AGENT_IDENTITY[agent].label;
  if (!spec) return `${label} has no integration that can carry Mission Control tools.`;
  if (spec.mechanism === "installed-extension") {
    return `The Mission Control integration for ${label} is not installed on this machine, so required Mission MCP tools are unavailable.`;
  }
  return null;
}

/**
 * Why this particular session cannot hold a work queue, or null when it can.
 *
 * The browser-side half of `foremanAutomationAuthorized` (`server/harness/index.ts`), and
 * the two must agree arm for arm - this decides whether the panel offers an add box, that
 * decides whether the daemon will drive what the box produced, and a session that can be
 * queued into but never driven is a queue that silently never moves.
 *
 * The `sdk` arm returns null (no blocker) for the reason stated there: an embedded session's
 * instrumentation IS the handle the supervisor holds, so `hooksSeen` - a question about a
 * hook script on this machine - is not the evidence that applies to it. It is scoped to the
 * runtime and not to an agent so the next driver inherits it without an edit.
 */
export function workQueueBlockedReason(
  session: Pick<Session, "agent" | "hooksSeen" | "runtime">,
): string | null {
  const queue = HARNESS_CAPABILITIES[session.agent].workQueue;
  if (!queue) return workQueueUnsupportedWhy(session.agent);
  if (queue.runtimes && !queue.runtimes.includes(session.runtime))
    return `${AGENT_IDENTITY[session.agent].label} Work Queue requires a managed Agent SDK session.`;
  if (session.runtime === "sdk") return null;
  return session.hooksSeen ? null : queue.uninstrumentedWhy;
}

/**
 * The agents a switched-on skill actually REACHES - who a skills surface is about.
 *
 * Everything the panel says about scope is this list: which directories the links go
 * into, whose sessions are affected, whose are not. `skillsDirs()` (`server/skills/
 * reconcile.ts`) is the same question asked of the filesystem.
 */
export function skillLoadingAgents(): AgentType[] {
  return AGENT_TYPES.filter((a) => HARNESS_CAPABILITIES[a].skills !== null);
}

/**
 * The line that runs one named skill in this agent's composer, or null when it has no
 * skills at all or no way to invoke one by typing.
 *
 * The one reader of `SkillsSpec.invoke`, so the three grammars are spelled once and a
 * caller (Foreman's wrap-up, the Ship it? card) states WHICH SKILL it wants and never
 * which sigil that harness puts in front of it.
 *
 * Null is not "nothing happens" - it is "there is no line to type", which a caller has
 * to degrade on rather than send a blank. The wrap-up's degradation is the one it
 * already has for `ask` mode: hand the decision to the human.
 */
export function skillCommand(agent: AgentType, name: string): string | null {
  return HARNESS_CAPABILITIES[agent].skills?.invoke?.(name) ?? null;
}

/**
 * How prose names one skill for this agent, such as `/retro` or `$retro`: the sigil and the
 * name and nothing else, for a sentence that says when to use it. Null when the agent has no
 * way to invoke a skill by name. Never typed: `skillCommand` is the line that runs one.
 */
export function skillReference(agent: AgentType, name: string): string | null {
  return HARNESS_CAPABILITIES[agent].skills?.reference?.(name) ?? null;
}

/**
 * Whether an embedded session of this harness can receive a named skill invocation.
 *
 * A non-null command alone is not enough for a managed launch: the host must also offer
 * the SDK runtime that delivers the invocation.
 */
/**
 * Whether a session of this harness can call Mission Control's MCP tools as an MCP client, which
 * is what an Ensemble member's submission tool and a Pipeline host's adoption tools need.
 *
 * Read from `missionTools`, never from `mcp`: `mcp` is the machine-wide registration Setup
 * installs, and a harness can carry Mission's server per launch with no such registration at all
 * (Gemini on `agy acp` passes it in `session/new`, decision D4).
 */
export function carriesMissionMcp(agent: AgentType): boolean {
  return capabilitiesFor(agent).missionTools?.mechanism === "mcp-client";
}

export function supportsSdkSkillInvocation(agent: AgentType, name: string): boolean {
  return capabilitiesFor(agent).runtimes.includes("sdk") && skillCommand(agent, name) !== null;
}

/**
 * The agents a skills change has to be TYPED at - the pane-reload broadcast.
 *
 * A strict subset of `skillLoadingAgents()`, and the two must not be conflated: Codex
 * loads skills and watches its directory itself, so it is reached by every skill and owed
 * no keystroke. Using this list to answer "who does this switch affect" understates the
 * panel by a whole harness; using the other to answer "who do we type at" invents a slash
 * command for a session that would render it as a prompt.
 *
 */
export function skillsAgents(): AgentType[] {
  return AGENT_TYPES.filter((a) => !!HARNESS_CAPABILITIES[a].skills?.reloadCommand);
}

/**
 * The reload command owed to a live session on `(agent, runtime)`, or null when this runtime
 * watches its skills directory itself (Codex; Claude Code SDK) or loads skills only at launch
 * (Gemini; Pi SDK).
 *
 * The single reader of `SkillsSpec.reloadCommand` and `SkillsSpec.reloadRuntimes`, shared by
 * the reload loop (`src/server/skills/reload.ts`) and the required-skill gate
 * (`src/server/skills/invoke.ts`) so the gate never waits on a reload the loop will not send.
 */
export function skillReloadCommand(agent: AgentType, runtime: SessionRuntime): string | null {
  const skills = HARNESS_CAPABILITIES[agent].skills;
  if (!skills?.reloadCommand) return null;
  if (skills.reloadRuntimes && !skills.reloadRuntimes.includes(runtime)) return null;
  return skills.reloadCommand;
}

/**
 * Whether a live session on `(agent, runtime)` loads skills only at launch (neither watches
 * its skill folder live nor accepts a reload command).
 *
 * Read from `sessionSkills.delivery[runtime].liveReload` when declared, falling back to
 * `skills.loadsAtLaunchOnly`. The reload loop never targets these sessions, and if skills
 * change after the session started, `requiredSkillCommand` asks for a session restart instead
 * of waiting for a reload command that cannot run or sending an unloaded skill.
 */
export function skillLoadsAtLaunchOnly(agent: AgentType, runtime: SessionRuntime): boolean {
  const caps = HARNESS_CAPABILITIES[agent];
  if (!caps.skills) return false;
  if (skillReloadCommand(agent, runtime) !== null) return false;
  const delivery = caps.sessionSkills?.delivery[runtime];
  if (delivery) return !delivery.liveReload;
  return caps.skills.loadsAtLaunchOnly === true;
}

/**
 * The agents whose "auto mode on dispatch" posture Mission Control can arm.
 *
 * A terminal launch can carry the posture through `launchArgs`; an embedded launch can
 * hand it directly to an SDK driver. `onDispatch` remains the primary requirement - an
 * available transport cannot invent an autonomous mode the harness did not declare.
 */
export function autoModeAgents(): AgentType[] {
  return AGENT_TYPES.filter((a) => {
    const capabilities = HARNESS_CAPABILITIES[a];
    const modes = capabilities.permissionModes;
    return !!modes?.onDispatch && (!!modes.launchArgs || capabilities.runtimes.includes("sdk"));
  });
}

/**
 * Why Mission Control cannot arm this harness's "auto mode on dispatch" posture, or null
 * when it can.
 *
 * Three different absences, said differently, because they are different facts: a
 * harness with no permission modes at all has nothing to arm, one that HAS modes but
 * names no `onDispatch` has nothing that would mean "proceed without asking", and one
 * with that mode but neither a launch renderer nor an SDK driver lacks a transport that
 * can apply it. Rolling them into one sentence would misstate the declared capability.
 *
 * No refusal may say the dispatch is UNAFFECTED, which is what two branches used to say and
 * is no longer true: `prepareCodexLaunch` takes this same switch and turns it into
 * `--sandbox workspace-write --ask-for-approval on-request` at launch. The switch reaches
 * Codex; what it does not reach is a `--permission-mode` launch flag, because Codex
 * expresses the same posture through separate sandbox and approval flags. A panel
 * promising "unaffected" over a session launched with a widened sandbox is a consent
 * failure, not a copy nit. Embedded Codex is the complementary case: its driver consumes
 * the declared mode directly even though its permission capability has no argv renderer.
 */
export function autoModeUnsupportedWhy(agent: AgentType): string | null {
  const capabilities = HARNESS_CAPABILITIES[agent];
  const modes = capabilities.permissionModes;
  const who = AGENT_IDENTITY[agent].label;
  if (!modes) return `${who} has no permission modes to arm with a launch flag.`;
  if (!modes.onDispatch)
    return `${who} has permission modes but none that mean "proceed without asking", so no mode is armed at launch.`;
  if (!modes.launchArgs && !capabilities.runtimes.includes("sdk"))
    return `${who} has an autonomous permission mode but no launch-argument renderer, so Mission Control cannot arm it at launch; its live TUI walk is reserved for a human changing an existing session.`;
  return null;
}
