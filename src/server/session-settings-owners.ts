import { SkillsConfigPatchSchema } from "@shared/skills-config.ts";
import { advisorOverrideKey } from "@shared/advisor.ts";
import { modelChoicesFor } from "@shared/model.ts";
import { skillEnabled } from "@shared/skills.ts";
import { readCatalog } from "./skills/catalog.ts";
import { operatorSetting } from "./session-settings-protected.ts";
import { controlMetadata, settingTargetId } from "./session-settings-specialized.ts";
import { z } from "zod";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { DISPLAY_ITEMS, RESIDENT_CARD_NAME_COPY } from "@shared/board-card-settings.ts";
import { capabilitiesFor, harnessAvailable, resolveSessionRuntime } from "@shared/harness-capabilities.ts";
import { ACTIONS, bindingValidationError, resolveKeybindings } from "@shared/keyboard-settings.ts";
import { isCanonicalChord } from "@shared/keyboard-chords.ts";
import { FOREMAN_MODEL_ROLES } from "@shared/foreman-models.ts";
import { LLM_JOB_IDS, LLM_JOB_SPECS } from "@shared/llm-jobs.ts";
import { PAUSE_CARD_CONTROLS, PAUSE_CONSOLE_CONTROLS } from "@shared/pause.ts";
import {
  BackgroundAgentsStyleSchema, BlockedPlacementSchema, CallSignCardStyleSchema, ConversationViewSchema, CostConfigPatchSchema,
  ForemanConfigPatchSchema, ForemanConfigSchema, HarnessesConfigPatchSchema, InspectorConfigPatchSchema, LayoutModeSchema,
  LineDensitySchema, LlmConfigPatchSchema, RESIDENT_CARD_NAME_STYLES, ResidentPlacementSchema,
  ShippingConfigPatchSchema, ShippingConfigSchema, TaskKindCardStyleSchema, TaskKindHeaderStyleSchema,
  TerminalsConfigPatchSchema, UiConfigPatchSchema, WorkflowPolicyPatchSchema, WorktreesConfigPatchSchema,
  type UiConfig,
} from "@shared/protocol.ts";
import { DatabaseBackupsConfigPatchSchema } from "@shared/database-backups.ts";
import { StorageLimitsConfigPatchSchema } from "@shared/storage-limits.ts";
import { CostDashboardConfigPatchSchema } from "@shared/cost-dashboard.ts";
import { EMULATOR_IDS, MULTIPLEXER_IDS } from "@shared/terminal.ts";
import { TOPBAR_ITEMS, topbarItemAvailable, type TopbarItemContext } from "@shared/topbar-items-settings.ts";
import { INBOX_CATEGORIES } from "@shared/inbox/categories.ts";
import { INBOX_WRITTEN_DETAILS } from "@shared/inbox/written-detail.ts";
import { inboxCategoryAvailable } from "@shared/settings-controls.ts";
import { AGENT_TYPES, type AgentType } from "@shared/types.ts";
import { HARNESS_LAUNCHED_TASK_KINDS, TASK_KIND_INFO } from "@shared/task.ts";
import { appConfigRevision } from "./db.ts";
import { ACHIEVEMENTS_FLAG_ID, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, COPILOT_FLAG_ID, COST_DASHBOARD_FLAG_ID, FOCUSED_INBOX_FLAG_ID, WORKFLOW_INBOX_CARDS_FLAG_ID, GEMINI_INTEGRATION_FLAG_ID, RESIDENT_CARD_NAMES_FLAG_ID, SCOUT_READER_LAYOUT_FLAG_ID, SESSION_SCOPED_SKILLS_FLAG_ID, SYSTEM_NOTIFICATIONS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { COPILOT_CONSOLE_DOCKS, COPILOT_CONSOLE_SIZES } from "@shared/copilot-console.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { getCostConfig } from "./cost.ts";
import { getForemanConfig } from "./foreman/config.ts";
import { getHarnessesConfig } from "./harnesses.ts";
import { getInspectorConfig } from "./inspector/config.ts";
import { getLlmConfig } from "./llm/config.ts";
import { getShippingConfig } from "./shipping/config.ts";
import { getSkillsConfig } from "./skills/config.ts";
import { getTerminalsConfig, setTerminalsConfig } from "./terminals-config.ts";
import { getUiConfig, setUiConfig } from "./ui-config.ts";
import { getWorktreesConfig } from "./worktrees/config.ts";
import { automaticCleanupSummary } from "./worktrees/automatic-cleanup-daemon.ts";
import { AUTOMATIC_CLEANUP_MODES } from "@shared/worktree-automatic-cleanup.ts";
import { getWorkflowPolicy } from "./workflows/config.ts";
import { getDatabaseBackupsConfig } from "./database-backups/config.ts";
import { getStorageLimitsConfig } from "./storage-limits.ts";
import { getCostDashboardConfig } from "./cost-dashboard.ts";
import { binUnsupportedReason } from "./terminal/bin.ts";
import { EMULATORS, MULTIPLEXERS } from "./terminal/registry.ts";
import { InvalidSettingValue, ProtectedSettingValue, type SettingDescriptor } from "./settings-dispatcher.ts";
import { bindTypedSettings, choices, field } from "./typed-settings.ts";

const inspectorIsPrivate = () => getInspectorConfig().mode !== "live";
const residentCardNamesEnabled = () => featureEnabled(RESIDENT_CARD_NAMES_FLAG_ID);
const automaticCleanupEnabled = () => featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
const costDashboardOn = () => featureEnabled(COST_DASHBOARD_FLAG_ID);
const voiceEnabled = () => featureEnabled(VOICE_FLAG);
const achievementsFlagOn = () => featureEnabled(ACHIEVEMENTS_FLAG_ID);
const copilotFlagOn = () => featureEnabled(COPILOT_FLAG_ID);
const scoutReaderFlagOn = () => featureEnabled(SCOUT_READER_LAYOUT_FLAG_ID);
const serverTopbarContext = (): TopbarItemContext => ({
  flagOn: featureEnabled,
  achievementsEnabled: getUiConfig(false).achievementsEnabled,
});

type Apply<Schema extends z.ZodType, Read extends () => unknown> = (patch: z.output<Schema>) => ReturnType<Read>;

/** Application effects shared with the dashboard routes, assembled with the owning services. */
export interface SettingsOwners {
  advisorModelIds?: (agent: AgentType) => readonly string[];
  worktreePoolRoots?: () => readonly string[];
  harnesses: Apply<typeof HarnessesConfigPatchSchema, typeof getHarnessesConfig>;
  foreman: Apply<typeof ForemanConfigPatchSchema, typeof getForemanConfig>;
  inspector: Apply<typeof InspectorConfigPatchSchema, typeof getInspectorConfig>;
  llm: Apply<typeof LlmConfigPatchSchema, typeof getLlmConfig>;
  shipping: Apply<typeof ShippingConfigPatchSchema, typeof getShippingConfig>;
  skills: Apply<typeof SkillsConfigPatchSchema, typeof getSkillsConfig>;
  cost: Apply<typeof CostConfigPatchSchema, typeof getCostConfig>;
  costDashboard: Apply<typeof CostDashboardConfigPatchSchema, typeof getCostDashboardConfig>;
  worktrees?: Apply<typeof WorktreesConfigPatchSchema, typeof getWorktreesConfig>;
  storageLimits?: Apply<typeof StorageLimitsConfigPatchSchema, typeof getStorageLimitsConfig>;
  workflows: Apply<typeof WorkflowPolicyPatchSchema, typeof getWorkflowPolicy>;
  backups?: Apply<typeof DatabaseBackupsConfigPatchSchema, typeof getDatabaseBackupsConfig>;
}

function uiField(path: string, control: string, options?: Parameters<typeof field<UiConfig>>[3]) {
  return field<UiConfig>("ui", path, control, options);
}

function membership(
  path: keyof Pick<UiConfig, "hiddenDisplayItems" | "hiddenTopbarItems" | "compactTopbarItems"
    | "pauseCardControls" | "pauseConsoleControls" | "collapsedBoardColumns" | "residentCardNameStyles">,
  id: string, control: string, label: string, available?: () => boolean,
) {
  return uiField(`${path}.${id}`, control, {
    label,
    available,
    read: config => (config[path] as readonly string[]).includes(id),
    patch: (config, value) => {
      if (typeof value !== "boolean") throw new InvalidSettingValue();
      const without = (config[path] as readonly string[]).filter(item => item !== id);
      return { [path]: value ? [...without, id] : without };
    },
  });
}

// Board and Console share the same durable column ids. The expanded column is local to its window.
const boardColumns = ["backlog", "attention", "blocked", "working", "idle", "neutral", "exited"] as const;

const uiFields = [
  uiField("layout", "layout", { choices: choices(LayoutModeSchema.options) }),
  uiField("lineDensity", "line-density", {
    choices: choices(LineDensitySchema.options),
    patch: (config, value) => ({ lineDensity: value, lineHidden: config.lineHidden }),
  }),
  uiField("lineHidden", "line-density", { label: "Hide the Line" }),
  uiField("idleBandHidden", "headless-idle-band", { label: "Hide the idle Mission Control row" }),
  uiField("groupBoardByRepo", "board-grouping"),
  uiField("boardSidebarAllSessions", "board-sidebar"),
  uiField("residentPlacement", "resident-placement", { choices: choices(ResidentPlacementSchema.options) }),
  uiField("blockedPlacement", "blocked-placement", { choices: choices(BlockedPlacementSchema.options) }),
  uiField("conversationView", "conversation-view", { choices: choices(ConversationViewSchema.options) }),
  uiField("richText", "format-messages"),
  uiField("guidedDispatch", "guided-dispatch"),
  uiField("showToursOnStartup", "setup-checks", { label: "Show tours on startup" }),
  uiField("taskKindCard", "board-card", { label: "Task kind on cards", choices: choices(TaskKindCardStyleSchema.options) }),
  uiField("taskKindHeader", "conversation-header", { label: "Task kind in conversation header", choices: choices(TaskKindHeaderStyleSchema.options) }),
  uiField("backgroundAgentsStyle", "board-card", { label: "Background agents style", choices: choices(BackgroundAgentsStyleSchema.options) }),
  // Offered while voice is on, the only time an Always-on card can draw a call sign.
  uiField("callSignCardStyle", "board-card", {
    label: "Call sign on Always-on cards", choices: choices(CallSignCardStyleSchema.options), available: voiceEnabled,
  }),
  ...DISPLAY_ITEMS.map(item => membership("hiddenDisplayItems", item.id,
    item.group === "card" ? "board-card" : item.group === "conversation" ? "conversation-header" : "working-indicator",
    `Hide ${item.label}`,
    "flag" in item && item.flag ? () => featureEnabled(item.flag) : undefined)),
  ...RESIDENT_CARD_NAME_STYLES.map(id => membership("residentCardNameStyles", id, "board-card",
    `Resident name: ${RESIDENT_CARD_NAME_COPY[id].label}`, residentCardNamesEnabled)),
  ...TOPBAR_ITEMS.map(item => {
    // A gated item (the ✦ glyph) is offered exactly when the panel lists it.
    const available = item.available ? () => topbarItemAvailable(item, serverTopbarContext()) : undefined;
    return item.kind === "optional"
      ? membership("hiddenTopbarItems", item.id, "topbar", `Hide ${item.label} in the top bar`, available)
      : membership("compactTopbarItems", item.id, "topbar", `Compact ${item.label} in the top bar`, available);
  }),
  ...PAUSE_CARD_CONTROLS.map(id => membership("pauseCardControls", id, "pause-controls", `Show card pause ${id}`)),
  ...PAUSE_CONSOLE_CONTROLS.map(id => membership("pauseConsoleControls", id, "pause-controls", `Show console pause ${id}`)),
  ...ACTIONS.map(({ id, defaultBinding }) => uiField(`keybindings.${id}`, `keyboard-${id}`, {
    read: config => resolveKeybindings(config.keybindings)[id],
    patch: (config, value) => {
      const next = { ...config.keybindings };
      if (value === null) {
        delete next[id];
      } else {
        if (typeof value !== "string" || value.length > 64 || !isCanonicalChord(value)
          || bindingValidationError(resolveKeybindings(next), id, value)) {
          throw new InvalidSettingValue();
        }
        if (value === defaultBinding) delete next[id];
        else next[id] = value;
      }
      return { keybindings: next };
    },
  })),
  uiField("keybindingHints", "keyboard-chrome", { label: "Show shortcut hints" }),
  // Settings > Achievements, offered while the `achievements` preview is on (decision R2 lets
  // `mission_settings` list them). Off keeps tracking; the chime is the unlock sound.
  uiField("achievementsEnabled", "achievements-show", { label: "Show achievements", available: achievementsFlagOn }),
  uiField("achievementsChime", "achievements-chime", { label: "Achievements chime", available: achievementsFlagOn }),
  uiField("residentDrawerPinned", "dashboard-chrome", { label: "Pin the residents drawer" }),
  // The Copilot console's side and size, offered while the `copilot` preview is on. A write
  // replaces the one field and keeps the rest of the console's layout; a size drops a dragged height.
  uiField("copilot.dock", "dashboard-chrome", {
    label: "Copilot console dock side",
    choices: choices(COPILOT_CONSOLE_DOCKS),
    available: copilotFlagOn,
    patch: (config, value) => ({ copilot: { ...config.copilot, dock: value as (typeof COPILOT_CONSOLE_DOCKS)[number] } }),
  }),
  uiField("copilot.size", "dashboard-chrome", {
    label: "Copilot console size",
    choices: choices(COPILOT_CONSOLE_SIZES),
    available: copilotFlagOn,
    patch: (config, value) => ({ copilot: { ...config.copilot, size: value as (typeof COPILOT_CONSOLE_SIZES)[number], heightPercent: null } }),
  }),
  uiField("conversationRailCollapsed", "dashboard-chrome", { label: "Collapse the conversation rail" }),
  uiField("blockedFrameCollapsed", "dashboard-chrome", { label: "Collapse the blocked frame" }),
  uiField("sessionRailFolded", "dashboard-chrome", { label: "Fold the session rail" }),
  uiField("sessionRailWidth", "dashboard-chrome", { label: "Session rail width" }),
  // The Scouts reader's layout, offered while the `scout-reader-layout` preview is on.
  uiField("scoutHeaderCollapsed", "dashboard-chrome", { label: "Scouts full reader view", available: scoutReaderFlagOn }),
  uiField("scoutPromptHeight", "dashboard-chrome", { label: "Scout prompt height", available: scoutReaderFlagOn }),
  ...boardColumns.map(id => membership("collapsedBoardColumns", id, "dashboard-chrome", `Collapse the ${id} column`)),
  ...(["notifications", "sound", "reportsInInbox"] as const).map(id =>
    uiField(`alerts.${id}`, "alert-preferences", {
      label: `Alerts: ${id}`,
      patch: (config, value) => ({ alerts: { ...config.alerts, [id]: value } }),
    })),
  // The Inbox categories, one published key each. Availability derives from the shared
  // `inboxCategoryAvailable` rule (`src/shared/settings-controls.ts`). Sends a partial category
  // patch so `inbox.writtenDetail` and sibling categories stay intact.
  ...INBOX_CATEGORIES.filter(id => id !== "workflowRuns").map(id =>
    uiField(`inbox.categories.${id}`, `inbox-${id}`, {
      available: () => inboxCategoryAvailable(id, featureEnabled),
      patch: (_config, value) => ({ inbox: { categories: { [id]: value } } }),
    })),
  // Inbox written detail (`concise` or `detailed`), offered while `focused-inbox` is on.
  // Sessions can find and read it; writes are reserved for the operator because it changes
  // future sessions' Report writing instructions.
  uiField("inbox.writtenDetail", "inbox-written-detail", {
    label: "Inbox written detail",
    choices: choices(INBOX_WRITTEN_DETAILS),
    available: () => featureEnabled(FOCUSED_INBOX_FLAG_ID),
    patch: () => {
      throw new ProtectedSettingValue(controlMetadata("inbox-written-detail").destination);
    },
  }),
  // Automatic Inbox summaries (`true` by default under `focused-inbox`).
  // Sessions can find and read it; writes are reserved for the operator because enabling it
  // transmits written Reply text to the verified original provider and can incur model usage.
  uiField("inbox.automaticSummaries", "inbox-automatic-summaries", {
    label: "Automatic Inbox summaries",
    available: () => featureEnabled(FOCUSED_INBOX_FLAG_ID),
    patch: () => {
      throw new ProtectedSettingValue(controlMetadata("inbox-automatic-summaries").destination);
    },
  }),
  ...(["blockingQuestions", "filedQuestions", "reports", "stuck"] as const).map(id =>
    uiField(`alerts.notify.${id}`, "alert-preferences", {
      label: `Notifications: ${id}`,
      patch: (config, value) => ({ alerts: { ...config.alerts, notify: { ...config.alerts.notify, [id]: value } } }),
    })),
  uiField("alerts.notify.systemAlerts", "alert-preferences", {
    label: "Notifications: system alerts",
    available: () => featureEnabled(SYSTEM_NOTIFICATIONS_FLAG_ID),
    patch: (config, value) => ({ alerts: { ...config.alerts, notify: { ...config.alerts.notify, systemAlerts: value as boolean } } }),
  }),
];

export function typedSettings(
  owners: SettingsOwners, changed?: (key: string) => void,
): () => readonly SettingDescriptor[] {
  const harnesses = bindTypedSettings({
    schema: HarnessesConfigPatchSchema, read: getHarnessesConfig, apply: owners.harnesses,
  }, [
    ...AGENT_TYPES.flatMap(agent => {
      const label = AGENT_IDENTITY[agent].label;
      const control = `harness-${agent}`;
      const caps = capabilitiesFor(agent);
      const agentAvailable = () => harnessAvailable(agent, featureEnabled(GEMINI_INTEGRATION_FLAG_ID));
      return [
        field("harnesses", `defaultModel.${agent}`, control, { label: `${label} default model`, available: agentAvailable }),
        field("harnesses", `defaultEffort.${agent}`, control, {
          label: `${label} default effort`, choices: choices([null, ...(caps.effort?.levels ?? [])]), available: agentAvailable,
        }),
        field<ReturnType<typeof getHarnessesConfig>>("harnesses", `sessionRuntime.${agent}`, control, {
          label: `${label} session runtime`, choices: choices(caps.runtimes),
          read: config => resolveSessionRuntime(agent, config.sessionRuntime[agent]).runtime,
          available: agentAvailable,
        }),
        field("harnesses", `terminalBackend.${agent}`, control, {
          label: `${label} terminal backend`,
          available: () => agentAvailable() && resolveSessionRuntime(agent, getHarnessesConfig().sessionRuntime[agent]).runtime === "terminal",
        }),
        ...(caps.advisor ? [field("harnesses", `advisor.${agent}.default`, control, {
          label: `${label} default advisor`, choices: choices([null, ...caps.advisor.values]), available: agentAvailable,
        })] : []),
      ];
    }),
    ...HARNESS_LAUNCHED_TASK_KINDS.flatMap(kind => ["agent", "model", "effort"].map(leaf =>
      field("harnesses", `kindDefaults.${kind}.${leaf}`, "task-kind-defaults", {
        label: `${TASK_KIND_INFO[kind].label} default ${leaf}`,
      }))),
  ]);
  const llm = bindTypedSettings({ schema: LlmConfigPatchSchema, read: getLlmConfig, apply: owners.llm, changed }, [
    ...["runner", "claudeTransport", "codexTransport"].map(id => field("llm", id, "llm-jobs", { label: `Background jobs: ${id}` })),
    field("llm", "geminiTransport", "llm-jobs", {
      label: "Background jobs: geminiTransport",
      available: () => featureEnabled(GEMINI_INTEGRATION_FLAG_ID),
    }),
    ...LLM_JOB_IDS.flatMap(job => {
      const spec = LLM_JOB_SPECS[job];
      return ["models", "runners", "efforts"].filter(id =>
        !(id === "efforts" && spec.fixedThinking)
        && !(id === "runners" && spec.originalProviderOnly),
      ).map(id => field("llm", `${id}.${job}`, "llm-jobs", {
        label: `${job} ${id}`,
        available: () => !spec.previewFlag || featureEnabled(spec.previewFlag),
      }));
    }),
  ]);
  const foreman = bindTypedSettings({
    schema: ForemanConfigPatchSchema, read: getForemanConfig, apply: owners.foreman, changed,
    revision: () => appConfigRevision(APP_CONFIG_ENTRIES.foreman),
  }, [
    field("foreman", "shipRecoveryMinutes", "foreman-ship-recovery-minutes"),
    field("foreman", "wrapupTriggers", "foreman-tuning", { label: "Foreman wrap-up triggers", replacement: "composite" }),
    field("foreman", "triage", "foreman-tier", { choices: choices(ForemanConfigSchema.shape.triage.unwrap().options) }),
    ...["maxFixAttempts", "maxFixRounds", "maxSessions"].map(id =>
      field("foreman", id, "foreman-tuning", { label: `Foreman ${id}` })),
    field("foreman", "runner", "foreman-models", { label: "Foreman default runner" }),
    ...FOREMAN_MODEL_ROLES.flatMap(role => [
      field("foreman", `${role}Model`, "foreman-models", { label: `Foreman ${role} model` }),
      field("foreman", `${role}Runner`, "foreman-models", { label: `Foreman ${role} runner` }),
      field("foreman", `efforts.${role}`, "foreman-models", { label: `Foreman ${role} effort` }),
    ]),
    ...AGENT_TYPES.map(agent => field("foreman", `backlogDefaultModel.${agent}`, "foreman-models", {
      label: `Foreman backlog dispatch model for ${AGENT_IDENTITY[agent].label}`,
      available: () => harnessAvailable(agent, featureEnabled(GEMINI_INTEGRATION_FLAG_ID)),
    })),
  ]);
  const skills = bindTypedSettings({
    schema: SkillsConfigPatchSchema, read: getSkillsConfig, apply: owners.skills, changed,
    revision: () => appConfigRevision(APP_CONFIG_ENTRIES.skills),
  }, [
    field("skills", "enabled", "skills-enabled"),
    field("skills", "planStorage", "skills-plan-storage", { choices: choices(["repository", "local"]) }),
    field("skills", "commitPlanHtml", "skills-plan-html"),
    field("skills", "alwaysDraftPr", "skills-always-draft-pr"),
    field("skills", "grillFirstKinds", "grill-first-defaults", { replacement: "composite" }),
  ]);
  const worktrees = owners.worktrees && { schema: WorktreesConfigPatchSchema, read: getWorktreesConfig, apply: owners.worktrees };

  const descriptors = [
    {
      key: "inbox.categories.workflowRuns", control: "inbox-workflowRuns", label: "Inbox: Workflow runs",
      keywords: ["workflow", "attention", "inbox", "category"],
      access: "read-only" as const,
      available: () => inboxCategoryAvailable("workflowRuns", featureEnabled),
      read: () => getUiConfig(false).inbox.categories.workflowRuns,
    },
    {
      key: "inbox.workflowRuns.alerts", control: "inbox-workflow-alerts", label: "Workflow desktop alerts",
      keywords: ["workflow", "attention", "inbox", "desktop", "notifications"],
      access: "read-only" as const,
      available: () => featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID),
      read: () => getUiConfig(false).inbox.workflowRuns.alerts,
    },
    {
      key: "inbox.workflowRuns.stallMinutes", control: "inbox-workflow-stall", label: "Workflow stall threshold in minutes",
      keywords: ["workflow", "attention", "inbox", "stalled", "minutes"],
      access: "read-only" as const,
      available: () => featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID),
      read: () => getUiConfig(false).inbox.workflowRuns.stallMinutes,
    },
    ...bindTypedSettings({ schema: UiConfigPatchSchema, read: () => getUiConfig(false), apply: setUiConfig, changed }, uiFields),
    ...harnesses, ...llm, ...foreman, ...skills,
    ...([
      ["wrapup", "Wrap-up action"],
      ["trackReviewFeedback", "Track review feedback"],
      ["trackCiFailures", "Track CI failures"],
      ["keepShipTasksMoving", "Keep Ship tasks moving"],
      ["autoBacklog", "Backlog autopilot"],
      ["backlogRespectOpenPrs", "Keep open pull requests out of autopilot"],
      ["skipScoutWrapup", "Exclude Scouts from automatic wrap-up", "foreman-skip-scout-wrapup"],
      ["skipReviewArtifactWrapup", "Exclude review artifacts from automatic wrap-up", "foreman-skip-review-artifact-wrapup"],
      ["autoSubmitUnstartedWorkflows", "Auto-submit idle bound workflows", "foreman-auto-submit-unstarted-workflows"],
    ] as const).map(([id, label, control]) => ({
      key: `foreman.${id}`, control, label, keywords: ["automation", "Foreman"],
      access: "protected" as const, destination: "Settings > Foreman",
    })),
    ...bindTypedSettings({ schema: InspectorConfigPatchSchema, read: getInspectorConfig, apply: owners.inspector, changed }, [
      ...["runner", "model", "effort"].map(id => field("inspector", id, "review-model", { label: `Inspector ${id}` })),
      field("inspector", "maxCommentsPerRound", "inspector-tuning", { label: "Inspector maximum comments per round" }),
    ]),
    ...bindTypedSettings({ schema: ShippingConfigPatchSchema, read: getShippingConfig, apply: owners.shipping, changed }, [
      field("shipping", "closeSessionAfterMerge", "shipping-lifecycle"),
      field("shipping", "soakMinutes", "soak"),
      field("shipping", "method", "merge-method", { choices: choices(ShippingConfigSchema.shape.method.unwrap().options) }),
      field("shipping", "stacking", "stacked-pull-requests"),
      field("shipping", "maxStackDepth", "stacked-pull-requests", { label: "Maximum stack depth" }),
    ]),
    ...bindTypedSettings({ schema: TerminalsConfigPatchSchema, read: getTerminalsConfig, apply: setTerminalsConfig, changed }, [
      field("terminals", "externalSessions", "external-sessions"),
      ...MULTIPLEXER_IDS.filter(id => MULTIPLEXERS[id].sessions?.attachArgv).map(id => field("terminals", `multiplexerTerminal.${id}`, "multiplexer-terminal", {
        label: `Terminal app for ${MULTIPLEXERS[id].label}`,
        choices: choices([null, ...EMULATOR_IDS.filter(app => !binUnsupportedReason(EMULATORS[app].bin))]),
      })),
    ]),
    ...bindTypedSettings({ schema: CostConfigPatchSchema, read: getCostConfig, apply: owners.cost, changed }, [
      field("cost", "exportIntervalMs", "cost-interval"),
      field("cost", "view", "cost-view"),
    ]),
    ...bindTypedSettings({
      schema: CostDashboardConfigPatchSchema, read: getCostDashboardConfig, apply: owners.costDashboard, changed,
      revision: () => appConfigRevision(APP_CONFIG_ENTRIES.costDashboard),
    }, [
      field("costDashboard", "sizeBands", "cost-size-bands", { replacement: "composite", available: costDashboardOn }),
      field("costDashboard", "ignoredPaths", "cost-ignored-paths", { replacement: "composite", available: costDashboardOn }),
    ]),
    {
      key: "reports.guidance", control: "reports-guidance", label: "Report guidance",
      keywords: ["reports", "post_report"], access: "protected" as const,
      destination: "Settings > Reports",
    },
    ...bindTypedSettings({
      schema: WorkflowPolicyPatchSchema, read: getWorkflowPolicy, changed,
      apply: patch => {
        // Session callers may extend the saved floor, including while legacy cleanup is inactive.
        const floor = patch.retention?.maxCompletedRuns;
        if (floor !== undefined && floor < getWorkflowPolicy().retention.maxCompletedRuns) {
          throw new InvalidSettingValue("Only the operator can reduce the saved newest-runs limit.");
        }
        return owners.workflows(patch);
      },
    }, [
      field("workflows", "skipPassedJudges", "workflow-judge-passes"),
      field("workflows", "checkConcurrency", "workflow-check-concurrency"),
      ...(["rawEvidenceDays", "completedRunDays", "maxCompletedRuns"] as const).map(id =>
        field("workflows", `retention.${id}`, "workflow-retention", { label: `Workflow retention ${id}` })),

    ]),
    ...worktrees ? bindTypedSettings(worktrees, ["enabled", "taskRetentionDays", "recoveryDiffRetentionDays", "maxSlots"].map(id =>
      field("worktrees", id, "worktree-policy", { label: `Worktrees ${id}` }))) : [],
    ...worktrees ? bindTypedSettings(worktrees, [
      field("worktrees", "automaticCleanup.mode", "worktree-automatic-cleanup", {
        label: "Automatic worktree cleanup mode", choices: choices([...AUTOMATIC_CLEANUP_MODES]),
        available: automaticCleanupEnabled,
      }),
      field("worktrees", "automaticCleanup.holdDays", "worktree-automatic-cleanup", {
        label: "Automatic worktree cleanup holding days", available: automaticCleanupEnabled,
      }),
      field("worktrees", "automaticCleanup.pauseRetention", "task-worktree-retention-pause", {
        available: automaticCleanupEnabled,
      }),
    ]) : [],
    {
      key: "worktrees.automaticCleanup.summary", control: "worktree-automatic-cleanup",
      label: "Automatic worktree cleanup summary", access: "read-only" as const,
      keywords: ["sweep", "daily summary", "reclaimed", "skipped", "holding"],
      available: automaticCleanupEnabled,
      read: () => automaticCleanupSummary(),
    },
    ...owners.storageLimits ? bindTypedSettings({
      schema: StorageLimitsConfigPatchSchema, read: getStorageLimitsConfig, apply: owners.storageLimits,
    }, ["limitBytes", "warnAtPercent", "freeFloorBytes", "fleetBanner", "desktopNotification", "poolIdleBudgetBytes", "poolKeepWarm"].map(id =>
      field("storage", id, id.startsWith("pool") ? "storage-pool-caches" : "storage-limits", { label: `Storage ${id}` }))) : [],
    ...owners.backups ? bindTypedSettings({
      schema: DatabaseBackupsConfigPatchSchema, read: getDatabaseBackupsConfig, apply: owners.backups,
    }, ["scheduledCount", "preMigrationCount", "intervalHours", "scheduledMaxAgeDays", "preMigrationMaxAgeDays", "maxTotalBytes"].map(id =>
      field("backups", id, "database-backups", { label: `Database backup ${id}` }))) : [],
  ];

  return () => [
    ...descriptors,
    ...inspectorIsPrivate() ? bindTypedSettings({
      schema: InspectorConfigPatchSchema, read: getInspectorConfig, apply: owners.inspector, changed,
    }, [field("inspector", "enabled", "inspector-enabled")]) : [
      operatorSetting("inspector.enabled", "inspector-enabled", "Enabling live Inspector can post publicly on GitHub."),
    ],
    // Offered while the session-scoped-skills preview draws the switch. Protected: turning it on
    // writes into the operator's home folders and reaches every session on the machine, which is
    // the reach the preview exists to take away.
    {
      ...operatorSetting("skills.globalInstall", "skills-global-install",
        "Installs skills into every harness's global folder, reaching sessions Mission Control didn't start."),
      available: () => featureEnabled(SESSION_SCOPED_SKILLS_FLAG_ID),
    },
    operatorSetting("skills.pullRequestSkillMarkdown", "skills-pull-request-writing",
      "Keeps an author session from changing the writing requirements for its own review."),
    ...bindTypedSettings({ schema: SkillsConfigPatchSchema, read: getSkillsConfig, apply: owners.skills, changed },
      readCatalog().skills.map(skill => field("skills", `skills.${skill.id}`, "skills-catalog", {
        label: `Enable ${skill.name} skill`,
        read: config => skillEnabled(config, skill.id),
      }))),
    ...bindTypedSettings({ schema: HarnessesConfigPatchSchema, read: getHarnessesConfig, apply: owners.harnesses },
      advisorOverrides(owners.advisorModelIds)),
    ...worktrees ? bindTypedSettings(worktrees, worktreeRepositoryKeys(owners.worktreePoolRoots).flatMap(repo =>
      (["enabled", "maxSlots"] as const).map(id => field("worktrees", `repositories.${id}`, "worktree-policy", {
        key: `worktrees.repositories.${settingTargetId(repo)}.${id}`,
        label: `Worktree ${id} for ${repo.split(/[/\\]/).filter(Boolean).slice(-2).join("/")}`,
        read: config => config.repositories[repo]?.[id] ?? config[id],
        storedValue: config => config.repositories[repo]?.[id],
        patch: (_config, value) => ({ repositories: { [repo]: { [id]: value } } }),
      })))) : [],
  ];
}

function worktreeRepositoryKeys(poolRoots?: () => readonly string[]): string[] {
  return [...new Set([...Object.keys(getWorktreesConfig().repositories), ...(poolRoots?.() ?? [])])];
}

function advisorOverrides(modelIds?: (agent: AgentType) => readonly string[]) {
  const { advisor, defaultModel } = getHarnessesConfig();
  return AGENT_TYPES.flatMap(agent => {
    const capability = capabilitiesFor(agent).advisor;
    if (!capability) return [];
    const models = new Set([
      ...Object.keys(advisor[agent].overrides),
      ...modelChoicesFor(agent, defaultModel[agent]).map(model => advisorOverrideKey(model.id)),
      ...(modelIds?.(agent) ?? []).map(advisorOverrideKey),
    ]);
    return [...models].map(model => field<ReturnType<typeof getHarnessesConfig>>("harnesses", `advisor.${agent}.overrides`, `harness-${agent}`, {
      key: `harnesses.advisor.${agent}.overrides.${settingTargetId(model)}`,
      label: `${AGENT_IDENTITY[agent].label} advisor for ${model.slice(0, 80)}`,
      choices: choices([null, ...capability.values]),
      read: config => config.advisor[agent].overrides[model] ?? null,
      patch: (_config, value) => ({ advisor: { [agent]: { overrides: { [model]: value } } } }),
    }));
  });
}
