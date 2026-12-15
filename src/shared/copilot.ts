import { z } from "zod";
import { residentNextActiveAt } from "./resident-schedule.ts";

// Copilot's knowledge pack: the shapes the generator (`scripts/copilot-knowledge.ts`), the daemon's
// docs index (`src/server/copilot/docs-index.ts`) and the lookup tools share. Browser-safe: no
// `node:` imports. See `docs/copilot.md#knowledge-pack`.

/** The digest's hard cap, in estimated tokens. The generator fails above it. */
export const COPILOT_DIGEST_TOKEN_CAP = 45_000;
/** The generator warns above this, so growth is noticed before it fails a build. */
export const COPILOT_DIGEST_TOKEN_WARN = 40_000;
/**
 * Bytes per token for the estimate, chosen so the cap holds in real tokens. A docs fixture measured
 * once against Claude's tokenizer (`test/copilot-knowledge.test.ts`) came to 3.02 bytes a token, so
 * three bytes a token reads slightly high on dense Markdown rather than low.
 */
export const COPILOT_BYTES_PER_TOKEN = 3;
/** The most `copilot_read_doc` returns in one page, in estimated tokens. */
export const COPILOT_DOC_PAGE_TOKENS = 6_000;
/** The most matches `copilot_search_docs` returns. */
export const COPILOT_SEARCH_LIMIT = 8;
/** The length of each search match's excerpt, in characters. */
export const COPILOT_EXCERPT_CHARS = 300;

const utf8 = new TextEncoder();

/** The size estimate every budget in the knowledge pack is measured in: `ceil(bytes / 3)`. */
export function estimateCopilotTokens(text: string): number {
  return Math.ceil(utf8.encode(text).length / COPILOT_BYTES_PER_TOKEN);
}

/**
 * The harness built-in tools a system resident keeps for its own work: none. Copilot reads Mission
 * Control through its Mission MCP tools alone (`COPILOT_MISSION_MCP_TOOLS`), so shell, file reads
 * and edits, web fetches, subagents and skills are removed from the model at launch and on every
 * resume, not merely denied when called. The launch adds only the harness's tool search
 * (`builtinToolAllowlist.toolSearch`), so its connectors' definitions load on demand.
 */
export const COPILOT_BUILTIN_TOOLS: readonly string[] = [];

/** The code registries the generator can render as a digest section. */
export const COPILOT_REGISTRIES = ["keyboard", "flags", "settings", "residents", "routes", "docs"] as const;
export type CopilotRegistry = (typeof COPILOT_REGISTRIES)[number];

const ManifestPathSchema = z.string().regex(/^(?:docs|copilot)\/[a-z0-9][a-z0-9-]*\.md$/);
const AnchorSchema = z.string().min(1).max(200).regex(/^[\p{L}\p{N}_-]+$/u);

/**
 * One anchor of a doc source. A bare anchor takes the whole section, subsections included;
 * `intro` takes only the text before its first subsection, for a section whose children are too
 * large for the digest but are still reachable through `copilot_read_doc`.
 */
export const CopilotManifestAnchorSchema = z.union([
  AnchorSchema,
  z.strictObject({ anchor: AnchorSchema, intro: z.literal(true) }),
]);
export type CopilotManifestAnchor = z.infer<typeof CopilotManifestAnchorSchema>;

export const CopilotManifestSourceSchema = z.union([
  /**
   * Sections of one Markdown document, in the order listed. With no anchors, the whole document.
   * With `outline`, each listed section is rendered as the titles and keys of its subsections
   * rather than their text: an index Copilot reads with `copilot_read_doc`.
   */
  z.strictObject({
    doc: ManifestPathSchema,
    anchors: z.array(CopilotManifestAnchorSchema).max(40).optional(),
    outline: z.literal(true).optional(),
  }),
  z.strictObject({ registry: z.enum(COPILOT_REGISTRIES) }),
  z.strictObject({ recipes: z.literal("copilot/recipes") }),
]);
export type CopilotManifestSource = z.infer<typeof CopilotManifestSourceSchema>;

export const CopilotManifestSectionSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/).max(64),
  title: z.string().trim().min(1).max(120),
  budgetTokens: z.number().int().positive().max(COPILOT_DIGEST_TOKEN_CAP),
  source: CopilotManifestSourceSchema,
});
export type CopilotManifestSection = z.infer<typeof CopilotManifestSectionSchema>;

/** `copilot/manifest.json`: the ordered list of digest sections. */
export const CopilotManifestSchema = z.strictObject({
  sections: z.array(CopilotManifestSectionSchema).min(1).max(64)
    .refine((sections) => new Set(sections.map((section) => section.id)).size === sections.length, "section ids must be unique"),
});
export type CopilotManifest = z.infer<typeof CopilotManifestSchema>;

/**
 * One heading of one `docs/*.md` file, keyed `path#anchor` (C7). `text` is the heading's own text,
 * up to the next heading of any level, so the index holds each document once; a reader rebuilds a
 * whole section from the entries after it whose `level` is deeper.
 */
export const CopilotDocSectionSchema = z.strictObject({
  key: z.string(),
  path: z.string(),
  anchor: z.string(),
  title: z.string(),
  level: z.number().int().min(1).max(6),
  text: z.string(),
});
export type CopilotDocSection = z.infer<typeof CopilotDocSectionSchema>;

/** `dist/copilot/docs-index.json` (C7). `version` is the index format, not the app version. */
export const COPILOT_DOCS_INDEX_VERSION = 1;
export const CopilotDocsIndexSchema = z.strictObject({
  version: z.literal(COPILOT_DOCS_INDEX_VERSION),
  sections: z.array(CopilotDocSectionSchema),
});
export type CopilotDocsIndex = z.infer<typeof CopilotDocsIndexSchema>;

/** `POST /mcp/copilot/docs/search`, the body of `copilot_search_docs`. */
export const CopilotSearchDocsInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(COPILOT_SEARCH_LIMIT).optional(),
});

/** `POST /mcp/copilot/docs/read`, the body of `copilot_read_doc`. Pages count from 1. */
export const CopilotReadDocInputSchema = z.strictObject({
  path: z.string().min(1).max(200),
  anchor: z.string().min(1).max(200),
  page: z.number().int().min(1).max(1_000).optional(),
});

export interface CopilotDocMatch {
  key: string;
  title: string;
  excerpt: string;
}

export interface CopilotDocPage {
  key: string;
  title: string;
  page: number;
  pages: number;
  text: string;
}

/**
 * `GET /api/copilot/status`: what the daemon's Copilot supervisor is doing, for the Residents
 * page's Copilot section. See `docs/copilot.md#lifecycle-and-cost`.
 */
export interface CopilotStatus {
  profileId: string;
  enabled: boolean;
  /** The live run, or null while none is. */
  runId: string | null;
  /** Consecutive failed launch attempts. */
  failures: number;
  /** Why relaunching stopped after the third consecutive failure, or null while it continues. */
  stoppedReason: string | null;
  stoppedAt: number | null;
  /** When the next relaunch or retry is due, or null when none is scheduled. */
  nextAttemptAt: number | null;
  /** Set while a flag-off completion or a restart on new settings waits for Copilot to be idle. */
  waitingForIdle: "complete" | "restart" | null;
  /**
   * Why no harness can run Copilot ("Claude Code not installed"), from the check before its last
   * launch; null when one could, or while the flag is off. While set, nothing is launched and no
   * failure is counted: Copilot is paused, and checks again every 15 minutes and on a Setup check.
   */
  unavailableReason: string | null;
}

// ---- memory and teaching (Phase 4: `docs/copilot.md#memory`) ----

/** The learner record's format (C8). A reader ignores fields it does not know. */
export const COPILOT_LEARNER_SCHEMA_VERSION = 1;
/** The learner record's file name, in Copilot's durable state folder (`RESIDENT_STATE_DIR`). */
export const COPILOT_LEARNER_FILE = "copilot-learner.json";

/** The longest evidence string a lesson or tip may carry. Never message text. */
export const COPILOT_EVIDENCE_CHARS = 120;
/** The longest tip text, the daily wake's rewrite included. */
export const COPILOT_TIP_TEXT_CHARS = 280;
/** The longest lesson topic. */
export const COPILOT_TOPIC_CHARS = 80;
/** How long a lesson or a shown tip waits for a sign that it landed (section 4 of the plan). */
export const COPILOT_LANDING_WINDOW_MS = 14 * 86_400_000;
/** A tip is never raised again within this long of the last time its rule was raised. */
export const COPILOT_TIP_REPEAT_MS = 14 * 86_400_000;
/** The window the daily tip limit counts over, and the least time between two tips. */
export const COPILOT_TIP_WINDOW_MS = 86_400_000;
export const COPILOT_TIP_SPACING_MS = 4 * 3_600_000;
/** The most tips in `COPILOT_TIP_WINDOW_MS` unless the `tips.perDay` override says 1. */
export const COPILOT_TIPS_PER_DAY = 2;

/**
 * The feature-use counters the learner record keeps: first and last seen times and a count, never
 * content. Most come from records the daemon already writes; the three the dashboard alone sees
 * (`COPILOT_DASHBOARD_FEATURES`) it reports through `POST /api/copilot/feature-use`.
 * Persisted: append only.
 */
export const COPILOT_FEATURES = [
  "task-dispatched",
  "task-queued",
  "workflow-bound",
  "scout-run",
  "resident-launched",
  "voice-enabled",
  "call-sign-set",
  "preview-enabled",
  "palette-opened",
  "shortcut-used",
  "inbox-opened-by-key",
] as const;
export type CopilotFeature = (typeof COPILOT_FEATURES)[number];

/** The feature uses only a dashboard window sees, which it reports to the daemon. */
export const COPILOT_DASHBOARD_FEATURES = ["palette-opened", "shortcut-used", "inbox-opened-by-key"] as const satisfies readonly CopilotFeature[];
export type CopilotDashboardFeature = (typeof COPILOT_DASHBOARD_FEATURES)[number];
export const CopilotFeatureUseSchema = z.strictObject({ feature: z.enum(COPILOT_DASHBOARD_FEATURES) });

/** The deterministic tip rules (`src/server/copilot/tips.ts`). Persisted in the learner record: append only. */
export const COPILOT_TIP_RULE_IDS = [
  "first-dispatch",
  "backlog-unused",
  "inbox-waiting",
  "voice-available",
  "call-signs",
  "workflow-none",
  "scout-unused",
  "residents-none",
  "shortcuts",
  "palette",
  "preview-new",
  "spend-near-cap",
] as const;
export type CopilotTipRuleId = (typeof COPILOT_TIP_RULE_IDS)[number];

/** The four teaching levels, least to most experienced (R2.8). */
export const COPILOT_TEACHING_LEVELS = ["beginner", "intermediate", "advanced", "expert"] as const;
export type CopilotTeachingLevel = (typeof COPILOT_TEACHING_LEVELS)[number];
/** The `teachingLevel` override: `automatic` follows the derivation, any other value pins it. */
export const COPILOT_TEACHING_LEVEL_CHOICES = ["automatic", ...COPILOT_TEACHING_LEVELS] as const;
export type CopilotTeachingLevelChoice = (typeof COPILOT_TEACHING_LEVEL_CHOICES)[number];

export const COPILOT_TEACHING_LEVEL_LABELS: Readonly<Record<CopilotTeachingLevel, string>> = {
  beginner: "Beginner",
  intermediate: "Intermediate",
  advanced: "Advanced",
  expert: "Expert",
};

/**
 * The one table the teaching level is derived from: the lowest achievements level (0 Newcomer to
 * 4 Orchestrator, `LEVELS` in `src/shared/achievements.ts`) at which each teaching level starts.
 * Tuned during the preview.
 */
export const COPILOT_TEACHING_THRESHOLDS: readonly { readonly from: number; readonly level: CopilotTeachingLevel }[] = [
  { from: 0, level: "beginner" },
  { from: 2, level: "intermediate" },
  { from: 3, level: "advanced" },
  { from: 4, level: "expert" },
];

/**
 * The teaching level Copilot teaches at: the pinned one, or the one the achievements level
 * derives. With no achievements level (the achievements preview is off) it derives from level 0.
 */
export function copilotTeachingLevel(achievementsLevel: number | null, choice: CopilotTeachingLevelChoice = "automatic"): CopilotTeachingLevel {
  if (choice !== "automatic") return choice;
  const level = achievementsLevel ?? 0;
  let found: CopilotTeachingLevel = COPILOT_TEACHING_THRESHOLDS[0]!.level;
  for (const threshold of COPILOT_TEACHING_THRESHOLDS) if (level >= threshold.from) found = threshold.level;
  return found;
}

const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Copilot's own settings, the keys `ResidentProfileOverridesSchema` gains in Phase 4 (C5). Each
 * key is optional in an override; `copilotSettings` fills the defaults. Active hours are the
 * resident profile's own `schedule` section and the daily wake's on/off its loop's `enabled`, so
 * neither has a second source here.
 */
export const CopilotSettingsOverrideSchema = z.strictObject({
  tips: z.strictObject({ enabled: z.boolean().optional(), perDay: z.union([z.literal(1), z.literal(2)]).optional() }).optional(),
  dailyWake: z.strictObject({ time: z.string().regex(TIME_OF_DAY, "time must be a time of day, HH:MM").nullable().optional() }).optional(),
  teachingLevel: z.enum(COPILOT_TEACHING_LEVEL_CHOICES).optional(),
});
export type CopilotSettingsOverride = z.infer<typeof CopilotSettingsOverrideSchema>;

export interface CopilotSettings {
  tips: { enabled: boolean; perDay: 1 | 2 };
  dailyWake: { time: string | null };
  teachingLevel: CopilotTeachingLevelChoice;
}

export function copilotSettings(override: CopilotSettingsOverride | undefined): CopilotSettings {
  return {
    tips: { enabled: override?.tips?.enabled ?? true, perDay: override?.tips?.perDay ?? COPILOT_TIPS_PER_DAY },
    dailyWake: { time: override?.dailyWake?.time ?? null },
    teachingLevel: override?.teachingLevel ?? "automatic",
  };
}

const stamp = z.number().int().nonnegative();
const LessonIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);

/** A lesson Copilot taught, and whether it landed. */
export const CopilotLessonSchema = z.looseObject({
  id: LessonIdSchema,
  topic: z.string().min(1).max(COPILOT_TOPIC_CHARS),
  state: z.enum(["taught", "learned", "dismissed"]),
  taughtAt: stamp,
  updatedAt: stamp,
  evidence: z.string().max(COPILOT_EVIDENCE_CHARS).default(""),
  /** The feature-use counter whose appearance shows the lesson landed, when Copilot named one. */
  feature: z.enum(COPILOT_FEATURES).nullable().default(null),
  /** Set once Copilot offered it again after 14 days without a sign; it is not offered a third time. */
  offeredAgainAt: stamp.nullable().default(null),
});
export type CopilotLesson = z.infer<typeof CopilotLessonSchema>;

/**
 * One tip rule's latest tip. `pending` is waiting in the console; `shown` was seen (Show me,
 * Not now, or a later tip took its place); `learned` and `dismissed` are never raised again.
 */
export const CopilotTipSchema = z.looseObject({
  ruleId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  state: z.enum(["pending", "shown", "learned", "dismissed"]),
  raisedAt: stamp,
  text: z.string().min(1).max(COPILOT_TIP_TEXT_CHARS),
  /** Whether the daily wake rewrote `text` into a personalized suggestion. */
  rewritten: z.boolean().default(false),
  /** How many times this rule was raised: a tip that did not land is offered once more, then never. */
  offers: z.number().int().min(1).default(1),
  shownAt: stamp.nullable().default(null),
  dismissedAt: stamp.nullable().default(null),
  learnedAt: stamp.nullable().default(null),
});
export type CopilotTip = z.infer<typeof CopilotTipSchema>;

export const CopilotFeatureUseRecordSchema = z.looseObject({ firstAt: stamp, lastAt: stamp, count: z.number().int().positive() });
export type CopilotFeatureUseRecord = z.infer<typeof CopilotFeatureUseRecordSchema>;

/** A connector's name as Copilot's profile lists it (an MCP server name), for its grant. */
const ConnectorNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/);
/** How many connector grants the record keeps. */
export const COPILOT_CONNECTOR_GRANTS_MAX = 50;

/**
 * The person's answer to Copilot's first use of a connector (R3.6, Phase 5): asked once through
 * `request_input`, then remembered here. The grant rests on Copilot's Persona, with the same trust
 * model as Sidekick's notes: it is visible and revocable in What Copilot knows about you.
 */
export const CopilotConnectorGrantSchema = z.looseObject({
  connector: ConnectorNameSchema,
  grantedAt: z.number().int().nonnegative(),
  /** What the person allowed, in a few words of Copilot's own ("read my calendar"). */
  scope: z.string().max(COPILOT_EVIDENCE_CHARS).default(""),
});
export type CopilotConnectorGrant = z.infer<typeof CopilotConnectorGrantSchema>;

const PreferenceKeySchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
/** How many stated preferences the record keeps, so it stays well under the state reader's size limit. */
export const COPILOT_PREFERENCES_MAX = 50;

/**
 * `$RESIDENT_STATE_DIR/copilot-learner.json` (C8). Written only by `src/server/copilot/learner.ts`,
 * atomically, and validated on every read and write. Unknown fields are kept, so a record a newer
 * build wrote survives an older one's write.
 */
export const CopilotLearnerSchema = z.looseObject({
  schemaVersion: z.literal(COPILOT_LEARNER_SCHEMA_VERSION),
  createdAt: stamp,
  lessons: z.array(CopilotLessonSchema).max(200),
  tips: z.array(CopilotTipSchema).max(100),
  featuresUsed: z.record(z.string(), CopilotFeatureUseRecordSchema),
  preferences: z.record(PreferenceKeySchema, z.string().max(COPILOT_EVIDENCE_CHARS))
    .refine((preferences) => Object.keys(preferences).length <= COPILOT_PREFERENCES_MAX, `at most ${COPILOT_PREFERENCES_MAX} preferences`),
  /** When each preview flag was first seen, 0 for those already shipped when the record began. */
  previewFlagsSeen: z.record(z.string(), stamp).default({}),
  /** The connectors the person allowed Copilot to use (Phase 5). Optional: no schema version change. */
  connectorGrants: z.array(CopilotConnectorGrantSchema).max(COPILOT_CONNECTOR_GRANTS_MAX).default([]),
});
export type CopilotLearner = z.infer<typeof CopilotLearnerSchema>;

/** A lesson's id: its topic, lower-cased, with runs of anything else made one hyphen. */
export function copilotLessonId(topic: string): string {
  const normalized = topic.toLowerCase().normalize("NFKD");
  const slug = normalized.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  // A topic whose letters the slug drops (another script) gets a hash of the whole topic, so
  // distinct topics keep distinct ids. A plain ASCII topic keeps the id it always had.
  if (!/(?![a-z0-9])[\p{L}\p{N}]/u.test(normalized)) return slug.slice(0, 80) || "lesson";
  return `${(slug || "lesson").slice(0, 71).replace(/-+$/, "")}-${fnv1a(normalized.trim())}`;
}

/** FNV-1a, 32 bits, as 8 hex digits: a stable short hash for ids. Not for anything secret. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (const char of text) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

const TopicInputSchema = z.string().trim().min(1).max(COPILOT_TOPIC_CHARS);
const EvidenceInputSchema = z.string().trim().max(COPILOT_EVIDENCE_CHARS);

/**
 * `copilot_record_learning`'s input (`POST /mcp/copilot/learning`). Apart from `pendingTip.text`,
 * nothing longer than a 120-character evidence string is accepted. `pendingTip` only rewrites the
 * text of the tip already pending for its rule: it never creates a tip.
 */
export const CopilotRecordLearningInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("lesson"),
    state: z.enum(["taught", "learned", "dismissed"]),
    topic: TopicInputSchema,
    evidence: EvidenceInputSchema.optional(),
    feature: z.enum(COPILOT_FEATURES).optional(),
  }),
  z.strictObject({
    kind: z.literal("preference"),
    action: z.enum(["set", "clear"]),
    key: PreferenceKeySchema,
    value: EvidenceInputSchema.min(1).optional(),
  }).refine((input) => input.action === "clear" || input.value !== undefined, "a preference set needs a value"),
  z.strictObject({
    kind: z.literal("tip"),
    ruleId: z.enum(COPILOT_TIP_RULE_IDS),
    state: z.enum(["learned", "dismissed"]),
  }),
  z.strictObject({
    kind: z.literal("connectorGrant"),
    connector: ConnectorNameSchema,
    scope: EvidenceInputSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("pendingTip"),
    ruleId: z.enum(COPILOT_TIP_RULE_IDS),
    text: z.string().trim().min(1).max(COPILOT_TIP_TEXT_CHARS),
  }),
]);
export type CopilotRecordLearningInput = z.infer<typeof CopilotRecordLearningInputSchema>;

/** The tip waiting in the console, as the `copilot_tip` event and `GET /api/copilot/learner` carry it. */
export interface CopilotPendingTip {
  ruleId: CopilotTipRuleId;
  text: string;
  /** The question Show me sends to Copilot. */
  question: string;
  raisedAt: number;
  rewritten: boolean;
}

/** `GET /api/copilot/learner`: What Copilot knows about you, and the pending tip. */
export interface CopilotLearnerView {
  /** `repair` when the file is malformed: readers treat it as empty and the console offers Reset. */
  status: "ok" | "repair";
  learner: CopilotLearner;
  pendingTip: CopilotPendingTip | null;
  teachingLevel: CopilotTeachingLevel;
  settings: CopilotSettings;
  /** The daily wake's on/off: Copilot's profile loop. Off stops tips too. */
  dailyWakeOn: boolean;
}

/** What the operator's Forget removes: one row of What Copilot knows about you. */
export const CopilotForgetSchema = z.strictObject({
  kind: z.enum(["lesson", "tip", "preference", "connector"]),
  id: z.string().min(1).max(80),
});

/** The privacy sentence the first-run greeting, the memory view and Copilot's settings show. */
export const COPILOT_MEMORY_PRIVACY_NOTE =
  "What Copilot remembers about you stays on this machine, and leaves it only inside the prompts Copilot sends its model provider (Anthropic or OpenAI).";

/** The tip card's buttons (`POST /api/copilot/tips/:ruleId`). */
export const CopilotTipActionSchema = z.strictObject({ action: z.enum(["show", "hide", "dismiss"]) });

/** The least time between the turn before a daily wake and the wake. */
export const COPILOT_DAILY_WAKE_GAP_MS = 6 * 3_600_000;

/**
 * When Copilot's daily wake fires once it is set for `time` (`dailyWake.time`, `HH:MM` in
 * `timeZone`, null for the daemon's own): the first `time` at least six hours after the turn that
 * set `dueAt` (the loop's `nextWakeAt`, at least a day after that turn, so `dueAt` less a day). A
 * wake at `time` therefore waits for the next day's, as does one moved a little earlier, while a
 * turn late in the evening still wakes the next morning. A wake already missed moves to the next
 * `time` from `now`. The profile's active hours still apply on top of this.
 */
export function copilotDailyWakeAt(time: string, timeZone: string | null, dueAt: number, now: number): number {
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  const after = (hours * 60 + minutes + 1) % (24 * 60);
  const end = `${String(Math.floor(after / 60)).padStart(2, "0")}:${String(after % 60).padStart(2, "0")}`;
  const window = { enabled: true, days: [0, 1, 2, 3, 4, 5, 6], start: time, end, timeZone };
  const aligned = residentNextActiveAt(window, dueAt - 86_400_000 + COPILOT_DAILY_WAKE_GAP_MS) ?? dueAt;
  return aligned >= now ? aligned : residentNextActiveAt(window, now) ?? dueAt;
}
