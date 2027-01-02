import assert from "node:assert/strict";
import test from "node:test";
import {
  APP_CONFIG_ENTRIES,
  APP_CONFIG_ENTRY_LIST,
  type AppConfigValueClass,
} from "../src/shared/app-config-entries.ts";
import {
  backupDomains,
  SETTINGS_BACKUP_DOMAINS,
  SETTINGS_BACKUP_DOMAIN_IDS,
} from "../src/shared/settings-backup-domains.ts";
import { SkillsConfigSchema } from "../src/shared/skills-config.ts";
import { getAppConfig } from "../src/server/db.ts";
import { SETTINGS_BACKUP_CATALOGS } from "../src/server/settings-backups/catalogs.ts";
import {
  SETTINGS_CONFIG_BACKUP_ENTRIES,
  parseSettingPayload,
  settingPayloadForEntry,
} from "../src/server/settings-backups/config-registry.ts";
import {
  ALL_SETTINGS_CONTROLS,
  settingsControls,
  type SettingsControl,
} from "../src/web/lib/settings-search.ts";
import { ACTIONS } from "../src/web/lib/keybindings.ts";
import { AGENT_TYPES } from "../src/shared/types.ts";
import { capabilitiesFor } from "../src/shared/harness-capabilities.ts";

// Every preview on: a control behind a flag is a Settings control all the same.
const SETTINGS_CONTROLS = settingsControls({ enableAll: true, overrides: {} });

test("every Settings control declares backup coverage or an explicit reason", () => {
  for (const control of ALL_SETTINGS_CONTROLS) {
    if (control.backup.kind === "domain") {
      assert.ok(control.backup.domains.length > 0, `${control.id} has no backup domain`);
      for (const domain of control.backup.domains) {
        assert.ok(SETTINGS_BACKUP_DOMAIN_IDS.includes(domain), `${control.id} names ${domain}`);
      }
    } else {
      assert.match(control.backup.reason, /^(read-only|operational-action|derived-status|machine-local)$/);
    }
  }
});

test("Settings, runtime config, and Library domains have exactly one registered owner", () => {
  // The whole registry: a domain owned by a withheld category (Conductor's `pipelines`, while
  // the ai-conductor integration is hidden) is still backed up and still has its owner.
  const settingsReferences = ALL_SETTINGS_CONTROLS.flatMap((control) =>
    control.backup.kind === "domain" ? control.backup.domains : []);
  const settingsDomains = SETTINGS_BACKUP_DOMAINS
    .filter((domain) => domain.surface === "settings")
    .map((domain) => domain.id);
  for (const domain of settingsDomains) {
    assert.ok(settingsReferences.includes(domain), `${domain} has no Settings control coverage`);
  }

  const configDomains = SETTINGS_CONFIG_BACKUP_ENTRIES.map((entry) => entry.backupDomain);
  assert.equal(new Set(configDomains).size, configDomains.length, "config domains must be unique");
  assert.deepEqual(
    [...configDomains].sort(),
    SETTINGS_BACKUP_DOMAINS
      .filter((domain) => domain.surface === "settings" || domain.surface === "runtime" || domain.id === "resident-skill-sources" || domain.id === "resident-mcp-servers")
      .map((domain) => domain.id)
      .sort(),
  );

  const libraryDomains = SETTINGS_BACKUP_CATALOGS.map((entry) => entry.domain);
  assert.deepEqual(
    [...libraryDomains].sort(),
    SETTINGS_BACKUP_DOMAINS.filter((domain) => domain.surface === "library" || domain.id === "resident-profiles")
      .map((domain) => domain.id)
      .sort(),
  );
  assert.deepEqual(
    [...new Set([...configDomains, ...libraryDomains])].sort(),
    [...SETTINGS_BACKUP_DOMAIN_IDS].sort(),
  );
});

test("the config capture registry is derived from the complete classified key registry", () => {
  const expected = APP_CONFIG_ENTRY_LIST.filter((entry) => {
    if (entry.classification.kind === "whole") {
      return entry.classification.valueClass === "setting";
    }
    return Object.values(entry.classification.fields).includes("setting");
  });
  assert.deepEqual(SETTINGS_CONFIG_BACKUP_ENTRIES, expected);

  for (const entry of APP_CONFIG_ENTRY_LIST) {
    if (entry.classification.kind === "whole") {
      assert.match(entry.classification.valueClass, /^(setting|derived|operational)$/);
    } else {
      for (const valueClass of Object.values(entry.classification.fields)) {
        assert.match(valueClass, /^(setting|derived|operational)$/);
      }
    }
  }
});

test("the initial app_config key and value-class partition is pinned", () => {
  assert.deepEqual(
    APP_CONFIG_ENTRY_LIST.map((entry) => entry.key).sort(),
    [
      "agentEnvironment",
      "away",
      "backlog.plan",
      "backups",
      // What the database backup captures last did on this machine. `operational`, never
      // restored: another installation's outcomes describe captures that never ran here.
      "backups.status",
      "cost",
      "costDashboard",
      "costOtelLastSeen",
      "costTelemetryEnabledAt",
      // The slugs `GET /dispatch/catalog/:name` has handed out (`mctl get`), by item identity.
      // `operational` with NO backup domain: it names this install's ids and paths, so a restore
      // never rebinds them.
      "dispatch.catalog.slugs",
      // Headless mode's launcher prompt. `operational` with NO backup domain, so a restore never
      // changes it and the settings backup contract stays as it was.
      "dispatch.launcher.prompt",
      "featureFlags",
      "foreman",
      "foreman.instructions",
      "foreman.lease",
      "harnesses",
      "inspector",
      "installation.predatesNamePrompt",
      "instructions.standing",
      // Whether this Mac should be kept awake. `operational` with NO backup domain: a snapshot
      // restored from another installation must not hold a laptop awake.
      "keepAwake",
      "llm",
      // Paused sessions by pid, Pause all and the priority session. `operational`, never
      // restored: it names this machine's live processes.
      "pause.state",
      "pipelines",
      // The plugin board and conversation window in use. `operational`, never restored: it names
      // plugins approved on this machine.
      "plugins",
      "repoClone",
      "repoIndex",
      // Settings > Reports' guidance for when an agent posts a report (`inbox` flag).
      "reports",
      "residents.mcpServers",
      "residents.skillSources",
      "sessionSettings.access",
      "setup.banner",
      // Task shaping's registered shapers and settings, edited in Settings > Task shaping.
      "shaping",
      // Shaper sign-in's client registrations. `operational` with NO backup domain: they name
      // this daemon's loopback redirect URI, and they hold no token.
      "shaping.signIn",
      "shipping",
      "skills",
      // Whether the one-time "global skill links removed" notice was raised. `operational`, never
      // restored: it records what happened to this machine's home folders.
      "skills.globalCleanupNotice",
      // How far past judge runs are matched. A position in this machine's ledger.
      "spend.pastJudgeCursor",
      // When each storage warning's occurrence began. `operational`, never restored: it dates
      // warnings about this machine's disk.
      "storage.alerts",
      // Settings > Storage's size limit, free-space floor and idle-cache budget.
      "storage.limits",
      "storage.poolSlotRetries",
      "taskSources",
      // Telemetry consent and the installation pseudonym. Both are `operational` with NO backup
      // domain: restoring either from another installation, or from before a withdrawal, could
      // turn collection on or merge two installations' identities. See docs/observability.md.
      "telemetry",
      "telemetry.identity",
      // What recognizing an organization replaced, kept for withdrawal. A fact about this
      // Mac's device management enrollment, so it is never restored onto another installation.
      "telemetry.organization",
      "telemetry.runtime",
      "terminals",
      // The one-time Trusted folders offer has been answered, or never applies (a fresh install).
      // `operational` with NO backup domain: a restore must neither hide nor bring back the offer.
      "trustedFolders.offer",
      "ui",
      // Voice settings, edited in Settings > Voice. `muted` is operational and never restored.
      "voice",
      // Durable content-free voice Reply rollback epoch, held-completion, and toggle fences.
      // `operational` with NO backup domain: it tracks this daemon's local database rows.
      "voice.replyFence",
      "workflows",
      // Whether the operator has set Live delivery, so `mctl setup` turns it on only the first time.
      // `operational` with NO backup domain: a restore must not make an opt-out look unset.
      "workflows.liveDeliverySet",
      "worktrees",
      // Automatic worktree cleanup's run history, last-day totals, restored paths and notice
      // digest. `operational`, never restored: it records what happened to this machine's disk.
      "worktrees.sweep",
    ],
  );

  for (const entry of [
    APP_CONFIG_ENTRIES.harnesses,
    APP_CONFIG_ENTRIES.worktrees,
    APP_CONFIG_ENTRIES.cost,
    APP_CONFIG_ENTRIES.foreman,
    APP_CONFIG_ENTRIES.workflows,
    APP_CONFIG_ENTRIES.taskSources,
    APP_CONFIG_ENTRIES.llm,
    APP_CONFIG_ENTRIES.standingInstructions,
    APP_CONFIG_ENTRIES.inspector,
    APP_CONFIG_ENTRIES.shipping,
    APP_CONFIG_ENTRIES.pipelines,
    APP_CONFIG_ENTRIES.repoIndex,
    APP_CONFIG_ENTRIES.residentSkillSources,
    APP_CONFIG_ENTRIES.residentMcpServers,
    APP_CONFIG_ENTRIES.terminals,
    APP_CONFIG_ENTRIES.backups,
    APP_CONFIG_ENTRIES.storageLimits,
    APP_CONFIG_ENTRIES.costDashboard,
    APP_CONFIG_ENTRIES.reports,
  ]) {
    assert.equal(entry.classification.kind, "fields");
    if (entry.classification.kind === "fields") {
      assert.ok(Object.values(entry.classification.fields).every((value) => value === "setting"));
    }
  }
  // Keep name prompt, card and achievement history local across restores.
  assert.equal(APP_CONFIG_ENTRIES.ui.classification.kind, "fields");
  if (APP_CONFIG_ENTRIES.ui.classification.kind === "fields") {
    const { achievementsEnabled, achievementsChime, namePromptSeen, whatsNewSeen, shapingSignInReminders, ...uiSettings } = APP_CONFIG_ENTRIES.ui.classification.fields;
    assert.equal(namePromptSeen, "operational");
    assert.equal(whatsNewSeen, "operational");
    // Another machine's Remind me tomorrow must not silence this one's lapse banner.
    assert.equal(shapingSignInReminders, "operational");
    assert.deepEqual({ achievementsEnabled, achievementsChime }, { achievementsEnabled: "operational", achievementsChime: "operational" });
    assert.ok(Object.values(uiSettings).every((value) => value === "setting"));
  }
  assert.deepEqual(APP_CONFIG_ENTRIES.skills.classification.fields, {
    alwaysDraftPr: "setting",
    pullRequestSkillMarkdown: "setting",
    enabled: "setting",
    defaultSkillEnabled: "setting",
    globalInstall: "setting",
    commitPlanHtml: "setting",
    planStorage: "setting",
    grillFirstKinds: "setting",
    skills: "setting",
    generation: "derived",
    generationAt: "derived",
  });
  assert.deepEqual(APP_CONFIG_ENTRIES.away.classification.fields, {
    away: "operational",
    awaySince: "operational",
    detectStalls: "setting",
    stallWorkingMinutes: "setting",
    stallUnfinishedMinutes: "setting",
    stallEscalationMinutes: "setting",
  });
  assert.equal(APP_CONFIG_ENTRIES.foremanInstructions.classification.valueClass, "setting");
  assert.equal(APP_CONFIG_ENTRIES.foremanLease.classification.valueClass, "operational");
  assert.equal(APP_CONFIG_ENTRIES.backupsStatus.classification.valueClass, "operational");
  assert.equal(APP_CONFIG_ENTRIES.backupsStatus.backupDomain, null);
  assert.equal(APP_CONFIG_ENTRIES.storagePoolSlotRetries.classification.valueClass, "operational");
  assert.equal(APP_CONFIG_ENTRIES.storagePoolSlotRetries.backupDomain, null);
  assert.equal(APP_CONFIG_ENTRIES.sessionSettingsAccess.classification.valueClass, "operational");
  assert.equal(APP_CONFIG_ENTRIES.sessionSettingsAccess.backupDomain, null);
  assert.equal(APP_CONFIG_ENTRIES.backlogPlan.classification.valueClass, "derived");
  assert.equal(APP_CONFIG_ENTRIES.costTelemetryEnabledAt.classification.valueClass, "derived");
  assert.equal(APP_CONFIG_ENTRIES.costOtelLastSeen.classification.valueClass, "operational");
  assert.equal(APP_CONFIG_ENTRIES.setupBanner.classification.valueClass, "operational");
  assert.equal(APP_CONFIG_ENTRIES.setupBanner.backupDomain, null);
  assert.equal(APP_CONFIG_ENTRIES.predatesNamePrompt.classification.valueClass, "operational");
  assert.equal(APP_CONFIG_ENTRIES.predatesNamePrompt.backupDomain, null);
  assert.equal(APP_CONFIG_ENTRIES.liveDeliverySet.classification.valueClass, "operational");
  assert.equal(APP_CONFIG_ENTRIES.liveDeliverySet.backupDomain, null);
  assert.equal(APP_CONFIG_ENTRIES.keepAwake.classification.valueClass, "operational");
  assert.equal(APP_CONFIG_ENTRIES.keepAwake.backupDomain, null);
  assert.equal(APP_CONFIG_ENTRIES.shapingSignIn.classification.valueClass, "operational");
  assert.equal(APP_CONFIG_ENTRIES.shapingSignIn.backupDomain, null);
  assert.equal(
    SETTINGS_CONFIG_BACKUP_ENTRIES.some((entry) => entry.key === "shaping.signIn"),
    false,
    "a settings backup must never capture or restore shaper sign-in's client registrations",
  );
  assert.equal(
    SETTINGS_CONFIG_BACKUP_ENTRIES.some((entry) => entry.key === "keepAwake"),
    false,
    "a settings backup must never capture or restore the Keep awake choice",
  );
  assert.throws(() => parseSettingPayload(APP_CONFIG_ENTRIES.voice, { conversationRouting: true }), /unexpected setting fields/);
  assert.deepEqual(APP_CONFIG_ENTRIES.voice.classification.fields, {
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
    whenUnsure: "setting",
    speech: "setting",
    spokenReplies: "setting",
    planFormsByVoice: "setting",
    focusBringsForward: "setting",
    focusSpoken: "setting",
    heardLog: "setting",
    inputDevice: "setting",
    conversationRouting: "operational",
    decisionProvider: "setting",
    backend: "setting",
    customWords: "setting",
  });
});

test("mixed config snapshots include settings and exclude derived or operational state", () => {
  const skills = SkillsConfigSchema.parse({
    enabled: true,
    defaultSkillEnabled: true,
    alwaysDraftPr: true,
    pullRequestSkillMarkdown: "## Impact",
    commitPlanHtml: true,
    planStorage: "local",
    grillFirstKinds: ["plan"],
    skills: { retro: true },
    generation: 42,
    generationAt: 1234,
  });
  assert.deepEqual(settingPayloadForEntry(APP_CONFIG_ENTRIES.skills, skills), {
    enabled: true,
    defaultSkillEnabled: true,
    alwaysDraftPr: true,
    pullRequestSkillMarkdown: "## Impact",
    commitPlanHtml: true,
    planStorage: "local",
    grillFirstKinds: ["plan"],
    globalInstall: false,
    skills: { retro: true },
  });

  const away = APP_CONFIG_ENTRIES.away.schema.parse({
    away: true,
    awaySince: 999,
    detectStalls: false,
  });
  const awayPayload = settingPayloadForEntry(APP_CONFIG_ENTRIES.away, away);
  assert.equal("away" in (awayPayload as object), false);
  assert.equal("awaySince" in (awayPayload as object), false);
  assert.equal((awayPayload as { detectStalls: boolean }).detectStalls, false);
});

test("generated Settings controls inherit backup coverage in their generators", () => {
  for (const action of ACTIONS) {
    // Every action's control, a preview's included: its backup coverage is a fact about the
    // control, and an opt-in flag that `enableAll` leaves off must not hide it from this check.
    const control = ALL_SETTINGS_CONTROLS.find((candidate) => candidate.id === `keyboard-${action.id}`);
    assert.deepEqual(control?.backup, { kind: "domain", domains: ["ui"] });
  }
  for (const agent of AGENT_TYPES) {
    const control = ALL_SETTINGS_CONTROLS.find((candidate) => candidate.id === `harness-${agent}`);
    if (capabilitiesFor(agent).interactiveDispatchOnly) assert.equal(control, undefined);
    else assert.deepEqual(control?.backup, { kind: "domain", domains: ["harnesses"] });
  }
});

test("Task shaping's domain is on the settings surface, named by its own panel's controls", () => {
  assert.deepEqual(SETTINGS_BACKUP_DOMAINS.find((domain) => domain.id === "shaping"), { id: "shaping", surface: "settings" });
  const owners = (controls: readonly SettingsControl[]) => controls
    .filter((control) => control.backup.kind === "domain" && control.backup.domains.includes("shaping"))
    .map((control) => control.id);
  const expected = ["task-shaping-shapers", "task-shaping-import", "task-shaping-identity", "task-shaping-limits"];
  // The registry owns the domain whatever the flag says, so a backup always has its owner.
  assert.deepEqual(owners(ALL_SETTINGS_CONTROLS), expected);
  assert.ok(ALL_SETTINGS_CONTROLS.filter((control) => expected.includes(control.id)).every((control) => control.category === "task-shaping"));
  // Search offers them only while the flag is on.
  assert.deepEqual(owners(settingsControls({ enableAll: false, overrides: {} })), []);
  assert.deepEqual(owners(settingsControls({ enableAll: false, overrides: { "task-shaping": true } })), expected);
});

test("the Trust matrix declares every persisted grant source", () => {
  const trust = SETTINGS_CONTROLS.find((control) => control.id === "trust-grants");
  assert.deepEqual(trust?.backup, backupDomains(
    "ui",
    "foreman",
    "workflow-policy",
    "inspector",
    "shipping",
  ));
});

test("Trusted folders declares the allowlists a folder is written to and the index it joins", () => {
  // A trusted folder is one entry in the Foreman, Workflows and GitHub Inspector allowlists
  // (never Shipping's), and a typed folder outside the index is indexed in the same write.
  const folders = ALL_SETTINGS_CONTROLS.find((control) => control.id === "trusted-folders");
  assert.deepEqual(folders?.backup, backupDomains("foreman", "workflow-policy", "inspector", "repo-index"));
  assert.equal(folders?.featureFlag, "trusted-folders");
  assert.equal(folders?.anchor, "trust/folders");
});

function compileTimeCoverageContracts(): void {
  // @ts-expect-error app_config callers must use a classified descriptor, not a string key.
  getAppConfig("ui");

  // @ts-expect-error every Settings control must state its backup contract.
  const missingBackup: SettingsControl = {
    id: "fixture",
    label: "Fixture",
    description: "Fixture",
    category: "display",
    anchor: "display/fixture",
    keywords: [],
    kind: "jump",
  };
  void missingBackup;

  type SyntheticConfig = { included: boolean; forgotten: number };
  // @ts-expect-error an object-valued schema classification must name every field.
  const incompleteFields = { included: "setting" } satisfies Record<
    keyof SyntheticConfig,
    AppConfigValueClass
  >;
  void incompleteFields;
}
void compileTimeCoverageContracts;
