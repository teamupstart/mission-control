import { newRequestId } from "./request-id.ts";
import { useSyncExternalStore } from "react";
import type { NamePromptAnswer, UiConfig, UiConfigPatch, UiConfigView } from "@shared/protocol.ts";
import { mergeInboxConfig } from "@shared/inbox/written-detail.ts";
import { VOICE_SURFACE_CATEGORIES, type VoiceConfirmationPlacement, type VoiceIndicatorId, type VoiceRevision, type VoiceSurfaceCategory, type VoiceSurfacePlacements } from "@shared/voice.ts";
import { api, fetchUiConfig, fetchUiSkin } from "./api.ts";
import { isSkinId } from "@shared/skins.ts";
import { readCache, readLegacySettings, writeCache } from "./uiCache.ts";

/**
 * The dashboard's preferences, as one module-level store over `app_config.ui`.
 *
 * A MODULE store rather than a hook plus a provider, matching `keybindings.ts` (which now
 * reads from this one) and for its reason: the four consumers sit at different heights -
 * `App` renders the layout, `RichTextProvider` is mounted above `App` in `main.tsx`, the
 * keybinding store is not in the tree at all, and the transcript is many levels down. A
 * provider would have to wrap all of that, and any consumer holding its own `useState`
 * over the same key would let two surfaces disagree about one setting.
 *
 * `current` is seeded SYNCHRONOUSLY from the cache at module load, so the first paint has
 * the real layout and the real chords rather than a frame of defaults that then snap.
 * The fetch that follows is authoritative and replaces it.
 *
 * Deliberately not polled, unlike `useHarnesses` / `useForeman`: those hooks are alive
 * only while a rarely-opened modal is, whereas this one is alive for the life of the app,
 * and a request every 4s forever to notice an edit made in a second dashboard tab is a
 * bad trade. Skin invalidations and voice indicator edits arrive through bounded events.
 */

/**
 * The skin the daemon served this document with (`src/server/dashboard-document.ts`), or null
 * where nothing served one - the Vite dev server, a test. It is the daemon's stored answer at
 * load time, so it beats a cache that a new profile does not have or another browser made stale:
 * without it `lib/skin.ts` would apply the cache's Default over the document's Daylight before
 * the fetch below put it back, which is a dark frame.
 */
function servedSkin(): UiConfig["skin"] | null {
  if (typeof document === "undefined") return null;
  const value = document.querySelector?.('meta[name="mission-skin"]')?.getAttribute("content");
  return isSkinId(value) ? value : null;
}

function firstPaintConfig(): UiConfig {
  const cached = readCache();
  const served = servedSkin();
  return served === null ? cached : { ...cached, skin: served };
}

let current: UiConfig = firstPaintConfig();
const listeners = new Set<() => void>();
let hydrated = false;
let hydrationRetryTimer: ReturnType<typeof setTimeout> | null = null;
const writeGeneration = new Map<keyof UiConfig, number>();
let inboxDetailGeneration = 0;
const workflowGeneration = { stallMinutes: 0, alerts: 0 };
let inboxAutomaticGeneration = 0;
const inboxCategoryGeneration = new Map<string, number>();
let confirmedSkin = current.skin;
let confirmedInbox: UiConfig["inbox"] = {
  ...current.inbox,
  categories: { ...current.inbox.categories },
};
let skinReadGeneration = 0;
let skinRefreshPending = false;
const SKIN_REQUEST_TIMEOUT_MS = 5_000;
const SKIN_RETRY_MS = 1_000;
const SKIN_MAX_RETRY_MS = 30_000;
let skinRetryTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSkinWrites = 0;
let skinWriteTail = Promise.resolve();
/**
 * Resident name with call sign writes, saved in the order they were made, like skin writes. Each
 * checkbox sends the whole style list it rebuilt from the last one drawn, and the daemon parses
 * each body before it writes, so two overlapping requests could store the earlier list over the
 * later one: Subtitle then Expanding chip would keep only the subtitle after a reload.
 */
let residentCardNameWriteTail = Promise.resolve();
/**
 * Inbox writes, saved in the order they were made for the same reason. Each category toggle sends
 * the whole `inbox` object as it stood at that click, so an older request answered last would put
 * back a category the operator had just changed.
 */
let inboxWriteTail = Promise.resolve();
/**
 * Pane layout writes (the session rail's width, the scout prompt's height, the scout reader's fold),
 * serialized in order so rapid keyboard steps and toggles persist the last choice rather than letting
 * an earlier request finish last.
 */
let paneLayoutWriteTail = Promise.resolve();
/** How long one pane layout write may hold the queue before timing out as refused. */
export const PANE_LAYOUT_REQUEST_TIMEOUT_MS = 5_000;
/**
 * How long one inbox write may hold the queue. A request the daemon never answers is aborted and
 * reported as refused, which rolls back the fields it still owns and releases the next write.
 */
export const INBOX_REQUEST_TIMEOUT_MS = 5_000;

/** Fetch just the skin into the live store after a daemon invalidation or reconnect. */
export async function refreshUiSkin(): Promise<void> {
  if (skinRetryTimer !== null) clearTimeout(skinRetryTimer);
  skinRetryTimer = null;
  const generation = ++skinReadGeneration;
  skinRefreshPending = true;
  await readUiSkin(generation, SKIN_RETRY_MS);
}

async function readUiSkin(generation: number, delay: number): Promise<void> {
  if (!hydrated || pendingSkinWrites > 0) return;
  const view = await fetchUiSkin(AbortSignal.timeout(SKIN_REQUEST_TIMEOUT_MS));
  if (generation !== skinReadGeneration) return;
  if (!view || !isSkinId(view.skin)) {
    skinRetryTimer = setTimeout(() => {
      skinRetryTimer = null;
      if (generation === skinReadGeneration) void readUiSkin(generation, Math.min(delay * 2, SKIN_MAX_RETRY_MS));
    }, delay);
    return;
  }
  skinRefreshPending = false;
  confirmedSkin = view.skin;
  if (current.skin !== confirmedSkin) commit({ ...current, skin: confirmedSkin });
}

let preferenceRevision = 0;
let preferencesPending = false;
let preferenceWritesPending = 0;
let preferenceRetry: ReturnType<typeof setTimeout> | undefined;

/** Reconcile ordinary preferences without disturbing skin and voice's ordered stores. */
export async function refreshUiPreferences(delay = 1_000): Promise<void> {
  clearTimeout(preferenceRetry);
  const revision = ++preferenceRevision;
  preferencesPending = true;
  if (!hydrated || preferenceWritesPending) return;
  const view = await fetchUiConfig(AbortSignal.timeout(5_000));
  if (revision !== preferenceRevision) return;
  if (!view) {
    preferenceRetry = setTimeout(() => void refreshUiPreferences(Math.min(delay * 2, 30_000)), delay);
    return;
  }
  preferencesPending = false;
  const { skin: _skin, voice: _voice, ...preferences } = view.config;
  if (preferences.inbox?.categories) {
    confirmedInbox = { ...preferences.inbox, categories: { ...preferences.inbox.categories } };
  }
  commit({ ...current, ...preferences });
}

export const UI_CONFIG_HYDRATE_RETRY_MS = 1_000;
export const UI_CONFIG_HYDRATE_MAX_RETRY_MS = 30_000;
let hydrationRetryDelay = UI_CONFIG_HYDRATE_RETRY_MS;

function emit(): void {
  for (const l of listeners) l();
}

/** Adopt a config as the truth: store it, mirror it to the cache, wake subscribers. */
function commit(next: UiConfig): void {
  current = next;
  writeCache(next);
  emit();
}

/**
 * The daemon's config as this window keeps it. `voice` is withheld while the `voice` flag is off
 * (`UiConfigViewSchema`); this window then keeps the value it already holds, cached or default,
 * so the record it draws from stays whole.
 */
function applyHydratedConfig(
  { config, voiceIndicatorVersion }: UiConfigView, indicatorsAtRead: string[], skinGenerationAtRead: number,
): void {
  // A stream invalidation or an optimistic write may already have superseded this read.
  if (!pendingSkinWrites && skinGenerationAtRead === skinReadGeneration) confirmedSkin = config.skin;
  else config = { ...config, skin: current.skin };
  if (preferenceWritesPending === 0 && config.inbox?.categories) {
    confirmedInbox = { ...config.inbox, categories: { ...config.inbox.categories } };
  }
  const voice = config.voice ?? current.voice;
  const overlap = current.voice.indicators !== indicatorsAtRead;
  if (config.voice && (overlap || !acceptIndicatorVersion(voiceIndicatorVersion))) {
    // The snapshot may predate our save or include a peer's later edit.
    commit({ ...config, voice: current.voice });
    if (overlap) void reconcileVoiceIndicators();
    return;
  }
  commit({ ...config, voice });
}

/** The live config. Safe to read at module load and outside React. */
export function uiConfig(): UiConfig {
  return current;
}

/** Whether a daemon-backed config has arrived and automatic onboarding may evaluate it. */
export function uiConfigHydrated(): boolean {
  return hydrated;
}

function retryHydration(): void {
  if (hydrated || hydrationRetryTimer !== null) return;
  const delay = hydrationRetryDelay;
  hydrationRetryDelay = Math.min(delay * 2, UI_CONFIG_HYDRATE_MAX_RETRY_MS);
  hydrationRetryTimer = setTimeout(() => {
    hydrationRetryTimer = null;
    void hydrateUiConfig();
  }, delay);
}

/**
 * Fetch the daemon's copy and take it as the truth, adopting pre-rename `localStorage`
 * first if the daemon has never held one.
 *
 * On an unreachable daemon this keeps the current cache for rendering but leaves hydration
 * incomplete and retries. A default-on onboarding setting must never infer a fresh profile
 * merely because the daemon could not answer.
 */
export async function hydrateUiConfig(): Promise<void> {
  if (hydrated) return;
  const indicatorsAtRead = current.voice.indicators;
  const skinGenerationAtRead = skinReadGeneration;
  const view = await fetchUiConfig();
  if (!view) {
    retryHydration();
    return;
  }
  hydrationRetryDelay = UI_CONFIG_HYDRATE_RETRY_MS;
  applyHydratedConfig(view, indicatorsAtRead, skinGenerationAtRead);
  if (!view.configured) {
    // Nothing has ever been saved, so anything this origin still holds under an older
    // product name is worth rescuing. Only here: once the daemon has a config, it wins,
    // and a stray from a rename two generations back must never overwrite it.
    const legacy = readLegacySettings();
    if (legacy) {
      // Retain the old one-time flag's upgrade behavior for compatible clients.
      // The independent startup-picker preference keeps its default-on value, and an
      // adopted profile predates every announced tour, so it is owed each of them once.
      // Only import fields the legacy browser stored. Filled defaults such as Commander
      // would otherwise look like the operator had chosen them.
      const { layout, keybindings, alerts, richText } = legacy;
      if (!await updateUiConfig({ layout, keybindings, alerts, richText, guidedTour: false, announcedTours: [] })) {
        retryHydration();
        return;
      }
    }
  }
  hydrated = true;
  emit();
  if (skinRefreshPending) void refreshUiSkin();
  if (preferencesPending) void refreshUiPreferences();
}

function beginPreferenceWrite(): void {
  preferenceWritesPending++;
  preferenceRevision++;
}

function endPreferenceWrite(): void {
  if (--preferenceWritesPending === 0 && preferencesPending) void refreshUiPreferences();
}

/** A peer may have settled onboarding. Only show the name the daemon accepted. */
export async function answerNamePrompt(answer: NamePromptAnswer, signal: AbortSignal): Promise<boolean> {
  beginPreferenceWrite();
  try {
    const { ok, config } = await api.answerNamePrompt(answer, signal);
    if (!ok || !config?.namePromptSeen) return false;
    commit({ ...current, operatorName: config.operatorName, namePromptSeen: true });
    return true;
  } finally {
    endPreferenceWrite();
  }
}

/**
 * Apply a patch optimistically and TAKE IT BACK if the daemon refuses, so no control ever
 * shows a setting that isn't in force. Same contract as `useHarnesses.update`.
 */
export async function updateUiConfig(patch: UiConfigPatch, signal?: AbortSignal): Promise<boolean> {
  if ("namePromptSeen" in patch) return false;
  const before = current;
  const { inbox: inboxPatch, ...restPatch } = patch;
  const optimisticInbox = inboxPatch ? mergeInboxConfig(before.inbox, inboxPatch) : undefined;
  const optimistic: UiConfig = {
    ...before,
    ...restPatch,
    ...(optimisticInbox ? { inbox: optimisticInbox } : {}),
  };
  const generations = new Map<keyof UiConfig, number>();
  for (const field of Object.keys(patch) as Array<keyof UiConfigPatch>) {
    const key = field as keyof UiConfig;
    const generation = (writeGeneration.get(key) ?? 0) + 1;
    writeGeneration.set(key, generation);
    generations.set(key, generation);
  }
  const workflowGens = new Map<keyof typeof workflowGeneration, number>();
  for (const field of ["stallMinutes", "alerts"] as const) {
    if (inboxPatch?.workflowRuns?.[field] !== undefined) workflowGens.set(field, ++workflowGeneration[field]);
  }
  const detailGen = inboxPatch?.writtenDetail !== undefined ? ++inboxDetailGeneration : undefined;
  const automaticGen = inboxPatch?.automaticSummaries !== undefined ? ++inboxAutomaticGeneration : undefined;
  const catGens = new Map<string, number>();
  if (inboxPatch?.categories) {
    for (const [category, value] of Object.entries(inboxPatch.categories)) {
      if (value === undefined) continue;
      const gen = (inboxCategoryGeneration.get(category) ?? 0) + 1;
      inboxCategoryGeneration.set(category, gen);
      catGens.set(category, gen);
    }
  }
  const changesPreferences = Object.keys(patch).some(key => key !== "skin" && key !== "voice");
  if (changesPreferences) beginPreferenceWrite();
  const skin = patch.skin;
  if (skin !== undefined) {
    pendingSkinWrites++;
    skinReadGeneration++;
  }
  commit(optimistic);
  // Serialize skin writes from this window so rapid clicks save in the order they were made, and
  // resident name style, inbox, and pane layout writes for the same reason. A failed write
  // still releases the next one.
  const residentCardNames = skin === undefined && patch.residentCardNameStyles !== undefined;
  const inbox = skin === undefined && !residentCardNames && patch.inbox !== undefined;
  const paneLayout = skin === undefined && !residentCardNames && !inbox
    && (patch.sessionRailWidth !== undefined || patch.scoutPromptHeight !== undefined
      || patch.scoutHeaderCollapsed !== undefined);
  const tail = skin !== undefined
    ? skinWriteTail
    : residentCardNames
      ? residentCardNameWriteTail
      : inbox
        ? inboxWriteTail
        : paneLayout
          ? paneLayoutWriteTail
          : null;
  const timeout = skin !== undefined
    ? SKIN_REQUEST_TIMEOUT_MS
    : inbox
      ? INBOX_REQUEST_TIMEOUT_MS
      : paneLayout
        ? PANE_LAYOUT_REQUEST_TIMEOUT_MS
        : undefined;
  const write = () => api.setUiConfig(patch, signal ?? (timeout === undefined ? undefined : AbortSignal.timeout(timeout)));
  const request = tail ? tail.then(write) : write();
  if (skin !== undefined) skinWriteTail = request.then(() => {});
  if (residentCardNames) residentCardNameWriteTail = request.then(() => {}, () => {});
  if (inbox) inboxWriteTail = request.then(() => {}, () => {});
  if (paneLayout) paneLayoutWriteTail = request.then(() => {}, () => {});
  const res = await request;
  if (skin !== undefined) {
    pendingSkinWrites--;
    if (res.ok) confirmedSkin = skin;
    if (!pendingSkinWrites && (skinRefreshPending || !res.ok)) void refreshUiSkin();
  }
  if (changesPreferences) endPreferenceWrite();
  if (!res.ok) {
    // A later optimistic patch, including one setting this field to the same value, may have
    // already superseded this request. Roll back only fields this request still owns, never
    // its whole old snapshot. Inbox subfields (`writtenDetail` and each category) track their own
    // generations so an overlapping category toggle survives a rejected `writtenDetail` save.
    const rollback = { ...current };
    for (const field of Object.keys(patch) as Array<keyof UiConfigPatch>) {
      const key = field as keyof UiConfig;
      if (key === "inbox" && inboxPatch) {
        const nextCategories = { ...rollback.inbox.categories };
        let nextDetail = rollback.inbox.writtenDetail;
        let nextAutomatic = rollback.inbox.automaticSummaries;
        let inboxChanged = false;
        for (const [field, gen] of workflowGens) {
          if (workflowGeneration[field] === gen && rollback.inbox.workflowRuns[field] === inboxPatch.workflowRuns?.[field]) {
            rollback.inbox = mergeInboxConfig(rollback.inbox, { workflowRuns: { [field]: confirmedInbox.workflowRuns[field] } });
          }
        }
        if (detailGen !== undefined && inboxDetailGeneration === detailGen && nextDetail === inboxPatch.writtenDetail) {
          nextDetail = confirmedInbox.writtenDetail;
          inboxChanged = true;
        }
        if (automaticGen !== undefined && inboxAutomaticGeneration === automaticGen && nextAutomatic === inboxPatch.automaticSummaries) {
          nextAutomatic = confirmedInbox.automaticSummaries;
          inboxChanged = true;
        }
        for (const [category, gen] of catGens) {
          const catKey = category as keyof UiConfig["inbox"]["categories"];
          if (inboxCategoryGeneration.get(category) === gen && nextCategories[catKey] === inboxPatch.categories?.[catKey]) {
            nextCategories[catKey] = confirmedInbox.categories[catKey];
            inboxChanged = true;
          }
        }
        if (inboxChanged) {
          rollback.inbox = {
            ...rollback.inbox,
            writtenDetail: nextDetail,
            automaticSummaries: nextAutomatic,
            categories: nextCategories,
          };
        }
        continue;
      }
      if (writeGeneration.get(key) === generations.get(key) && Object.is(current[key], optimistic[key])) {
        Object.assign(rollback, { [key]: key === "skin" ? confirmedSkin : before[key] });
      }
    }
    commit(rollback);
    return false;
  }
  if (inboxPatch) {
    confirmedInbox = res.config?.inbox
      ? { ...res.config.inbox, categories: { ...res.config.inbox.categories } }
      : mergeInboxConfig(confirmedInbox, inboxPatch);
  }
  // Adopt the daemon's one-way acknowledgement even if its settings event arrives later.
  if (res.config?.namePromptSeen && !current.namePromptSeen) commit({ ...current, namePromptSeen: true });
  return true;
}

/**
 * Re-read `announcedTours` from the daemon and adopt it, for the one automatic decision that
 * must not act on a stale copy: opening the startup picker on account of a new-tour
 * announcement. A window that waited behind a dialog can still hold an announcement state
 * another window has since updated.
 *
 * Only this field is adopted, and not when a write of it from this window began meanwhile -
 * that write is newer than the read. Resolves to whether the daemon answered.
 */
export async function refreshAnnouncedTours(): Promise<boolean> {
  const generation = writeGeneration.get("announcedTours") ?? 0;
  const view = await fetchUiConfig();
  if (!view) return false;
  if ((writeGeneration.get("announcedTours") ?? 0) !== generation) return true;
  if (!Object.is(current.announcedTours, view.config.announcedTours)) {
    commit({ ...current, announcedTours: view.config.announcedTours });
  }
  return true;
}

let indicatorReadGeneration = 0;
let indicatorRetryTimer: ReturnType<typeof setTimeout> | undefined;
let indicatorRetryDelay = UI_CONFIG_HYDRATE_RETRY_MS;
const INDICATOR_REQUEST_TIMEOUT_MS = 5000;
let latestIndicatorVersion: VoiceRevision | undefined;

/** The ordered stream can establish a new daemon, including when voice is enabled after reconnect. */
function acceptIndicatorVersion(next?: VoiceRevision, fromStream = false): boolean {
  if (latestIndicatorVersion) {
    if (next?.source === latestIndicatorVersion.source) {
      if (next.revision < latestIndicatorVersion.revision) return false;
    } else if (!fromStream) return false;
  }
  latestIndicatorVersion = next;
  return true;
}

/** A committed selection from the daemon's ordered stream, including its reconnect snapshot. */
export function applyVoiceIndicatorSelection(
  indicators: string[],
  version?: VoiceRevision,
  confirmation = current.voice.confirmation,
  placements?: VoiceSurfacePlacements,
  writeId?: string,
): void {
  if (writeId && ownedPlacementWrites.has(writeId)) {
    recordOwnedPlacementRevision(version);
  }
  if (acceptIndicatorVersion(version, true)) commitVoiceSelection(indicators, confirmation, placements);
}

function withVoiceSelection(
  indicators: string[],
  confirmation = current.voice.confirmation,
  placements?: VoiceSurfacePlacements,
): UiConfig {
  const { placements: _prevPlacements, ...voiceBase } = current.voice;
  return {
    ...current,
    voice: {
      ...voiceBase,
      confirmation,
      indicators,
      ...(placements !== undefined ? { placements } : {}),
    },
  };
}

function commitVoiceSelection(
  indicators: string[],
  confirmation = current.voice.confirmation,
  placements?: VoiceSurfacePlacements,
) {
  indicatorReadGeneration++;
  clearTimeout(indicatorRetryTimer);
  indicatorRetryDelay = UI_CONFIG_HYDRATE_RETRY_MS;
  commit(withVoiceSelection(indicators, confirmation, placements));
}

/** Retry a failed or superseded read without keeping the settings controls disabled. */
async function reconcileVoiceIndicators(): Promise<void> {
  const generation = ++indicatorReadGeneration;
  clearTimeout(indicatorRetryTimer);
  const atRead = current.voice.indicators;
  const view = await fetchUiConfig(AbortSignal.timeout(INDICATOR_REQUEST_TIMEOUT_MS));
  if (generation !== indicatorReadGeneration) return;
  if (view && (!view.config.voice || current.voice.indicators === atRead)) {
    indicatorRetryDelay = UI_CONFIG_HYDRATE_RETRY_MS;
    if (view.config.voice && acceptIndicatorVersion(view.voiceIndicatorVersion)) {
      commit(withVoiceSelection(view.config.voice.indicators, view.config.voice.confirmation, view.config.voice.placements));
    }
    return;
  }
  indicatorRetryTimer = setTimeout(() => void reconcileVoiceIndicators(), indicatorRetryDelay);
  indicatorRetryDelay = Math.min(indicatorRetryDelay * 2, UI_CONFIG_HYDRATE_MAX_RETRY_MS);
}

let placementAttempt = 0;
const categoryPlacementAttempt: Record<VoiceSurfaceCategory, number> = {
  countdown: 0,
  notices: 0,
  picker: 0,
};
const MAX_TRACKED_PLACEMENT_WRITES = 32;
const MAX_OWNED_PLACEMENT_RETRIES = 4;
const ownedPlacementWrites = new Set<string>();
let ownedRevisionsSource: string | undefined;
const ownedPlacementRevisions = new Set<number>();

function recordOwnedPlacementWrite(writeId: string): void {
  ownedPlacementWrites.add(writeId);
  if (ownedPlacementWrites.size > MAX_TRACKED_PLACEMENT_WRITES) {
    const oldest = ownedPlacementWrites.values().next().value;
    if (oldest !== undefined) ownedPlacementWrites.delete(oldest);
  }
}

function recordOwnedPlacementRevision(version?: VoiceRevision): void {
  if (!version) return;
  if (ownedRevisionsSource !== version.source) {
    ownedRevisionsSource = version.source;
    ownedPlacementRevisions.clear();
  }
  ownedPlacementRevisions.add(version.revision);
  if (ownedPlacementRevisions.size > MAX_TRACKED_PLACEMENT_WRITES) {
    const oldest = ownedPlacementRevisions.values().next().value;
    if (oldest !== undefined) ownedPlacementRevisions.delete(oldest);
  }
}

/**
 * Only allow an automatic rebase across `(fromVersion.revision, conflictVersion.revision]`
 * when this window has positive proof that EVERY crossed revision was locally committed,
 * so an intervening peer edit cannot be hidden behind a later local write's `writeId`.
 */
function canRebaseOwnedConflict(
  fromVersion: VoiceRevision,
  conflictVersion?: VoiceRevision,
  conflictWriteId?: string,
): conflictVersion is VoiceRevision {
  if (!conflictVersion || !conflictWriteId) return false;
  if (conflictVersion.source !== fromVersion.source) return false;
  if (conflictVersion.revision <= fromVersion.revision) return false;
  if (!ownedPlacementWrites.has(conflictWriteId)) return false;
  recordOwnedPlacementRevision(conflictVersion);
  for (let rev = fromVersion.revision + 1; rev <= conflictVersion.revision; rev++) {
    if (!ownedPlacementRevisions.has(rev)) return false;
  }
  return true;
}

function unsupersededPlacementPatch(
  patch: Partial<VoiceSurfacePlacements>,
  attempt: number,
): Partial<VoiceSurfacePlacements> | null {
  const remaining: Partial<VoiceSurfacePlacements> = {};
  let count = 0;
  for (const key of VOICE_SURFACE_CATEGORIES) {
    if (patch[key] !== undefined && categoryPlacementAttempt[key] === attempt) {
      remaining[key] = patch[key];
      count++;
    }
  }
  return count > 0 ? remaining : null;
}

type PlacementWriteResult = Awaited<ReturnType<typeof api.setVoicePlacement>>;

/** Shared revision-checked write loop for legacy confirmation and independent placement updates. */
async function runPlacementWrite<TPayload>(options: {
  categories: readonly VoiceSurfaceCategory[];
  nextPayload: (attempt: number) => TPayload | null;
  send: (payload: TPayload, expected: VoiceRevision, writeId: string, deadline: AbortSignal) => Promise<PlacementWriteResult>;
}): Promise<boolean> {
  const attempt = ++placementAttempt;
  for (const key of options.categories) {
    categoryPlacementAttempt[key] = attempt;
  }
  const writeId = newRequestId();
  const deadline = AbortSignal.timeout(INDICATOR_REQUEST_TIMEOUT_MS);
  const fetched = latestIndicatorVersion ?? (await fetchUiConfig(deadline))?.voiceIndicatorVersion;
  const initialPayload = options.nextPayload(attempt);
  const expected = latestIndicatorVersion ?? fetched;
  if (!expected || initialPayload === null) return false;
  recordOwnedPlacementWrite(writeId);
  let result = await options.send(initialPayload, expected, writeId, deadline);
  let retries = 0;
  let retryExpected = expected;
  while (
    retries < MAX_OWNED_PLACEMENT_RETRIES
    && !deadline.aborted
    && result.status === 409
    && canRebaseOwnedConflict(retryExpected, result.voiceIndicatorVersion, result.writeId)
  ) {
    const retryPayload = options.nextPayload(attempt);
    if (retryPayload === null) return false;
    retryExpected = result.voiceIndicatorVersion;
    retries++;
    result = await options.send(retryPayload, retryExpected, writeId, deadline);
  }
  if (result.ok) recordOwnedPlacementRevision(result.voiceIndicatorVersion);
  if (options.nextPayload(attempt) === null) return false;
  if (!result.ok) {
    if (result.status !== undefined) ownedPlacementWrites.delete(writeId);
    if (result.status === 409 && result.indicators && result.confirmation && acceptIndicatorVersion(result.voiceIndicatorVersion)) {
      commitVoiceSelection(result.indicators, result.confirmation, result.placements);
      return false;
    }
    // The daemon may have committed a write whose response was lost.
    void reconcileVoiceIndicators();
    return false;
  }
  if (result.indicators && result.confirmation) {
    if (acceptIndicatorVersion(result.voiceIndicatorVersion)) commitVoiceSelection(result.indicators, result.confirmation, result.placements);
  } else {
    // Older daemons acknowledged the write without returning the committed selection.
    await reconcileVoiceIndicators();
  }
  return true;
}

/** Apply the confirmed pair before the radio group releases its saving state. */
export function updateVoicePlacement(placement: VoiceConfirmationPlacement): Promise<boolean> {
  return runPlacementWrite({
    categories: VOICE_SURFACE_CATEGORIES,
    nextPayload: (attempt) => (attempt === placementAttempt ? placement : null),
    send: (value, expected, writeId, deadline) => api.setVoicePlacement(value, expected, writeId, deadline),
  });
}

/** Persist one or more independent surface placements with optimistic revision concurrency. */
export function updateVoicePlacements(patch: Partial<VoiceSurfacePlacements>): Promise<boolean> {
  const categories = VOICE_SURFACE_CATEGORIES.filter((key) => patch[key] !== undefined);
  return runPlacementWrite({
    categories,
    nextPayload: (attempt) => unsupersededPlacementPatch(patch, attempt),
    send: (value, expected, writeId, deadline) => api.setVoicePlacements(value, expected, writeId, deadline),
  });
}

/** Persist one checkbox. Overlapping snapshots are reconciled against the daemon. */
export async function updateVoiceIndicator(id: VoiceIndicatorId, enabled: boolean): Promise<"saved" | "failed" | "unconfirmed"> {
  const atWrite = current.voice.indicators;
  const deadline = AbortSignal.timeout(INDICATOR_REQUEST_TIMEOUT_MS);
  const result = await api.setVoiceIndicator(id, enabled, deadline);
  if (deadline.aborted) {
    // The daemon may have persisted the edit before the response stalled.
    void reconcileVoiceIndicators();
    return "unconfirmed";
  }
  if (!result.ok || !result.indicators) return "failed";
  const overlap = current.voice.indicators !== atWrite;
  if ((!overlap || result.voiceIndicatorVersion) && acceptIndicatorVersion(result.voiceIndicatorVersion)) {
    commitVoiceSelection(result.indicators, result.confirmation, result.placements);
  }
  if (overlap) {
    // The write is confirmed. Refresh the overlapping selection without holding the checkboxes.
    void reconcileVoiceIndicators();
  }
  return "saved";
}

// Stable references for useSyncExternalStore, so it doesn't drop and re-add the listener
// on every render (an inline arrow would).
function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * Subscribe outside React, or from a store built on top of this one. `keybindings.ts`
 * uses it to stay a store in its own right - with its own resolved-chord snapshot - while
 * holding no copy of the overrides it derives from.
 */
export const subscribeUiConfig = subscribe;
function getSnapshot(): UiConfig {
  return current;
}

function getHydrationSnapshot(): boolean {
  return uiConfigHydrated();
}

/** Live view of the whole config; re-renders on any change from any surface. */
export function useUiConfig(): UiConfig {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** True once a daemon-backed preference is available for automatic behavior to evaluate. */
export function useUiConfigHydrated(): boolean {
  return useSyncExternalStore(subscribe, getHydrationSnapshot, getHydrationSnapshot);
}
