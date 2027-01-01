import { HARNESS_LAUNCHED_TASK_KINDS, TASK_KIND_INFO, taskDefaultWorkflowId, type HarnessLaunchedTaskKind, type KindWorkflowDefaults } from "@shared/task.ts";
import type { PipelineLaunchRuntime } from "@shared/pipeline.ts";
import type { WorkflowSummary } from "@shared/workflow.ts";
import { builtinWorkflowDefaults, getWorkflowPolicy, v2ByDefault } from "./workflows/config.ts";
import type { WorkflowFacts } from "./workflow-engines/index.ts";
import { conductorIntegrationEnabled } from "./pipelines/availability.ts";
import { getPipelinesConfig } from "./pipelines/config.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { FEATURE_FLAGS } from "@shared/feature-flag-registry.ts";
import { FeatureFlagIntentSchema } from "@shared/feature-flags.ts";
import { AwayConfigPatchSchema, PipelineRuntimePatchSchema, type AwayConfigPatch, type WorkflowPolicyPatch } from "@shared/protocol.ts";
import { RepoIndexConfigPatchSchema, type RepoIndexConfig, type RepoIndexConfigPatch } from "@shared/repo-index.ts";
import { ShapingSettingsIntentSchema, type ShapingConfig } from "@shared/shaping.ts";
import {
  VOICE_BACKEND_CHOICES, VOICE_CAPTURE_SECONDS, VOICE_CONFIRMATION_PLACEMENTS, VOICE_FLAG, VOICE_INDICATOR_IDS,
  VOICE_SURFACE_CATEGORIES, VOICE_SURFACE_PLACEMENTS,
  DIRECT_ANSWER_INTENTS, DIRECT_ANSWER_SCOPES, REPLY_FILING_MODES, REPLY_SCOPES, SPOKEN_ANSWER_LEVELS, VOICE_INPUT_DEVICE_BUILT_IN, VOICE_INPUT_DEVICE_SYSTEM_DEFAULT, VOICE_WHEN_UNSURE,
  VoiceConfigPatchSchema, VoiceConfigSchema, VoiceIndicatorSelectionSchema, VoiceSurfacePlacementSchema, VoiceUiConfigPatchSchema,
  resolvedVoicePlacements, voicePlacementControlId,
} from "@shared/voice.ts";
import { SpeechVoiceSchema, type VoiceSpeechVoice } from "@shared/voice-speech.ts";
import { SPEAKER_OVERLAY_FLAGS, VOICE_ANSWER_LENGTH_FLAG, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "@shared/voice-replies.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "@shared/voice-custom-words.ts";
import { VOICE_WAKE_WORD_FLAG } from "@shared/voice-wake-word.ts";
import type { SettingsChoice } from "@shared/settings-mcp.ts";
import { ALL_SETTINGS_CONTROLS } from "@shared/settings-controls.ts";
import { settingsCategory, settingsCategoryAvailable } from "@shared/settings-registry.ts";
import { appConfigRevision } from "./db.ts";
import { applyFeatureFlagIntent, featureEnabled, getFeatureFlagsConfig } from "./feature-flags/index.ts";
import { getAwayConfig } from "./away/config.ts";
import { launcherPromptEnabled, setLauncherPrompt } from "./home-dispatch/config.ts";
import { getRepoIndexConfig, repositoryIndexEnvironmentOverride } from "./repo-index-config.ts";
import { InvalidSettingValue, ProtectedSettingValue, RefusedSettingValue, type SettingDescriptor, type SettingScalar } from "./settings-dispatcher.ts";
import { applyShapingIntent, getShapingConfig } from "./shaping/index.ts";
import { getSkillsDeliveryConfig } from "./skills/config.ts";
import { bindTypedSettings, choices, field } from "./typed-settings.ts";
import { setVoiceConfirmation, setVoiceIndicator, setVoicePlacements, storedVoiceUi, voiceSurfacePlacementActive } from "./ui-config.ts";
import { getVoiceConfig, setVoiceConfig, wakeWordConfigProblem } from "./voice/config.ts";
import { voiceStateStore } from "./voice/state.ts";

const controls = new Map(ALL_SETTINGS_CONTROLS.map(control => [control.id, control]));

export function controlMetadata(control: string) {
  const metadata = controls.get(control);
  if (!metadata) throw new Error(`Missing settings control ${control}`);
  return {
    control, label: metadata.label, keywords: metadata.keywords,
    available: () => settingsCategoryAvailable(metadata.category, getFeatureFlagsConfig(), conductorIntegrationEnabled()),
    destination: `Settings > ${settingsCategory(metadata.category).label}`,
  };
}

export function settingTargetId(id: string): string {
  return createHash("sha256").update(id).digest("base64url");
}

type ScalarDescriptor = Extract<SettingDescriptor, { replacement: "scalar" }>;

export function scalarIntent<Value extends SettingScalar>(
  key: string, control: string, schema: z.ZodType<Value>,
  adapter: {
    read(): Value;
    /** Use the stored choice for retry detection when the effective value can be inherited. */
    readStored?(): Value | undefined;
    reaffirm?: true;
    apply(value: Value): Value;
    choices?: () => readonly SettingsChoice[];
    label?: string;
    available?: () => boolean;
  },
): ScalarDescriptor {
  const metadata = controlMetadata(control);
  return {
    ...metadata, key, label: adapter.label ?? metadata.label,
    access: "read-write", replacement: "scalar", schema,
    available: () => metadata.available() && (adapter.available?.() ?? true),
    read: adapter.read,
    choices: adapter.choices,
    ...(adapter.choices && { constraints: { choicesOnly: true } }),
    write(value) {
      const parsed = schema.parse(value);
      const current = adapter.read();
      const stored = adapter.readStored ? adapter.readStored() : current;
      if (!adapter.reaffirm && stored === parsed) return current;
      if (adapter.choices && !adapter.choices().some(choice => choice.value === parsed)) throw new InvalidSettingValue();
      return adapter.apply(parsed);
    },
  };
}

export function flagSettings(): SettingDescriptor[] {
  return FEATURE_FLAGS.map(flag => {
    const control = `feature-flag-${flag.id}`;
    const key = `featureFlags.${flag.id}`;
    if (flag.sessionSetting !== "read-write") {
      const metadata = controlMetadata(control);
      return {
        ...metadata,
        key,
        access: "protected",
        reason: flag.sessionSetting ?? "This flag has no session access policy.",
      };
    }
    return scalarIntent(key, control, z.boolean(), {
      read: () => featureEnabled(flag.id),
      readStored: () => getFeatureFlagsConfig().overrides[flag.id],
      apply(enabled) {
        const intent = FeatureFlagIntentSchema.parse({ kind: "flag", id: flag.id, enabled });
        const result = applyFeatureFlagIntent(intent);
        if (!result.ok) throw new InvalidSettingValue();
        return featureEnabled(flag.id);
      },
    });
  });
}

const shapingSettingsSchema = ShapingSettingsIntentSchema.pick({ limits: true });

function shapingSettings(): SettingDescriptor[] {
  return bindTypedSettings({
    schema: shapingSettingsSchema, read: getShapingConfig,
    apply(patch) {
      const result = applyShapingIntent({ kind: "settings", ...patch });
      if (!result.ok) throw new InvalidSettingValue();
      return result.config;
    },
  }, (["timeoutMs", "deadlineMs", "maxBytes", "totalBytes"] as const).map(id =>
    field<ShapingConfig>("shaping", `limits.${id}`, "task-shaping-limits", { label: `Task shaping ${id}` })));
}

/** The Replies settings: readable by sessions, written only by the operator. */
const REPLY_SETTING_IDS = ["replyFiling", "replyScope", "replyRetentionDays"] as const;
const voiceRepliesAvailable = () => featureEnabled(VOICE_SPOKEN_REPLIES_FLAG) && featureEnabled(VOICE_INBOX_REPLIES_FLAG);
const overlayAvailable = () => SPEAKER_OVERLAY_FLAGS.every(featureEnabled);
const wakeWordAvailable = () => featureEnabled(VOICE_FLAG) && featureEnabled(VOICE_WAKE_WORD_FLAG);
/** Spoken answer length: readable and writable by sessions; it stores nothing and only shapes what is said. */
const answerLengthAvailable = () => featureEnabled(VOICE_SPOKEN_REPLIES_FLAG) && featureEnabled(VOICE_ANSWER_LENGTH_FLAG);

function voiceSettings(changed: (key: string) => void): SettingDescriptor[] {
  function inputDevices() {
    return [
      { value: VOICE_INPUT_DEVICE_BUILT_IN, label: "Built-in microphone" },
      { value: VOICE_INPUT_DEVICE_SYSTEM_DEFAULT, label: "System default" },
      ...(voiceStateStore.listenerDevices() ?? []).map(device => ({ value: device.id, label: device.name })),
    ];
  }
  const voiceId = (voice: VoiceSpeechVoice | null) => voice && `${voice.engine}:${voice.id}`;
  const speechChoices = () => {
    const catalog = voiceStateStore.state().speech?.catalog;
    return (["neural", "system"] as const).flatMap(engine =>
      (catalog?.[engine] ?? []).map(voice => ({
        value: voiceId({ engine, id: voice.id }), label: voice.name,
      })));
  };
  return [
    scalarIntent("voice.speech.voice", "voice-spoken-replies", z.string().max(264).nullable(), {
      label: "Voice used for spoken replies",
      read: () => voiceId(getVoiceConfig().speech.voice),
      choices: () => [{ value: null, label: "Automatic" }, ...speechChoices()],
      apply(value) {
        const split = value?.indexOf(":") ?? 0;
        const voice = value === null ? null : SpeechVoiceSchema.parse({
          engine: value.slice(0, split), id: value.slice(split + 1),
        });
        const saved = setVoiceConfig({ speech: { voice } });
        changed("voice.speech.voice");
        return voiceId(saved.speech.voice);
      },
    }),
    ...bindTypedSettings({
      schema: VoiceConfigPatchSchema, read: getVoiceConfig, changed,
      // Composite replacements (`customWords`) state the revision they replace.
      revision: () => appConfigRevision(APP_CONFIG_ENTRIES.voice),
      apply(patch) {
        if (patch.autoMuteDuringCalls === false) {
          throw new ProtectedSettingValue(controlMetadata("voice-auto-mute").destination);
        }
        // Turning private announcements off lets titles be heard nearby: only the operator may.
        if (patch.spokenReplies?.privateAnnouncements === false) {
          throw new ProtectedSettingValue(controlMetadata("voice-spoken-replies").destination);
        }
        // Either switch could reveal spoken words on screen. Only the operator may enable it.
        if (patch.spokenReplies?.speakerOverlay || patch.spokenReplies?.liveCaptions) {
          throw new ProtectedSettingValue(controlMetadata("voice-spoken-replies").destination);
        }
        // Playing during a call lets the call hear every reply, and holding muted replies stores
        // their words until cleared: only the operator may choose either. Muting and not holding are open.
        if (patch.spokenReplies?.muteDuringCalls === false || patch.spokenReplies?.holdDuringCalls === true) {
          throw new ProtectedSettingValue(controlMetadata("voice-spoken-replies").destination);
        }
        // The heard log keeps ambient speech as text: only the operator may turn it on.
        if (patch.heardLog === true) {
          throw new ProtectedSettingValue(controlMetadata("voice-heard-log").destination);
        }
        // What operator reply text is stored, and for how long: only the operator may change it.
        if (REPLY_SETTING_IDS.some(id => patch.spokenReplies?.[id] !== undefined)) {
          throw new ProtectedSettingValue(controlMetadata("voice-spoken-replies").destination);
        }
        const wakeWord = wakeWordConfigProblem(patch, voiceStateStore.state().roster);
        if (wakeWord) throw new RefusedSettingValue(wakeWord);
        return setVoiceConfig(patch);
      },
    }, [
      field("voice", "autoMuteDuringCalls", "voice-auto-mute"),
      field("voice", "transcriptStyle", "voice-mode", {
        label: "Live voice transcript style", choices: choices(VoiceConfigSchema.shape.transcriptStyle.unwrap().options),
      }),
      field("voice", "transcriptCorner", "voice-mode", {
        label: "Live voice transcript corner", choices: choices(VoiceConfigSchema.shape.transcriptCorner.unwrap().options),
      }),
      field("voice", "transcriptWords", "voice-mode", { label: "Live voice transcript word limit" }),
      field("voice", "captureSeconds", "voice-capture-duration", {
        choices: VOICE_CAPTURE_SECONDS.map(value => ({ value, label: `${value / 60} min` })),
      }),
      field("voice", "endOfSpeechMs", "voice-end-of-speech"),
      field("voice", "separatorWord", "voice-separator"),
      field("voice", "wakeWordRequired", "voice-wake-word-required", { available: wakeWordAvailable }),
      field("voice", "wakeWord", "voice-wake-word", { available: wakeWordAvailable }),
      field("voice", "cancelWindow.enabled", "voice-cancel-window", { label: "Enable voice cancel window" }),
      field("voice", "cancelWindow.seconds", "voice-cancel-window", { label: "Voice cancel window in seconds" }),
      field("voice", "whenUnsure", "voice-when-unsure", { choices: choices(VOICE_WHEN_UNSURE) }),
      field("voice", "speech.playback", "voice-spoken-replies", { label: "Speak replies aloud" }),
      field("voice", "speech.speedIncrease", "voice-speech-speed"),
      ...([
        ["workStarted", "Work started"],
        ["completionAcknowledgment", "Completion acknowledgment"],
        ["directAnswers", "Direct answers"],
        ["inboxQuestions", "Announce inbox questions aloud"],
        ["reports", "Announce reports aloud"],
        ["privateAnnouncements", "Private inbox announcements"],
        ["sayCallSign", "Always say the agent's call sign"],
        ["holdDuringCalls", "Hold muted replies for after the call"],
      ] as const).map(([id, label]) => field("voice", `spokenReplies.${id}`, "voice-spoken-replies", {
        label, available: () => featureEnabled(VOICE_SPOKEN_REPLIES_FLAG),
      })),
      // Muting gates every spoken line whether or not the Spoken inbox announcements preview is on, so a session can always read it.
      field("voice", "spokenReplies.muteDuringCalls", "voice-spoken-replies", { label: "Mute spoken replies during calls" }),
      field("voice", "spokenReplies.speakerOverlay", "voice-spoken-replies", { label: "Speaker overlay", available: overlayAvailable }),
      field("voice", "spokenReplies.liveCaptions", "voice-spoken-replies", { label: "Live captions", available: overlayAvailable }),
      field("voice", "spokenReplies.scope", "voice-spoken-replies", { label: "Direct answer scope",
        choices: choices(DIRECT_ANSWER_SCOPES), available: () => featureEnabled(VOICE_SPOKEN_REPLIES_FLAG) }),
      field("voice", "spokenReplies.intent", "voice-spoken-replies", { label: "Direct answer intent",
        choices: choices(DIRECT_ANSWER_INTENTS), available: () => featureEnabled(VOICE_SPOKEN_REPLIES_FLAG) }),
      // Readable while replies are filed in the inbox; written only from Settings > Voice, because
      // they decide what operator reply text is stored and how long it is kept (see `apply`).
      field("voice", "spokenReplies.replyFiling", "voice-spoken-replies", { label: "When to file replies in the inbox",
        choices: choices(REPLY_FILING_MODES), available: voiceRepliesAvailable }),
      field("voice", "spokenReplies.replyScope", "voice-spoken-replies", { label: "Which requests file replies in the inbox",
        choices: choices(REPLY_SCOPES), available: voiceRepliesAvailable }),
      field("voice", "spokenReplies.replyRetentionDays", "voice-spoken-replies", { label: "Days to keep replies in the inbox",
        available: voiceRepliesAvailable }),
      field("voice", "spokenReplies.answerLength", "voice-spoken-replies", { label: "Spoken answer length",
        choices: choices(SPOKEN_ANSWER_LEVELS), available: answerLengthAvailable }),
      field("voice", "planFormsByVoice", "voice-plan-forms"),
      field("voice", "focusBringsForward", "voice-focus-bring-forward", { label: "Bring Mission Control forward" }),
      field("voice", "focusSpoken", "voice-focus-spoken", { label: "Say who you focused" }),
      field("voice", "heardLog", "voice-heard-log", { label: "Keep a log of what voice heard" }),
      // The whole list replaces at once, against the voice config's revision, like the dashboard's write.
      field("voice", "customWords", "voice-custom-words", { replacement: "composite",
        available: () => featureEnabled(VOICE_FLAG) && featureEnabled(VOICE_CUSTOM_WORDS_FLAG) }),
      field("voice", "backend", "setup-checks", {
        label: "Voice recognition backend", choices: choices(VOICE_BACKEND_CHOICES),
        available: () => featureEnabled(VOICE_FLAG) && !VOICE_BACKEND_CHOICES.some(value => value === process.env.MISSION_VOICE_BACKEND),
      }),
    ]),
    scalarIntent("voice.inputDevice", "voice-input-device", VoiceConfigSchema.shape.inputDevice.unwrap(), {
      read: () => getVoiceConfig().inputDevice,
      choices: inputDevices,
      apply: inputDevice => {
        const saved = setVoiceConfig({ inputDevice });
        changed("voice.inputDevice");
        return saved.inputDevice;
      },
    }),
    scalarIntent("ui.voice.confirmation", "voice-confirmation", VoiceUiConfigPatchSchema.shape.confirmation, {
      read: () => storedVoiceUi().confirmation,
      // A repeated selection supersedes any placement write still in flight.
      reaffirm: true,
      choices: () => choices(VOICE_CONFIRMATION_PLACEMENTS),
      apply: value => setVoiceConfirmation(value).confirmation,
    }),
    ...VOICE_SURFACE_CATEGORIES.map((category) =>
      scalarIntent(`ui.voice.placements.${category}`, voicePlacementControlId(category), VoiceSurfacePlacementSchema, {
        read: () => resolvedVoicePlacements(storedVoiceUi())[category],
        reaffirm: true,
        available: () => voiceSurfacePlacementActive(),
        choices: () => choices(VOICE_SURFACE_PLACEMENTS),
        apply: value => resolvedVoicePlacements(setVoicePlacements({ [category]: value }))[category],
      })),
    ...VOICE_INDICATOR_IDS.map(id => scalarIntent(`ui.voice.indicators.${id}`, "voice-indicators",
      VoiceIndicatorSelectionSchema.shape.enabled, {
        label: `Show voice indicator on ${id}`,
        read: () => storedVoiceUi().indicators.includes(id),
        apply(enabled) {
          const config = setVoiceIndicator(id, enabled);
          if (!config) throw new InvalidSettingValue();
          return config.indicators.includes(id);
        },
      })),
  ];
}

export function specializedSettings(owners: {
  repoIndex?: (patch: RepoIndexConfigPatch) => RepoIndexConfig;
  away: (patch: AwayConfigPatch) => ReturnType<typeof getAwayConfig>;
}, changed: (key: string) => void = () => {}): SettingDescriptor[] {
  const repoIndex = owners.repoIndex;
  return [
    ...shapingSettings(), ...voiceSettings(changed),
    ...bindTypedSettings({ schema: AwayConfigPatchSchema, read: getAwayConfig, apply: owners.away, changed },
      ["detectStalls", "stallWorkingMinutes", "stallUnfinishedMinutes", "stallEscalationMinutes"].map(id =>
        field("away", id, "away-stalls", { label: `Away ${id}` }))),
    scalarIntent("dispatch.launcher.prompt", "setup-checks", z.boolean(), {
      label: "Offer the home dispatch launcher prompt",
      read: launcherPromptEnabled,
      apply(value) {
        setLauncherPrompt(value);
        return launcherPromptEnabled();
      },
    }),
    ...repoIndex ? bindTypedSettings({
      schema: RepoIndexConfigPatchSchema, read: getRepoIndexConfig, apply: repoIndex, changed,
      revision: () => appConfigRevision(APP_CONFIG_ENTRIES.repoIndex),
    }, [field("repoIndex", "directories", "repository-index-directories", {
      replacement: "composite", available: () => !repositoryIndexEnvironmentOverride(),
    })]) : [],
  ];
}

function effectiveWorkflowDefault(kind: HarnessLaunchedTaskKind, defaults: KindWorkflowDefaults): string | null {
  return taskDefaultWorkflowId(kind, defaults, builtinWorkflowDefaults(), kind === "plan" ? getSkillsDeliveryConfig().planStorage : undefined);
}

export interface WorkflowDefaultSettingsCatalog {
  list(): WorkflowSummary[];
  facts?(workflowId: string): WorkflowFacts | null;
}

export function workflowDefaultSettings(
  workflowCatalog: () => WorkflowDefaultSettingsCatalog | null,
  apply: (patch: WorkflowPolicyPatch) => ReturnType<typeof getWorkflowPolicy>,
  changed: (key: string) => void,
): SettingDescriptor[] {
  return [scalarIntent("workflows.useV2ByDefault", "workflow-default-engine", z.boolean(), {
    label: "Use V2 workflows by default",
    read: v2ByDefault,
    readStored: () => getWorkflowPolicy().useV2ByDefault,
    apply(useV2ByDefault) {
      apply({ useV2ByDefault });
      changed("workflows.useV2ByDefault");
      return v2ByDefault();
    },
  }), ...HARNESS_LAUNCHED_TASK_KINDS.map(kind => scalarIntent(
    `workflows.kindWorkflowDefaults.${kind}`, "task-kind-workflow-defaults", z.string().min(1).max(500).nullable(),
    {
      label: `${TASK_KIND_INFO[kind].label} after-work workflow`,
      available: () => workflowCatalog() !== null,
      read: () => effectiveWorkflowDefault(kind, getWorkflowPolicy().kindWorkflowDefaults),
      readStored: () => {
        const stored = getWorkflowPolicy().kindWorkflowDefaults[kind];
        return stored === undefined ? "$inherit" : stored;
      },
      choices: () => {
        const catalog = workflowCatalog()!;
        return [
          { value: "$inherit", label: "Use the built-in default" },
          { value: null, label: "None" },
          ...catalog.list()
            .filter((workflow) => {
              const facts = catalog.facts?.(workflow.id);
              return facts ? !facts.archived && facts.versionId !== null : workflow.currentVersionId !== null;
            })
            .map((workflow) => ({ value: workflow.id, label: workflow.name })),
        ];
      },
      apply(value) {
        const kindWorkflowDefaults = { ...getWorkflowPolicy().kindWorkflowDefaults };
        if (value === "$inherit") delete kindWorkflowDefaults[kind];
        else kindWorkflowDefaults[kind] = value;
        const saved = apply({ kindWorkflowDefaults });
        changed(`workflows.kindWorkflowDefaults.${kind}`);
        return effectiveWorkflowDefault(kind, saved.kindWorkflowDefaults);
      },
    },
  ))];
}

export function pipelineRuntimeSetting(
  apply: (launchRuntime: PipelineLaunchRuntime) => PipelineLaunchRuntime,
): SettingDescriptor {
  return scalarIntent("pipelines.launchRuntime", "conductor-launch-runtime",
    PipelineRuntimePatchSchema.shape.launchRuntime, {
      read: () => getPipelinesConfig().launchRuntime,
      apply,
    });
}
