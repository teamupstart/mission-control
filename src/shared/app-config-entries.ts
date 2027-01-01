import { SkillsConfigSchema, type SkillsConfig } from "./skills-config.ts";
import { SESSION_SETTINGS_ACCESS } from "./session-settings-metadata.ts";
import { FeatureFlagsConfigSchema } from "./feature-flags.ts";
import { CostDashboardConfigSchema, type CostDashboardConfig } from "./cost-dashboard.ts";
import { StoredAutomaticCleanupConfigSchema, SweepStateSchema } from "./worktree-automatic-cleanup.ts";
import { ShapingConfigSchema, ShapingSignInConfigSchema } from "./shaping.ts";
import { VoiceConfigSchema, type VoiceConfig } from "./voice.ts";
import { z } from "zod";
import { SlugLedgerSchema } from "./home-dispatch-catalog.ts";
import { ResidentSkillSourcesSchema } from "./resident-skills.ts";
import { ResidentMcpServersDocumentSchema } from "./resident-mcp.ts";
import {
  AgentEnvironmentConfigSchema,
  AwayConfigSchema,
  BacklogPlanSchema,
  CostConfigSchema,
  ForemanConfigSchema,
  GlobalSkillCleanupNoticeSchema,
  HarnessesConfigSchema,
  ReportsSettingsSchema,
  InspectorConfigSchema,
  LlmConfigSchema,
  ShippingConfigSchema,
  StandingInstructionsConfigSchema,
  StoredPauseStateSchema,
  StoredWorkflowPolicySchema,
  TerminalsConfigSchema,
  UiConfigSchema,
  WorktreesConfigSchema,
} from "./protocol.ts";
import type {
  AwayConfig,
  CostConfig,
  ForemanConfig,
  HarnessesConfig,
  InspectorConfig,
  LlmConfig,
  ReportsSettings,
  ShippingConfig,
  TerminalsConfig,
  UiConfig,
  WorktreesConfig,
} from "./protocol.ts";
import { PipelinesConfigSchema, type PipelinesConfig } from "./pipeline.ts";
import { TaskSourcesConfigSchema, type TaskSourcesConfig } from "./task-source.ts";
import type { StandingInstructionsConfig } from "./standing-instructions.ts";
import type { WorkflowPolicy } from "./workflow.ts";
import type { SettingsBackupDomainId } from "./settings-backup-domains.ts";
import { SetupBannerDismissalSchema } from "./setup-catalog.ts";
import { RepoIndexConfigSchema, type RepoIndexConfig } from "./repo-index.ts";
import { RepoCloneConfigSchema } from "./repo-clone.ts";
import { UiPluginScreensSchema } from "./ui-plugins.ts";
import { TelemetryConfigSchema } from "./telemetry.ts";
import { TelemetryOrganizationRecordSchema } from "./organizations.ts";
import {
  DatabaseBackupsConfigSchema,
  DatabaseBackupStatusSchema,
  type DatabaseBackupsConfig,
} from "./database-backups.ts";
import {
  StorageAlertStateSchema,
  StorageLimitsConfigSchema,
  type StorageLimitsConfig,
} from "./storage-limits.ts";

export const APP_CONFIG_VALUE_CLASSES = ["setting", "derived", "operational"] as const;
export type AppConfigValueClass = (typeof APP_CONFIG_VALUE_CLASSES)[number];

export type AppConfigCaptureKind =
  | "generic"
  | "away"
  | "harnesses"
  | "foreman"
  | "inspector"
  | "workflows"
  | "ui"
  | "standing";

interface AppConfigEntryBase<Key extends string, Schema extends z.ZodTypeAny> {
  key: Key;
  schema: Schema;
  /** Version of this entry's logical snapshot meaning, independent from SQLite. */
  snapshotVersion: 1;
  /** New domains may be absent in older snapshots; absence leaves current settings alone. */
  optionalInSnapshot?: boolean;
  capture: AppConfigCaptureKind;
}

export interface AppConfigWholeEntry<
  Key extends string = string,
  Schema extends z.ZodTypeAny = z.ZodTypeAny,
> extends AppConfigEntryBase<Key, Schema> {
  classification: { kind: "whole"; valueClass: AppConfigValueClass };
  backupDomain: SettingsBackupDomainId | null;
}

export interface AppConfigFieldsEntry<
  Key extends string = string,
  Schema extends z.ZodTypeAny = z.ZodTypeAny,
> extends AppConfigEntryBase<Key, Schema> {
  classification: {
    kind: "fields";
    fields: Record<keyof z.output<Schema>, AppConfigValueClass>;
    /**
     * Setting fields a backup written by an older build may still carry, which the entry's
     * own schema migrates on read. A restore accepts them instead of refusing the snapshot
     * as holding unexpected fields; they are never written back.
     */
    legacyFields?: readonly string[];
  };
  backupDomain: SettingsBackupDomainId;
}

export type AnyAppConfigEntry = AppConfigWholeEntry | AppConfigFieldsEntry;

function fieldsEntry<
  const Key extends string,
  Schema extends z.ZodTypeAny,
>(
  key: Key,
  schema: Schema,
  backupDomain: SettingsBackupDomainId,
  fields: Record<keyof z.output<Schema>, AppConfigValueClass>,
  capture: AppConfigCaptureKind = "generic",
  legacyFields: readonly string[] = [],
): AppConfigFieldsEntry<Key, Schema> {
  return {
    key,
    schema,
    snapshotVersion: 1,
    backupDomain,
    classification: legacyFields.length > 0
      ? { kind: "fields", fields, legacyFields }
      : { kind: "fields", fields },
    capture,
  };
}

function wholeEntry<
  const Key extends string,
  Schema extends z.ZodTypeAny,
>(
  key: Key,
  schema: Schema,
  valueClass: AppConfigValueClass,
  backupDomain: SettingsBackupDomainId | null,
): AppConfigWholeEntry<Key, Schema> {
  return {
    key,
    schema,
    snapshotVersion: 1,
    backupDomain,
    classification: { kind: "whole", valueClass },
    capture: "generic",
  };
}

const harnessesFields = {
  autoModeOnDispatch: "setting",
  defaultModel: "setting",
  defaultEffort: "setting",
  sessionRuntime: "setting",
  terminalBackend: "setting",
  kindDefaults: "setting",
  advisor: "setting",
} satisfies Record<keyof HarnessesConfig, AppConfigValueClass>;

const terminalsFields = {
  multiplexerTerminal: "setting",
  externalSessions: "setting",
} satisfies Record<keyof TerminalsConfig, AppConfigValueClass>;

const worktreesFields = {
  taskRetentionDays: "setting",
  automaticCleanup: "setting",
  recoveryDiffRetentionDays: "setting",
  enabled: "setting",
  maxSlots: "setting",
  repositories: "setting",
} satisfies Record<keyof WorktreesConfig, AppConfigValueClass>;

const storedWorktreesConfigSchema = WorktreesConfigSchema.safeExtend({
  automaticCleanup: StoredAutomaticCleanupConfigSchema.prefault({}),
});

const skillsFields = {
  alwaysDraftPr: "setting",
  pullRequestSkillMarkdown: "setting",
  commitPlanHtml: "setting",
  planStorage: "setting",
  grillFirstKinds: "setting",
  enabled: "setting",
  defaultSkillEnabled: "setting",
  globalInstall: "setting",
  skills: "setting",
  generation: "derived",
  generationAt: "derived",
} satisfies Record<keyof SkillsConfig, AppConfigValueClass>;

const costFields = {
  enabled: "setting",
  exportIntervalMs: "setting",
  view: "setting",
} satisfies Record<keyof CostConfig, AppConfigValueClass>;

const costDashboardFields = {
  sizeBands: "setting",
  ignoredPaths: "setting",
} satisfies Record<keyof CostDashboardConfig, AppConfigValueClass>;

const foremanFields = {
  runner: "setting",
  enabled: "setting",
  mode: "setting",
  repoAllowlist: "setting",
  autoApproveAccess: "setting",
  triage: "setting",
  triageModel: "setting",
  triageRunner: "setting",
  reviewModel: "setting",
  reviewRunner: "setting",
  verifyModel: "setting",
  verifyRunner: "setting",
  maxFixAttempts: "setting",
  maxFixRounds: "setting",
  skipScoutWrapup: "setting",
  skipReviewArtifactWrapup: "setting",
  wrapupTriggers: "setting",
  wrapup: "setting",
  trackReviewFeedback: "setting",
  trackCiFailures: "setting",
  keepShipTasksMoving: "setting",
  shipRecoveryMinutes: "setting",
  autoSubmitUnstartedWorkflows: "setting",
  autoBacklog: "setting",
  backlogRespectOpenPrs: "setting",
  backlogDefaultModel: "setting",
  maxSessions: "setting",
  backlogModel: "setting",
  backlogRunner: "setting",
  efforts: "setting",
} satisfies Record<keyof ForemanConfig, AppConfigValueClass>;

const workflowFields = {
  liveEnabled: "setting",
  repoAllowlist: "setting",
  kindWorkflowDefaults: "setting",
  useV2ByDefault: "setting",
  retention: "setting",
  checksEnabled: "setting",
  skipPassedJudges: "setting",
  autoTrustRepos: "setting",
  checkConcurrency: "setting",
} satisfies Record<keyof WorkflowPolicy, AppConfigValueClass>;

const taskSourcesFields = {
  sources: "setting",
} satisfies Record<keyof TaskSourcesConfig, AppConfigValueClass>;

const llmFields = {
  runner: "setting",
  claudeTransport: "setting",
  codexTransport: "setting",
  geminiTransport: "setting",
  models: "setting",
  runners: "setting",
  efforts: "setting",
} satisfies Record<keyof LlmConfig, AppConfigValueClass>;

const awayFields = {
  away: "operational",
  awaySince: "operational",
  detectStalls: "setting",
  stallWorkingMinutes: "setting",
  stallUnfinishedMinutes: "setting",
  stallEscalationMinutes: "setting",
} satisfies Record<keyof AwayConfig, AppConfigValueClass>;

const standingFields = {
  default: "setting",
  residents: "setting",
  repositories: "setting",
} satisfies Record<keyof StandingInstructionsConfig, AppConfigValueClass>;

const inspectorFields = {
  localReview: "setting",
  runner: "setting",
  enabled: "setting",
  mode: "setting",
  repoAllowlist: "setting",
  model: "setting",
  effort: "setting",
  maxCommentsPerRound: "setting",
} satisfies Record<keyof InspectorConfig, AppConfigValueClass>;

const shippingFields = {
  codeRabbitAutoResolve: "setting",
  autoMerge: "setting",
  soakMinutes: "setting",
  method: "setting",
  repoAllowlist: "setting",
  closeSessionAfterMerge: "setting",
  stacking: "setting",
  maxStackDepth: "setting",
} satisfies Record<keyof ShippingConfig, AppConfigValueClass>;

const pipelinesFields = {
  enabled: "setting",
  launchRuntime: "setting",
  foremanMechanicalTriage: "setting",
  repos: "setting",
} satisfies Record<keyof PipelinesConfig, AppConfigValueClass>;

const uiFields = {
  layout: "setting",
  conversationView: "setting",
  lineDensity: "setting",
  lineHidden: "setting",
  lineHiddenDefaultApplied: "setting",
  idleBandHidden: "setting",
  skin: "setting",
  taskKindHeader: "setting",
  taskKindCard: "setting",
  backgroundAgentsStyle: "setting",
  callSignCardStyle: "setting",
  residentCardNameStyles: "setting",
  keybindings: "setting",
  alerts: "setting",
  inbox: "setting",
  inboxCategoriesSeeded: "setting",
  workflowStallDefaultApplied: "setting",
  richText: "setting",
  keybindingHints: "setting",
  guidedDispatch: "setting",
  guidedTour: "setting",
  operatorName: "setting",
  namePromptSeen: "operational",
  showToursOnStartup: "setting",
  announcedTours: "setting",
  whatsNewSeen: "operational",
  trustStaged: "setting",
  // `operational`: a restored snapshot must not carry another machine's Remind me tomorrow.
  shapingSignInReminders: "operational",
  hiddenDisplayItems: "setting",
  hiddenDisplayItemsSeed: "setting",
  groupBoardByRepo: "setting",
  boardSidebarAllSessions: "setting",
  conversationRailCollapsed: "setting",
  residentPlacement: "setting",
  residentDrawerPinned: "setting",
  blockedPlacement: "setting",
  blockedFrameCollapsed: "setting",
  collapsedBoardColumns: "setting",
  sessionRailFolded: "setting",
  sessionRailWidth: "setting",
  scoutHeaderCollapsed: "setting",
  scoutPromptHeight: "setting",
  hiddenTopbarItems: "setting",
  compactTopbarItems: "setting",
  pauseCardControls: "setting",
  pauseConsoleControls: "setting",
  // `operational` until Settings > Achievements gives them an owner and a control; that change
  // reclassifies both as `setting`. See `docs/plans/achievements/phase-4-page.md`.
  achievementsEnabled: "operational",
  achievementsChime: "operational",
  voice: "setting",
  copilot: "setting",
} satisfies Record<keyof UiConfig, AppConfigValueClass>;

/**
 * Voice settings. `muted` is `operational`, like `away.away`: it is what the tray, the hotkey or
 * the dashboard last did on this machine, and a restored snapshot must not mute or unmute it.
 */
const voiceFields = {
  muted: "operational",
  listeningMode: "setting",
  hotkey: "setting",
  autoMuteDuringCalls: "setting",
  captureSeconds: "setting",
  endOfSpeechMs: "setting",
  separatorWord: "setting",
  wakeWordRequired: "setting",
  wakeWord: "setting",
  showTranscript: "setting",
  transcriptStyle: "setting",
  transcriptCorner: "setting",
  transcriptWords: "setting",
  cancelWindow: "setting",
  speech: "setting",
  spokenReplies: "setting",
  whenUnsure: "setting",
  planFormsByVoice: "setting",
  focusBringsForward: "setting",
  focusSpoken: "setting",
  heardLog: "setting",
  inputDevice: "setting",
  // Local consent stays out of snapshots. The restore parser rejects injected operational keys.
  conversationRouting: "operational",
  decisionProvider: "setting",
  backend: "setting",
  customWords: "setting",
} satisfies Record<keyof VoiceConfig, AppConfigValueClass>;

const repoIndexFields = {
  directories: "setting",
} satisfies Record<keyof RepoIndexConfig, AppConfigValueClass>;

const backupsFields = {
  scheduledCount: "setting",
  preMigrationCount: "setting",
  intervalHours: "setting",
  scheduledMaxAgeDays: "setting",
  preMigrationMaxAgeDays: "setting",
  maxTotalBytes: "setting",
} satisfies Record<keyof DatabaseBackupsConfig, AppConfigValueClass>;

const storageLimitsFields = {
  limitBytes: "setting",
  warnAtPercent: "setting",
  freeFloorBytes: "setting",
  fleetBanner: "setting",
  desktopNotification: "setting",
  poolIdleBudgetBytes: "setting",
  poolKeepWarm: "setting",
} satisfies Record<keyof StorageLimitsConfig, AppConfigValueClass>;

const reportsFields = {
  guidance: "setting",
} satisfies Record<keyof ReportsSettings, AppConfigValueClass>;

const ForemanLeaseSchema = z.object({
  workerId: z.string(),
  expiresAt: z.number(),
});

const HeldCompletionFenceEntrySchema = z.object({
  heldLineId: z.string().min(1),
  requestId: z.string().min(1),
  conversationKey: z.string().min(1),
  finishedAt: z.number(),
  proofEpoch: z.number().int().min(0),
});

const VoiceReplyFenceSchema = z.object({
  proofEpoch: z.number().int().min(0).default(0),
  disabledRequestIds: z.array(z.string()).default([]),
  disabledBeforeAt: z.number().nullable().default(null),
  completedHeld: z.array(HeldCompletionFenceEntrySchema).default([]),
});

/** This installation's telemetry pseudonym and its reset epoch. Never an account or a person. */
const TelemetryIdentitySchema = z.object({
  installationId: z.string(),
  epoch: z.number().int().min(1),
});

// Earlier builds allowed CODEX_HOME and GEMINI_CLI_HOME, which the launcher now reserves.
// Preserve the other names on read and restore.
const NOW_RESERVED_AGENT_VARIABLES = new Set(["CODEX_HOME", "GEMINI_CLI_HOME"]);
const StoredAgentEnvironmentSchema = AgentEnvironmentConfigSchema.extend({
  names: z.array(z.string()).transform((names) => names.filter((name) => !NOW_RESERVED_AGENT_VARIABLES.has(name)))
    .pipe(AgentEnvironmentConfigSchema.shape.names),
}).default({ names: [] });

const StoredBacklogPlanSchema = BacklogPlanSchema.extend({ generatedAt: z.number() });

/**
 * The Keep awake switch as the operator last left it on this Mac. A saved CHOICE, never an
 * observation: whether the OS holds the assertion is `KeepAwakeStatus`, which the daemon
 * derives fresh on every run and never stores.
 */
export const KeepAwakePreferenceSchema = z.object({ enabled: z.boolean() });
export type KeepAwakePreference = z.infer<typeof KeepAwakePreferenceSchema>;

/**
 * The complete supported `app_config` partition.
 *
 * Config owners import their descriptor from here for every read and write. The backup
 * service enumerates the same object, so there is no second inclusion list to forget.
 */
export const APP_CONFIG_ENTRIES = {
  agentEnvironment: { ...wholeEntry("agentEnvironment", StoredAgentEnvironmentSchema, "setting", "agent-environment"), optionalInSnapshot: true },
  featureFlags: { ...wholeEntry("featureFlags", FeatureFlagsConfigSchema, "setting", "feature-flags"), optionalInSnapshot: true },
  // Task shaping: registered shapers, stored choices, order, caller identity and budgets.
  // Backed up whole because it holds no secret text. A credential-bearing header holds only a
  // reference such as `{env:NAME}`, a URL carries no userinfo or credential query parameter, and
  // an argument never hands over a credential: `credentialsAreReferences` in `shaping.ts`
  // refuses each on write, so the value stays in the daemon's environment and out of snapshots.
  shaping: { ...wholeEntry("shaping", ShapingConfigSchema, "setting", "shaping"), optionalInSnapshot: true },
  /**
   * Shaper sign-in's client registrations (`src/server/shaping/sign-in/service.ts`): issuer,
   * client id, redirect URI, scope and registration time, at most 16. No token, no secret.
   * `operational` with no backup domain: a registration names this daemon's loopback redirect
   * URI, and a settings snapshot restored onto another installation must not hand it clients
   * registered for another port and state home.
   */
  shapingSignIn: wholeEntry("shaping.signIn", ShapingSignInConfigSchema, "operational", null),
  /**
   * Voice settings (contract A of the voice plan), behind the `voice` preview flag. Every field
   * later phases read is declared here from the start, so none of them changes this entry.
   */
  voice: { ...fieldsEntry("voice", VoiceConfigSchema, "voice", voiceFields), optionalInSnapshot: true },
  /**
   * Monotonic toggle fences for voice replies (`voice-replies.ts` and `call-holds.ts`). Written in
   * the same SQLite transaction as `featureFlags` whenever `focused-inbox` or `voice-inbox-replies`
   * turns off so preview rollback and invalidated unfiled rows survive restarts even when
   * table-specific cleanup or the out-of-band file fence fails. `operational` with no backup
   * domain: it records this machine's local toggle history.
   */
  voiceReplyFence: wholeEntry("voice.replyFence", VoiceReplyFenceSchema, "operational", null),
  residentSkillSources: { ...fieldsEntry("residents.skillSources", ResidentSkillSourcesSchema, "resident-skill-sources", { directories: "setting" }), optionalInSnapshot: true },
  // Custom MCP server DEFINITIONS only. A field marked secret stores its name here and its
  // value in the write-only `resident_mcp_secrets` table, so a snapshot never carries one.
  residentMcpServers: { ...fieldsEntry("residents.mcpServers", ResidentMcpServersDocumentSchema, "resident-mcp-servers", { servers: "setting" }), optionalInSnapshot: true },
  harnesses: fieldsEntry(
    "harnesses", HarnessesConfigSchema, "harnesses", harnessesFields, "harnesses",
  ),
  worktrees: fieldsEntry("worktrees", storedWorktreesConfigSchema, "worktrees", worktreesFields),
  skills: fieldsEntry("skills", SkillsConfigSchema, "skills", skillsFields),
  cost: fieldsEntry("cost", CostConfigSchema, "cost", costFields),
  foreman: fieldsEntry("foreman", ForemanConfigSchema, "foreman", foremanFields, "foreman"),
  foremanInstructions: wholeEntry(
    "foreman.instructions",
    z.string().nullable().default(null),
    "setting",
    "foreman-instructions",
  ),
  workflows: fieldsEntry(
    "workflows", StoredWorkflowPolicySchema, "workflow-policy", workflowFields, "workflows",
    // Ship's dispatch default before per-kind defaults; migrated by the schema.
    ["defaultWorkflowId"],
  ),
  taskSources: fieldsEntry(
    "taskSources", TaskSourcesConfigSchema, "task-sources", taskSourcesFields,
  ),
  llm: fieldsEntry("llm", LlmConfigSchema, "models", llmFields),
  away: fieldsEntry("away", AwayConfigSchema, "away", awayFields, "away"),
  standingInstructions: fieldsEntry(
    "instructions.standing",
    StandingInstructionsConfigSchema,
    "standing-instructions",
    standingFields,
    "standing",
  ),
  inspector: fieldsEntry("inspector", InspectorConfigSchema, "inspector", inspectorFields, "inspector"),
  shipping: fieldsEntry("shipping", ShippingConfigSchema, "shipping", shippingFields),
  pipelines: fieldsEntry("pipelines", PipelinesConfigSchema, "pipelines", pipelinesFields),
  ui: fieldsEntry("ui", UiConfigSchema, "ui", uiFields, "ui"),
  // Installation history for dashboards without saved preferences. A settings restore
  // from another machine cannot tell us whether this installation upgraded.
  predatesNamePrompt: wholeEntry("installation.predatesNamePrompt", z.boolean(), "operational", null),
  // Installation consent stays outside settings snapshots, so a restore cannot undo revocation.
  sessionSettingsAccess: wholeEntry(SESSION_SETTINGS_ACCESS.key, z.boolean(), "operational", null),
  /** Automatic worktree cleanup's bounded run history. Operational, never in a settings backup. */
  worktreeSweep: wholeEntry("worktrees.sweep", SweepStateSchema, "operational", null),
  foremanLease: wholeEntry("foreman.lease", ForemanLeaseSchema, "operational", null),
  // This records what one operator has already seen about this machine. Restoring it from
  // another installation could suppress a new break or resurrect a reminder already handled.
  setupBanner: wholeEntry("setup.banner", SetupBannerDismissalSchema, "operational", null),
  /**
   * The one-time Trusted folders offer in Settings > Setup > Repositories has been answered, or
   * never applies: a fresh install writes it when its database is created (`createAppConfig`),
   * beside the folders it trusts silently, and an existing install writes it when its operator
   * answers the card (`POST /api/trust/folders/offer`). Absent means an upgraded install that has
   * not answered yet. `operational` with no backup domain: it records what happened on this
   * machine, and restoring it from another installation could hide the offer or bring it back.
   */
  trustedFoldersOffer: wholeEntry("trustedFolders.offer", z.literal("done"), "operational", null),
  /**
   * Whether the operator has set Live delivery (`workflows.liveEnabled`): from the dashboard,
   * `mctl trust`, `mission_settings`, or `mctl setup`'s first run. `false` means never set, so the
   * first setup may turn it on; anything else, including an absent row, reads as set, so an
   * upgraded install is never changed. `createAppConfig` writes it: `false` for a fresh database,
   * `true` for one that existed. `operational` with no backup domain: it records what happened on
   * this machine, and a restore from another installation must not make an opt-out look unset.
   */
  liveDeliverySet: wholeEntry("workflows.liveDeliverySet", z.boolean(), "operational", null),
  /**
   * Whether the one-time "global skill links removed" notice was raised (`skills/cleanup-notice.ts`).
   * `operational` with no backup domain: it records what happened to this machine's home folders,
   * and a restore from another installation must neither repeat nor suppress it.
   */
  skillsGlobalCleanupNotice: wholeEntry("skills.globalCleanupNotice", GlobalSkillCleanupNoticeSchema, "operational", null),
  /**
   * Headless mode's `dispatch.launcher.prompt` (spec 7.4): whether a new Claude session is offered
   * the launcher. Absent means on. `operational` with no backup domain, so the settings backup
   * contract is unchanged; `GET /dispatch/config` is its only reader.
   */
  dispatchLauncherPrompt: wholeEntry("dispatch.launcher.prompt", z.boolean(), "operational", null),
  /**
   * The slugs `GET /dispatch/catalog/:name` has handed out, by catalog and item identity, so a
   * slug keeps naming the same item for as long as the install lives, and one a removed item held
   * is never reissued. `operational` with no backup domain: it names this install's own ids and
   * paths, and a restored snapshot must not rebind them.
   */
  dispatchCatalogSlugs: wholeEntry("dispatch.catalog.slugs", SlugLedgerSchema, "operational", null),
  backlogPlan: wholeEntry("backlog.plan", StoredBacklogPlanSchema, "derived", null),
  /**
   * Whether this Mac should be kept awake (`src/server/keep-awake.ts`). `operational` with no
   * backup domain, as `away.away` and `voice.muted` are: it is a live power mode of THIS
   * machine, and a settings snapshot restored from another installation must not be able to
   * hold a laptop awake that its owner never asked to hold awake.
   */
  keepAwake: wholeEntry("keepAwake", KeepAwakePreferenceSchema, "operational", null),
  /**
   * Paused sessions, Pause all and the priority session (`src/server/pause/`). `operational`
   * with no backup domain: it names this machine's live processes by pid, and restored onto
   * another installation it would describe agents that were never running there.
   */
  pauseState: wholeEntry("pause.state", StoredPauseStateSchema, "operational", null),
  costTelemetryEnabledAt: wholeEntry(
    "costTelemetryEnabledAt", z.number().nullable(), "derived", null,
  ),
  costOtelLastSeen: wholeEntry("costOtelLastSeen", z.number(), "operational", null),
  repoIndex: fieldsEntry(
    "repoIndex", RepoIndexConfigSchema, "repo-index", repoIndexFields,
  ),
  /**
   * The folder GitHub clones land in (`repoClone.directory`): absolute, or empty until the
   * operator confirms the suggestion. `operational` with no backup domain, as `keepAwake` is: it
   * names a folder on THIS machine, so a snapshot restored from another installation must not
   * point clones at it. A new domain was not the alternative: the snapshot envelope holds at most
   * 32 domains and every one is taken (`SettingsBackupEnvelopeBodyV1Schema`). The daemon judges the
   * stored folder again whenever it is used.
   */
  repoClone: wholeEntry("repoClone", RepoCloneConfigSchema, "operational", null),
  /**
   * The plugin board and conversation window the operator chose (`src/server/ui-plugins/store.ts`).
   * Kept out of `ui`, whose layout has to stay one every version knows. `operational` with no
   * backup domain: it decides whose code is on screen, and restoring a settings backup must never
   * do that. It also names plugins by ids that mean nothing on another installation.
   */
  plugins: wholeEntry("plugins", UiPluginScreensSchema, "operational", null),
  terminals: fieldsEntry("terminals", TerminalsConfigSchema, "terminals", terminalsFields),
  /**
   * Full-database backup counts and cadence. `openDb` reads this row straight through its own
   * handle before migrations run (`src/server/database-backups/service.ts`), so the key and
   * schema must stay readable on a database that has not been upgraded yet.
   */
  backups: {
    ...fieldsEntry("backups", DatabaseBackupsConfigSchema, "database-backups", backupsFields),
    optionalInSnapshot: true,
  },
  /**
   * What the full-database backup captures last did: attempts, successes and the current
   * failure streak per kind. The daemon writes it through the same raw handle as the backup
   * service reads `backups`. `operational` with no backup domain: it describes this machine's
   * disk, and restored onto another installation it would report captures that never ran there.
   */
  backupsStatus: wholeEntry("backups.status", DatabaseBackupStatusSchema, "operational", null),
  /**
   * Settings > Reports: the operator's guidance for when an agent posts a report.
   * Muted agents are not here: they are rows of `report_mutes`, owned by `ReportManager`.
   */
  reports: {
    ...fieldsEntry("reports", ReportsSettingsSchema, "reports", reportsFields),
    optionalInSnapshot: true,
  },
  /** Settings > Storage's size limit, free-space floor, warning channels and idle-cache budget. */
  storageLimits: {
    ...fieldsEntry("storage.limits", StorageLimitsConfigSchema, "storage-limits", storageLimitsFields),
    optionalInSnapshot: true,
  },
  /**
   * When each storage warning's current occurrence began. `operational` with no backup domain,
   * as `backups.status` is: it describes this machine's disk, and restored onto another
   * installation it would date a warning that never happened there.
   */
  storageAlerts: wholeEntry("storage.alerts", StorageAlertStateSchema, "operational", null),
  /** Incomplete native slot observations on this machine, retried after restart. */
  storagePoolSlotRetries: wholeEntry("storage.poolSlotRetries", z.array(z.string()), "operational", null),
  /**
   * How far past judge runs have been matched to their workflow calls. A position in this
   * machine's own ledger, so it is never restored onto another installation.
   */
  pastJudgeSpendCursor: wholeEntry(
    "spend.pastJudgeCursor", z.object({ ts: z.number().int(), runId: z.string() }), "operational", null,
  ),
  /**
   * General telemetry collection and export.
   *
   * `operational` with NO backup domain, and that classification is the privacy contract
   * rather than an oversight. This value is consent: which audiences this operator agreed to
   * send their own activity to, from this machine. A settings snapshot restored from another
   * installation - or from before a withdrawal - must not be able to turn collection back on
   * or point it somewhere it was never pointed, which is exactly what including it in a backup
   * domain would allow. `setup.banner` is excluded for the same shape of reason.
   *
   * The export credential is not here at all; it lives in the daemon-owned `telemetry_secrets`
   * table, so neither a snapshot nor a config API read can carry one.
   */
  telemetry: wholeEntry("telemetry", TelemetryConfigSchema, "operational", null),
  /** The installation pseudonym. Restoring one onto another machine would merge two installations. */
  telemetryIdentity: wholeEntry("telemetry.identity", TelemetryIdentitySchema, "operational", null),
  /**
   * Whether the last telemetry run ended cleanly.
   *
   * Written only while collection is enabled, so a never-opted-in installation still stores
   * nothing. `operational` with no backup domain for the same reason as the two entries above:
   * it describes what happened on THIS machine and means nothing restored onto another.
   */
  telemetryRuntime: wholeEntry(
    "telemetry.runtime",
    z.object({ cleanShutdown: z.boolean() }),
    "operational",
    null,
  ),
  /**
   * What recognizing an organization did to this machine's telemetry: the product destination
   * and master switch it replaced, and whether this Mac joined the pilot.
   *
   * `operational` with no backup domain, for `telemetry`'s reason and one more: it is a fact
   * about this Mac's device management enrollment. Restored onto another installation, it
   * would hand withdrawal a product destination that machine never had.
   */
  telemetryOrganization: wholeEntry(
    "telemetry.organization",
    TelemetryOrganizationRecordSchema,
    "operational",
    null,
  ),
  /**
   * Settings > Cost > Dashboard: the pull request size limits, and the files whose lines do not
   * count. Not part of `cost`, because saving that one can edit `~/.claude/settings.json`.
   */
  costDashboard: {
    ...fieldsEntry("costDashboard", CostDashboardConfigSchema, "cost-dashboard", costDashboardFields),
    optionalInSnapshot: true,
  },
} as const;

export type AppConfigEntry = (typeof APP_CONFIG_ENTRIES)[keyof typeof APP_CONFIG_ENTRIES];
export type AppConfigValue<Entry extends AppConfigEntry> = z.output<Entry["schema"]>;
export type AppConfigInput<Entry extends AppConfigEntry> = z.input<Entry["schema"]>;

export const APP_CONFIG_ENTRY_LIST: readonly AppConfigEntry[] = Object.values(APP_CONFIG_ENTRIES);

export function appConfigEntryHasSettings(entry: AppConfigEntry): boolean {
  if (entry.classification.kind === "whole") {
    return entry.classification.valueClass === "setting";
  }
  return Object.values(entry.classification.fields).includes("setting");
}
