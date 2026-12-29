import { mergeInboxConfig } from "@shared/inbox/written-detail.ts";
import { persistConfigPatch } from "./config-patch-storage.ts";
import { randomUUID } from "node:crypto";
import {
  seedHiddenDisplayItems,
  seedLineHiddenDefault,
  seedWorkflowStallDefault,
  SkinIdSchema,
  UI_CONFIG_DEFAULTS,
  UiConfigSchema,
} from "@shared/protocol.ts";
import type { NamePromptAnswer, UiConfig, UiConfigPatch, UiConfigView } from "@shared/protocol.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { SKIN_SETTING } from "@shared/session-settings-metadata.ts";
import type { SettingDescriptor } from "./settings-dispatcher.ts";
import { SKINS, isSkinId, skinById, type SkinId } from "@shared/skins.ts";
import { STATE_DIR } from "./config.ts";
import { getAppConfig, openDb, setAppConfig } from "./db.ts";
import { readUiConfigSeed } from "./ui-config-seed.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import {
  VOICE_FLAG,
  VOICE_INDICATORS_MAX,
  VOICE_SURFACE_PLACEMENT_FLAG,
  VOICE_UI_DEFAULTS,
  VoiceSurfacePlacementsPatchSchema,
  VoiceUiConfigSchema,
  resolvedVoicePlacements,
  surfaceToLegacyPlacement,
  uniformVoicePlacements,
  type VoiceIndicatorId,
  type VoiceRevision,
  type VoiceSurfacePlacements,
} from "@shared/voice.ts";
import { rememberWindowBackground, windowBackgroundPath } from "./window-background.ts";

// The dashboard's own preferences - layout, keybindings, alert delivery, rich text -
// mirroring harnesses.ts/foreman/config.ts/skills/config.ts: a schema-validated blob over
// the `app_config` KV, so a new key needs no migration.
//
// The daemon mostly stores these and does nothing else with them; the Inbox figures
// (`inbox-figures.ts`) are the exception, reading the Inbox categories and Board placement so
// the tray counts what the dashboard counts. They were per-origin `localStorage` until the Mission Control
// rename reset all four (docs/plans/ui-settings-to-daemon/plan.md), and the fix is simply
// to keep them somewhere that is actually per-machine - which the daemon already is.

const CONFIG_ENTRY = APP_CONFIG_ENTRIES.ui;
const skinListeners = new Set<() => void>();

export function onUiSkinChanged(listener: () => void): () => void {
  skinListeners.add(listener);
  return () => { skinListeners.delete(listener); };
}

const configListeners = new Set<() => void>();

/**
 * Told after every saved change to the UI config, whichever route or setting wrote it. The
 * daemon's own readers of these preferences - the Inbox figures read the Inbox categories and the
 * Board placement settings - subscribe here, because `PUT /api/ui/config` broadcasts no event.
 */
export function onUiConfigChanged(listener: () => void): () => void {
  configListeners.add(listener);
  return () => { configListeners.delete(listener); };
}

const indicatorListeners = new Set<(indicators: string[], writeId?: string) => void>();
const indicatorSource = randomUUID();
let lastIndicators: string | undefined;
let indicatorRevision = 0;

/** True only when both base Voice addressing and the independent surface placement preview are enabled. */
export function voiceSurfacePlacementActive(): boolean {
  return featureEnabled(VOICE_FLAG) && featureEnabled(VOICE_SURFACE_PLACEMENT_FLAG);
}

/** Reads share a version. A committed choice or observed preview-mode change advances the revision. */
export function voiceIndicatorVersion(voice: UiConfig["voice"], committed = false): VoiceRevision {
  const placementsActive = voiceSurfacePlacementActive();
  const key = JSON.stringify([
    voice.indicators,
    voice.confirmation,
    placementsActive,
    ...(placementsActive ? [resolvedVoicePlacements(voice)] : []),
  ]);
  if (committed || key !== lastIndicators) {
    lastIndicators = key;
    indicatorRevision++;
  }
  return { source: indicatorSource, revision: indicatorRevision };
}

export function onVoiceIndicatorsChanged(listener: (indicators: string[], writeId?: string) => void): () => void {
  indicatorListeners.add(listener);
  return () => { indicatorListeners.delete(listener); };
}

/**
 * When both `voice` and `voice-surface-placement` are enabled, ensure `ui.voice` carries a
 * migrated `placements` map (seeded uniformly from legacy `confirmation` on upgrade) and a
 * synchronized legacy `confirmation` fallback (`surfaceToLegacyPlacement(placements.countdown)`).
 */
function reconcileVoiceForPreview(voice: UiConfig["voice"]): UiConfig["voice"] {
  if (!voiceSurfacePlacementActive()) return voice;
  if (!voice.placements) {
    return {
      ...voice,
      placements: uniformVoicePlacements(voice.confirmation),
    };
  }
  const syncedConfirmation = surfaceToLegacyPlacement(voice.placements.countdown);
  return voice.confirmation === syncedConfirmation ? voice : { ...voice, confirmation: syncedConfirmation };
}

/** Project a voice config for wire delivery, withholding `placements` while the preview is inactive. */
export function publicVoiceUi(voice: UiConfig["voice"]): UiConfig["voice"] {
  if (voiceSurfacePlacementActive() || !voice.placements) return voice;
  const { placements: _withheld, ...withoutPlacements } = voice;
  return withoutPlacements;
}

/** Reading the event-stream snapshot must not depend on unrelated dashboard preferences. */
export function storedVoiceUi() {
  const raw = getAppConfig(CONFIG_ENTRY);
  const voice = VoiceUiConfigSchema.safeParse(raw?.voice);
  const parsed = voice.success ? voice.data : { ...VOICE_UI_DEFAULTS, indicators: [...VOICE_UI_DEFAULTS.indicators] };
  const reconciled = reconcileVoiceForPreview(parsed);
  // Persist the migrated map or reconciled fallback before publishing a preview-enabled selection
  // so SSE snapshots, HTTP reads, and downgrades observe one consistent SQLite record regardless
  // of read order.
  if (
    reconciled !== parsed
    && typeof raw === "object"
    && raw !== null
    && !Array.isArray(raw)
    && typeof raw.voice === "object"
    && raw.voice !== null
    && !Array.isArray(raw.voice)
  ) {
    setAppConfig(CONFIG_ENTRY, {
      ...raw,
      voice: {
        ...raw.voice,
        confirmation: reconciled.confirmation,
        placements: reconciled.placements,
      },
    } as UiConfig);
  }
  return reconciled;
}

/**
 * Cards was persisted as `grid` before that layout was retired. Keep the compatibility
 * seam here, at the durable store boundary: the public schema rejects new `grid` writes,
 * while a machine upgrading from an older build is rewritten to the shipped default
 * layout the first time its config is read.
 */
function migrateRetiredLayout(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const stored = raw as Record<string, unknown>;
  return stored.layout === "grid"
    ? { ...stored, layout: UI_CONFIG_DEFAULTS.layout }
    : raw;
}

/**
 * Guided-tour onboarding is for a profile with no UI config yet, not every profile upgraded
 * from a build before this key existed. A missing key on an existing record is therefore an
 * explicit off migration, while `undefined` still reaches the schema's shipped true default.
 */
/**
 * The one build that stored Disabled as a third density (#1399) wrote `lineDensity: "hidden"`.
 * This one keeps that as its own key, `lineHidden`, because a third density fails every UI
 * preference on any daemon before it (see `LINE_DENSITIES`) - so a stored "hidden" is moved
 * across rather than refused, or the same failure would land on this build instead. The
 * density it was switched off from was never recorded, so the shipped one stands in.
 */
function migrateHiddenLineDensity(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const stored = raw as Record<string, unknown>;
  return stored.lineDensity === "hidden"
    ? { ...stored, lineDensity: UI_CONFIG_DEFAULTS.lineDensity, lineHidden: true }
    : raw;
}

function migrateGuidedTour(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const stored = raw as Record<string, unknown>;
  return "guidedTour" in stored ? raw : { ...stored, guidedTour: false };
}

/**
 * A record stored before `announcedTours` existed belongs to a profile that predates every tour
 * on `ANNOUNCED_TOURS`, so it is owed each of them once: an empty list, where a record parsed
 * from nothing takes the schema's full one. The same absence-on-a-stored-record signal
 * `migrateGuidedTour` reads, and it holds for the same reason - an older build cannot have
 * written a key this one invented.
 */
function migrateOnboarding(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const stored = raw as Record<string, unknown>;
  if ("announcedTours" in stored && "namePromptSeen" in stored) return raw;
  // A saved record missing either acknowledgement predates that prompt.
  return { announcedTours: [], namePromptSeen: false, ...stored };
}

/** Apply `reconcileVoiceForPreview` to a stored `ui.voice` record before schema parsing. */
function migrateVoicePlacements(raw: unknown): unknown {
  if (!voiceSurfacePlacementActive()) return raw;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const stored = raw as Record<string, unknown>;
  const voice = stored.voice;
  if (typeof voice !== "object" || voice === null || Array.isArray(voice)) return raw;
  const parsed = VoiceUiConfigSchema.safeParse(voice);
  if (!parsed.success) return raw;
  const reconciled = reconcileVoiceForPreview(parsed.data);
  if (reconciled === parsed.data) return raw;
  return {
    ...stored,
    voice: {
      ...(voice as Record<string, unknown>),
      confirmation: reconciled.confirmation,
      placements: reconciled.placements,
    },
  };
}

/**
 * The stored skin id exactly as written, when it is one this build does not ship - a skin a
 * newer build added, read here after a downgrade. Null for a known id, a missing one, or
 * anything that is not an id.
 */
function unshippedStoredSkin(stored: unknown): string | null {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return null;
  const skin = (stored as { skin?: unknown }).skin;
  return typeof skin === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(skin) && !isSkinId(skin) ? skin : null;
}

/**
 * Write the whole `ui` record without losing a skin this build cannot represent.
 *
 * An unknown stored id READS as Default (`UiConfigSchema`), so a downgrade still opens. But
 * every write here persists the whole parsed record, and writing that Default back would erase
 * the operator's choice for good: changing an unrelated Display setting in an older build, or
 * this module's own migration write, would leave them on Default after upgrading again. So a
 * write that is not about the skin keeps the stored id as it was. Choosing a skin replaces it.
 */
function persistUiConfig(config: UiConfig, stored: unknown, choosesSkin: boolean): void {
  const unshipped = choosesSkin ? null : unshippedStoredSkin(stored);
  setAppConfig(CONFIG_ENTRY, { ...getAppConfig(CONFIG_ENTRY), ...config, ...(unshipped !== null && { skin: unshipped }) } as UiConfig);
}

/** The current config, with schema defaults applied over whatever was stored. */
export function getUiConfig(persistMigration = true): UiConfig {
  const stored = getAppConfig(CONFIG_ENTRY);
  const seed = readUiConfigSeed(stored);
  if (stored === undefined || seed) {
    const defaults = UiConfigSchema.parse({ ...seed, namePromptSeen: !getAppConfig(APP_CONFIG_ENTRIES.predatesNamePrompt) });
    const voice = reconcileVoiceForPreview(defaults.voice);
    return voice === defaults.voice ? defaults : { ...defaults, voice };
  }
  // `seedHiddenDisplayItems` and `seedLineHiddenDefault` are shared rather than written here,
  // for the reason their own comments give: the browser's `localStorage` copy is what the
  // FIRST PAINT reads, so a migration only the daemon performed would show the old state for
  // one frame and then correct itself. Both run on the raw record, like the ones above, so the
  // absence of their markers still means "written before this build".
  const migrated = migrateVoicePlacements(seedWorkflowStallDefault(seedLineHiddenDefault(
    seedHiddenDisplayItems(migrateOnboarding(
      migrateGuidedTour(migrateHiddenLineDensity(migrateRetiredLayout(stored))),
    )),
  )));
  const parsed = UiConfigSchema.parse(migrated);
  const voice = reconcileVoiceForPreview(parsed.voice);
  const config = voice === parsed.voice ? parsed : { ...parsed, voice };
  if (persistMigration && migrated !== stored) {
    persistUiConfig(config, stored, false);
  }
  return config;
}

/**
 * The config plus whether one was ever saved.
 *
 * Read from the KV directly rather than comparing `getUiConfig()` to the defaults: an
 * operator who saves the defaults on purpose HAS configured this, and a value-compare
 * would call that unset and let the dashboard adopt stale `localStorage` over it.
 */
export function uiConfigView(): UiConfigView {
  const stored = getAppConfig(CONFIG_ENTRY);
  const configured = stored !== undefined && !readUiConfigSeed(stored);
  const config = getUiConfig();
  if (featureEnabled(VOICE_FLAG)) {
    const version = voiceIndicatorVersion(config.voice);
    const voice = publicVoiceUi(config.voice);
    return { configured, config: voice === config.voice ? config : { ...config, voice }, voiceIndicatorVersion: version };
  }
  // Behind its flag like every voice surface: with it off the response is the one an install
  // without voice gave. The stored value is kept, and returns with the flag.
  const { voice: _withheld, ...withoutVoice } = config;
  return { configured, config: withoutVoice };
}

/**
 * `announcedTours` only grows. Each window records its picker's announcements from its own copy of
 * the list, which can be older than the daemon's, and a window with voice off records fewer tours
 * than one with it on (`recordTourAnnouncements`), so a whole-list write could drop a tour another
 * window had just announced and owe it a second announcement. A list that names tours is therefore
 * added to what is stored. Only an empty list replaces it: adopting a legacy profile, which is
 * owed every tour.
 */
function withAnnouncementsAdded(current: UiConfig, patch: UiConfigPatch): UiConfigPatch {
  if (!Array.isArray(patch.announcedTours) || !patch.announcedTours.length) return patch;
  return { ...patch, announcedTours: [...new Set([...current.announcedTours, ...patch.announcedTours])] };
}

/** The daemon is the sole writer. Keep this check and write synchronous so the first answer wins. */
export function answerNamePrompt(answer: NamePromptAnswer): boolean {
  if (getUiConfig(false).namePromptSeen) return false;
  writeUiConfig({ ...answer, namePromptSeen: true });
  return true;
}

type DaemonUiPatch = UiConfigPatch & Pick<UiConfig, "whatsNewSeen">;

export function setUiConfig(patch: DaemonUiPatch, voiceWriteId?: string): UiConfig {
  // A full config can satisfy a partial TypeScript type even with extra fields.
  if ("namePromptSeen" in patch) throw new Error("namePromptSeen is owned by the name prompt");
  return writeUiConfig(patch.operatorName === undefined ? patch : { ...patch, namePromptSeen: true }, voiceWriteId);
}

/**
 * Merge a patch over the current config, persist, and return the result.
 *
 * A SHALLOW spread is correct here, unlike `setHarnessesConfig`'s per-agent merge: each
 * top-level field is owned whole by one panel, so `{keybindings: {...}}` means "these are
 * now the overrides", not "add these to the ones already there". Merging `keybindings`
 * per-key would make a reset-to-default unexpressible - dropping an override is exactly
 * an absent key - and `resetAll` would silently do nothing.
 */
function writeUiConfig(patch: DaemonUiPatch & { namePromptSeen?: true }, voiceWriteId?: string): UiConfig {
  // The stored schema reads an unknown skin as Default (a downgrade must still open), so the
  // merged parse below would quietly store Default for a bad id. Refuse it here instead, as
  // the route's patch schema does, so no caller can write a skin by accident.
  if (patch.skin !== undefined) SkinIdSchema.parse(patch.skin);
  const stored = getAppConfig(CONFIG_ENTRY);
  const current = getUiConfig();
  if (patch.whatsNewSeen !== undefined) {
    patch = { ...patch, whatsNewSeen: [...new Set([...(current.whatsNewSeen ?? []), ...patch.whatsNewSeen])] };
  }
  // Preserve omitted placements and keep confirmation aligned while the preview is active.
  if (patch.voice !== undefined) {
    const mergedVoice = patch.voice.placements === undefined && current.voice.placements !== undefined
      ? { ...patch.voice, placements: current.voice.placements }
      : patch.voice;
    patch = { ...patch, voice: reconcileVoiceForPreview(mergedVoice) };
  }
  patch = withAnnouncementsAdded(current, patch);
  const mergedInbox = mergeInboxConfig(current.inbox, patch.inbox);
  const next = UiConfigSchema.parse({ ...current, ...patch, ...(patch.inbox ? { inbox: mergedInbox } : {}) });
  // A dismissal can arrive before the browser has adopted its legacy preferences.
  // Keep just the history until the first actual preference write.
  const history = readUiConfigSeed(patch);
  const automaticSummariesToggled = current.inbox.automaticSummaries !== next.inbox.automaticSummaries;
  const writeUiRow = () => {
    if (history && (stored === undefined || readUiConfigSeed(stored))) {
      setAppConfig(CONFIG_ENTRY, history);
    } else {
      persistConfigPatch(CONFIG_ENTRY, current, next, patch, ["alerts", "inbox"]);
    }
  };
  if (automaticSummariesToggled) {
    // Atomically close the durable activation epoch alongside any opt-out or re-enable write.
    // On opt-out this guarantees `recording_active` cannot stay open if the write fails; on
    // re-enable (`false -> true`) it ensures a fresh epoch is always minted even if a prior close
    // failed or was bypassed.
    const d = openDb();
    d.exec("SAVEPOINT ui_automatic_summaries_sync");
    try {
      writeUiRow();
      d.prepare("UPDATE inbox_summary_state SET recording_active = 0, updated_at = ? WHERE id = 1")
        .run(Date.now());
      d.exec("RELEASE SAVEPOINT ui_automatic_summaries_sync");
    } catch (error) {
      d.exec("ROLLBACK TO SAVEPOINT ui_automatic_summaries_sync");
      d.exec("RELEASE SAVEPOINT ui_automatic_summaries_sync");
      throw error;
    }
  } else {
    writeUiRow();
  }
  if (patch.voice) {
    voiceIndicatorVersion(next.voice, true);
    for (const listener of indicatorListeners) {
      try { listener(next.voice.indicators, voiceWriteId); }
      catch (error) { console.warn("[voice] indicator listener failed:", error); }
    }
  }
  for (const listener of configListeners) {
    try { listener(); }
    catch (error) { console.warn("[ui-config] a config change listener failed:", error); }
  }
  if (patch.skin !== undefined) syncWindowBackground(next.skin);
  if (patch.skin !== undefined && stored?.skin !== next.skin) {
    for (const listener of skinListeners) {
      try { listener(); }
      catch { console.warn("[ui-config] could not publish the skin change"); }
    }
  }
  return next;
}

/**
 * Give the Inbox's Reports category the old "Agent reports are listed in the inbox" switch's
 * value, once, the first time the `inbox-title-bar` flag is seen on: an operator who had turned
 * reports out of the inbox keeps them out. Run in the daemon, at launch and on every feature-flag
 * change, so every window reads one answer. Returns whether it wrote anything; a record already
 * seeded, or a flag that is off, is left alone.
 */
export function seedInboxCategories(flagOn: boolean): boolean {
  if (!flagOn) return false;
  const current = getUiConfig();
  if (current.inboxCategoriesSeeded) return false;
  setUiConfig({
    inbox: { ...current.inbox, categories: { ...current.inbox.categories, reports: current.alerts.reportsInInbox } },
    inboxCategoriesSeeded: true,
  });
  return true;
}

export const uiSkinSetting: SettingDescriptor = {
  ...SKIN_SETTING,
  control: "skin",
  access: "read-write",
  replacement: "scalar",
  schema: SkinIdSchema,
  constraints: { choicesOnly: true },
  choices: () => SKINS.map(({ id, label }) => ({ value: id, label })),
  read: () => getUiConfig(false).skin,
  write: value => setUiConfig({ skin: SkinIdSchema.parse(value) }).skin,
};

/** Merge a legacy placement change with the latest indicator selection, preserving independent placements while the preview is off. */
export function setVoiceConfirmation(confirmation: UiConfig["voice"]["confirmation"], writeId?: string): UiConfig["voice"] {
  const current = storedVoiceUi();
  if (!voiceSurfacePlacementActive()) {
    return setUiConfig({ voice: { ...current, confirmation } }, writeId).voice;
  }
  return setUiConfig({ voice: { ...current, confirmation, placements: uniformVoicePlacements(confirmation) } }, writeId).voice;
}

/** Merge one or more independent surface placements and keep legacy `confirmation` synced for downgrade safety. */
export function setVoicePlacements(patch: Partial<VoiceSurfacePlacements>, writeId?: string): UiConfig["voice"] {
  const validated = VoiceSurfacePlacementsPatchSchema.parse(patch);
  const current = storedVoiceUi();
  const base = resolvedVoicePlacements(current);
  const placements: VoiceSurfacePlacements = {
    countdown: validated.countdown ?? base.countdown,
    notices: validated.notices ?? base.notices,
    picker: validated.picker ?? base.picker,
  };
  const confirmation = surfaceToLegacyPlacement(placements.countdown);
  return setUiConfig({ voice: { ...current, confirmation, placements } }, writeId).voice;
}

/** The daemon reads and writes synchronously, so independent checkbox edits compose. */
export function setVoiceIndicator(id: VoiceIndicatorId, enabled: boolean): UiConfig["voice"] | null {
  const voice = getUiConfig().voice;
  if (voice.indicators.includes(id) === enabled) return voice;
  if (enabled && voice.indicators.length >= VOICE_INDICATORS_MAX) return null;
  const indicators = enabled ? [...voice.indicators, id] : voice.indicators.filter(item => item !== id);
  return setUiConfig({ voice: { ...voice, indicators } }).voice;
}

/**
 * The stored skin on its own, for the two readers that run outside a settings request: daemon
 * startup and serving the dashboard document.
 *
 * Deliberately NOT `getUiConfig(false).skin`. That parses the whole record strictly, so one
 * malformed field elsewhere (a hand-edited `layout`, a record from a newer build) would throw -
 * aborting daemon startup, or failing every page load. Reading only `skin` keeps a valid stored
 * Daylight in force even then. An unknown or unreadable skin is Default, as `UiConfigSchema`
 * reads it, and this never throws.
 */
export function storedSkin(): SkinId {
  try {
    const stored = getAppConfig(CONFIG_ENTRY) as unknown as { skin?: unknown } | null | undefined;
    const skin = typeof stored === "object" && stored !== null ? stored.skin : undefined;
    return isSkinId(skin) ? skin : UI_CONFIG_DEFAULTS.skin;
  } catch (error) {
    console.warn("[ui-config] could not read the stored skin:", error);
    return UI_CONFIG_DEFAULTS.skin;
  }
}

/** Reload UI config side effects after a settings backup restore. */
export function reloadUiConfig(): void {
  syncWindowBackground();
  for (const listener of configListeners) {
    try { listener(); }
    catch (error) { console.warn("[ui-config] a config change listener failed:", error); }
  }
}

/**
 * Keep the desktop window's launch colour in step with the stored skin.
 *
 * The shell paints its window before the dashboard loads, from a file in the state home
 * (`window-background.ts`), and this is that file's only writer. A page's own reports are
 * never persisted, since a page can be showing a stale skin, so a skin chosen anywhere -
 * a browser tab included - reaches the next desktop launch only through here. Called on every
 * skin write, after a settings restore, and at daemon startup. The colour is the registry's
 * swatch, which `test/skins.test.ts` holds equal to the skin's own `--bg`. Never throws, so it
 * can neither fail the write that prompted it nor abort startup.
 */
export function syncWindowBackground(skin?: SkinId): void {
  try {
    rememberWindowBackground(windowBackgroundPath(STATE_DIR), skinById(skin ?? storedSkin()).swatches.bg);
  } catch (error) {
    console.warn("[ui-config] could not remember the window background:", error);
  }
}
