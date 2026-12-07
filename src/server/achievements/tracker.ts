// The achievements tracker: the daemon's one evaluator of unlocks.
//
// It runs only while the `achievements` flag is on, and never in a demo daemon. When the flag
// turns on it backfills every registered source that has not backfilled on this database yet,
// then follows each source live. Every unlock found in one evaluation pass is committed as one
// batch through the store, and every change is announced as one `achievements` event.
//
// The off switch (`UiConfig.achievementsEnabled`) never stops tracking: a batch created while it
// is off is held `quiet`, and turning it back on folds every quiet batch into one `back-on` batch.
//
// While a guided tour runs in any dashboard (`tour-window.ts`), every hands-on key is dropped at
// the moment it is reported, whichever source reported it; Tour guide, ladders and outcomes still
// count. The window is memory only, so the tracker announces each of its transitions itself.
//
// While Away mode is on, every new batch, whatever its kind, is `digest` rather than `pending`:
// its lines wait for the "While you were away" card and no celebration follows. The off switch
// wins over Away. A flip of Away is announced when it changes `awayDigestWaiting`, so every
// dashboard learns that lines are waiting for a card.

import type { DatabaseSync } from "node:sqlite";
import { ACHIEVEMENTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { achievementById, type AchievementBatchView, type AchievementsView } from "@shared/achievements.ts";
import type { ServerEvent, Session, Task } from "@shared/types.ts";
import { openDb } from "../db.ts";
import { featureEnabled, onFeatureFlagsChanged } from "../feature-flags/index.ts";
import { getUiConfig, onUiConfigChanged } from "../ui-config.ts";
import { getAwayConfig } from "../away/config.ts";
import { onAchievementActivity } from "./activity.ts";
import { achievementsDemoMode } from "./exclusions.ts";
import { ACHIEVEMENT_SOURCES } from "./sources/index.ts";
import { onTourWindowChanged, tourWindowOpen } from "./tour-window.ts";
import {
  achievementsView,
  awayDigestWaiting,
  backfilledSources,
  commitUnlocks,
  createBackOnBatch,
  inAchievementsTransaction,
  markSourcesBackfilled,
  stampFirstEnabled,
} from "./store.ts";

/** What a source read from the records: one-off keys it can unlock, and ladder values. */
export interface AchievementSourceReading {
  keys?: readonly string[];
  ladders?: Readonly<Record<string, number>>;
}

/** What a source's live half is given while the tracker is active. */
export interface AchievementSourceContext {
  /**
   * Re-read `read` whenever a registry event `triggers` accepts arrives, or any achievement
   * activity is noted (`noteAchievementActivity`), and once straight away to catch up. Reads are
   * coalesced into the tracker's next evaluation pass and committed as live unlocks.
   */
  watch(read: (db: DatabaseSync) => AchievementSourceReading, triggers: (event: ServerEvent) => boolean): void;
  /** Unlock these keys live, in the next evaluation pass. */
  unlock(keys: readonly string[], options: { source: "live" }): void;
  /** Report a ladder's value; every tier at or below it unlocks in the next evaluation pass. */
  reportLadder(ladderId: string, value: number): void;
  /** Every registry event, for a source that keeps its own live state. */
  subscribe(listener: (event: ServerEvent) => void): () => void;
  /** The registry's sessions right now, for a source that folds live state from a starting point. */
  sessions(): readonly Session[];
  /** A task the registry holds, by id. */
  task(id: string): Task | undefined;
}

export interface AchievementSource {
  /** Stable and persisted in `backfilled_sources`: never renamed. */
  readonly id: string;
  /** The one-off keys this source can unlock. */
  readonly keys: readonly string[];
  /** The ladders this source reports. */
  readonly ladders?: readonly string[];
  /** Read existing records once, the first time the flag is on after this source ships. */
  backfill?(db: DatabaseSync): AchievementSourceReading;
  /** Follow the source live. Return a stop function for anything not registered through the context. */
  live?(context: AchievementSourceContext): (() => void) | void;
}

/** The registry's members the tracker uses. The two reads are optional so a test sink may omit them. */
export interface AchievementEventSink {
  subscribe(listener: (event: ServerEvent) => void): () => void;
  emitAchievements(view: AchievementsView, batch: AchievementBatchView | null): void;
  sessionList?(): Session[];
  getTask?(id: string): Task | undefined;
}

export interface AchievementTrackerOptions {
  registry: AchievementEventSink;
  sources?: readonly AchievementSource[];
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  /** How long live reads wait to coalesce a burst of events into one pass. */
  debounceMs?: number;
  /** How long after a failed evaluation pass the tracker tries it again. */
  retryMs?: number;
  flagEnabled?: () => boolean;
  onFlagChanged?: (listener: () => void) => () => void;
  /** The off switch: false holds new batches quiet. */
  offSwitchOn?: () => boolean;
  onOffSwitchChanged?: (listener: () => void) => () => void;
  /** Away mode: true routes new batches to the digest. */
  awayOn?: () => boolean;
}

export interface AchievementTracker {
  /** Whether the tracker is following its sources (the flag is on and this is no demo daemon). */
  readonly active: boolean;
  /** Run any scheduled evaluation pass now. */
  flush(): void;
  unlock(keys: readonly string[], options: { source: "live" }): void;
  reportLadder(ladderId: string, value: number): void;
  stop(): void;
}

const DEFAULT_DEBOUNCE_MS = 500;
const DEFAULT_RETRY_MS = 30_000;

interface Watch {
  read: (db: DatabaseSync) => AchievementSourceReading;
  triggers: (event: ServerEvent) => boolean;
  sourceId: string;
}

/** Keys a guided tour holds back: every hands-on one-off, while the tour window is open. */
function withoutTourHeldKeys(keys: Iterable<string>): string[] {
  const all = [...keys];
  if (!tourWindowOpen()) return all;
  return all.filter((key) => achievementById(key)?.handsOn !== true);
}

function mergeLadders(into: Record<string, number>, from: Readonly<Record<string, number>> | undefined): void {
  for (const [id, value] of Object.entries(from ?? {})) into[id] = Math.max(into[id] ?? 0, value);
}

export function startAchievementTracker(options: AchievementTrackerOptions): AchievementTracker {
  const sources = options.sources ?? ACHIEVEMENT_SOURCES;
  const now = options.now ?? Date.now;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const flagEnabled = options.flagEnabled ?? (() => featureEnabled(ACHIEVEMENTS_FLAG_ID));
  const onFlagChanged = options.onFlagChanged ?? ((listener: () => void) => onFeatureFlagsChanged(() => listener()));
  const offSwitchOn = options.offSwitchOn ?? (() => getUiConfig(false).achievementsEnabled);
  const onOffSwitchChanged = options.onOffSwitchChanged ?? onUiConfigChanged;
  const awayOn = options.awayOn ?? (() => getAwayConfig().away);

  if (achievementsDemoMode(options.env)) {
    return { active: false, flush() {}, unlock() {}, reportLadder() {}, stop() {} };
  }

  let active = false;
  let stopped = false;
  let watches: Watch[] = [];
  let dirty = new Set<Watch>();
  let pendingKeys = new Set<string>();
  let pendingLadders: Record<string, number> = {};
  let timer: NodeJS.Timeout | null = null;
  let teardown: Array<() => void> = [];

  /** The off switch's state in the last view the dashboards were sent, so a flip is announced. */
  let publishedEnabled: boolean | null = null;
  /** `awayDigestWaiting` in the last view sent, so a return from Away that changes it is announced. */
  let publishedWaiting: boolean | null = null;

  const emit = (batch: AchievementBatchView | null) => {
    const enabled = offSwitchOn();
    const view = achievementsView(enabled);
    options.registry.emitAchievements(view, batch);
    publishedEnabled = enabled;
    publishedWaiting = view.awayDigestWaiting;
  };

  let timerDueAt = 0;
  /** Run a pass after `delayMs`, unless one is already due sooner; a sooner one replaces a retry. */
  const schedule = (delayMs = debounceMs) => {
    if (!active) return;
    const dueAt = Date.now() + delayMs;
    if (timer) {
      if (timerDueAt <= dueAt) return;
      clearTimeout(timer);
    }
    timerDueAt = dueAt;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, delayMs);
    timer.unref?.();
  };

  /**
   * One evaluation pass: every dirty read plus every reported unlock, committed as one live batch.
   * It is also the debounce timer's callback, so it never throws: a pass that fails (a busy or
   * failing database) is logged, and what it took is handed back (the reported keys and ladders,
   * and its reads marked dirty again), so the next pass retries it.
   */
  function flush(): void {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!active) return;
    const reportedKeys = pendingKeys;
    const reportedLadders = pendingLadders;
    const reads = dirty;
    pendingKeys = new Set();
    pendingLadders = {};
    dirty = new Set();
    try {
      reconcileOffSwitch();
      const db = openDb();
      const keys = new Set(reportedKeys);
      const ladders = { ...reportedLadders };
      for (const watch of reads) {
        try {
          const reading = watch.read(db);
          for (const key of withoutTourHeldKeys(reading.keys ?? [])) keys.add(key);
          mergeLadders(ladders, reading.ladders);
        } catch (error) {
          console.warn(`[achievements] source ${watch.sourceId} could not read its records:`, error);
        }
      }
      if (keys.size === 0 && Object.keys(ladders).length === 0) return;
      const result = commitUnlocks({ kind: "live", source: "live", keys, ladders, quiet: !offSwitchOn(), away: awayOn(), now: now() });
      if (result.changed) emit(result.batch);
    } catch (error) {
      console.warn("[achievements] an evaluation pass failed; the next one retries it:", error);
      if (!active) return;
      for (const key of reportedKeys) pendingKeys.add(key);
      mergeLadders(pendingLadders, reportedLadders);
      for (const watch of reads) if (watches.includes(watch)) dirty.add(watch);
      // Retry on a timer of its own: the next event may be a long way off.
      schedule(retryMs);
    }
  }

  /** Backfill every source not yet backfilled on this database, as one `backfill` batch. */
  function backfill(): void {
    const db = openDb();
    const done = backfilledSources(db);
    const keys = new Set<string>();
    const ladders: Record<string, number> = {};
    const succeeded: string[] = [];
    for (const source of sources) {
      // A live-only source has no history to read, so there is nothing to record as done.
      if (done.has(source.id) || !source.backfill) continue;
      try {
        const reading = source.backfill(db);
        for (const key of reading.keys ?? []) keys.add(key);
        mergeLadders(ladders, reading.ladders);
        succeeded.push(source.id);
      } catch (error) {
        // Not marked done, so the next time the flag is on (or the daemon starts) it tries again.
        console.warn(`[achievements] source ${source.id} could not backfill:`, error);
      }
    }
    if (succeeded.length === 0) return;
    const result = inAchievementsTransaction((d) => {
      const committed = commitUnlocks({ kind: "backfill", source: "backfill", keys, ladders, quiet: !offSwitchOn(), away: awayOn(), now: now() }, d);
      markSourcesBackfilled(succeeded, d);
      return committed;
    });
    if (result.changed) emit(result.batch);
  }

  function reconcileOffSwitch(): void {
    if (!active || !offSwitchOn()) return;
    const batch = createBackOnBatch(now(), undefined, awayOn());
    if (batch) emit(batch);
  }

  const context = (sourceId: string): AchievementSourceContext => ({
    watch(read, triggers) {
      const watch: Watch = { read, triggers, sourceId };
      watches.push(watch);
      dirty.add(watch);
      schedule();
    },
    unlock: (keys) => tracker.unlock(keys, { source: "live" }),
    reportLadder: (ladderId, value) => tracker.reportLadder(ladderId, value),
    subscribe(listener) {
      const unsubscribe = options.registry.subscribe(listener);
      teardown.push(unsubscribe);
      return unsubscribe;
    },
    sessions: () => options.registry.sessionList?.() ?? [],
    task: (id) => options.registry.getTask?.(id),
  });

  /**
   * Start tracking. A failure part-way (the first-enabled stamp, the off switch or the backfill
   * transaction throwing) rolls everything back to inactive before it propagates, so the next flag
   * change or daemon start tries again rather than leaving a tracker that reports active and
   * follows nothing.
   */
  function activate(): void {
    active = true;
    try {
      publishedEnabled = offSwitchOn();
      stampFirstEnabled(now());
      reconcileOffSwitch();
      backfill();
      follow();
    } catch (error) {
      deactivate();
      throw error;
    }
  }

  /** Announce the view when Away mode flipped in a way that changes `awayDigestWaiting`. */
  function reconcileAway(): void {
    try {
      if (awayDigestWaiting(offSwitchOn()) !== publishedWaiting) emit(null);
    } catch (error) {
      console.warn("[achievements] could not announce a return from Away mode:", error);
    }
  }

  function follow(): void {
    publishedWaiting = awayDigestWaiting(offSwitchOn());
    teardown.push(options.registry.subscribe((event) => {
      if (event.type === "achievements") return;
      if ((event.type === "settings_config_changed" && event.domain === "away") || event.type === "settings_restored") reconcileAway();
      let any = false;
      for (const watch of watches) {
        // A watch already waiting still schedules a pass: after a failed one it has no timer.
        if (watch.triggers(event)) { dirty.add(watch); any = true; }
      }
      if (any) schedule();
    }));
    teardown.push(onAchievementActivity(() => {
      for (const watch of watches) dirty.add(watch);
      if (watches.length > 0) schedule();
    }));
    // The tour window writes nothing, so its opening and closing reach every dashboard here: a
    // celebration held for a tour is released when it ends, and other windows learn it began.
    teardown.push(onTourWindowChanged(() => {
      if (!active) return;
      try { emit(null); } catch (error) { console.warn("[achievements] could not announce the tour window:", error); }
    }));
    for (const source of sources) {
      try {
        const stop = source.live?.(context(source.id));
        if (stop) teardown.push(stop);
      } catch (error) {
        console.warn(`[achievements] source ${source.id} could not start:`, error);
      }
    }
  }

  function deactivate(): void {
    active = false;
    if (timer) { clearTimeout(timer); timer = null; }
    for (const stop of teardown.splice(0)) {
      try { stop(); } catch (error) { console.warn("[achievements] a source did not stop cleanly:", error); }
    }
    watches = [];
    dirty = new Set();
    pendingKeys = new Set();
    pendingLadders = {};
  }

  function reconcileFlag(): void {
    if (stopped) return;
    const on = flagEnabled();
    try {
      if (on && !active) activate();
      else if (!on && active) deactivate();
    } catch (error) {
      console.warn("[achievements] the tracker could not follow the Achievements flag:", error);
    }
  }

  const tracker: AchievementTracker = {
    get active() { return active; },
    flush,
    unlock(keys) {
      if (!active) return;
      for (const key of withoutTourHeldKeys(keys)) pendingKeys.add(key);
      schedule();
    },
    reportLadder(ladderId, value) {
      if (!active) return;
      pendingLadders[ladderId] = Math.max(pendingLadders[ladderId] ?? 0, value);
      schedule();
    },
    stop() {
      stopped = true;
      stopFlag();
      stopOffSwitch();
      deactivate();
    },
  };

  const stopFlag = onFlagChanged(reconcileFlag);
  // Any UI setting change lands here; only a flip of the off switch is announced, as a back-on
  // batch when one was held, otherwise as the view alone, so dashboards never keep a stale state.
  const stopOffSwitch = onOffSwitchChanged(() => {
    try {
      if (!active) return;
      reconcileOffSwitch();
      if (offSwitchOn() !== publishedEnabled) emit(null);
    } catch (error) {
      console.warn("[achievements] could not apply the off switch:", error);
    }
  });
  reconcileFlag();
  return tracker;
}
