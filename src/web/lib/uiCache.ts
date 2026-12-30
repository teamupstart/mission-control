import {
  clampScoutPromptHeight,
  clampSessionRailWidth,
  CONVERSATION_VIEWS,
  LAYOUT_MODES,
  LINE_DENSITIES,
  RESIDENT_PLACEMENTS,
  BLOCKED_PLACEMENTS,
  seedHiddenDisplayItems,
  seedLineHiddenDefault,
  seedWorkflowStallDefault,
  TASK_KIND_CARD_STYLES,
  BACKGROUND_AGENTS_STYLES,
  CALL_SIGN_CARD_STYLES,
  residentCardNameStylesOf,
  TASK_KIND_HEADER_STYLES,
  UI_CONFIG_DEFAULTS,
  OperatorNameSchema,
  WorkflowAlertsSchema,
  WorkflowStallMinutesSchema,
} from "@shared/protocol.ts";
import { isSkinId, type SkinId } from "@shared/skins.ts";
import { VOICE_UI_DEFAULTS, VoiceUiConfigSchema } from "@shared/voice.ts";
import { isInboxWrittenDetail } from "@shared/inbox/written-detail.ts";
import { COPILOT_CONSOLE_DEFAULTS, CopilotConsoleConfigSchema } from "@shared/copilot-console.ts";
import type {
  ConversationView,
  LayoutMode,
  LineDensity,
  ResidentPlacement,
  BlockedPlacement,
  TaskKindCardStyle,
  BackgroundAgentsStyle,
  CallSignCardStyle,
  TaskKindHeaderStyle,
  UiConfig,
} from "@shared/protocol.ts";

/**
 * The synchronous first-paint cache for the dashboard's preferences, and the ONLY module
 * that touches `localStorage`.
 *
 * The daemon owns these settings (`app_config.ui`); this is a guess about what it holds,
 * read at module load so `layout` and the keybinding chords are on screen in the first
 * frame instead of a frame of defaults. The moment the fetch lands, the daemon's copy
 * replaces whatever was here.
 *
 * WHICH IS WHY A MISS IS FINE. This store is keyed by ORIGIN and, in the desktop app, by
 * Electron profile - and both have moved: `productName` changed in `52f220f`, minting a
 * fresh profile, and every Vite port is its own bucket. That used to mean a silent reset,
 * because this was the durable copy. Now it means one extra fetch. The failure mode was
 * designed out rather than guarded against; see docs/plans/ui-settings-to-daemon/plan.md.
 */

/** Where the whole blob is cached now. One key, mirroring the one `app_config` key. */
const CACHE_KEY = "mission-control.ui";

/**
 * The per-setting keys this app used before the blob, newest prefix first.
 *
 * Read once, to adopt an existing install's settings into the daemon, and then never
 * again. It is a list rather than a constant because the product has been renamed twice
 * (`ai-harness` -> `fleet-control` in `6862653`, -> `mission-control` in `52f220f`), and
 * each rename stranded the previous generation. The pre-existing fallback only knew about
 * the FIRST of those, so it could never fire; walking every generation is what makes it
 * correct, and this is the last time it has to be.
 */
const LEGACY_PREFIXES = ["mission-control.", "fleet-control.", "ai-harness."] as const;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // storage disabled or unavailable - run from defaults
  }
}

/** The newest generation that has this suffix, or null if no generation does. */
function readLegacy(suffix: string): string | null {
  for (const prefix of LEGACY_PREFIXES) {
    const v = read(prefix + suffix);
    if (v !== null) return v;
  }
  return null;
}

function parseJson<T>(raw: string | null): T | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null; // a half-written or hand-edited value is a miss, not a crash
  }
}

/**
 * Field-by-field, never a spread. A blob written by an older or newer build can carry
 * keys that no longer mean anything - `alerts` in particular still holds `afk` and
 * `digestMinutes` on installs that predate away mode moving server-side - and picking
 * fields drops them instead of forwarding them to the daemon to be stored forever.
 */
/**
 * A stored layout is only trusted if it is still a mode we ship. Anything else - a
 * hand-edit, a mode from a future build, a half-written string, or the retired `grid`
 * mode - is Console. Checked
 * here rather than only at the render switch because an unrecognised mode read from an
 * old generation would otherwise be adopted and PUT to the daemon as if it were real.
 */
function parseLayout(raw: string | undefined): LayoutMode {
  return (LAYOUT_MODES as readonly string[]).includes(raw ?? "")
    ? (raw as LayoutMode)
    : UI_CONFIG_DEFAULTS.layout;
}

/** Same rule as the layout above, for the same reason: an unrecognised rendering is the
 *  shipped one, never a string adopted from this cache and PUT to the daemon as real. */
function parseConversationView(raw: string | undefined): ConversationView {
  return (CONVERSATION_VIEWS as readonly string[]).includes(raw ?? "")
    ? (raw as ConversationView)
    : UI_CONFIG_DEFAULTS.conversationView;
}

/**
 * Same rule again, and it matters MORE here than for the two above: this one decides a
 * band height. A miss that fell back to `expanded` would paint an 86px strip and then
 * snap it to 38.5px the moment the daemon's copy landed, stepping the whole conversation
 * pane down a line on every cold load - which is the reflow the strip's fixed height
 * exists to prevent, arriving once per paint instead of once per state change.
 */
function parseLineDensity(raw: string | undefined): LineDensity {
  return (LINE_DENSITIES as readonly string[]).includes(raw ?? "")
    ? (raw as LineDensity)
    : UI_CONFIG_DEFAULTS.lineDensity;
}

/**
 * Same rule as the density above, and for the same kind of reason: this one decides the
 * colour of the first frame. A cached skin dropped here would paint Default and then repaint
 * the whole dashboard the moment the daemon's copy landed - a flash on every cold load. An id
 * this build does not ship (a downgrade) is Default, exactly as `UiConfigSchema` reads it.
 */
export function parseSkin(raw: unknown): SkinId {
  return isSkinId(raw) ? raw : UI_CONFIG_DEFAULTS.skin;
}

function parseTaskKindHeader(raw: string | undefined): TaskKindHeaderStyle {
  return (TASK_KIND_HEADER_STYLES as readonly string[]).includes(raw ?? "")
    ? (raw as TaskKindHeaderStyle)
    : UI_CONFIG_DEFAULTS.taskKindHeader;
}

function parseTaskKindCard(raw: string | undefined): TaskKindCardStyle {
  return (TASK_KIND_CARD_STYLES as readonly string[]).includes(raw ?? "")
    ? (raw as TaskKindCardStyle)
    : UI_CONFIG_DEFAULTS.taskKindCard;
}

/** An unknown or missing treatment is Nested sub-cards, exactly as `UiConfigSchema` reads it. */
function parseBackgroundAgentsStyle(raw: string | undefined): BackgroundAgentsStyle {
  return (BACKGROUND_AGENTS_STYLES as readonly string[]).includes(raw ?? "")
    ? (raw as BackgroundAgentsStyle)
    : UI_CONFIG_DEFAULTS.backgroundAgentsStyle;
}

/** An unknown or missing call sign style is Subtitle line, exactly as `UiConfigSchema` reads it. */
function parseCallSignCardStyle(raw: string | undefined): CallSignCardStyle {
  return (CALL_SIGN_CARD_STYLES as readonly string[]).includes(raw ?? "")
    ? (raw as CallSignCardStyle)
    : UI_CONFIG_DEFAULTS.callSignCardStyle;
}

function parseResidentCardNameStyles(raw: unknown): UiConfig["residentCardNameStyles"] {
  return Array.isArray(raw) ? residentCardNameStylesOf(raw) : [...UI_CONFIG_DEFAULTS.residentCardNameStyles];
}

/** An unknown or missing placement is the drawer, exactly as `UiConfigSchema` reads it. */
function parseResidentPlacement(raw: string | undefined): ResidentPlacement {
  return (RESIDENT_PLACEMENTS as readonly string[]).includes(raw ?? "")
    ? (raw as ResidentPlacement)
    : UI_CONFIG_DEFAULTS.residentPlacement;
}

/** An unknown or missing blocked placement is In Needs you, exactly as `UiConfigSchema` reads it. */
function parseBlockedPlacement(raw: string | undefined): BlockedPlacement {
  return (BLOCKED_PLACEMENTS as readonly string[]).includes(raw ?? "")
    ? (raw as BlockedPlacement)
    : UI_CONFIG_DEFAULTS.blockedPlacement;
}

/** Read through the daemon's own schema, which reads each field leniently: a miss is the default. */
function parseCachedCopilot(raw: unknown): UiConfig["copilot"] {
  const parsed = CopilotConsoleConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : { ...COPILOT_CONSOLE_DEFAULTS };
}

/** Only the finite, non-negative entries of a cached reminders record, a fresh object each time. */
function parseCachedReminders(raw: unknown): UiConfig["shapingSignInReminders"] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(([, until]) => typeof until === "number" && Number.isFinite(until) && until >= 0),
  ) as UiConfig["shapingSignInReminders"];
}

function parseCachedVoice(raw: unknown): UiConfig["voice"] {
  const parsed = VoiceUiConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : { ...VOICE_UI_DEFAULTS, indicators: [...VOICE_UI_DEFAULTS.indicators] };
}

/** Only the boolean entries of a cached record, so a malformed value cannot reach a category. */
function booleansOf(raw: unknown): Record<string, boolean> {
  if (typeof raw !== "object" || raw === null) return {};
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
}

function coerce(raw: Partial<UiConfig> | null): UiConfig {
  return {
    layout: parseLayout(raw?.layout),
    residentPlacement: parseResidentPlacement(raw?.residentPlacement),
    // Only a stored `true` pins: anything else is the floating default.
    residentDrawerPinned: raw?.residentDrawerPinned === true,
    blockedPlacement: parseBlockedPlacement(raw?.blockedPlacement),
    // Only a stored `true` folds: anything else is the open default.
    blockedFrameCollapsed: raw?.blockedFrameCollapsed === true,
    conversationView: parseConversationView(raw?.conversationView),
    lineDensity: parseLineDensity(raw?.lineDensity),
    // Only a stored `true` hides the idle row: anything else is the shown default.
    idleBandHidden: raw?.idleBandHidden === true,
    // A cache written by the build that stored Disabled as `lineDensity: "hidden"` (#1399)
    // still means switched off, exactly as the daemon migrates it. Otherwise an explicit
    // boolean wins, and a miss or malformed value falls back to the shipped default (Disabled).
    lineHidden:
      (raw?.lineDensity as string | undefined) === "hidden"
        ? true
        : typeof raw?.lineHidden === "boolean"
          ? raw.lineHidden
          : UI_CONFIG_DEFAULTS.lineHidden,
    // The one-time upgrade marker rides along so a cache written after the Line defaulted off
    // is not reset again on the next cold paint if the operator re-enabled it.
    lineHiddenDefaultApplied:
      typeof raw?.lineHiddenDefaultApplied === "boolean"
        ? raw.lineHiddenDefaultApplied
        : UI_CONFIG_DEFAULTS.lineHiddenDefaultApplied,
    skin: parseSkin(raw?.skin),
    taskKindHeader: parseTaskKindHeader(raw?.taskKindHeader),
    taskKindCard: parseTaskKindCard(raw?.taskKindCard),
    backgroundAgentsStyle: parseBackgroundAgentsStyle(raw?.backgroundAgentsStyle),
    callSignCardStyle: parseCallSignCardStyle(raw?.callSignCardStyle),
    residentCardNameStyles: parseResidentCardNameStyles(raw?.residentCardNameStyles),
    keybindings: raw?.keybindings ?? UI_CONFIG_DEFAULTS.keybindings,
    alerts: {
      notifications: raw?.alerts?.notifications ?? UI_CONFIG_DEFAULTS.alerts.notifications,
      sound: raw?.alerts?.sound ?? UI_CONFIG_DEFAULTS.alerts.sound,
      // A cache from before the "What notifies you" switches reads as every switch on.
      notify: { ...UI_CONFIG_DEFAULTS.alerts.notify, ...raw?.alerts?.notify },
      reportsInInbox: raw?.alerts?.reportsInInbox ?? UI_CONFIG_DEFAULTS.alerts.reportsInInbox,
    },
    // Every category on unless the cache stored an explicit `false`: a cache from before a
    // category existed reads it on, exactly as the daemon's schema does.
    inbox: {
      categories: { ...UI_CONFIG_DEFAULTS.inbox.categories, ...booleansOf(raw?.inbox?.categories) },
      workflowRuns: {
        alerts: WorkflowAlertsSchema.safeParse(raw?.inbox?.workflowRuns?.alerts).data
          ?? UI_CONFIG_DEFAULTS.inbox.workflowRuns.alerts,
        stallMinutes: WorkflowStallMinutesSchema.safeParse(raw?.inbox?.workflowRuns?.stallMinutes).data
          ?? UI_CONFIG_DEFAULTS.inbox.workflowRuns.stallMinutes,
      },
      writtenDetail: isInboxWrittenDetail(raw?.inbox?.writtenDetail)
        ? raw.inbox.writtenDetail
        : UI_CONFIG_DEFAULTS.inbox.writtenDetail,
      automaticSummaries: typeof raw?.inbox?.automaticSummaries === "boolean"
        ? raw.inbox.automaticSummaries
        : UI_CONFIG_DEFAULTS.inbox.automaticSummaries,
    },
    inboxCategoriesSeeded: raw?.inboxCategoriesSeeded === true,
    workflowStallDefaultApplied:
      typeof raw?.workflowStallDefaultApplied === "boolean"
        ? raw.workflowStallDefaultApplied
        : UI_CONFIG_DEFAULTS.workflowStallDefaultApplied,
    richText: raw?.richText ?? UI_CONFIG_DEFAULTS.richText,
    keybindingHints: raw?.keybindingHints ?? UI_CONFIG_DEFAULTS.keybindingHints,
    guidedDispatch: raw?.guidedDispatch ?? UI_CONFIG_DEFAULTS.guidedDispatch,
    guidedTour: raw?.guidedTour ?? UI_CONFIG_DEFAULTS.guidedTour,
    operatorName: OperatorNameSchema.safeParse(raw?.operatorName).data ?? UI_CONFIG_DEFAULTS.operatorName,
    namePromptSeen: raw?.namePromptSeen ?? UI_CONFIG_DEFAULTS.namePromptSeen,
    showToursOnStartup: typeof raw?.showToursOnStartup === "boolean"
      ? raw.showToursOnStartup : UI_CONFIG_DEFAULTS.showToursOnStartup,
    // A fresh array, like `trustStaged` below. A miss reads as every announced tour already
    // seen: only the daemon's record can say a profile predates one, and the startup picker
    // waits for that record before it reads this field at all.
    announcedTours: Array.isArray(raw?.announcedTours)
      ? raw.announcedTours.filter((id): id is string => typeof id === "string")
      : [...UI_CONFIG_DEFAULTS.announcedTours],
    // A fresh array either way: the default is a shared frozen literal, and the cache must
    // hand back something the Trust panel can build its next patch from without mutating it.
    trustStaged: raw?.trustStaged ? [...raw.trustStaged] : [],
    shapingSignInReminders: parseCachedReminders(raw?.shapingSignInReminders),
    // A fresh array for the same reason `trustStaged` above is one: the Board card panel
    // builds its next patch by adding to or removing from what it reads here, and the
    // default is a shared frozen literal. Unlike `trustStaged` the default is NOT empty
    // (see `UI_CONFIG_DEFAULTS`), so a miss has to fall back to the constant rather than
    // to `[]` - falling back to `[]` here would un-hide the worktree on every cold paint,
    // which is the exact silent-reset failure this field-by-field copy exists to prevent.
    // A STORED empty array is a real answer and stays empty; `[]` is truthy.
    hiddenDisplayItems: raw?.hiddenDisplayItems
      ? [...raw.hiddenDisplayItems]
      : [...UI_CONFIG_DEFAULTS.hiddenDisplayItems],
    // The seed marker rides along so a cache written by THIS build is not seeded a second
    // time on the next cold paint, which would put back an item the operator has since
    // switched on. `??` rather than `||` for the trap the booleans below name: a stored 0
    // is a real answer, and it means "owed every seed".
    hiddenDisplayItemsSeed:
      raw?.hiddenDisplayItemsSeed ?? UI_CONFIG_DEFAULTS.hiddenDisplayItemsSeed,
    // `??` and not `||`, which is the whole hazard for a boolean that DEFAULTS TO TRUE: a
    // stored `false` is the operator's answer, and `||` would read it as absent and hand back
    // the default - re-grouping the board on every cold paint for the one person who turned it
    // off. The same trap the booleans above avoid the same way.
    groupBoardByRepo: raw?.groupBoardByRepo ?? UI_CONFIG_DEFAULTS.groupBoardByRepo,
    // `??` for the same reason: a stored value is the operator's choice of which state groups
    // the Board drill-in sidebar lists, and `||` would read a stored `false` as absent.
    boardSidebarAllSessions: raw?.boardSidebarAllSessions ?? UI_CONFIG_DEFAULTS.boardSidebarAllSessions,
    conversationRailCollapsed: raw?.conversationRailCollapsed === true,
    // A fresh array, like `trustStaged`: the column-width store builds its next patch from
    // what it reads here.
    collapsedBoardColumns: Array.isArray(raw?.collapsedBoardColumns)
      ? raw.collapsedBoardColumns.filter((id): id is string => typeof id === "string")
      : [],
    // Only a stored `true` folds, as `residentDrawerPinned` reads: anything else is the open
    // rail every earlier build drew.
    sessionRailFolded: raw?.sessionRailFolded === true,
    sessionRailWidth:
      typeof raw?.sessionRailWidth === "number" && Number.isFinite(raw.sessionRailWidth)
        ? clampSessionRailWidth(raw.sessionRailWidth)
        : null,
    // Only a stored `true` opens in reader view: anything else is the header every build drew.
    scoutHeaderCollapsed: raw?.scoutHeaderCollapsed === true,
    scoutPromptHeight:
      typeof raw?.scoutPromptHeight === "number" && Number.isFinite(raw.scoutPromptHeight)
        ? clampScoutPromptHeight(raw.scoutPromptHeight)
        : null,
    // Fresh arrays, for the reason above: the Top bar panel builds its next patch from what
    // it reads here, and a miss means the shipped bar - nothing hidden, nothing minimized.
    hiddenTopbarItems: Array.isArray(raw?.hiddenTopbarItems)
      ? raw.hiddenTopbarItems.filter((id): id is string => typeof id === "string")
      : [],
    compactTopbarItems: Array.isArray(raw?.compactTopbarItems)
      ? raw.compactTopbarItems.filter((id): id is string => typeof id === "string")
      : [],
    // Non-empty defaults, so a miss restores them while a stored [] (every control off) stays.
    pauseCardControls: Array.isArray(raw?.pauseCardControls)
      ? raw.pauseCardControls.filter((id): id is string => typeof id === "string")
      : [...UI_CONFIG_DEFAULTS.pauseCardControls],
    pauseConsoleControls: Array.isArray(raw?.pauseConsoleControls)
      ? raw.pauseConsoleControls.filter((id): id is string => typeof id === "string")
      : [...UI_CONFIG_DEFAULTS.pauseConsoleControls],
    // Only a stored `false` turns either off: a miss is the shipped default, which is on.
    achievementsEnabled: raw?.achievementsEnabled !== false,
    achievementsChime: raw?.achievementsChime !== false,
    // Read through the daemon's own schema, so an unknown placement is the default toast and a
    // miss is the shipped status line and edge light, exactly as `UiConfigSchema` reads them.
    // `safeParse`, and the defaults for this field alone on a failure: a cached value this build
    // cannot read (a newer build's longer indicator list, say) must not throw away every other
    // cached preference.
    voice: parseCachedVoice(raw?.voice),
    copilot: parseCachedCopilot(raw?.copilot),
  };
}

/**
 * Settings left by a build that stored each one under its own key.
 *
 * Returns null when this origin has nothing from any generation, which is the ordinary
 * case and must stay distinguishable from "found, and it says use the defaults" - the
 * caller only pushes a real find up to the daemon.
 */
export function readLegacySettings(): UiConfig | null {
  const layout = readLegacy("layout");
  const keybindings = parseJson<UiConfig["keybindings"]>(readLegacy("keybindings"));
  const alerts = parseJson<Partial<UiConfig["alerts"]>>(readLegacy("alerts"));
  const richText = readLegacy("rich-text");
  if (layout === null && keybindings === null && alerts === null && richText === null) {
    return null;
  }
  return coerce({
    // Unparseable or unknown values fall through to the defaults in `coerce`.
    layout: (layout ?? undefined) as LayoutMode | undefined,
    keybindings: keybindings ?? undefined,
    alerts: alerts as UiConfig["alerts"] | undefined,
    // Only the exact string the old build wrote counts as "off"; anything else is unset.
    richText: richText === null ? undefined : richText === "1",
  });
}

/**
 * The cached config, or the shipped defaults. Safe to call at module load.
 *
 * Seeded through the SAME shared migration the daemon runs, and that is not belt-and-braces.
 * This copy is what the first paint reads, synchronously, before `hydrateUiConfig` has been
 * anywhere - so a cache written by an older build would draw a ships-hidden item switched ON
 * for a frame and then have it vanish, which reads as a rendering fault. The daemon's seeding
 * is what makes the answer durable; this is what makes the correction invisible.
 */
export function readCache(): UiConfig {
  const raw = parseJson<Partial<UiConfig>>(read(CACHE_KEY));
  return coerce(seedWorkflowStallDefault(seedLineHiddenDefault(seedHiddenDisplayItems(raw))) as Partial<UiConfig> | null);
}

/** Mirror the daemon's copy locally, so the next load paints it without waiting. */
export function writeCache(config: UiConfig): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(config));
  } catch {
    /* storage unavailable - the daemon still has it; we just repaint from defaults */
  }
}
