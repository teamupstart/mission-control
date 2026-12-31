// Voice addressing (`voice` preview flag): contracts A and B of
// `docs/plans/voice-addressing-for-agents/phased-plan.md`, said once for every side.
//
// Browser-safe: no `node:` import may reach this module. The daemon stores the config and
// computes the state with these schemas and `voiceMode`, the dashboard draws both, the shell
// follows the state, and a listener sends the hello, so none of them can disagree about what a
// field means or which mode a set of facts produces. A phase that needs a new capability id adds it to
// `VOICE_CAPABILITY_IDS` below.

import {
  SpeechVoiceSchema, SpeechHelloSchema, SpeakDirectiveSchema, SpeechSpeedIncreaseSchema,
  VOICE_SPEECH_SPEED_INCREASE, type VoiceSpeechState,
} from "./voice-speech.ts";
import { z } from "zod";
import type { SpokenName } from "./voice-names.ts";
import type { HeardCaptureMode } from "./voice-heard-log.ts";
import type { CallHoldSummary } from "./voice-call-holds.ts";
import { boundedRecord } from "./zod-shapes.ts";
import { SeparatorWordSchema, VOICE_SEPARATOR_DEFAULT } from "./voice-separator.ts";
import { VOICE_WAKE_WORD_DEFAULT, WakeWordSchema, withWakeWord } from "./voice-wake-word.ts";
import { StoredVoiceCustomWordsSchema, VoiceCustomWordListSchema, VoiceListenerVocabularySchema } from "./voice-custom-words.ts";
import { VOICE_FOCUS_PRIORITIES } from "./voice-focus-runtime.ts";
import { VOICE_RESEND_RULES } from "./voice-resend.ts";
import type { VoiceCard } from "./voice-routing.ts";

/** The preview flag for conversations. */
export const VOICE_CONVERSATION_FLAG = "voice-conversation" as const;
export const ConversationMutationSchema = z.object({
  generation: z.uuid(),
  sessionId: z.string().min(1).max(512),
  action: z.enum(["start", "end"]),
}).strict();
export type ConversationMutation = z.infer<typeof ConversationMutationSchema>;

/** A visible proposal pins the exact exchange. A manual edit can precede its
 * snapshot, so it withdraws that review only within the observed call. */
export const ConversationCancellationSchema = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("exchange"), reviewId: z.string().min(1).max(256), exchangeId: z.uuid() }),
  z.strictObject({ scope: z.literal("review"), reviewId: z.string().min(1).max(256), generation: z.uuid() }),
]);
export type ConversationCancellation = z.infer<typeof ConversationCancellationSchema>;

export interface VoiceConversation {
  generation: string;
  mode: "push-to-talk" | "always-on";
  status: "idle" | "connected";
  target: { sessionId: string; name: string } | null;
  question?: { id: string; reviewId: string; phase: "asking" | "listening" | "queued" | "confirming" };
  unavailable: string | null;
}

export const VOICE_FLAG = "voice" as const;

export const VOICE_LOCAL_HOLDS_FLAG = "voice-local-holds" as const;

/**
 * The preview flag for the Always-on first-preview hold: a phrase shows no live words until it
 * holds `VOICE_FIRST_PREVIEW_VOICED_MS` of voiced audio. It changes only what the live preview
 * shows; final decoding, routing and delivery are the same with it on or off.
 */
export const VOICE_FIRST_PREVIEW_HOLD_FLAG = "voice-first-preview-hold" as const;

/**
 * The preview flag for prefix recovery: an utterance the opening-name rule dropped gets a
 * bounded second look past one or two stray leading words ("Um, Steve, check the build."). It
 * routes a clear exact call sign after known filler, asks on an unsure card when the address is
 * plausible, and leaves everything else dropped. Routes that work with it off never change.
 */
export const VOICE_PREFIX_RECOVERY_FLAG = "voice-prefix-recovery" as const;

/**
 * The preview flag for filling the focused card without a call sign. With a question or plan
 * card focused in the dashboard, unnamed speech that no agent's name claims answers that card,
 * as "reply, ..." does. Speech that starts with a call sign is unchanged.
 */
export const VOICE_CARD_FILL_FLAG = "voice-card-fill" as const;

/** Explicit permission to fill registered forms while Voice is on. */
export const VOICE_FORM_FILL_FLAG = "voice-form-fill" as const;

/** The preview flag for independent voice surface placement across screen zones. */
export const VOICE_SURFACE_PLACEMENT_FLAG = "voice-surface-placement" as const;

/**
 * Voiced audio an Always-on phrase must hold before its first live preview, while
 * `VOICE_FIRST_PREVIEW_HOLD_FLAG` is on. 300 ms is the knee the phantom-filler scout measured:
 * most of the false previews gone, for no measured median latency to the first correct preview.
 */
export const VOICE_FIRST_PREVIEW_VOICED_MS = 300;

// ---- contract A: the config ----

/** What happens when routing cannot tell who was addressed: show the candidates, or ask aloud. */
export const VOICE_WHEN_UNSURE = ["show", "ask"] as const;
export type VoiceWhenUnsure = (typeof VOICE_WHEN_UNSURE)[number];

/** Who answers the model step's questions when Voice settings names one. Null means automatic. */
export const VOICE_DECISION_PROVIDERS = ["off", "openai", "jev"] as const;
export type VoiceDecisionProvider = (typeof VOICE_DECISION_PROVIDERS)[number];

/** The listener backends behind the one listener protocol (contract I). */
export const VOICE_BACKENDS = ["fluidaudio", "sherpa-onnx"] as const;
export type VoiceBackend = (typeof VOICE_BACKENDS)[number];
/** The configured backend: one of the two, or `auto` to let the platform choose. */
export const VOICE_BACKEND_CHOICES = ["auto", ...VOICE_BACKENDS] as const;
export type VoiceBackendChoice = (typeof VOICE_BACKEND_CHOICES)[number];

export const VOICE_CAPTURE_SECONDS = [60, 120, 300] as const;
const CaptureSecondsSchema = z.literal(VOICE_CAPTURE_SECONDS);
export const VOICE_END_OF_SPEECH_MS = [500, 800, 1000, 1500, 2000, 3000, 5000] as const;
const EndOfSpeechMsSchema = z.literal(VOICE_END_OF_SPEECH_MS);

/** The bounds on the cancel window's length, in seconds (half-second steps). */
export const VOICE_CANCEL_WINDOW_SECONDS = { min: 0.5, max: 30, step: 0.5 } as const;

/** The preset cancel window lengths Settings > Voice offers, in seconds. */
export const VOICE_CANCEL_WINDOW_CHOICES = [0.5, 1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 30] as const;

const CancelWindowSecondsSchema = z.number()
  .min(VOICE_CANCEL_WINDOW_SECONDS.min)
  .max(VOICE_CANCEL_WINDOW_SECONDS.max)
  .multipleOf(VOICE_CANCEL_WINDOW_SECONDS.step);

/** The input devices every machine offers before a listener lists its own. */
export const VOICE_INPUT_DEVICE_BUILT_IN = "built-in" as const;
export const VOICE_INPUT_DEVICE_SYSTEM_DEFAULT = "system-default" as const;

/** Bounds on the strings the config and the listener carry. */
export const VOICE_LIMITS = {
  chordChars: 64,
  deviceIdChars: 256,
  deviceNameChars: 256,
  devices: 64,
  reasonChars: 500,
  versionChars: 32,
} as const;

const ChordSchema = z.string().trim().min(1).max(VOICE_LIMITS.chordChars);

const CancelWindowSchema = z.object({
  enabled: z.boolean().default(true),
  seconds: CancelWindowSecondsSchema.default(4),
}).prefault({});

/** Which operator messages may receive a spoken answer. */
export const DIRECT_ANSWER_SCOPES = ["explicit", "addressed"] as const;
export type DirectAnswerScope = (typeof DIRECT_ANSWER_SCOPES)[number];

/** Within addressed spoken messages: genuine questions only, or anything inviting a reply. */
export const DIRECT_ANSWER_INTENTS = ["questions", "invitations"] as const;
export type DirectAnswerIntent = (typeof DIRECT_ANSWER_INTENTS)[number];

/**
 * When a reply to a voice request is filed in the inbox's Replies section
 * (`voice-inbox-replies`): only when it was not fully spoken, or every time.
 */
export const REPLY_FILING_MODES = ["unspoken", "always"] as const;
export type ReplyFilingMode = (typeof REPLY_FILING_MODES)[number];

/**
 * Which requests can file a Reply: those delivered by voice (the default); those plus typed requests
 * whose start or final line was spoken; or every delivered operator request with a confirmed final.
 */
export const REPLY_SCOPES = ["voice", "voice-and-cued", "all"] as const;
export type ReplyScope = (typeof REPLY_SCOPES)[number];

/** How many whole days a Reply's stored text is kept, counted from filing, handled or not. */
export const REPLY_RETENTION_DAYS = { min: 1, max: 30, default: 7 } as const;

/**
 * How long a spoken answer may be (`voice-answer-length`): today's brief takeaway, or an answer the
 * agent writes for listening at up to five or about ten sentences. Ordered shortest first.
 */
export const SPOKEN_ANSWER_LEVELS = ["brief", "detailed", "extended"] as const;
export type SpokenAnswerLevel = (typeof SPOKEN_ANSWER_LEVELS)[number];

const spokenReplyFields = {
  workStarted: z.boolean(),
  completionAcknowledgment: z.boolean(),
  directAnswers: z.boolean(),
  scope: z.enum(DIRECT_ANSWER_SCOPES),
  intent: z.enum(DIRECT_ANSWER_INTENTS),
  inboxQuestions: z.boolean(),
  reports: z.boolean(),
  privateAnnouncements: z.boolean(),
  /** Start every line a session or resident speaks with its call sign (`withCallSign`). */
  sayCallSign: z.boolean(),
  speakerOverlay: z.boolean(),
  liveCaptions: z.boolean(),
  /**
   * "Mute spoken replies during calls". On, nothing a session, a resident or Mission Control would
   * say is spoken while a call is detected. Off, every line plays during a call exactly as it does
   * outside one, so the call can hear it. It is a separate switch from `autoMuteDuringCalls`,
   * which mutes the listener.
   */
  muteDuringCalls: z.boolean(),
  /**
   * "Hold muted replies for after the call": while `muteDuringCalls` is on, keep every line a
   * session or resident would speak in the held list (`src/server/voice/call-holds.ts`) to play
   * after the call, instead of dropping it. Always false while `muteDuringCalls` is off: playing
   * during a call and queueing for after it are exclusive (`normalizeCallReplies`). The key
   * predates `muteDuringCalls`, when it was the one "Hold spoken replies during calls" switch.
   */
  holdDuringCalls: z.boolean(),
  replyFiling: z.enum(REPLY_FILING_MODES),
  replyScope: z.enum(REPLY_SCOPES),
  replyRetentionDays: z.int().min(REPLY_RETENTION_DAYS.min).max(REPLY_RETENTION_DAYS.max),
  /** Spoken answer length (`voice-answer-length`): how long a direct answer spoken aloud may be. */
  answerLength: z.enum(SPOKEN_ANSWER_LEVELS),
};

/**
 * The one place the old single switch becomes the pair. A stored object with no `muteDuringCalls`
 * key predates it: its `holdDuringCalls` meant "keep what a call silences" when on, and, off,
 * "drop it" - which the operator read as "play during calls". On becomes mute and hold; off becomes
 * play. The key's presence decides, never its value, because every voice write stores the whole
 * object, so most stored rows carry `holdDuringCalls` whether or not anyone chose it.
 */
export function migrateCallReplies(stored: unknown): unknown {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return stored;
  const object = stored as Record<string, unknown>;
  if ("muteDuringCalls" in object || typeof object.holdDuringCalls !== "boolean") return stored;
  return { ...object, muteDuringCalls: object.holdDuringCalls };
}

/** Playing during a call and holding for after it cannot both be stored: muting off means nothing is held. */
function normalizeCallReplies<T extends { muteDuringCalls: boolean; holdDuringCalls: boolean }>(replies: T): T {
  return replies.muteDuringCalls || !replies.holdDuringCalls ? replies : { ...replies, holdDuringCalls: false };
}

/** Why holding replies for after a call cannot be on while they play during it. */
export const HOLD_NEEDS_MUTE_REASON = "Holding replies for after the call needs muting during calls. Turn on Mute spoken replies during calls first.";

/**
 * Why a change would ask for play and queue together, or null. A patch that turns holding on is
 * refused when muting is, or becomes, off: a refusal, never a silent drop of the hold, so a caller
 * is told the value it asked for cannot be stored.
 */
export function callRepliesConflict(
  stored: Pick<VoiceConfig["spokenReplies"], "muteDuringCalls">,
  patch: { muteDuringCalls?: boolean; holdDuringCalls?: boolean } | undefined,
): string | null {
  if (patch?.holdDuringCalls !== true) return null;
  return (patch.muteDuringCalls ?? stored.muteDuringCalls) ? null : HOLD_NEEDS_MUTE_REASON;
}

const SpokenRepliesObject = z.object(spokenReplyFields).extend({
  workStarted: spokenReplyFields.workStarted.default(false),
  completionAcknowledgment: spokenReplyFields.completionAcknowledgment.default(false),
  directAnswers: spokenReplyFields.directAnswers.default(true),
  scope: spokenReplyFields.scope.default("addressed"),
  intent: spokenReplyFields.intent.default("questions"),
  inboxQuestions: spokenReplyFields.inboxQuestions.default(true),
  reports: spokenReplyFields.reports.default(true),
  privateAnnouncements: spokenReplyFields.privateAnnouncements.default(false),
  sayCallSign: spokenReplyFields.sayCallSign.default(false),
  speakerOverlay: spokenReplyFields.speakerOverlay.default(true),
  liveCaptions: spokenReplyFields.liveCaptions.default(false),
  muteDuringCalls: spokenReplyFields.muteDuringCalls.default(true),
  holdDuringCalls: spokenReplyFields.holdDuringCalls.default(true),
  replyFiling: spokenReplyFields.replyFiling.default("unspoken"),
  replyScope: spokenReplyFields.replyScope.default("voice"),
  replyRetentionDays: spokenReplyFields.replyRetentionDays.default(REPLY_RETENTION_DAYS.default),
  answerLength: spokenReplyFields.answerLength.default("brief"),
});
const SpokenRepliesSchema = z.preprocess(migrateCallReplies, SpokenRepliesObject.transform(normalizeCallReplies)).prefault({});

const TranscriptStyle = z.enum(["card", "capsule"]);
const TranscriptCorner = z.enum(["bottom-right", "bottom-left"]);
export const TranscriptSampleSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("ready") }),
  z.object({ phase: z.literal("audio"), onset: z.int().nonnegative() }),
  z.object({ phase: z.literal("words"), onset: z.int().nonnegative(), text: z.string().trim().min(1).max(4096), final: z.literal(true).optional() }),
]);
export type TranscriptSample = z.infer<typeof TranscriptSampleSchema>;

// A header keeps the hello body compatible with daemons that validate it strictly.
export const VOICE_FORM_CAPTURE_HEADER = "x-voice-form-capture";
export const VOICE_FORM_CAPTURE_VERSION = "1";
export const VOICE_FORM_ONSET_HEADER = "x-voice-form-onset-us";
const FormHostUs = z.int().nonnegative();
const FormCaptureFields = {
  stream: z.uuid(), onsetUs: FormHostUs, atUs: FormHostUs, sequence: z.int().positive(),
};
export const VoiceFormActivitySchema = z.discriminatedUnion("phase", [
  z.strictObject({ ...FormCaptureFields, phase: z.enum(["start", "pause", "invalidated"]) }),
  z.strictObject({ ...FormCaptureFields, phase: z.literal("words"), text: z.string().trim().min(1).max(16_384) }),
]);
export type VoiceFormActivity = z.infer<typeof VoiceFormActivitySchema>;
const VoiceFormCheckSchema = z.strictObject({
  id: z.uuid(), revision: z.string().min(1), openedUs: FormHostUs, deadlineUs: FormHostUs,
});
export type VoiceFormCheck = z.infer<typeof VoiceFormCheckSchema>;
export const VOICE_FORM_COVERAGE_ACK_TIMEOUT_MS = 5000;
export const VoiceFormCoverageSchema = z.strictObject({
  ...VoiceFormCheckSchema.shape, stream: z.uuid(),
  coverage: z.strictObject({ fromUs: FormHostUs, throughUs: FormHostUs }).nullable(),
});
export type VoiceFormCoverage = z.infer<typeof VoiceFormCoverageSchema>;
export const TRANSCRIPT_WORD_LIMIT = 100;
const TranscriptWords = z.int().min(1).max(TRANSCRIPT_WORD_LIMIT);
export function transcriptTail(text: string, limit = TRANSCRIPT_WORD_LIMIT): string {
  return text.trim().split(/\s+/u).slice(-limit).join(" ");
}
const ListeningModeSchema = z.enum(["always-on", "push-to-talk"]);

/**
 * Voice settings, the `voice` app-config entry. Every field contract A names, with its default.
 *
 * Tolerant on read, like the rest of `app_config`: a key an older build never wrote parses to its
 * default, so no migration is owed when a later phase starts reading one. The patch schema below
 * is strict, so a bad write is a 400 rather than a stored default.
 */
export const VoiceConfigSchema = z.object({
  listeningMode: ListeningModeSchema.default("always-on"),
  /** Manual mute in Always-on mode. Operational: a restore leaves it alone. */
  muted: z.boolean().default(false),
  /**
   * Shared system-wide shortcut for manual mute or held capture, or null for none.
   */
  hotkey: ChordSchema.nullable().default("cmd+ctrl+alt+v"),
  autoMuteDuringCalls: z.boolean().default(true),
  showTranscript: z.boolean().default(true),
  transcriptWords: TranscriptWords.default(50),
  transcriptStyle: TranscriptStyle.default("capsule"),
  transcriptCorner: TranscriptCorner.default("bottom-right"),
  /** How long a routed message waits for "cancel" before it is delivered. */
  cancelWindow: CancelWindowSchema,
  captureSeconds: CaptureSecondsSchema.default(300),
  endOfSpeechMs: EndOfSpeechMsSchema.default(2000),
  /** The standalone word that splits one Always-on capture into separate messages. */
  separatorWord: SeparatorWordSchema.default(VOICE_SEPARATOR_DEFAULT).catch(VOICE_SEPARATOR_DEFAULT),
  /** With the `voice-wake-word` preview on: Always-on speech is ignored unless it starts with the wake word. */
  wakeWordRequired: z.boolean().default(false),
  /** Kept when the switch or the flag is off. A word this build cannot read falls back to the default. */
  wakeWord: WakeWordSchema.default(VOICE_WAKE_WORD_DEFAULT).catch(VOICE_WAKE_WORD_DEFAULT),
  speech: z.object({
    voice: SpeechVoiceSchema.nullable().default(null),
    /** Whether a listener that can play speech may speak samples and questions aloud. */
    playback: z.boolean().default(true),
    speedIncrease: SpeechSpeedIncreaseSchema.default(VOICE_SPEECH_SPEED_INCREASE.default),
  }).prefault({}),
  /**
   * What sessions and residents may announce aloud while the `voice-spoken-replies` preview is on.
   * Inbox questions and reports start on; private announcements say only that something arrived.
   */
  spokenReplies: SpokenRepliesSchema,
  whenUnsure: z.enum(VOICE_WHEN_UNSURE).default("show"),
  /** Whether speech may fill a plan-decision form. Voice stays on elsewhere when this is off. */
  planFormsByVoice: z.boolean().default(true),
  /**
   * "Bring Mission Control forward": a voice focus may take focus from another app. Off, the
   * conversation is prepared behind it and a notice says to switch (plan D6).
   */
  focusBringsForward: z.boolean().default(false),
  /** "Say who you focused": a voice focus speaks one short line in Mission Control's voice (D11). */
  focusSpoken: z.boolean().default(true),
  /**
   * Whether the text of what voice heard is kept on this machine for seven days (the heard log,
   * `src/server/voice/heard-log.ts`). Never audio. On by default: the operator asked for it.
   */
  heardLog: z.boolean().default(true),
  /** `built-in`, `system-default`, or a device id from a listener's hello. */
  inputDevice: z.string().trim().min(1).max(VOICE_LIMITS.deviceIdChars).default(VOICE_INPUT_DEVICE_BUILT_IN),
  conversationRouting: z.boolean().default(false),
  /** Null means automatic: the first key present, in the order contract E fixes. */
  decisionProvider: z.enum(VOICE_DECISION_PROVIDERS).nullable().default(null),
  backend: z.enum(VOICE_BACKEND_CHOICES).default("auto"),
  /**
   * Custom words (`voice-custom-words` preview): words voice writes correctly, each with the forms
   * speech-to-text writes it as. Stays on this machine; see `src/shared/voice-custom-words.ts`.
   */
  customWords: StoredVoiceCustomWordsSchema,
});
export type VoiceConfig = z.infer<typeof VoiceConfigSchema>;

export const VOICE_CONFIG_DEFAULTS: VoiceConfig = Object.freeze(VoiceConfigSchema.parse({}));

/**
 * One change to the voice config. Top-level fields replace; `cancelWindow` merges per key, so a
 * switch in one window and a length in another commute.
 */
export const VoiceConfigPatchSchema = z.object({
  listeningMode: ListeningModeSchema,
  muted: z.boolean(),
  hotkey: ChordSchema.nullable(),
  autoMuteDuringCalls: z.boolean(),
  showTranscript: z.boolean(),
  transcriptWords: TranscriptWords,
  transcriptStyle: TranscriptStyle,
  transcriptCorner: TranscriptCorner,
  captureSeconds: CaptureSecondsSchema,
  endOfSpeechMs: EndOfSpeechMsSchema,
  separatorWord: SeparatorWordSchema,
  wakeWordRequired: z.boolean(),
  wakeWord: WakeWordSchema,
  cancelWindow: z.object({
    enabled: z.boolean(),
    seconds: CancelWindowSecondsSchema,
  }).partial().strict(),
  speech: z.object({
    voice: SpeechVoiceSchema.nullable(), playback: z.boolean(), speedIncrease: SpeechSpeedIncreaseSchema,
  }).partial().strict(),
  spokenReplies: z.strictObject(spokenReplyFields).partial(),
  whenUnsure: z.enum(VOICE_WHEN_UNSURE),
  planFormsByVoice: z.boolean(),
  focusBringsForward: z.boolean(),
  focusSpoken: z.boolean(),
  heardLog: z.boolean(),
  inputDevice: z.string().trim().min(1).max(VOICE_LIMITS.deviceIdChars),
  conversationRouting: z.boolean(),
  decisionProvider: z.enum(VOICE_DECISION_PROVIDERS).nullable(),
  backend: z.enum(VOICE_BACKEND_CHOICES),
  /** The whole list: a write replaces it. */
  customWords: VoiceCustomWordListSchema,
}).partial().strict().refine((patch) => Object.keys(patch).length > 0, { message: "empty voice config update" });
export type VoiceConfigPatch = z.infer<typeof VoiceConfigPatchSchema>;

// Allow the existing one-minute delayed reservation to complete within a single edit.
export const VOICE_PROVIDER_EDIT_TIMEOUT_MS = 75_000;
export const VoiceProviderGestureSchema = z.object({ group: z.uuid(), order: z.int().positive() }).strict();
export const VoiceProviderIntentSchema = z.object({
  writer: z.uuid(),
  observedRevision: z.string().min(1).max(80),
  expiresAt: z.int().positive().optional(),
  optOut: z.boolean().optional(),
  edit: z.int().positive().optional(),
  gesture: VoiceProviderGestureSchema.optional(),
  observedIntent: z.string().min(1).max(128).optional(),
  unchangedSince: z.string().min(1).max(80).optional(),
}).strict();
export type VoiceProviderIntent = z.infer<typeof VoiceProviderIntentSchema>;

/** Apply a patch over a config: fields replace, and `cancelWindow` merges per key. */
export function applyVoiceConfigPatch(config: VoiceConfig, patch: VoiceConfigPatch): VoiceConfig {
  return VoiceConfigSchema.parse({
    ...config,
    ...patch,
    speech: { ...config.speech, ...patch.speech },
    spokenReplies: { ...config.spokenReplies, ...patch.spokenReplies },
    cancelWindow: { ...config.cancelWindow, ...patch.cancelWindow },
  });
}

/** `POST /api/voice/mute`. */
export const VoiceMuteRequestSchema = z.union([
  z.object({ muted: z.boolean() }).strict(),
  z.object({ toggle: z.literal(true) }).strict(),
]);

/** Where a routed message's confirmation card appears (Phases 6 and 12). */
export const VOICE_CONFIRMATION_PLACEMENTS = ["pill", "toast", "popover"] as const;
export type VoiceConfirmationPlacement = (typeof VOICE_CONFIRMATION_PLACEMENTS)[number];

/** Independent on-screen placement groups behind the `voice-surface-placement` preview. */
export const VOICE_SURFACE_CATEGORIES = ["countdown", "notices", "picker"] as const;
export type VoiceSurfaceCategory = (typeof VOICE_SURFACE_CATEGORIES)[number];

/** Canonical Settings control id for each independent voice surface placement category. */
export function voicePlacementControlId(category: VoiceSurfaceCategory): `voice-placement-${VoiceSurfaceCategory}` {
  return `voice-placement-${category}`;
}

/** All six screen/shell positions each voice surface group may choose. */
export const VOICE_SURFACE_PLACEMENTS = [
  "top-left",
  "top-center",
  "top-right",
  "bottom-left",
  "bottom-right",
  "tray-popover",
] as const;
export type VoiceSurfacePlacement = (typeof VOICE_SURFACE_PLACEMENTS)[number];

/** Strict write enum: invalid placement values fail validation with HTTP 400. */
export const VoiceSurfacePlacementSchema = z.enum(VOICE_SURFACE_PLACEMENTS);

/** Strict partial write patch: rejects empty objects, unknown keys, and invalid values with HTTP 400. */
export const VoiceSurfacePlacementsPatchSchema = z.object({
  countdown: VoiceSurfacePlacementSchema.optional(),
  notices: VoiceSurfacePlacementSchema.optional(),
  picker: VoiceSurfacePlacementSchema.optional(),
}).strict().refine((patch) => Object.keys(patch).length > 0, {
  message: "At least one surface placement is required.",
});
export type VoiceSurfacePlacementsPatch = z.infer<typeof VoiceSurfacePlacementsPatchSchema>;

const StoredVoiceSurfacePlacementSchema = VoiceSurfacePlacementSchema.default("top-center").catch("top-center");

/** Lenient persisted-read schema: unknown future stored values degrade safely to top-center on downgrade. */
export const VoiceSurfacePlacementsSchema = z.object({
  countdown: StoredVoiceSurfacePlacementSchema,
  notices: StoredVoiceSurfacePlacementSchema,
  picker: StoredVoiceSurfacePlacementSchema,
});
export type VoiceSurfacePlacements = z.infer<typeof VoiceSurfacePlacementsSchema>;

const StrictVoiceSurfacePlacementsSchema = z.object({
  countdown: VoiceSurfacePlacementSchema,
  notices: VoiceSurfacePlacementSchema,
  picker: VoiceSurfacePlacementSchema,
}).strict();

export function legacyPlacementToSurface(placement: VoiceConfirmationPlacement): VoiceSurfacePlacement {
  switch (placement) {
    case "pill": return "top-center";
    case "toast": return "bottom-right";
    case "popover": return "tray-popover";
  }
}

export function surfaceToLegacyPlacement(placement: VoiceSurfacePlacement): VoiceConfirmationPlacement {
  switch (placement) {
    case "top-center": return "pill";
    case "tray-popover": return "popover";
    case "top-left":
    case "top-right":
    case "bottom-left":
    case "bottom-right":
      return "toast";
  }
}

/** Build a uniform 3-surface placement map from a legacy confirmation placement. */
export function uniformVoicePlacements(confirmation: VoiceConfirmationPlacement): VoiceSurfacePlacements {
  const uniform = legacyPlacementToSurface(confirmation);
  return { countdown: uniform, notices: uniform, picker: uniform };
}

/** Resolve all three surface placements, deriving uniform values from legacy `confirmation` when absent. */
export function resolvedVoicePlacements(voice: Pick<VoiceUiConfig, "confirmation" | "placements">): VoiceSurfacePlacements {
  if (voice.placements) return { ...voice.placements };
  return uniformVoicePlacements(voice.confirmation);
}

const VOICE_NOTICE_CANCELLED_REASONS: ReadonlySet<string> = new Set([
  "not-sent",
  "capture-limit",
  "focus-notice",
  "question-notice",
  "form-not-open",
  "form-incomplete",
  ...VOICE_RESEND_RULES,
]);

/**
 * Canonical urgency rank for each voice surface category, tied to `VOICE_FOCUS_PRIORITIES`
 * so stack collision priority, compact-lane ordering, and cross-window focus share one scale.
 */
export const VOICE_SURFACE_CATEGORY_PRIORITY: Record<VoiceSurfaceCategory, number> = {
  countdown: VOICE_FOCUS_PRIORITIES.pending,
  picker: VOICE_FOCUS_PRIORITIES.unsure,
  notices: VOICE_FOCUS_PRIORITIES.settled,
};

/** Classify a voice card into one of the three independent surface placement groups. */
export function voiceCardSurfaceCategory(
  card: Pick<VoiceCard, "state" | "reason" | "parts" | "candidates">,
): VoiceSurfaceCategory {
  if (
    card.state === "unsure"
    || card.state === "resolving"
    || card.state === "held"
    || card.parts.some((part) => part.outcome === "held")
  ) {
    return "picker";
  }
  if (
    card.state === "failed"
    || card.state === "not-running"
    || (card.state === "cancelled" && (
      VOICE_NOTICE_CANCELLED_REASONS.has(card.reason)
      || (card.reason === "unaddressed-hold" && card.candidates.length === 0)
    ))
  ) {
    return "notices";
  }
  return "countdown";
}

export type VoiceInWindowZone = "top-left" | "top-center" | "top-right" | "bottom-left" | "bottom-right";
export type EffectiveVoicePlacement =
  | { kind: "floating"; surface: "pill" | "popover" }
  | { kind: "in-window"; zone: VoiceInWindowZone };

/** Resolve a saved surface placement into its floating surface or in-window zone for the active shell. */
export function resolveEffectivePlacement(
  placement: VoiceSurfacePlacement,
  desktopFloating: boolean,
): EffectiveVoicePlacement {
  if (placement === "top-center") {
    return desktopFloating ? { kind: "floating", surface: "pill" } : { kind: "in-window", zone: "top-center" };
  }
  if (placement === "tray-popover") {
    return desktopFloating ? { kind: "floating", surface: "popover" } : { kind: "in-window", zone: "top-right" };
  }
  return { kind: "in-window", zone: placement };
}

/** The in-window indicators Phase 7 draws, each mounted while its id is listed. */
export const VOICE_INDICATOR_IDS = ["status-line", "topbar", "floating", "edge", "composer"] as const;
export type VoiceIndicatorId = (typeof VOICE_INDICATOR_IDS)[number];
/** Revisions are comparable within one daemon. A reconnect snapshot identifies a restart. */
export const VoiceRevisionSchema = z.object({ source: z.string(), revision: z.number().int().nonnegative() });
export type VoiceRevision = z.infer<typeof VoiceRevisionSchema>;
export const VoiceIndicatorSelectionSchema = z.object({
  id: z.enum(VOICE_INDICATOR_IDS),
  enabled: z.boolean(),
}).strict();

/**
 * The bound on `ui.voice.indicators`, far above the five ids that exist. Raised from 32 to 34
 * for schema 154 so migrating any valid pre-154 list enables `status-line` and `edge` without
 * discarding any unrelated stored indicator id.
 */
export const VOICE_INDICATORS_MAX = 34;

export const VOICE_UI_DEFAULTS = Object.freeze({
  confirmation: "toast" as VoiceConfirmationPlacement,
  indicators: Object.freeze(["status-line", "edge"]) as readonly string[],
});

/**
 * `ui.voice`, this dashboard's half of contract A. `confirmation` is `.catch`, like `skin`, so a
 * placement a newer build adds reads as the default after a downgrade. Indicator ids are not
 * validated, for the reason `hiddenDisplayItems` gives: an id a later build retires stays
 * readable and simply mounts nothing.
 */
export const VoiceUiConfigSchema = z.object({
  confirmation: z.enum(VOICE_CONFIRMATION_PLACEMENTS)
    .default(VOICE_UI_DEFAULTS.confirmation)
    .catch(VOICE_UI_DEFAULTS.confirmation),
  indicators: z.array(z.string().min(1).max(64)).max(VOICE_INDICATORS_MAX).default([...VOICE_UI_DEFAULTS.indicators]),
  placements: VoiceSurfacePlacementsSchema.optional().catch(undefined),
}).prefault({});
export type VoiceUiConfig = z.infer<typeof VoiceUiConfigSchema>;

/** The strict write form: an unknown placement is a 400, never a stored default. */
export const VoiceUiConfigPatchSchema = z.object({
  confirmation: z.enum(VOICE_CONFIRMATION_PLACEMENTS),
  indicators: z.array(z.string().min(1).max(64)).max(VOICE_INDICATORS_MAX),
  placements: StrictVoiceSurfacePlacementsSchema.optional(),
  expectedVersion: VoiceRevisionSchema.optional(),
}).strict();

// ---- contract B: the state ----

export const VOICE_MODES = ["off", "unavailable", "listening", "muted", "auto-muted", "push-to-talk", "waiting-for-key"] as const;
export type VoiceMode = (typeof VOICE_MODES)[number];

/**
 * How speech heard in each voice mode was captured, as the heard log records it: null where voice
 * does not capture. Keyed by every mode, so a new mode is a type error here until it is mapped.
 */
const HEARD_CAPTURE_MODE_BY_VOICE_MODE: Record<VoiceMode, HeardCaptureMode | null> = {
  off: null,
  unavailable: null,
  listening: "always-on",
  muted: null,
  "auto-muted": "push-to-talk",
  "push-to-talk": "push-to-talk",
  "waiting-for-key": "push-to-talk",
};

/** The capture mode of speech heard in `mode`. A capture held on the key is Push-to-talk in any mode. */
export function heardCaptureMode(mode: VoiceMode, held = false): HeardCaptureMode | null {
  return held ? "push-to-talk" : HEARD_CAPTURE_MODE_BY_VOICE_MODE[mode];
}

export function awaitingVoiceHold(mode: VoiceMode): boolean {
  return mode === "auto-muted" || mode === "waiting-for-key";
}

export function voiceCaptures(mode: VoiceMode): boolean {
  return mode === "listening" || mode === "push-to-talk";
}

/** Older snapshots omit the listener's permission. Only an explicit report can block speech here. */
export function listenerMicrophoneBlocked(state: Pick<VoiceState, "listenerMicrophone"> | null): boolean {
  return state?.listenerMicrophone !== undefined && state.listenerMicrophone !== "granted";
}

/**
 * Whether the shortcut may open the listener's microphone over the private pipe. Only dedicated
 * Push-to-talk publishes a policy, and a hold there captures during a call, as a daemon-directed
 * hold does: call auto-mute applies to Always-on, even when the preference was set in Push-to-talk.
 */
export function localHoldAllowed(state: Pick<VoiceState, "mode" | "localHoldPolicy">): boolean {
  return !!state.localHoldPolicy && (state.mode === "waiting-for-key" || state.mode === "push-to-talk");
}

/**
 * Why a dedicated Push-to-talk hold that the desktop reports down has no capture the daemon will
 * accept: `grant` the hold's grant was withdrawn or never covered this press, `speaker` a spoken
 * reply still holds the speaker, `listener` no listener reading is fresh enough to serve the hold,
 * `microphone` the listener has no microphone access.
 */
export const VOICE_HOLD_BLOCKS = ["grant", "speaker", "listener", "microphone"] as const;
export type VoiceHoldBlock = (typeof VOICE_HOLD_BLOCKS)[number];

/** How to send words Recently heard kept from a hold that was not sent: the spoken resend command. */
export const VOICE_RESEND_INSTRUCTION = voiceResendInstruction();

/** The same instruction for Always-on speech, which needs the wake word while one is required. */
export function voiceResendInstruction(wakeWord?: string): string {
  return `Say “${withWakeWord("send that to", wakeWord)}” and a name to resend it.`;
}

/** How to try again when nothing of a hold was kept. */
export const VOICE_SAY_IT_AGAIN = "Say it again.";

/**
 * Why a hold a change ended was not sent, one sentence per cause: `speaker` a spoken reply taking the
 * speaker while the key was down, `grant` any other change while it was down, and `released` a change
 * after key-up, before the words could be delivered. Each notice is its stem and one instruction, so
 * the same event reads the same way whether or not its words were kept.
 */
export const VOICE_HOLD_NOT_SENT_STEM = {
  grant: "Not sent: voice capture changed during this hold.",
  speaker: "Not sent: a spoken reply started during this hold.",
  released: "Not sent: voice capture changed before this message could be delivered.",
} as const;

/**
 * What Recently heard says for such a hold when the listener posted the words it had heard: they are
 * kept, so the notice points to the resend command, not to saying them again.
 */
export const VOICE_HOLD_KEPT_TEXT = {
  grant: `${VOICE_HOLD_NOT_SENT_STEM.grant} ${VOICE_RESEND_INSTRUCTION}`,
  speaker: `${VOICE_HOLD_NOT_SENT_STEM.speaker} ${VOICE_RESEND_INSTRUCTION}`,
  released: `${VOICE_HOLD_NOT_SENT_STEM.released} ${VOICE_RESEND_INSTRUCTION}`,
} as const;

/**
 * What the indicator says during such a hold (`now`), and what Recently heard says after it when
 * nothing of the hold was kept (`notSent`). The indicator says how to try again: a dedicated hold waits
 * for the key after release, so it says to press and hold again.
 */
export const VOICE_HOLD_BLOCK_TEXT: Record<VoiceHoldBlock, { now: string; notSent: string }> = {
  grant: {
    now: "Voice capture changed during this hold. Release, then press and hold again.",
    notSent: `${VOICE_HOLD_NOT_SENT_STEM.grant} ${VOICE_SAY_IT_AGAIN}`,
  },
  speaker: {
    now: "Waiting for the spoken reply to stop.",
    notSent: "Not sent: a spoken reply held the speaker for this whole hold. Say it again.",
  },
  listener: {
    now: "The voice listener is not ready.",
    notSent: "Not sent: the voice listener was not ready during this hold. Say it again.",
  },
  microphone: {
    now: "The voice listener has no microphone access.",
    notSent: "Not sent: the microphone was not available during this hold. Say it again.",
  },
};

/**
 * After key-up, how long the daemon waits for the listener's own outcome for a hold it could not
 * authorize (a post or a drop report) before it records the hold as not sent itself. Open dictation
 * extends the wait, up to the hold limit plus `VOICE_DICTATION_HANDOFF_GRACE_MS`.
 */
export const VOICE_HOLD_NOT_SENT_GRACE_MS = 1500;

/**
 * Whether cards title agents by the names a person says to them: while Always-on listens, and in
 * Push-to-talk between holds as well as during one, since the next hold may address any of them.
 * A hold during an Always-on call auto-mute also reads `push-to-talk`, but only the dedicated mode
 * carries a `pushToTalkSession`: muted, auto-muted (even while that hold is down), unavailable and
 * off keep the ordinary names.
 */
export function voiceCardsShowSpokenNames(state: Pick<VoiceState, "mode" | "pushToTalkSession"> | null | undefined): boolean {
  return state?.mode === "listening" || state?.mode === "waiting-for-key" ||
    (state?.mode === "push-to-talk" && !!state.pushToTalkSession);
}

/**
 * Whether a session card draws its call sign beside its title, in the operator's
 * `callSignCardStyle`: while Always-on listens, and while the dedicated Push-to-talk shortcut is
 * held. The card always keeps the session's own title. Between holds, and while muted, auto-muted
 * (even while a call hold is down), unavailable or off, it draws no call sign. Resident cards are
 * not affected.
 */
export function voiceCardsShowCallSigns(state: Pick<VoiceState, "mode" | "pushToTalkSession"> | null | undefined): boolean {
  return state?.mode === "listening" || (state?.mode === "push-to-talk" && !!state.pushToTalkSession);
}

export const VoiceHoldLimitMsSchema = z.int32().positive();

// Consecutive parts can share one capture grant. Each physical start still identifies the audible part.
export const ConversationPlaybackSchema = z.strictObject({
  generation: z.uuid(), grant: z.uuid(), part: z.int().positive(), startedUs: z.int().positive(),
});
export const ConversationFinishSchema = ConversationPlaybackSchema.extend({ finishedUs: z.int().positive() });
export type ConversationFinish = z.infer<typeof ConversationFinishSchema>;
export const ConversationInterruptionSchema = ConversationPlaybackSchema.extend({
  onsetUs: z.int().positive(), stoppedUs: z.int().positive(),
});
export type ConversationPlayback = z.infer<typeof ConversationPlaybackSchema>;
export type ConversationInterruption = z.infer<typeof ConversationInterruptionSchema>;

export const VoiceListenerDirectiveSchema = z.object({
  conversation: z.strictObject({
    generation: z.uuid(), overlap: z.strictObject({ job: z.string().min(1), part: z.int().positive(), grant: z.uuid() }).optional(),
    // Only unconfirmed samples from this ordinary grant may cross the speaker pause.
    leadIn: z.strictObject({ job: z.string().min(1), from: z.uuid() }).optional(),
  }).optional(),
  localHold: z.object({ session: z.uuid(), grant: z.uuid(), holdLimitMs: VoiceHoldLimitMsSchema.optional() }).optional(),
  speak: SpeakDirectiveSchema.nullable().default(null),
  capture: z.boolean(),
  roster: z.array(z.string()),
  inputDevice: z.string(),
  captureSeconds: CaptureSecondsSchema.optional(),
  endOfSpeechMs: EndOfSpeechMsSchema.optional(),
  /**
   * The Always-on separator word, present only for automatic capture. The daemon splits at it;
   * a listener must not rewrite it into a spoken name when it opens a capture.
   */
  separator: z.string().min(1).optional(),
  /**
   * The wake word, present only for automatic capture while Always-on speech needs it. The daemon
   * looks for it; a listener corrects a misheard agent name after it and never rewrites the word itself.
   */
  wakeWord: z.string().min(1).optional(),
  /**
   * Voiced milliseconds an Always-on phrase must hold before its first live preview, present only
   * while `VOICE_FIRST_PREVIEW_HOLD_FLAG` is on. A listener that ignores it previews as before.
   */
  firstPreviewVoicedMs: z.number().int().positive().optional(),
  /**
   * The operator's custom words, present only while `VOICE_CUSTOM_WORDS_FLAG` is on, the list is
   * not empty and the listener's hello sets `boostsVocabulary`. A listener that ignores it decodes
   * as before; the daemon's exact replacements apply either way.
   */
  vocabulary: VoiceListenerVocabularySchema.optional(),
  pauseMs: z.number().nullable().optional(),
  captureRevision: z.string().min(1).optional(),
  formCapture: z.strictObject({ stream: z.uuid(), check: VoiceFormCheckSchema.optional() }).optional(),
  revision: z.string().min(1),
});
export type VoiceListenerDirective = z.infer<typeof VoiceListenerDirectiveSchema>;

/**
 * Why voice is unavailable, in the order they are reported.
 *
 * - `listener`: no hello in the last `VOICE_HELLO_LAPSE_MS`;
 * - `model`: the listener's hello says no model is loaded;
 * - `microphone`: a hello or a shell report says access is denied.
 */
export const VOICE_UNAVAILABLE_REASONS = ["listener", "model", "microphone", "shortcut"] as const;
export type VoiceUnavailableReason = (typeof VOICE_UNAVAILABLE_REASONS)[number];

/** What the shell, or the daemon for `listener`, can say is or is not available. */
export const VOICE_CAPABILITY_IDS = [
  "listener",
  "microphone",
  "hotkey",
  "call-detection",
  "speech-output",
  "tray",
  "floating-windows",
] as const;
export type VoiceCapabilityId = (typeof VOICE_CAPABILITY_IDS)[number];

export const VOICE_SPEECH_STOP_UNCONFIRMED = "speech_stop_unconfirmed";

export interface VoiceCapability {
  available: boolean;
  /** Why it is not available, when it is not; null when it is. */
  reason: string | null;
  /** Daemon-owned reason for a specific recovery action. The reason text is for display. */
  code?: typeof VOICE_SPEECH_STOP_UNCONFIRMED | "speech_playback_off" | "speech_playback_unsupported" | "speech_voice_unavailable";
}

/** A capability that was reported. One that was not is absent, which is not the same as false. */
export type VoiceCapabilities = Partial<Record<VoiceCapabilityId, VoiceCapability>>;

/** A failed sample is unavailable until the next poll. Its preference is still editable. */
export const VOICE_CALL_POLL_RETRY = "Retrying microphone check. ";

export const VOICE_MODEL_STATUSES = ["missing", "downloading", "verifying", "ready", "failed"] as const;
export type VoiceModelStatus = (typeof VOICE_MODEL_STATUSES)[number];

/**
 * The speech model on this machine, as the daemon's model manager (contract H) reads it.
 *
 * - `missing`: a file is not on disk, or no model is published for the backend (`revision` null);
 * - `downloading`: Download is running, with `doneBytes` of `totalBytes` and a rate;
 * - `verifying`: every file is on disk at its pinned size and is being hashed again;
 * - `ready`: every file matched its pinned SHA-256 in this daemon's lifetime, at `directory`;
 * - `failed`: a size or digest did not match, or the download failed; `error` says which.
 *
 * Whether a listener has LOADED the model is the hello's `modelLoaded` and the `model` reason,
 * never this.
 */
export interface VoiceModelState {
  status: VoiceModelStatus;
  /** The backend the model is for. Null while voice is off. */
  backend: VoiceBackend | null;
  /** The manifest revision, or null when this build publishes no model for the backend. */
  revision: string | null;
  totalBytes: number;
  /** Bytes downloaded (`downloading`) or hashed (`verifying`) so far. */
  doneBytes: number;
  /** The recent download rate while downloading, or null. */
  bytesPerSecond: number | null;
  /** The verified directory while `ready`, which a listener is given as its model directory. */
  directory: string | null;
  /** Why it `failed`, or why there is nothing to download. */
  error: string | null;
}

/** The model state with nothing known: voice off, or no manager reading yet. */
export const VOICE_MODEL_STATE_NONE: VoiceModelState = Object.freeze({
  status: "missing",
  backend: null,
  revision: null,
  totalBytes: 0,
  doneBytes: 0,
  bytesPerSecond: null,
  directory: null,
  error: null,
});

/** A hotkey the shell could not register, and the chord still in force (null for none). */
export interface VoiceHotkeyError {
  reason: string;
  chordInForce: string | null;
  /** Set only when this refusal came from an attempt to register a proposed shortcut. */
  trialId?: string;
}

/** Only a settings change can release a wait that should resume for the same part. */
export interface VoicePlaybackWaitResponse {
  state: VoiceState;
  waitReason: "settings" | "playback" | "timeout" | "cancelled";
}

/**
 * The one published voice state. The daemon computes it; the dashboard, the shell and a listener
 * follow it.
 */
export interface VoiceState {
  /** One daemon-wide call, absent with the preview off. Never carries prompts or answers. */
  conversation?: VoiceConversation;
  /** Refresh speaker summaries after a mute change in any window. */
  speakerMuteRevision?: string;
  transcript?: { style: VoiceConfig["transcriptStyle"]; corner: VoiceConfig["transcriptCorner"];
    phase: TranscriptSample["phase"]; text: string };
  holdLimitMs?: number;
  /**
   * Present while dedicated Push-to-talk can capture over the desktop's private pipe. An older
   * desktop requires `autoMuteDuringCalls` and withholds a hold during a call when it is on, so
   * this build publishes it as `false` whatever is saved, and never reads it.
   */
  localHoldPolicy?: { autoMuteDuringCalls: boolean };
  /** Present only in dedicated push-to-talk. The desktop echoes this generation on each edge. */
  pushToTalkSession?: string;
  /**
   * Dedicated Push-to-talk only, while the desktop reports the key down: why the daemon authorizes
   * no capture for this press. The indicators must not say they are listening while it is set.
   */
  pushToTalkBlocked?: VoiceHoldBlock;
  /** Saved manual mute for Always-on, including while unavailable. */
  muted?: boolean;
  /**
   * Present only while voice listens and speech needs the wake word. `word` is the configured word and
   * `heard` says a phrase being spoken has had it. It never carries what was said.
   */
  wakeWord?: { word: string; heard: boolean };
  /**
   * The wake word Always-on speech needs with the saved settings, even while voice cannot listen, so a
   * hint read while muted still works after unmuting. Absent in a conversation, which needs no word.
   */
  alwaysOnWakeWord?: string;
  planFormsByVoice?: boolean;
  speech: VoiceSpeechState;
  /**
   * Spoken replies held during a call: present while the Spoken inbox announcements preview is
   * on. The list itself is read from `GET /api/voice/held` whenever `revision` changes.
   */
  callHold?: CallHoldSummary;
  mode: VoiceMode;
  /** Orders mode transitions within one daemon across HTTP replies and the event stream.
   * Absent on the off state and on snapshots from older daemons. */
  modeVersion?: VoiceRevision;
  /** Every reason that holds, in `VOICE_UNAVAILABLE_REASONS` order. Empty unless `unavailable`. */
  reasons: VoiceUnavailableReason[];
  /** Capture requires a grant from the listener itself, even if the shell has permission. */
  listenerMicrophone?: VoiceMicrophonePermission;
  /** From the latest shell report, plus the daemon's own reading of `listener`. */
  capabilities: VoiceCapabilities;
  /** The persisted shortcut, observed in the same snapshot as the shell's registration. */
  configuredHotkey: string | null;
  /** A replacement to try while the persisted shortcut remains the fallback. */
  pendingHotkey?: string;
  pendingHotkeyId?: string;
  /** The desktop missed the confirmation deadline for this replacement. */
  expiredHotkey?: string;
  /** A focused Settings recorder is waiting for the desktop to release its reservation. */
  recordingHotkey?: true;
  recordingHotkeyId?: string;
  recordingHotkeyReady?: true;
  /** Shortcut the shell last confirmed it registered, or null without a current confirmation. */
  registeredHotkey: string | null;
  /** From the latest shell report; null with no report. */
  hotkeyError: VoiceHotkeyError | null;
  model: VoiceModelState;
  /**
   * Who can be addressed (contract C): every live resident profile and every task with a call
   * sign, running or not. The daemon's `VoiceNameRegistry` fills it. A change to it alone is
   * published as `voice_roster`, not as a `voice_state` frame; see `canonicalVoiceState`.
   */
  roster: readonly SpokenName[];
}

/** Whether the state says a capability is reported and available. */
export function voiceCapable(state: Pick<VoiceState, "capabilities"> | null | undefined, id: VoiceCapabilityId): boolean {
  return state?.capabilities[id]?.available === true;
}

/** A hello older than this no longer counts: the `listener` reason holds. */
export const VOICE_HELLO_LAPSE_MS = 30_000;
/** How often a listener sends its hello. */
export const VOICE_HELLO_INTERVAL_MS = 10_000;
/** A shell report older than this no longer counts: its capabilities are absent again. */
export const VOICE_SHELL_REPORT_LAPSE_MS = 15_000;
/** Bound a missing physical key-up to the native listener’s five-minute capture plus key-down and release margin. */
export const VOICE_MAX_HOLD_MS = 330_000;
export const VOICE_LEGACY_HOLD_MS = 120_000;

/** What `voiceMode` decides from. */
export interface VoiceModeInputs {
  /** The `voice` flag. */
  enabled: boolean;
  listeningMode?: VoiceConfig["listeningMode"];
  reasons: readonly VoiceUnavailableReason[];
  muted: boolean;
  /** Another app holds the microphone, from a live shell report. */
  callActive: boolean;
  autoMuteDuringCalls: boolean;
  /** The hotkey is held, from a live shell report. */
  pushToTalk: boolean;
}

/**
 * The pure rule for the mode, in order: off when the flag is off; unavailable when a reason
 * holds; then muted; then, during a call with auto-mute on, push-to-talk while the hotkey is held
 * and auto-muted otherwise; else listening.
 */
export function voiceMode(inputs: VoiceModeInputs): VoiceMode {
  if (!inputs.enabled) return "off";
  if (inputs.reasons.length > 0) return "unavailable";
  if (inputs.listeningMode === "push-to-talk") return inputs.pushToTalk ? "push-to-talk" : "waiting-for-key";
  if (inputs.muted) return "muted";
  if (inputs.callActive && inputs.autoMuteDuringCalls) return inputs.pushToTalk ? "push-to-talk" : "auto-muted";
  return "listening";
}

/** What `voiceUnavailableReasons` decides from: only what is live, lapsed readings already dropped. */
export interface VoiceReasonInputs {
  /** An unresolved playback failure makes even a live listener unavailable. */
  listenerFailure?: boolean;
  /** The latest accepted hello, if it has not lapsed. */
  hello: Pick<VoiceListenerHello, "modelLoaded" | "microphone"> | null;
  /** The latest shell report's microphone permission, if the report has not lapsed. */
  shellMicrophone: VoiceMicrophonePermission | null;
}

/** Every reason that holds, in `VOICE_UNAVAILABLE_REASONS` order. */
export function voiceUnavailableReasons(inputs: VoiceReasonInputs): VoiceUnavailableReason[] {
  const reasons: VoiceUnavailableReason[] = [];
  if (!inputs.hello || inputs.listenerFailure) reasons.push("listener");
  if (inputs.hello && !inputs.hello.modelLoaded) reasons.push("model");
  if (inputs.hello?.microphone === "denied" || inputs.shellMicrophone === "denied") reasons.push("microphone");
  return reasons;
}

/** One sentence per reason, for the mode line and any other place that says why. */
export const VOICE_REASON_TEXT: Record<VoiceUnavailableReason, string> = {
  listener: "no listener is running",
  model: "no speech model is loaded",
  microphone: "microphone access is denied",
  shortcut: "the desktop has no confirmed push-to-talk shortcut",
};

/** How each mode reads to a person. */
export const VOICE_MODE_LABEL: Record<VoiceMode, string> = {
  off: "Off",
  unavailable: "Not listening",
  listening: "Listening",
  muted: "Muted",
  "auto-muted": "Muted for a call",
  "waiting-for-key": "Waiting for hotkey",
  "push-to-talk": "Push to talk",
};

/**
 * The state as one string with its keys in a fixed order, so two states that say the same thing
 * compare equal. The registry uses it to drop a frame that restates the last one.
 *
 * The roster is left out: it travels on its own event, `voice_roster`, so an agent starting or
 * stopping does not wake the shell, which follows the mode and has no use for names. A
 * `voice_state` frame still carries the roster as it stands when it is sent.
 */
export function canonicalVoiceState(state: VoiceState): string {
  const capabilities: Record<string, VoiceCapability> = {};
  for (const id of VOICE_CAPABILITY_IDS) {
    const entry = state.capabilities[id];
    if (entry) capabilities[id] = { available: entry.available, reason: entry.reason, code: entry.code };
  }
  const { voice, reason, catalog, model, job, lastAudition, overlay } = state.speech;
  // Progress is sampled for new subscribers. Ticking alone must not rebroadcast voice state.
  const caption = overlay?.current?.caption;
  const entries = (voices: typeof catalog.system) => voices.map(v => [v.id, v.name, v.detail]);
  return JSON.stringify([
    state.mode,
    state.transcript,
    state.speech.overlaySettingsRevision,
    overlay && [overlay.playbackRevision, overlay.captions, overlay.current?.name, overlay.stoppedAt, overlay.stoppedPart,
      caption && { ...caption, elapsedMs: undefined }],
    state.modeVersion?.source,
    state.modeVersion?.revision,
    state.muted ?? false,
    state.wakeWord && [state.wakeWord.word, state.wakeWord.heard],
    state.alwaysOnWakeWord,
    state.localHoldPolicy?.autoMuteDuringCalls,
    state.holdLimitMs,
    state.pushToTalkSession,
    state.pushToTalkBlocked,
    state.planFormsByVoice ?? true,
    state.reasons,
    state.listenerMicrophone,
    capabilities,
    state.configuredHotkey,
    state.pendingHotkey,
    state.pendingHotkeyId,
    state.expiredHotkey,
    state.recordingHotkey,
    state.recordingHotkeyId,
    state.recordingHotkeyReady,
    state.registeredHotkey,
    state.hotkeyError ? [state.hotkeyError.reason, state.hotkeyError.chordInForce, state.hotkeyError.trialId] : null,
    canonicalVoiceModel(state.model),
    voice && [voice.engine, voice.id], reason, job && [job.id, job.purpose, job.state, job.cardId],
    entries(catalog.neural), entries(catalog.system), canonicalVoiceModel(model), lastAudition && [lastAudition.id, lastAudition.state],
    state.callHold ?? null,
    state.speakerMuteRevision,
    state.conversation && [state.conversation.generation, state.conversation.mode, state.conversation.status,
      state.conversation.target?.sessionId, state.conversation.target?.name, state.conversation.unavailable,
      state.conversation.question?.id, state.conversation.question?.reviewId, state.conversation.question?.phase],
  ]);
}

function canonicalVoiceModel(model: VoiceModelState): unknown[] {
  return [
    model.status,
    model.backend,
    model.revision,
    model.totalBytes,
    model.doneBytes,
    model.bytesPerSecond,
    model.directory,
    model.error,
  ];
}

/**
 * The roster as one string, entries and fields in a fixed order, so the registry can drop a
 * `voice_roster` frame that restates the last one.
 */
export function canonicalVoiceRoster(roster: readonly SpokenName[]): string {
  return JSON.stringify(roster.map((entry) => [
    entry.key, entry.name, entry.kind, entry.taskId, entry.sessionId, entry.role, entry.colorId, entry.agent, entry.state, entry.isReferenceName,
  ]));
}

/** The state with the flag off: what every follower is told when voice is switched off. */
export function voiceStateOff(): VoiceState {
  return { mode: "off", speech: { voice: null, reason: "Voice is off.", job: null, lastAudition: null, catalog: { neural: [], system: [] }, model: { ...VOICE_MODEL_STATE_NONE } }, reasons: [], capabilities: {}, configuredHotkey: null, registeredHotkey: null, hotkeyError: null, model: { ...VOICE_MODEL_STATE_NONE }, roster: [] };
}

// ---- the listener's hello and the shell's report ----

/** The listener protocol this daemon speaks. A hello naming another major version is refused. */
export const VOICE_LISTENER_PROTOCOL_MAJOR = 4;
// 4.1 adds in-place timing edits. At 4.2 both peers support long FluidAudio captures. A
// FluidAudio listener reports 4.3 when it has the local hold pipe, so that minor stays its own.
// 4.4 adds the directive's custom `vocabulary`, sent only to a hello that sets `boostsVocabulary`
// because the FluidAudio listener's minor already names its hold pipe.
// 4.5 negotiates local interruption separately from the hold pipe.
export const VOICE_LISTENER_PROTOCOL_VERSION = `${VOICE_LISTENER_PROTOCOL_MAJOR}.5`;
export const VOICE_RECORDING_ID_HEADER = "x-voice-recording-id";
export const VOICE_LISTENER_ID_HEADER = "x-voice-listener-id";
/** A capture-only listener's process and the byte it must lock before opening the microphone. */
export const VOICE_CAPTURE_PID_HEADER = "x-voice-capture-pid";
export const VOICE_CAPTURE_LOCK_HEADER = "x-voice-capture-lock";
/** Response headers on the capture-off directive for an explicit push-to-talk key release. */
export const VOICE_RELEASE_REVISION_HEADER = "x-voice-release-revision";
export const VOICE_RELEASE_TIME_HEADER = "x-voice-release-host-ms";
export const VOICE_CAPTURE_END_HEADER = "x-voice-capture-end-host-ms";
export const VOICE_CAPTURE_START_HEADER = "x-voice-capture-start-host-us";
export const VOICE_SPEECH_START_HEADER = "x-voice-speech-start-host-us";
export const VOICE_FOCUS_UNCONFIRMED_HEADER = "x-voice-focus-unconfirmed";
export const VOICE_HELD_REVISION_HEADER = "x-voice-held-revision";
export const VOICE_DRAINING_REVISIONS_HEADER = "x-voice-draining-revisions";
/**
 * Directive response header, `1` while the operator has muted or turned Voice off: the listener
 * discards every released capture not in `x-voice-draining-revisions`, direct holds included.
 */
export const VOICE_STOP_LISTENING_HEADER = "x-voice-stop-listening";
/**
 * Directive response header (`speaker` or `grant`) when capture or `localHold` is withheld outside
 * muted/off: `speaker` when a pending or active spoken reply holds the speaker (even while `speak`
 * is deferred for `capturePausePending`), and `grant` otherwise.
 */
export const VOICE_REVOKE_REASON_HEADER = "x-voice-revoke-reason";
/** Directive request header: how many captures still hold dictation the daemon has not received. */
export const VOICE_DICTATION_OPEN_HEADER = "x-voice-dictation-open";
/** Directive request header: the sequence of that observation, so an older one never replaces a newer. */
export const VOICE_DICTATION_SEQ_HEADER = "x-voice-dictation-seq";
/**
 * The longest a spoken reply waits, past the hold limit, for open dictation to be posted. A
 * listener that stops reporting cannot hold speech back for longer.
 */
export const VOICE_DICTATION_HANDOFF_GRACE_MS = 30_000;
/**
 * Brief grace window after push-to-talk dictation settles (when no Cancel window or routing
 * resolution is active) before queued spoken replies hand off, so rapid back-to-back holds
 * are not interrupted by queued speech.
 */
export const VOICE_POST_DICTATION_GRACE_MS = 700;
/**
 * Request header beside the two above: how many Always-on phrases the operator has begun that the
 * daemon has not received. It shares their sequence. Absent from a listener that does not report it.
 */
export const VOICE_SPEECH_OPEN_HEADER = "x-voice-speech-open";
/**
 * The longest one spoken reply waits, in total, for Always-on speech to settle. Counted once from
 * when speech first held that reply back, so background noise cannot keep a reply from playing.
 */
export const VOICE_ALWAYS_ON_SPEECH_WAIT_MS = 30_000;
/** Utterance request header, `1` on a phrase the listener ended because a reply took the speaker. */
export const VOICE_CUT_OFF_HEADER = "x-voice-cut-off";
export const VoiceListenerIdSchema = z.uuid();

/** The values macOS reports for a media permission, which a Linux listener can also name. */
export const VOICE_MICROPHONE_PERMISSIONS = ["granted", "denied", "not-determined", "restricted", "unknown"] as const;
export type VoiceMicrophonePermission = (typeof VOICE_MICROPHONE_PERMISSIONS)[number];

const VoiceInputDeviceSchema = z.object({
  id: z.string().min(1).max(VOICE_LIMITS.deviceIdChars),
  name: z.string().min(1).max(VOICE_LIMITS.deviceNameChars),
  builtIn: z.boolean().optional(),
  bluetooth: z.boolean().optional(),
});
export type VoiceInputDevice = z.infer<typeof VoiceInputDeviceSchema>;

/**
 * `POST /voice/listener/hello`, sent every `VOICE_HELLO_INTERVAL_MS` by a listener. `version` is
 * the listener protocol version, `major.minor`; only its major is compared.
 */
export const VoiceListenerHelloSchema = z.object({
  speech: SpeechHelloSchema.optional(),
  backend: z.enum(VOICE_BACKENDS),
  version: z.string().regex(/^\d+(\.\d+){0,2}$/).max(VOICE_LIMITS.versionChars),
  devices: z.array(VoiceInputDeviceSchema).max(VOICE_LIMITS.devices),
  modelLoaded: z.boolean(),
  primingAvailable: z.boolean().optional(),
  configurableCapture: z.literal(true).optional(),
  reportsSpeechOnset: z.literal(true).optional(),
  reconcilesDirectOnsets: z.literal(true).optional(),
  /** The listener favors the directive's custom `vocabulary` while it decodes (protocol 4.4). */
  boostsVocabulary: z.literal(true).optional(),
  /** Only near-end-v1 qualifies. A route change invalidates the call, even on the same listener. */
  interruption: z.strictObject({ method: z.string().max(48), inputDevice: z.string().max(256), route: z.uuid() }).optional(),
  microphone: z.enum(VOICE_MICROPHONE_PERMISSIONS),
});
export type VoiceListenerHello = z.infer<typeof VoiceListenerHelloSchema>;

/** The major version a protocol string names. */
export function voiceProtocolMajor(version: string): number {
  return Number.parseInt(version.split(".")[0] ?? "", 10);
}

const VoiceCapabilityReportSchema = z.object({
  /** The hotkey producer released its reservation for this recorder. */
  recordingId: z.uuid().optional(),
  available: z.boolean(),
  reason: z.string().max(VOICE_LIMITS.reasonChars).nullable().default(null),
});

/** The most apps a call line names, and the longest name kept. */
export const VOICE_CALL_APPS_MAX = 8;
export const VOICE_CALL_APP_CHARS = 100;

/**
 * Microphone holder names as a log line may carry them: bundle identifiers or process names only.
 * Anything outside letters, digits, underscore, dot, hyphen and space becomes `?`, so a name can
 * never carry a line break, a delimiter or a field of its own. The shell applies it before it
 * reports, and the daemon applies it again where the report arrives.
 */
export function micAppNames(names: readonly string[]): string[] {
  // Distinct names: two processes of one app are one holder, and the set is what a change is read from.
  return [...new Set(names.slice(0, VOICE_CALL_APPS_MAX)
    .map(name => name.replace(/[^\w.\- ]/gu, "?").slice(0, VOICE_CALL_APP_CHARS).trim())
    .filter(name => name.length > 0))];
}

/**
 * `POST /voice/shell-holders`: only who holds the microphone while a call lasts, sampled at
 * `reportedAtHostUs` on the shell's clock. It is not a shell report: the daemon never reads it for the
 * call, the microphone permission or the key, so it cannot renew or lengthen anything. The daemon's call
 * and hold log lines read it when it is newer than the latest report.
 */
export const VoiceShellHoldersSchema = z.object({
  callApps: z.array(z.string().max(VOICE_CALL_APP_CHARS)).max(VOICE_CALL_APPS_MAX).transform(micAppNames),
  reportedAtHostUs: z.number().int().nonnegative(),
}).strict();
export type VoiceShellHolders = z.infer<typeof VoiceShellHoldersSchema>;

/**
 * `POST /voice/shell-report`. Capability ids this build does not know are dropped rather than
 * refused, so a newer shell's report still lands on an older daemon.
 */
export const VoiceShellReportSchema = z.object({
  pushToTalkSession: z.uuid().optional(),
  capabilities: boundedRecord(z.string().min(1).max(64), VoiceCapabilityReportSchema, 32).default({}),
  microphone: z.enum(VOICE_MICROPHONE_PERMISSIONS).nullable().default(null),
  callActive: z.boolean().default(false),
  /**
   * Names (bundle identifiers or process names, never titles or audio) of the apps that have the
   * microphone while `callActive`, at most eight. Only the daemon log reads them.
   */
  callApps: z.array(z.string().max(VOICE_CALL_APP_CHARS)).max(VOICE_CALL_APPS_MAX).transform(micAppNames).optional().catch(undefined),
  pushToTalk: z.boolean().default(false),
  /** Legacy Unix fields are accepted for compatibility. They cannot authorize release. */
  pushToTalkPressedAt: z.number().int().nonnegative().optional().catch(undefined),
  pushToTalkReleasedAt: z.number().int().nonnegative().optional().catch(undefined),
  /** Monotonic host time when the shell sampled this snapshot, strictly increasing across reports. */
  reportedAtHostUs: z.number().int().nonnegative().optional().catch(undefined),
  /** Physical key event on the same monotonic microsecond clock as the snapshot. */
  pushToTalkPressedAtHostUs: z.number().int().nonnegative().optional().catch(undefined),
  pushToTalkReleasedAtHostUs: z.number().int().nonnegative().optional().catch(undefined),
  /**
   * The desktop did not hand the press it reports down to the listener's private hold pipe: no
   * listener, a closed pipe, or a shell reading that did not allow a direct hold. Sent only when
   * true. The daemon reads it only while it publishes `localHoldPolicy`, where the listener opens a
   * hold on that pipe alone, and an older daemon drops the unknown key.
   */
  pushToTalkUndelivered: z.boolean().optional().catch(undefined),
  registeredHotkey: ChordSchema.nullable().optional(),
  hotkeyError: z.object({
    reason: z.string().min(1).max(VOICE_LIMITS.reasonChars),
    chordInForce: ChordSchema.nullable(),
    trialId: z.uuid().optional(),
  }).nullable().default(null),
});
export type VoiceShellReport = z.infer<typeof VoiceShellReportSchema>;

/** The known capabilities of a report, in `VOICE_CAPABILITY_IDS` order. */
export function knownVoiceCapabilities(reported: Record<string, VoiceCapability>): VoiceCapabilities {
  const known: VoiceCapabilities = {};
  for (const id of VOICE_CAPABILITY_IDS) {
    const entry = reported[id];
    if (entry) known[id] = { available: entry.available, reason: entry.available ? null : entry.reason };
  }
  return known;
}
