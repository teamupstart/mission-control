// An explicit off must survive a later opt-in to all previews, including across builds.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import * as registry from "../src/shared/feature-flag-registry.ts";
import {
  applyFeatureFlagIntent, explicitlyDisabledFeatureFlags, FEATURE_FLAGS_DEFAULTS,
  FeatureFlagIntentSchema, FeatureFlagsConfigSchema, resolveFeatureFlag, resolveFeatureFlags,
  type FeatureFlagDefinition, type FeatureFlagIntent, type FeatureFlagsConfig,
} from "../src/shared/feature-flags.ts";
import { ENTERPRISE_PACKAGES_FLAG } from "../src/shared/enterprise-packages.ts";
import {
  VOICE_CARD_FILL_FLAG, VOICE_FIRST_PREVIEW_HOLD_FLAG, VOICE_FLAG, VOICE_FORM_FILL_FLAG, VOICE_PREFIX_RECOVERY_FLAG,
} from "../src/shared/voice.ts";
import { VOICE_ANSWER_LENGTH_FLAG, VOICE_SPEAKER_OVERLAY_FLAG, VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "../src/shared/voice-replies.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "../src/shared/voice-custom-words.ts";

// The previews made permanent by deleting their gates. Each id is a tombstone: a stored choice
// under it enables nothing, a write under it is refused, and the next write drops it.
const RETIRED_ALWAYS_ON = [
  "session-settings-mcp", "agent-environment", "pinned-plan-change", "resident-active-hours",
  "automatic-pr-branch-update", "task-hibernation", "session-control-requests", "resident-profiles-fold",
  "async-input", "filed-plan-decisions", "work-unit-id", "session-awaiting", "inbox", "inbox-split",
  "idle-rail-section-counts", "idle-stalled", "mcp-schedules", "macos-terminal", "background-reasoning-effort",
  "markdown-questions", "seven-day-worktree-cleanup", "orphaned-worktree-reclaim", "native-lease-auto-return",
  "terminal-task-quarantine-cleanup",
] as const;

const definitions = [
  { id: "preview-one", label: "Preview", description: "Try the preview.", stage: "preview", keywords: [] },
  { id: "shipped-one", label: "Shipped", description: "Use the shipped feature.", stage: "default-on", keywords: [] },
] as const satisfies readonly FeatureFlagDefinition[];
function apply(config: FeatureFlagsConfig, intent: FeatureFlagIntent) {
  const result = applyFeatureFlagIntent(config, intent, definitions, ["retired-one"]);
  assert.equal(result.ok, true);
  return result.config;
}

test("workflow Persona fallback is on by default and respects an explicit off choice, with or without Enable all", () => {
  const flag = "workflow-persona-model-fallback";
  assert.equal(resolveFeatureFlag(flag, FEATURE_FLAGS_DEFAULTS), true);
  assert.equal(resolveFeatureFlag(flag, { enableAll: true, overrides: {} }), true);
  for (const enableAll of [false, true]) {
    assert.equal(resolveFeatureFlag(flag, { enableAll, overrides: { [flag]: false } }), false);
  }
});

test("session-scoped skills default on and preserve an explicit opt-out", () => {
  const id = registry.SESSION_SCOPED_SKILLS_FLAG_ID;
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === id)?.stage, "default-on");
  assert.equal(resolveFeatureFlag(id, FEATURE_FLAGS_DEFAULTS), true);
  for (const enableAll of [false, true]) {
    assert.equal(resolveFeatureFlag(id, { enableAll, overrides: { [id]: false } }), false);
  }
});

/** An untouched install gets a default-on flag, and an explicit off stays off with or without Enable all. */
function assertDefaultOn(id: string): void {
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === id)?.stage, "default-on");
  assert.equal(resolveFeatureFlag(id, FEATURE_FLAGS_DEFAULTS), true, "an install that never chose gets it");
  for (const enableAll of [false, true]) {
    assert.equal(resolveFeatureFlag(id, { enableAll, overrides: { [id]: false } }), false, "an explicit off stays off");
    assert.equal(resolveFeatureFlag(id, { enableAll, overrides: { [id]: true } }), true);
  }
}

test("Achievements default on and keep an explicit off", () => {
  assertDefaultOn(registry.ACHIEVEMENTS_FLAG_ID);
});

test("Copilot defaults on and keeps an explicit off", () => {
  assertDefaultOn(registry.COPILOT_FLAG_ID);
});

test("Guided tours in Setup default on and keep an explicit off", () => {
  assertDefaultOn(registry.SETUP_TOURS_FLAG_ID);
});

test("Editable intent and Relayed Goal amendments both default on and remain independently toggleable", () => {
  assertDefaultOn(registry.EDITABLE_INTENT_FLAG_ID);
  assertDefaultOn(registry.RELAYED_GOAL_FLAG);
  const relay = registry.RELAYED_GOAL_FLAG;
  const onlyIntentOff = { enableAll: false, overrides: { [registry.EDITABLE_INTENT_FLAG_ID]: false } };
  assert.equal(resolveFeatureFlag(relay, onlyIntentOff), true);
  assert.equal(resolveFeatureFlag(registry.EDITABLE_INTENT_FLAG_ID, onlyIntentOff), false);
  const onlyRelayOff = { enableAll: true, overrides: { [relay]: false } };
  assert.equal(resolveFeatureFlag(relay, onlyRelayOff), false);
  assert.equal(resolveFeatureFlag(registry.EDITABLE_INTENT_FLAG_ID, onlyRelayOff), true);
});

test("Enterprise package recommendations stay a preview: off on an untouched install, on only when chosen", () => {
  // The operator kept it a preview: its bundled catalog is Upstart's, and the repository is public.
  const id = ENTERPRISE_PACKAGES_FLAG;
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === id)?.stage, "preview");
  assert.equal(resolveFeatureFlag(id, FEATURE_FLAGS_DEFAULTS), false, "an install that never chose does not get it");
  assert.equal(resolveFeatureFlag(id, { enableAll: false, overrides: { [id]: true } }), true);
  assert.equal(resolveFeatureFlag(id, { enableAll: true, overrides: { [id]: false } }), false);
});

// Promoted to default-on together: an untouched install gets each without Enable all, and an
// explicit off stays off (including across Enable all / Alpha updates and reloads).
const PROMOTED_ELEVEN_FLAGS = [
  registry.CODE_BLOCK_COPY_FLAG_ID,
  registry.WORKTREES_SPLIT_VIEW_FLAG_ID,
  registry.INBOX_SETTINGS_HUB_FLAG_ID,
  registry.REPORT_BRIEFS_FLAG_ID,
  registry.REPLY_BRIEFS_FLAG_ID,
  registry.WORK_STREAMS_FLAG_ID,
  registry.TASK_SOURCE_SYNC_REVIEW_FLAG_ID,
  registry.GITHUB_KIND_MAPPING_EDITOR_FLAG_ID,
  registry.BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID,
  registry.RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID,
  registry.WORKFLOW_MCP_AUTHORING_FLAG_ID,
] as const;

for (const id of PROMOTED_ELEVEN_FLAGS) {
  test(`${id} defaults on without Enable all and preserves an explicit off`, () => {
    const flag = (registry.FEATURE_FLAGS as readonly FeatureFlagDefinition[]).find((entry) => entry.id === id);
    assert.equal(flag?.stage, "default-on");
    assert.equal(flag?.optIn, undefined, "a default-on flag carries no opt-in marker");
    assert.equal(resolveFeatureFlag(id, FEATURE_FLAGS_DEFAULTS), true, "no stored choice resolves on without Enable all");
    for (const enableAll of [false, true]) {
      assert.equal(resolveFeatureFlag(id, { enableAll, overrides: { [id]: false } }), false, "an explicit off wins");
      assert.equal(resolveFeatureFlag(id, { enableAll, overrides: {} }), true, "Enable all does not decide it");
    }
    const alpha = applyFeatureFlagIntent({ enableAll: false, overrides: { [id]: false } }, { kind: "master", enabled: true });
    assert.ok(alpha.ok);
    assert.equal(resolveFeatureFlag(id, alpha.config), false, "an explicit off survives Alpha updates / Enable all");
    assert.deepEqual(
      explicitlyDisabledFeatureFlags({ enableAll: false, overrides: { [id]: false } }).map((entry) => entry.id),
      [id],
    );
    const cleared = applyFeatureFlagIntent(
      { enableAll: false, overrides: { [id]: false } },
      { kind: "master", enabled: true, enableDisabled: true },
    );
    assert.ok(cleared.ok);
    assert.equal(resolveFeatureFlag(id, cleared.config), true);
  });
}

// Promoted to default-on: an untouched install gets each, an explicit off stays off, and none
// carries an opt-in marker.
for (const id of [
  "storage-ledger",
  registry.INBOX_DIRECT_ANSWERS_FLAG_ID,
  registry.RELAYED_GOAL_FLAG,
  registry.AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID,
  registry.GEMINI_INTEGRATION_FLAG_ID,
  registry.DISPLAY_SETTINGS_HUB_FLAG_ID,
  registry.PULL_REQUEST_WRITING_FLAG_ID,
  registry.RESIDENT_LOOP_SETTINGS_FLAG_ID,
] as const) {
  test(`${id} defaults on for an untouched install and respects an explicit off`, () => {
    const flag = (registry.FEATURE_FLAGS as readonly FeatureFlagDefinition[]).find((entry) => entry.id === id);
    assert.equal(flag?.stage, "default-on");
    assert.equal(flag?.optIn, undefined, "a default-on flag carries no opt-in marker");
    assert.equal(resolveFeatureFlag(id, FEATURE_FLAGS_DEFAULTS), true, "no stored choice resolves on");
    for (const enableAll of [false, true]) {
      assert.equal(resolveFeatureFlag(id, { enableAll, overrides: { [id]: false } }), false, "an explicit off wins");
      assert.equal(resolveFeatureFlag(id, { enableAll, overrides: {} }), true, "Enable all does not decide it");
    }
    assert.deepEqual(
      explicitlyDisabledFeatureFlags({ enableAll: false, overrides: { [id]: false } }).map((entry) => entry.id),
      [id],
    );
    const cleared = applyFeatureFlagIntent(
      { enableAll: false, overrides: { [id]: false } },
      { kind: "master", enabled: true, enableDisabled: true },
    );
    assert.ok(cleared.ok);
    assert.equal(resolveFeatureFlag(id, cleared.config), true);
  });
}

// Graduated together in December 2026: an untouched install gets each, an explicit off keeps it
// off, and none of them is opt-in any more. See docs/feature-flags.md#five-previews-on-by-default.
for (const id of [
  "managed-session-completion", registry.LEFTOVER_CHECKOUTS_FLAG_ID,
  registry.RESIDENT_CARD_NAMES_FLAG_ID, registry.RESIDENT_MODEL_FALLBACK_FLAG_ID,
] as const) {
  test(`${id} defaults on for an untouched install and an explicit off stays off`, () => {
    const flag = (registry.FEATURE_FLAGS as readonly FeatureFlagDefinition[]).find((entry) => entry.id === id);
    assert.equal(flag?.stage, "default-on");
    assert.equal(flag?.optIn, undefined, "a default-on flag carries no opt-in marker");
    assert.equal(resolveFeatureFlag(id, FEATURE_FLAGS_DEFAULTS), true, "no stored choice resolves on");
    for (const enableAll of [false, true]) {
      assert.equal(resolveFeatureFlag(id, { enableAll, overrides: { [id]: false } }), false, "an explicit off wins");
      assert.equal(resolveFeatureFlag(id, { enableAll, overrides: {} }), true, "Enable all does not decide it");
    }
    assert.deepEqual(explicitlyDisabledFeatureFlags({ enableAll: false, overrides: { [id]: false } }).map((entry) => entry.id), [id]);
    // Enable all with "Turn them on too" clears the stored off, as for every flag under Advanced.
    const cleared = applyFeatureFlagIntent({ enableAll: false, overrides: { [id]: false } }, { kind: "master", enabled: true, enableDisabled: true });
    assert.ok(cleared.ok);
    assert.equal(resolveFeatureFlag(id, cleared.config), true);
  });
}

test("resolution: explicit choice, stage, then master; unknown ids stay off", () => {
  for (const flag of definitions) for (const enableAll of [false, true]) {
    for (const override of [undefined, false, true]) {
      const config = { enableAll, overrides: override === undefined ? {} : { [flag.id]: override } };
      const expected = override ?? (flag.stage === "default-on" || enableAll);
      assert.equal(resolveFeatureFlag(flag.id, config, definitions), expected);
      assert.equal(resolveFeatureFlags(config, definitions)[flag.id], expected);
      assert.equal(resolveFeatureFlag("unknown", { enableAll, overrides: { unknown: true } }, definitions), false);
    }
  }
});
test("individual choices are stored in both directions under either master state", () => {
  for (const enableAll of [false, true]) for (const enabled of [false, true]) {
    const result = apply({ enableAll, overrides: {} }, { kind: "flag", id: "preview-one", enabled });
    assert.deepEqual(result, { enableAll, overrides: { "preview-one": enabled } });
  }
  let config = apply(FEATURE_FLAGS_DEFAULTS, { kind: "flag", id: "preview-one", enabled: true });
  config = apply(config, { kind: "flag", id: "preview-one", enabled: false });
  config = apply(config, { kind: "master", enabled: true });
  assert.equal(resolveFeatureFlag("preview-one", config, definitions), false);
  assert.deepEqual(explicitlyDisabledFeatureFlags(config, definitions), [definitions[0]]);
});
test("master preserves choices, or explicitly clears only known disabled choices", () => {
  const original = { enableAll: false, overrides: { "preview-one": true, "shipped-one": false, unknown: false, "retired-one": true } };
  for (const enabled of [true, false]) {
    assert.deepEqual(apply(original, { kind: "master", enabled }).overrides,
      { "preview-one": true, "shipped-one": false, unknown: false });
  }
  const next = apply(original, { kind: "master", enabled: true, enableDisabled: true });
  assert.deepEqual(next.overrides, { "preview-one": true, unknown: false });
  assert.equal(resolveFeatureFlag("shipped-one", next, definitions), true);
  assert.equal(apply(original, { kind: "master", enabled: false, enableDisabled: true }).overrides["shipped-one"], false);
  assert.equal(original.overrides["retired-one"], true, "input is never mutated");
  assert.deepEqual(applyFeatureFlagIntent(original, { kind: "flag", id: "unknown", enabled: true }, definitions), { ok: false, error: "unknown_flag" });
});
test("an opt-in preview stays off under Enable all until its own choice turns it on", () => {
  const optIn = [{ id: "opt-in-one", label: "Opt in", description: "Only by hand.", stage: "preview", optIn: true, keywords: [] }] as const satisfies readonly FeatureFlagDefinition[];
  assert.equal(resolveFeatureFlag("opt-in-one", { enableAll: true, overrides: {} }, optIn), false);
  assert.equal(resolveFeatureFlag("opt-in-one", { enableAll: false, overrides: {} }, optIn), false);
  assert.equal(resolveFeatureFlag("opt-in-one", { enableAll: true, overrides: { "opt-in-one": true } }, optIn), true);
  assert.equal(resolveFeatureFlag("opt-in-one", { enableAll: true, overrides: { "opt-in-one": false } }, optIn), false);
});
test("the shipped Factory Droid preview requires explicit opt-in even under Enable all", () => {
  const id = registry.FACTORY_DROID_PREVIEW_FLAG_ID;
  assert.equal(resolveFeatureFlag(id, FEATURE_FLAGS_DEFAULTS), false);
  assert.equal(resolveFeatureFlag(id, { enableAll: true, overrides: {} }), false);
  assert.equal(resolveFeatureFlag(id, { enableAll: true, overrides: { [id]: true } }), true);
});
test("the title-bar Inbox is default-on: an untouched install has it, and only a stored off turns it off", () => {
  const id = registry.INBOX_TITLE_BAR_FLAG_ID;
  const flag = registry.FEATURE_FLAGS.find((entry) => entry.id === id) as FeatureFlagDefinition | undefined;
  assert.equal(flag?.stage, "default-on", "an install that never chose starts with it on, on alpha or not");
  assert.equal(flag?.optIn, undefined, "no opt-in");
  const resolve = (enableAll: boolean, stored?: boolean) =>
    resolveFeatureFlag(id, { enableAll, overrides: stored === undefined ? {} : { [id]: stored } });
  // Master off, master on, stored off, stored on.
  assert.equal(resolve(false), true, "no choice stored and Enable all off");
  assert.equal(resolve(true), true, "the alpha path: Enable all on and no choice stored");
  assert.equal(resolve(true, false), false, "an explicit off wins over Enable all");
  assert.equal(resolve(false, false), false);
  assert.equal(resolve(false, true), true);
  assert.equal(resolve(true, true), true);
  // Enable all with "Keep them off" keeps the explicit off; "Turn them on too" clears it.
  const kept = applyFeatureFlagIntent({ enableAll: false, overrides: { [id]: false } }, { kind: "master", enabled: true });
  assert.ok(kept.ok);
  assert.equal(resolveFeatureFlag(id, kept.config), false);
  const cleared = applyFeatureFlagIntent({ enableAll: false, overrides: { [id]: false } }, { kind: "master", enabled: true, enableDisabled: true });
  assert.ok(cleared.ok);
  assert.equal(resolveFeatureFlag(id, cleared.config), true);
});
test("headless-pane-extras is retired: headless-mode is the only headless flag, and a stored choice is ignored without error", () => {
  assert.ok((registry.RETIRED_FEATURE_FLAG_IDS as readonly string[]).includes("headless-pane-extras"));
  assert.deepEqual(registry.FEATURE_FLAGS.map((flag) => flag.id).filter((id) => id.startsWith("headless")), ["headless-mode"]);
  // An operator who had it on or off: headless mode resolves on its own, and the old id enables nothing.
  for (const stored of [true, false]) {
    const config = { enableAll: false, overrides: { "headless-mode": true, "headless-pane-extras": stored } };
    assert.equal(resolveFeatureFlag("headless-mode", config), true);
    assert.equal(resolveFeatureFlag("headless-pane-extras", config), false);
    const write = applyFeatureFlagIntent(config, { kind: "flag", id: "headless-mode", enabled: true });
    assert.equal(write.ok, true);
    if (write.ok) assert.equal(Object.hasOwn(write.config.overrides, "headless-pane-extras"), false, "the next write drops it");
  }
  // The retired id is no longer a known flag, so it cannot be written again.
  assert.equal(applyFeatureFlagIntent({ enableAll: false, overrides: {} }, { kind: "flag", id: "headless-pane-extras", enabled: true }).ok, false);
});
test("Local Inspector upgrade: every stored choice under the old id is dropped and the new id is opt-in", () => {
  const recovery = registry.FEATURE_FLAGS.find(flag => flag.id === registry.INSPECTOR_RECOVERY_FLAG_ID)!;
  assert.equal(recovery.optIn, true);
  assert.match(recovery.sessionSetting, /operator/);
  assert.equal(resolveFeatureFlag(recovery.id, { enableAll: true, overrides: { "local-inspector-opt-in": true } }), false);
  const id = registry.LOCAL_INSPECTOR_FLAG_ID;
  assert.equal(id, "local-inspector-opt-in");
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === id)?.optIn, true);
  assert.ok((registry.RETIRED_FEATURE_FLAG_IDS as readonly string[]).includes("local-inspector"));
  // An alpha operator who had switched the old flag on: Enable all plus an explicit on.
  const alpha = { enableAll: true, overrides: { "local-inspector": true } };
  assert.equal(resolveFeatureFlag(id, alpha), false, "the upgrade turns it off even with Enable all");
  assert.equal(resolveFeatureFlag("local-inspector", alpha), false, "the retired id enables nothing");
  const anyWrite = applyFeatureFlagIntent(alpha, { kind: "master", enabled: true, enableDisabled: true });
  assert.equal(anyWrite.ok, true);
  if (!anyWrite.ok) return;
  assert.equal(Object.hasOwn(anyWrite.config.overrides, "local-inspector"), false, "the next write drops the old choice");
  assert.equal(resolveFeatureFlag(id, anyWrite.config), false);
  const manual = applyFeatureFlagIntent(anyWrite.config, { kind: "flag", id, enabled: true });
  assert.equal(manual.ok && resolveFeatureFlag(id, manual.config), true, "the operator can turn it on again by hand");
});
test("retired previews: a stored choice enables nothing, a write is refused, the next write drops it", () => {
  const stored = { enableAll: true, overrides: Object.fromEntries(RETIRED_ALWAYS_ON.map((id) => [id, false])) };
  for (const id of RETIRED_ALWAYS_ON) {
    assert.equal((registry.FEATURE_FLAGS as readonly FeatureFlagDefinition[]).some((flag) => flag.id === id), false, `${id} is no longer declared`);
    assert.equal(resolveFeatureFlag(id, { enableAll: true, overrides: { [id]: true } }), false, `${id} resolves nothing`);
    assert.equal(applyFeatureFlagIntent(stored, { kind: "flag", id, enabled: true }).ok, false, `${id} is refused`);
  }
  const next = applyFeatureFlagIntent(stored, { kind: "master", enabled: true });
  assert.equal(next.ok, true);
  if (next.ok) assert.deepEqual(next.config.overrides, {}, "an earlier explicit off no longer survives under a retired id");
});
test("changing one live flag after an upgrade purges only retired choices", () => {
  const stored = {
    enableAll: true,
    overrides: {
      ...Object.fromEntries(RETIRED_ALWAYS_ON.map((id, index) => [id, index % 2 === 0])),
      "task-shaping": true,
      [VOICE_FLAG]: false,
      "future-preview": true,
    },
  };
  const next = applyFeatureFlagIntent(stored, { kind: "flag", id: "task-shaping", enabled: false });
  assert.equal(next.ok, true);
  assert.deepEqual(next.config, {
    enableAll: true,
    overrides: { "task-shaping": false, [VOICE_FLAG]: false, "future-preview": true },
  });
  assert.equal(resolveFeatureFlag(VOICE_FLAG, next.config), false, "the unrelated explicit off still wins over Enable all");
});

test("schemas bound keys and entries while accepting future ids", () => {
  assert.deepEqual(FeatureFlagsConfigSchema.parse({}), FEATURE_FLAGS_DEFAULTS);
  assert.deepEqual(FeatureFlagsConfigSchema.parse(undefined), FEATURE_FLAGS_DEFAULTS);
  const overrides = Object.fromEntries(Array.from({ length: 512 }, (_, i) => [`flag-${i}`, false]));
  assert.equal(FeatureFlagsConfigSchema.safeParse({ overrides }).success, true);
  assert.equal(FeatureFlagsConfigSchema.safeParse({ overrides: { ...overrides, extra: true } }).success, false);
  for (const id of ["", "Upper", "has_space", "-leading", "trailing-", "two--dashes", "a".repeat(65)]) {
    assert.equal(FeatureFlagsConfigSchema.safeParse({ overrides: { [id]: true } }).success, false, id);
    assert.equal(FeatureFlagIntentSchema.safeParse({ kind: "flag", id, enabled: true }).success, false, id);
  }
  assert.equal(FeatureFlagsConfigSchema.safeParse({ overrides: { ["a".repeat(64)]: true } }).success, true);
  assert.equal(FeatureFlagIntentSchema.safeParse({ kind: "master", enabled: "true" }).success, false);
});
test("shipped registry is data-only, well formed, and disjoint from append-only tombstones", () => {
  assert.deepEqual(Object.keys(registry).sort(), [
    "ACHIEVEMENTS_FLAG_ID", "AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID", "BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID", "BUG_FIX_INSPECTOR_FLAG_ID", "CODE_BLOCK_COPY_FLAG_ID", "COPILOT_FLAG_ID", "COST_DASHBOARD_FLAG_ID", "DISPLAY_SETTINGS_HUB_FLAG_ID", "EDITABLE_INTENT_FLAG_ID", "ENSEMBLE_LIVE_REVIEW_FLAG_ID", "FACTORY_DROID_PREVIEW_FLAG_ID", "FEATURE_FLAGS", "FOCUSED_INBOX_FLAG_ID", "GEMINI_INTEGRATION_FLAG_ID", "GITHUB_KIND_MAPPING_EDITOR_FLAG_ID", "GUIDANCE_MATCHING_FLAG_ID", "HEADLESS_MODE_FLAG_ID", "HERDR_DESKTOP_FLAG_ID", "INBOX_DIRECT_ANSWERS_FLAG_ID", "INBOX_FILE_PREVIEWS_FLAG_ID", "INBOX_LAUNCH_FAILURES_FLAG_ID", "INBOX_SCOUT_REPORTS_FLAG_ID", "INBOX_SETTINGS_HUB_FLAG_ID", "INBOX_TITLE_BAR_FLAG_ID", "INSPECTOR_RECOVERY_FLAG_ID", "INSPECTOR_REVIEW_RECOVERY_FLAG_ID", "LEFTOVER_CHECKOUTS_FLAG_ID", "LOCAL_INSPECTOR_FLAG_ID", "ONE_PRESS_SHORTCUTS_FLAG_ID", "OUTCOME_LEDGER_FLAG_ID", "PERSONA_REPOSITORY_ACCESS_FLAG_ID", "PLUGINS_FLAG_ID", "PULL_REQUEST_WRITING_FLAG_ID", "RELAYED_GOAL_FLAG", "REMOTE_CONTROL_FLAG_ID", "REPLY_BRIEFS_FLAG_ID", "REPORT_BRIEFS_FLAG_ID", "REPOSITORY_CLONE_FLAG_ID", "RESIDENT_CARD_NAMES_FLAG_ID", "RESIDENT_LOOP_SETTINGS_FLAG_ID", "RESIDENT_MODEL_FALLBACK_FLAG_ID", "RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID", "RETIRED_FEATURE_FLAG_IDS", "SCOUT_READER_LAYOUT_FLAG_ID", "SESSIONLESS_FAILED_TASK_HISTORY_FLAG_ID", "SESSION_SCOPED_SKILLS_FLAG_ID", "SETUP_TOURS_FLAG_ID", "SHAPER_SIGN_IN_FLAG_ID", "SYSTEM_NOTIFICATIONS_FLAG_ID", "TASK_SHAPING_FLAG_ID", "TASK_SOURCE_SYNC_REVIEW_FLAG_ID", "TOP_BAR_WORKFLOWS_FLAG_ID", "TRUSTED_FOLDERS_FLAG_ID", "WORKFLOWS_V2_FLAG_ID", "WORKFLOW_AUTO_SUBMIT_FLAG_ID", "WORKFLOW_CHECK_CONTROLS_FLAG_ID", "WORKFLOW_DECISION_RECORDING_FLAG", "WORKFLOW_HISTORY_RETENTION_FLAG", "WORKFLOW_INBOX_CARDS_FLAG_ID", "WORKFLOW_INFRASTRUCTURE_AUTO_RETRY_FLAG_ID", "WORKFLOW_MCP_AUTHORING_FLAG_ID", "WORKFLOW_SESSION_RECOVERY_FLAG_ID", "WORKFLOW_STAGE_LEDGER_FLAG_ID", "WORKTREES_SPLIT_VIEW_FLAG_ID", "WORKTREE_CLEANUP_RECOVERY_FLAG_ID", "WORKTREE_EVIDENCE_CLEANUP_FLAG_ID", "WORK_STREAMS_FLAG_ID",
  ]);
  assert.equal(registry.SYSTEM_NOTIFICATIONS_FLAG_ID, "system-notifications");
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === registry.SYSTEM_NOTIFICATIONS_FLAG_ID)?.stage, "preview");
  assert.equal(resolveFeatureFlag(registry.SYSTEM_NOTIFICATIONS_FLAG_ID, FEATURE_FLAGS_DEFAULTS), false);
  assert.equal(resolveFeatureFlag(registry.WORKTREE_CLEANUP_RECOVERY_FLAG_ID, FEATURE_FLAGS_DEFAULTS), false);
  assert.equal(registry.WORKTREE_EVIDENCE_CLEANUP_FLAG_ID, "worktree-evidence-cleanup");
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === registry.WORKTREE_EVIDENCE_CLEANUP_FLAG_ID)?.stage, "preview");
  assert.equal(resolveFeatureFlag(registry.WORKTREE_EVIDENCE_CLEANUP_FLAG_ID, FEATURE_FLAGS_DEFAULTS), false);
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === registry.WORKTREES_SPLIT_VIEW_FLAG_ID)?.stage, "default-on");
  assert.equal(resolveFeatureFlag(registry.WORKTREES_SPLIT_VIEW_FLAG_ID, FEATURE_FLAGS_DEFAULTS), true);
  assert.equal(registry.COST_DASHBOARD_FLAG_ID, "cost-dashboard");
  assert.equal(resolveFeatureFlag(registry.COST_DASHBOARD_FLAG_ID, FEATURE_FLAGS_DEFAULTS), false);
  assert.equal(registry.WORK_STREAMS_FLAG_ID, "work-streams");
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === registry.WORK_STREAMS_FLAG_ID)?.stage, "default-on");
  assert.equal(resolveFeatureFlag(registry.WORK_STREAMS_FLAG_ID, FEATURE_FLAGS_DEFAULTS), true);
  assert.equal(registry.WORKFLOW_INBOX_CARDS_FLAG_ID, "workflow-inbox-cards");
  assert.equal(resolveFeatureFlag(registry.WORKFLOW_CHECK_CONTROLS_FLAG_ID, FEATURE_FLAGS_DEFAULTS), false);
  assert.equal(registry.WORKFLOW_STAGE_LEDGER_FLAG_ID, "workflow-inbox-stage-ledger");
  assert.equal(resolveFeatureFlag(registry.WORKFLOW_STAGE_LEDGER_FLAG_ID, FEATURE_FLAGS_DEFAULTS), false);
  assert.equal(resolveFeatureFlag(registry.WORKFLOW_INBOX_CARDS_FLAG_ID, FEATURE_FLAGS_DEFAULTS), false);
  assert.equal(resolveFeatureFlag(registry.WORKFLOW_INFRASTRUCTURE_AUTO_RETRY_FLAG_ID, FEATURE_FLAGS_DEFAULTS), false);
  assert.equal(registry.BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, "backlog-delete-close-source");
  assert.equal(
    registry.FEATURE_FLAGS.find((flag) => flag.id === registry.BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID)?.stage,
    "default-on",
  );
  assert.equal(
    resolveFeatureFlag(registry.BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, FEATURE_FLAGS_DEFAULTS),
    true,
  );
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === registry.DISPLAY_SETTINGS_HUB_FLAG_ID)?.stage, "default-on");
  assert.equal(registry.INBOX_SETTINGS_HUB_FLAG_ID, "inbox-settings-hub");
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === registry.INBOX_SETTINGS_HUB_FLAG_ID)?.stage, "default-on");
  assert.equal(resolveFeatureFlag(registry.INBOX_SETTINGS_HUB_FLAG_ID, FEATURE_FLAGS_DEFAULTS), true);
  assert.equal(registry.REPORT_BRIEFS_FLAG_ID, "report-briefs");
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === registry.REPORT_BRIEFS_FLAG_ID)?.stage, "default-on");
  assert.equal(resolveFeatureFlag(registry.REPORT_BRIEFS_FLAG_ID, FEATURE_FLAGS_DEFAULTS), true);
  assert.equal(registry.REPLY_BRIEFS_FLAG_ID, "reply-briefs");
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === registry.REPLY_BRIEFS_FLAG_ID)?.stage, "default-on");
  assert.equal(resolveFeatureFlag(registry.REPLY_BRIEFS_FLAG_ID, FEATURE_FLAGS_DEFAULTS), true);
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === registry.BUG_FIX_INSPECTOR_FLAG_ID)?.stage, "preview");
  assert.equal(registry.FEATURE_FLAGS.find((flag) => flag.id === registry.LOCAL_INSPECTOR_FLAG_ID)?.stage, "preview");
  assert.equal((registry.FEATURE_FLAGS.find(flag => flag.id === registry.PULL_REQUEST_WRITING_FLAG_ID) as FeatureFlagDefinition | undefined)?.optIn, undefined);
  assert.equal(registry.HEADLESS_MODE_FLAG_ID, "headless-mode");
  assert.deepEqual(registry.FEATURE_FLAGS.find((flag) => flag.id === registry.HEADLESS_MODE_FLAG_ID), {
    id: "headless-mode",
    label: "Headless mode",
    description: "Dispatch from a terminal and optionally install the background service. Turning this off removes both login jobs.",
    stage: "preview",
    sessionSetting: "Enables terminal dispatch authority.",
    keywords: ["headless", "terminal", "cli", "dispatch", "mctl", "mctl setup", "headless setup", "claude code", "mod", "background service", "launchd", "foreman"],
  });
  // Retired features are unconditional: their ids are tombstones, never definitions.
  assert.deepEqual(registry.RETIRED_FEATURE_FLAG_IDS, [
    "codex-resident-native-mcp", "local-inspector", "headless-pane-extras", ...RETIRED_ALWAYS_ON, "modv2-launcher", "modv2-keys",
    "lease-owned-slot-state", "pooled-ignored-sweep", "task-proposal-card", "workflow-judge-repair-limits", "background-service",
  ]);
  const flags: readonly FeatureFlagDefinition[] = registry.FEATURE_FLAGS;
  const ids = flags.map((flag) => flag.id);
  assert.ok(ids.includes("task-shaping"), "the task shaping preview is declared");
  // Shaper sign-in ships as a preview beside the task shaping preview it extends.
  assert.deepEqual(flags.find((flag) => flag.id === "shaper-sign-in"), {
    id: "shaper-sign-in",
    label: "Shaper sign-in",
    description: "Sign a remote shaper in to an OAuth-protected server from Settings > Task shaping.",
    stage: "preview",
    sessionSetting: "Enables credential enrollment for remote shapers.",
    keywords: ["shaping", "shaper", "oauth", "sign-in", "login", "token"],
  });
  assert.equal(registry.SHAPER_SIGN_IN_FLAG_ID, "shaper-sign-in");
  assert.ok(ids.indexOf("shaper-sign-in") === ids.indexOf("task-shaping") + 1, "shaper sign-in sits beside task shaping");
  // Voice addressing is default-on: on for an installation that never chose, off once switched off.
  const voice = flags.find((flag) => flag.id === VOICE_FLAG);
  assert.equal(voice?.stage, "default-on", "voice addressing is on by default");
  assert.equal(voice?.label, "Voice addressing");
  assert.equal(resolveFeatureFlag(VOICE_FLAG, FEATURE_FLAGS_DEFAULTS, flags), true, "on by default");
  assert.equal(new Set(ids).size, ids.length);
  for (const flag of flags) {
    assert.match(flag.id, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
    assert.ok(flag.id.length <= 64 && flag.label.trim() && flag.description.trim());
    assert.ok(flag.stage === "preview" || flag.stage === "default-on");
    assert.ok(flag.keywords.every((keyword) => keyword.trim() === keyword && keyword.length > 0));
    assert.ok(!(registry.RETIRED_FEATURE_FLAG_IDS as readonly string[]).includes(flag.id));
    assert.equal(FeatureFlagIntentSchema.safeParse({ kind: "flag", id: flag.id, enabled: true }).success, true);
  }
  assert.equal(new Set(registry.RETIRED_FEATURE_FLAG_IDS).size, registry.RETIRED_FEATURE_FLAG_IDS.length);
  // Off by default: the suite's default is every preview off.
  assert.equal(resolveFeatureFlag("task-shaping", FEATURE_FLAGS_DEFAULTS), false);
  assert.equal(resolveFeatureFlag("shaper-sign-in", FEATURE_FLAGS_DEFAULTS), false);
  const files = ["src/shared/feature-flags.ts", "src/shared/feature-flag-registry.ts",
    ...readdirSync("src/server/feature-flags").map((name) => `src/server/feature-flags/${name}`)];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /(?:from\s*|import\s*\()["'][^"']*(?:update-preferences|\/update)\.ts/);
    if (file.startsWith("src/shared")) assert.doesNotMatch(source, /["'][^"']*protocol\.ts/);
  }
});


test("the maximum config fits the reconnect/event budget", () => {
  const config = FeatureFlagsConfigSchema.parse({ enableAll: true,
    overrides: Object.fromEntries(Array.from({ length: 512 }, (_, i) =>
      [`flag-${String(i).padStart(59, "0")}`, false])),
  });
  assert.ok(Buffer.byteLength(JSON.stringify({ type: "feature_flags", config })) < 40 * 1024);
  const next = apply({ enableAll: false, overrides: { "preview-one": false, "shipped-one": false, unknown: false } },
    { kind: "master", enabled: true, enableDisabled: true });
  assert.deepEqual(resolveFeatureFlags(next, definitions), { "preview-one": true, "shipped-one": true });
  assert.deepEqual(next.overrides, { unknown: false });
});

test("Voice form fill requires its own on choice even with Enable all or cleared off overrides", () => {
  const id = "voice-form-fill";
  const flag = registry.FEATURE_FLAGS.find(flag => flag.id === id);
  assert.equal(flag?.optIn, true);
  assert.equal(flag?.stage, "preview");
  assert.match(flag!.sessionSetting, /Only the operator/);
  for (const enableAll of [false, true]) {
    for (const value of [undefined, false, true]) {
      const config: FeatureFlagsConfig = { enableAll, overrides: value === undefined ? {} : { [id]: value } };
      assert.equal(resolveFeatureFlag(id, config), value === true);
    }
  }
  const cleared = applyFeatureFlagIntent({ enableAll: true, overrides: { [id]: false } },
    { kind: "master", enabled: true, enableDisabled: true });
  assert.ok(cleared.ok);
  assert.equal(resolveFeatureFlag(id, cleared.config), false);
});

// The nine voice flags the operator moved to default-on, each with the flags it needs. Voice form
// fill is not among them: it stays an opt-in preview, the operator's consent to model providers.
const VOICE_DEFAULT_ON: Record<string, readonly string[]> = {
  [VOICE_FLAG]: [],
  [VOICE_FIRST_PREVIEW_HOLD_FLAG]: [VOICE_FLAG],
  [VOICE_PREFIX_RECOVERY_FLAG]: [VOICE_FLAG],
  [VOICE_CARD_FILL_FLAG]: [VOICE_FLAG],
  [VOICE_CUSTOM_WORDS_FLAG]: [VOICE_FLAG],
  [VOICE_SPOKEN_REPLIES_FLAG]: [VOICE_FLAG],
  [VOICE_INBOX_REPLIES_FLAG]: [VOICE_FLAG, VOICE_SPOKEN_REPLIES_FLAG],
  [VOICE_SPEAKER_OVERLAY_FLAG]: [VOICE_FLAG, VOICE_SPOKEN_REPLIES_FLAG],
  [VOICE_ANSWER_LENGTH_FLAG]: [VOICE_FLAG, VOICE_SPOKEN_REPLIES_FLAG],
};

test("an untouched install gets every graduated voice flag, and an explicit off stays off", () => {
  for (const [id, needs] of Object.entries(VOICE_DEFAULT_ON)) {
    const flag: FeatureFlagDefinition | undefined = registry.FEATURE_FLAGS.find((entry) => entry.id === id);
    assert.equal(flag?.stage, "default-on", `${id} is default-on`);
    assert.equal(flag?.optIn, undefined, `${id} is not opt-in`);
    for (const need of needs) {
      assert.equal(registry.FEATURE_FLAGS.find((entry) => entry.id === need)?.stage, "default-on",
        `${id} needs ${need}, which must be on by default too`);
    }
    for (const enableAll of [false, true]) {
      assert.equal(resolveFeatureFlag(id, { enableAll, overrides: {} }), true, `${id} with no stored choice`);
      assert.equal(resolveFeatureFlag(id, { enableAll, overrides: { [id]: false } }), false, `${id} explicitly off`);
      assert.equal(resolveFeatureFlag(id, { enableAll, overrides: { [id]: true } }), true, `${id} explicitly on`);
    }
    // Alpha updates is the master write without "Turn them on too": an explicit off survives it.
    const alpha = applyFeatureFlagIntent({ enableAll: false, overrides: { [id]: false } }, { kind: "master", enabled: true });
    assert.ok(alpha.ok);
    assert.equal(resolveFeatureFlag(id, alpha.config), false, `${id} stays off through Alpha updates`);
    // Turning Enable all off never turns a default-on flag off.
    const masterOff = applyFeatureFlagIntent({ enableAll: true, overrides: {} }, { kind: "master", enabled: false });
    assert.ok(masterOff.ok);
    assert.equal(resolveFeatureFlag(id, masterOff.config), true, `${id} survives Enable all off`);
  }
  assert.deepEqual(explicitlyDisabledFeatureFlags({ enableAll: false, overrides: { [VOICE_FLAG]: false } }).map((flag) => flag.id),
    [VOICE_FLAG], "an explicit voice off is listed for Enable all's Turn them on too");
  assert.equal(resolveFeatureFlag(VOICE_FORM_FILL_FLAG, FEATURE_FLAGS_DEFAULTS), false, "voice form fill still needs its own choice");
});

test("a default-on flag is never opt-in: opt-in only says what Enable all does to a preview", () => {
  const optInDefaults = registry.FEATURE_FLAGS.filter((flag) =>
    flag.stage === "default-on" && (flag as FeatureFlagDefinition).optIn === true).map((flag) => flag.id);
  assert.deepEqual(optInDefaults, [], "Settings would tell the operator Enable all leaves a flag off that is already on");
});
