import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { NotificationConstructorOptions } from "electron";
import type { VoiceSurfacePlacement } from "../src/shared/voice.ts";
import type { VoiceCard } from "../src/shared/voice-routing.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-voice-surface-placement-");
process.env.MISSION_HOME = home;

const localStorageMap = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => localStorageMap.get(key) ?? null,
    setItem: (key: string, value: string) => void localStorageMap.set(key, value),
    removeItem: (key: string) => void localStorageMap.delete(key),
  },
});

const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { FEATURE_FLAGS } = await import("../src/shared/feature-flag-registry.ts");
const { resolveFeatureFlags } = await import("../src/shared/feature-flags.ts");
const { settingsControls, BINDABLE_CONTROL_IDS } = await import("../src/shared/settings-controls.ts");
const {
  VOICE_FLAG,
  VOICE_SURFACE_CATEGORIES,
  VOICE_SURFACE_PLACEMENT_FLAG,
  VOICE_SURFACE_PLACEMENTS,
  VoiceSurfacePlacementSchema,
  VoiceSurfacePlacementsPatchSchema,
  VoiceSurfacePlacementsSchema,
  VoiceUiConfigPatchSchema,
  VoiceUiConfigSchema,
  legacyPlacementToSurface,
  resolveEffectivePlacement,
  resolvedVoicePlacements,
  surfaceToLegacyPlacement,
  voiceCardSurfaceCategory,
} = await import("../src/shared/voice.ts");
const {
  VOICE_FOCUS_PRIORITIES,
  VoiceFocusCoordinator,
  resolveVoiceCardFocusControl,
  selectVoiceFocusTarget,
  voiceCardFocusPriority,
} = await import("../src/shared/voice-focus-runtime.ts");
const {
  VoiceFocusTargetReportSchema,
} = await import("../src/shared/voice-focus.ts");
const {
  createVoiceCardOperationsStore,
} = await import("../src/web/lib/voice-card-operations.ts");
const {
  VoiceAwayNotificationController,
} = await import("../src/web/lib/voice-away-notifications.ts");
const {
  MIN_OPERABLE_LANE_HEIGHT,
  MIN_STACK_HEIGHT,
  isCompactTopCenterNotice,
  solveVoiceStackCollisions,
} = await import("../src/web/lib/voice-stack-collisions.ts");
const { VOICE_RESEND_RULES } = await import("../src/shared/voice-resend.ts");
const { VoiceCardNoticeSchema } = await import("../src/shared/voice-routing.ts");
const { registerVoiceCardNotifications } = await import("../src/main/voice-card-notification.ts");
const { closeDb, deleteAppConfig, getAppConfig, openDb, setAppConfig } = await import("../src/server/db.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const {
  getUiConfig,
  onVoiceIndicatorsChanged,
  setVoiceConfirmation,
  setVoicePlacements,
  storedVoiceUi,
  uiConfigView,
} = await import("../src/server/ui-config.ts");
const { flagSettings, specializedSettings } = await import("../src/server/session-settings-specialized.ts");
const { dispatchSetting } = await import("../src/server/settings-dispatcher.ts");
const { SettingsBackupService } = await import("../src/server/settings-backups/service.ts");
const { SettingsBackupStore } = await import("../src/server/settings-backups/store.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { FeatureFlagsView } = await import("../src/web/components/FeatureFlagsView.tsx");
const { VoiceCardHost } = await import("../src/web/components/VoiceCardHost.tsx");
const { shouldShowVoiceMuteFailure } = await import("../src/web/components/VoiceIndicators.tsx");
type ServerEvent = import("../src/shared/types.ts").ServerEvent;

const headers = { host: "127.0.0.1:7317", "content-type": "application/json" };
const registry = new Registry();
const stopFlagBridge = flags.onFeatureFlagsChanged((config) => registry.emitFeatureFlags(config));
const stopIndicatorBridge = onVoiceIndicatorsChanged((indicators, writeId) => registry.emitVoiceIndicators(indicators, writeId));
const app = buildApp({
  registry,
  reviews: new ReviewManager(registry),
  tasks: new TaskManager(registry),
  queues: new QueueManager(registry),
});

const json = (path: string, method = "GET", body?: unknown) =>
  app.request(path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

function card(overrides: Partial<VoiceCard> = {}): Pick<VoiceCard, "state" | "reason" | "parts" | "candidates"> {
  return {
    state: "pending",
    reason: "addressed",
    parts: [{ target: null, text: "check the build" }],
    candidates: [],
    ...overrides,
  };
}

beforeEach(() => {
  deleteAppConfig(APP_CONFIG_ENTRIES.ui);
  setAppConfig(APP_CONFIG_ENTRIES.featureFlags, { enableAll: false, overrides: {} });
  flags.reloadFeatureFlags();
  localStorageMap.clear();
});

after(() => {
  stopFlagBridge();
  stopIndicatorBridge();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

test("voiceCardSurfaceCategory classifies every VoiceCard state and notice reason", () => {
  assert.deepEqual(VOICE_SURFACE_CATEGORIES, ["countdown", "notices", "picker"]);
  assert.deepEqual(VOICE_SURFACE_PLACEMENTS, [
    "top-left", "top-center", "top-right", "bottom-left", "bottom-right", "tray-popover",
  ]);

  // Countdown & settled delivery receipts
  for (const state of ["pending", "sent", "queued"] as const) {
    assert.equal(voiceCardSurfaceCategory(card({ state })), "countdown", state);
  }
  for (const reason of ["addressed", "split", "mention", "voice-answer", "inbox-action"]) {
    assert.equal(voiceCardSurfaceCategory(card({ state: "pending", reason })), "countdown", `pending:${reason}`);
  }
  // User-cancelled message (non-notice reason) stays with countdown receipts
  assert.equal(voiceCardSurfaceCategory(card({ state: "cancelled", reason: "addressed" })), "countdown");
  assert.equal(voiceCardSurfaceCategory(card({ state: "cancelled", reason: "resend" })), "countdown");
  // User-cancelled unaddressed-hold with candidates is a cancelled receipt (countdown), not an empty-candidates hold notice
  assert.equal(
    voiceCardSurfaceCategory(card({
      state: "cancelled",
      reason: "unaddressed-hold",
      candidates: [{ kind: "agent", id: "a1", title: "Steve", detail: "idle" }],
    })),
    "countdown",
  );

  // Picker & larger cards
  for (const state of ["unsure", "resolving", "held"] as const) {
    assert.equal(voiceCardSurfaceCategory(card({ state })), "picker", state);
  }
  assert.equal(
    voiceCardSurfaceCategory(card({
      state: "sent",
      parts: [
        { target: null, text: "first", outcome: "sent" },
        { target: null, text: "second", outcome: "held" },
      ],
    })),
    "picker",
    "split card with any held part maps to picker",
  );

  // Errors & small notices
  for (const state of ["failed", "not-running"] as const) {
    assert.equal(voiceCardSurfaceCategory(card({ state })), "notices", state);
  }
  const noticeReasons = [
    "not-sent",
    "capture-limit",
    "focus-notice",
    "question-notice",
    "form-not-open",
    "form-incomplete",
    "unaddressed-hold",
    ...VOICE_RESEND_RULES,
  ];
  for (const reason of noticeReasons) {
    assert.equal(
      voiceCardSurfaceCategory(card({ state: "cancelled", reason, candidates: [] })),
      "notices",
      `cancelled:${reason}`,
    );
  }
});

test("resolveEffectivePlacement maps all 6 positions for desktopFloating true and false", () => {
  const expectedDesktop: Record<VoiceSurfacePlacement, unknown> = {
    "top-left": { kind: "in-window", zone: "top-left" },
    "top-center": { kind: "floating", surface: "pill" },
    "top-right": { kind: "in-window", zone: "top-right" },
    "bottom-left": { kind: "in-window", zone: "bottom-left" },
    "bottom-right": { kind: "in-window", zone: "bottom-right" },
    "tray-popover": { kind: "floating", surface: "popover" },
  };
  const expectedBrowser: Record<VoiceSurfacePlacement, unknown> = {
    "top-left": { kind: "in-window", zone: "top-left" },
    "top-center": { kind: "in-window", zone: "top-center" },
    "top-right": { kind: "in-window", zone: "top-right" },
    "bottom-left": { kind: "in-window", zone: "bottom-left" },
    "bottom-right": { kind: "in-window", zone: "bottom-right" },
    "tray-popover": { kind: "in-window", zone: "top-right" },
  };
  for (const placement of VOICE_SURFACE_PLACEMENTS) {
    assert.deepEqual(resolveEffectivePlacement(placement, true), expectedDesktop[placement], `desktop:${placement}`);
    assert.deepEqual(resolveEffectivePlacement(placement, false), expectedBrowser[placement], `browser:${placement}`);
  }
});

test("legacy mapping helpers round-trip and resolvedVoicePlacements falls back cleanly", () => {
  assert.equal(legacyPlacementToSurface("pill"), "top-center");
  assert.equal(legacyPlacementToSurface("toast"), "bottom-right");
  assert.equal(legacyPlacementToSurface("popover"), "tray-popover");

  assert.equal(surfaceToLegacyPlacement("top-center"), "pill");
  assert.equal(surfaceToLegacyPlacement("tray-popover"), "popover");
  for (const corner of ["top-left", "top-right", "bottom-left", "bottom-right"] as const) {
    assert.equal(surfaceToLegacyPlacement(corner), "toast");
  }

  assert.deepEqual(resolvedVoicePlacements({ confirmation: "pill" }), {
    countdown: "top-center",
    notices: "top-center",
    picker: "top-center",
  });
  assert.deepEqual(resolvedVoicePlacements({ confirmation: "toast" }), {
    countdown: "bottom-right",
    notices: "bottom-right",
    picker: "bottom-right",
  });
  assert.deepEqual(resolvedVoicePlacements({ confirmation: "popover" }), {
    countdown: "tray-popover",
    notices: "tray-popover",
    picker: "tray-popover",
  });
  assert.deepEqual(
    resolvedVoicePlacements({
      confirmation: "pill",
      placements: { countdown: "top-center", notices: "top-right", picker: "bottom-left" },
    }),
    { countdown: "top-center", notices: "top-right", picker: "bottom-left" },
  );
});

test("strict write schemas reject empty, bogus, and unknown keys while lenient read schema degrades safely", () => {
  assert.equal(VoiceSurfacePlacementSchema.safeParse("top-left").success, true);
  assert.equal(VoiceSurfacePlacementSchema.safeParse("bogus").success, false);

  assert.equal(VoiceSurfacePlacementsPatchSchema.safeParse({}).success, false);
  assert.equal(VoiceSurfacePlacementsPatchSchema.safeParse({ countdown: "bogus" }).success, false);
  assert.equal(VoiceSurfacePlacementsPatchSchema.safeParse({ extra: "top-left" }).success, false);
  assert.equal(
    VoiceSurfacePlacementsPatchSchema.safeParse({ countdown: "top-left", unknown: "top-right" }).success,
    false,
  );
  assert.deepEqual(
    VoiceSurfacePlacementsPatchSchema.parse({ picker: "bottom-right" }),
    { picker: "bottom-right" },
  );

  // Lenient read schema degrades future/corrupt stored values safely to top-center
  assert.deepEqual(
    VoiceSurfacePlacementsSchema.parse({
      countdown: "future-floating-dock",
      notices: "bottom-left",
      picker: 42,
    }),
    { countdown: "top-center", notices: "bottom-left", picker: "top-center" },
  );
  const parsedVoice = VoiceUiConfigSchema.parse({
    confirmation: "toast",
    indicators: ["status-line"],
    placements: { countdown: "future-zone", notices: "top-right", picker: "bottom-right" },
  });
  assert.deepEqual(parsedVoice.placements, {
    countdown: "top-center",
    notices: "top-right",
    picker: "bottom-right",
  });

  // Malformed non-object stored placements degrade to absent without discarding legacy confirmation or indicators
  for (const invalidPlacements of [null, "bogus", ["top-left"], 42]) {
    const degraded = VoiceUiConfigSchema.parse({
      confirmation: "toast",
      indicators: ["edge"],
      placements: invalidPlacements,
    });
    assert.equal(degraded.confirmation, "toast");
    assert.deepEqual(degraded.indicators, ["edge"]);
    assert.equal(degraded.placements, undefined);
    setAppConfig(APP_CONFIG_ENTRIES.ui, {
      voice: { confirmation: "toast", indicators: ["edge"], placements: invalidPlacements },
    } as never);
    const stored = storedVoiceUi();
    assert.equal(stored.confirmation, "toast");
    assert.deepEqual(stored.indicators, ["edge"]);
    assert.equal(stored.placements, undefined);
    const full = getUiConfig();
    assert.equal(full.voice.confirmation, "toast");
    assert.deepEqual(full.voice.indicators, ["edge"]);
    assert.equal(full.voice.placements, undefined);
    assert.equal(
      VoiceUiConfigPatchSchema.safeParse({
        confirmation: "toast",
        indicators: ["edge"],
        placements: invalidPlacements,
      }).success,
      false,
      "strict write schema must still reject non-object placements",
    );
  }

  // Full UI-config patch schema accepts legacy payloads without placements and complete valid placement maps,
  // and strictly rejects missing categories, invalid positions, or extra keys when placements is present.
  assert.deepEqual(
    VoiceUiConfigPatchSchema.parse({ confirmation: "toast", indicators: ["status-line"] }),
    { confirmation: "toast", indicators: ["status-line"] },
  );
  assert.deepEqual(
    VoiceUiConfigPatchSchema.parse({
      confirmation: "pill",
      indicators: ["status-line"],
      placements: { countdown: "top-center", notices: "top-right", picker: "bottom-left" },
    }),
    {
      confirmation: "pill",
      indicators: ["status-line"],
      placements: { countdown: "top-center", notices: "top-right", picker: "bottom-left" },
    },
  );
  assert.equal(
    VoiceUiConfigPatchSchema.safeParse({
      confirmation: "pill",
      indicators: ["status-line"],
      placements: { countdown: "top-center", notices: "top-right" },
    }).success,
    false,
    "missing picker category must fail strict full UI-config write validation",
  );
  assert.equal(
    VoiceUiConfigPatchSchema.safeParse({
      confirmation: "pill",
      indicators: ["status-line"],
      placements: { countdown: "bogus", notices: "top-right", picker: "bottom-left" },
    }).success,
    false,
    "invalid position must fail strict full UI-config write validation",
  );
  assert.equal(
    VoiceUiConfigPatchSchema.safeParse({
      confirmation: "pill",
      indicators: ["status-line"],
      placements: { countdown: "top-center", notices: "top-right", picker: "bottom-left", extra: "top-left" },
    }).success,
    false,
    "extra key must fail strict full UI-config write validation",
  );
});

test("VoiceCardNoticeSchema accepts legacy countdown and picker payloads; registerVoiceCardNotifications guards picker", async () => {
  const id = crypto.randomUUID();
  const legacyCountdown = VoiceCardNoticeSchema.parse({
    id,
    title: "To Steve · sending in 4s",
    body: "check the build",
    remainingMs: 4000,
  });
  assert.deepEqual(legacyCountdown, {
    kind: "countdown",
    id,
    title: "To Steve · sending in 4s",
    body: "check the build",
    remainingMs: 4000,
    scope: "single",
  });

  const pickerPayload = VoiceCardNoticeSchema.parse({
    kind: "picker",
    id,
    title: "Who is this for?",
    body: "check the build",
  });
  assert.deepEqual(pickerPayload, {
    kind: "picker",
    id,
    title: "Who is this for?",
    body: "check the build",
  });

  const timedPickerPayload = VoiceCardNoticeSchema.parse({
    kind: "picker",
    id,
    title: "Who is this for?",
    body: "check the build",
    remainingMs: 1,
  });
  assert.deepEqual(timedPickerPayload, {
    kind: "picker",
    id,
    title: "Who is this for?",
    body: "check the build",
    remainingMs: 1,
  });

  // Countdown payloads still require remainingMs; picker remainingMs must be positive when supplied
  assert.equal(VoiceCardNoticeSchema.safeParse({ id, title: "T", body: "B" }).success, false);
  assert.equal(VoiceCardNoticeSchema.safeParse({ kind: "countdown", id, title: "T", body: "B" }).success, false);
  assert.equal(
    VoiceCardNoticeSchema.safeParse({ kind: "picker", id, title: "Who is this for?", body: "check the build", remainingMs: 0 }).success,
    false,
  );
  assert.equal(
    VoiceCardNoticeSchema.safeParse({ kind: "picker", id, title: "T", body: "B", extra: true }).success,
    false,
  );

  // Direct handler test: picker shows silent click-to-reveal notice without stealing focus beforehand
  const notices: Array<EventEmitter & { options: NotificationConstructorOptions; shown: boolean; closed: boolean }> = [];
  class FakeNotification extends EventEmitter {
    static isSupported() { return true; }
    shown = false;
    closed = false;
    constructor(readonly options: NotificationConstructorOptions) {
      super();
      notices.push(this);
    }
    show() { this.shown = true; }
    close() { this.closed = true; }
  }
  type Handler = (event: { sender: unknown; senderFrame: unknown }, input: unknown) => unknown;
  const handlers = new Map<string, Handler>();
  const register = (channel: string, handler: Handler) => handlers.set(channel, handler);
  let focused = false;
  let showCalls = 0;
  const owner = {
    webContents: Object.assign(new EventEmitter(), { mainFrame: {} }),
    isFocused: () => focused,
    show() { showCalls++; },
  };
  registerVoiceCardNotifications({ on: register, handle: register }, () => owner, FakeNotification);
  const invoke = (payload: unknown) =>
    handlers.get("mission:voice-card-notice")!({ sender: owner.webContents, senderFrame: owner.webContents.mainFrame }, payload);
  const sendDismiss = (noticeId: string) =>
    handlers.get("mission:voice-card-dismiss")!({ sender: owner.webContents, senderFrame: owner.webContents.mainFrame }, noticeId);

  // Picker payload while focused returns "window-focused" without creating a notification or stealing focus
  focused = true;
  assert.equal(
    invoke({ kind: "picker", id: crypto.randomUUID(), title: "Who is this for?", body: "run tests" }),
    "window-focused",
  );
  assert.equal(notices.length, 0);
  assert.equal(showCalls, 0);

  // Picker payload while unfocused shows silent native notification with subtitle and no action buttons; click reveals window
  focused = false;
  const pickerId = crypto.randomUUID();
  const pickerPromise = invoke({ kind: "picker", id: pickerId, title: "Who is this for?", body: "run tests" });
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.shown, true);
  assert.equal(notices[0]!.options.silent, true);
  assert.equal(notices[0]!.options.subtitle, "Click to open Mission Control");
  assert.equal(notices[0]!.options.actions, undefined);
  assert.equal(showCalls, 0, "picker notice must not steal focus before click");
  notices[0]!.emit("click");
  assert.equal(await pickerPromise, null);
  assert.equal(showCalls, 1, "clicking picker notice reveals Mission Control");
  assert.equal(notices[0]!.closed, true);

  // Dismissing a live picker notice via mission:voice-card-dismiss closes it without revealing the window
  const dismissableId = crypto.randomUUID();
  const dismissablePromise = invoke({ kind: "picker", id: dismissableId, title: "Held for Steve", body: "check build" });
  assert.equal(notices.length, 2);

  // Duplicate active id returns null without creating a second notification
  assert.equal(
    invoke({ kind: "picker", id: dismissableId, title: "Held for Steve", body: "check build" }),
    null,
    "duplicate active picker id must return null",
  );
  assert.equal(notices.length, 2, "duplicate active picker id must not emit another notification");

  // Non-mainFrame sender is refused
  assert.equal(
    handlers.get("mission:voice-card-notice")!(
      { sender: owner.webContents, senderFrame: {} },
      { kind: "picker", id: crypto.randomUUID(), title: "Subframe", body: "ignored" },
    ),
    null,
  );
  assert.equal(notices.length, 2);

  sendDismiss(dismissableId);
  assert.equal(await dismissablePromise, null);
  assert.equal(notices[1]!.closed, true);
  assert.equal(showCalls, 1, "dismissing picker notice must not reveal window");

  // Failed picker notification resolves null and clears the dismiss map so the id is no longer blocked
  const failedId = crypto.randomUUID();
  const failedPromise = invoke({ kind: "picker", id: failedId, title: "Who is this for?", body: "check failed event" });
  assert.equal(notices.length, 3);
  notices[2]!.emit("failed");
  assert.equal(await failedPromise, null);
  assert.equal(showCalls, 1, "failed picker notice must not reveal window");

  // Close event resolves null and cleans up the dismiss map so reopening the same ID succeeds
  const closePromise = invoke({ kind: "picker", id: failedId, title: "Who is this for?", body: "check close event" });
  assert.equal(notices.length, 4);
  notices[3]!.emit("close");
  assert.equal(await closePromise, null);
  assert.equal(showCalls, 1, "closing picker notice must not reveal window");
  const reopenedAfterClose = invoke({ kind: "picker", id: failedId, title: "Who is this for?", body: "reopened after close" });
  assert.equal(notices.length, 5, "reusing id after close must create a new notification");
  sendDismiss(failedId);
  assert.equal(await reopenedAfterClose, null);

  // Legacy countdown payload still creates the countdown notification with Cancel / Send now
  const countdownResult = invoke({
    id: crypto.randomUUID(),
    title: "To Steve · sending in 4s",
    body: "run tests",
    remainingMs: 4000,
  });
  assert.equal(notices.length, 6);
  assert.equal(notices[5]!.shown, true);
  assert.deepEqual(notices[5]!.options.actions, [
    { type: "button", text: "Cancel" },
    { type: "button", text: "Send now" },
  ]);
  notices[5]!.emit("action", {}, 0);
  assert.equal(await countdownResult, "cancel");
  assert.equal(notices[5]!.closed, true);
});

test("released opt-in preview defaults off with 404 on PUT /api/voice/placements and exposes normal operator toggle without test env var", async () => {
  // Default off even when enableAll is true (opt-in preview)
  setAppConfig(APP_CONFIG_ENTRIES.featureFlags, {
    enableAll: true,
    overrides: {},
  });
  flags.reloadFeatureFlags();
  assert.equal(flags.featureEnabled(VOICE_SURFACE_PLACEMENT_FLAG), false);
  assert.equal(resolveFeatureFlags(registry.snapshot().featureFlags)[VOICE_SURFACE_PLACEMENT_FLAG], false);

  // PUT /api/voice/placements returns 404 while flag is off
  const routePut = await json("/api/voice/placements", "PUT", { placements: { picker: "bottom-right" } });
  assert.equal(routePut.status, 404);
  assert.deepEqual(await routePut.json(), {
    error: "This feature is disabled.",
    feature: VOICE_SURFACE_PLACEMENT_FLAG,
  });

  // FeatureFlagsView, settingsControls, BINDABLE_CONTROL_IDS, and mission_settings expose the released opt-in preview toggle
  const html = renderToStaticMarkup(createElement(FeatureFlagsView, {
    definitions: FEATURE_FLAGS,
    config: { enableAll: true, overrides: {} },
    onSet() {},
  }));
  assert.match(html, /voice-surface-placement/);
  assert.match(html, /Independent voice surface placement/);
  assert.equal(
    settingsControls({ enableAll: false, overrides: {} })
      .some((control) => control.id === `feature-flag-${VOICE_SURFACE_PLACEMENT_FLAG}`),
    true,
  );
  assert.equal(BINDABLE_CONTROL_IDS.includes(`feature-flag-${VOICE_SURFACE_PLACEMENT_FLAG}`), true);

  const catalog = [...flagSettings(), ...specializedSettings({ away: () => { throw new Error("unused"); } })];
  const flagFound = dispatchSetting({ operation: "find", query: "independent voice surface placement" }, catalog, () => null);
  assert.equal(flagFound.ok, true);
  assert.equal(flagFound.ok ? flagFound.operation : null, "find");
  if (flagFound.ok && flagFound.operation === "find") {
    assert.equal(
      flagFound.matches.some((entry) => entry.key === `featureFlags.${VOICE_SURFACE_PLACEMENT_FLAG}`),
      true,
      "released opt-in preview flag must be discoverable in mission_settings",
    );
  }

  // Normal applyFeatureFlagIntent enables voice-surface-placement without any test env var
  const applied = flags.applyFeatureFlagIntent({ kind: "flag", id: VOICE_SURFACE_PLACEMENT_FLAG, enabled: true });
  assert.equal(applied.ok, true);
  assert.equal(flags.featureEnabled(VOICE_SURFACE_PLACEMENT_FLAG), true);
  const enabledPut = await json("/api/voice/placements", "PUT", { placements: { picker: "bottom-right" } });
  assert.equal(enabledPut.status, 200);
});

test("web uiConfig client updateVoicePlacements fetches initial revision when uncached, recovers from lost-reply 409, rejects foreign 409, and drops superseded replies", async (t) => {
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  let lastWriteId: string | undefined;
  let version = { source: "daemon-test", revision: 1 };
  let serverConfirmation = "pill";
  let serverPlacements: {
    countdown: VoiceSurfacePlacement;
    notices: VoiceSurfacePlacement;
    picker: VoiceSurfacePlacement;
  } = { countdown: "top-center", notices: "top-center", picker: "top-center" };
  let includeVersionInGet = false;
  let deferNextGets = 0;
  const deferredGets: Array<() => void> = [];
  let getCalls = 0;
  let dropNextReply = false;
  let deferNextPut = false;
  let releaseDeferredPut: (() => void) | undefined;
  let deferNextPreCommitPut = false;
  const deferredPreCommitPuts: Array<() => void> = [];
  let deferNextCommittedPut = false;
  const deferredCommittedPuts: Array<() => void> = [];
  let deferNextConflicts = 0;
  const deferredConflicts: Array<() => void> = [];
  let calls = 0;
  let confirmationPutCalls = 0;
  const putExpectedVersions: Array<typeof version> = [];

  const originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (url: string | URL, init?: RequestInit) => {
      const path = typeof url === "string" ? url : url.toString();
      if (path.endsWith("/api/ui/config")) {
        getCalls++;
        const buildGetResponse = () => Response.json({
          configured: true,
          ...(includeVersionInGet ? { voiceIndicatorVersion: version } : {}),
          config: {
            voice: {
              confirmation: serverConfirmation,
              indicators: ["status-line"],
              placements: serverPlacements,
            },
          },
        });
        if (deferNextGets > 0) {
          deferNextGets--;
          return new Promise<Response>((resolve) => {
            deferredGets.push(() => resolve(buildGetResponse()));
          });
        }
        return buildGetResponse();
      }
      if (path.endsWith("/api/voice/confirmation") && init?.method === "PUT") {
        confirmationPutCalls++;
        const body = JSON.parse(String(init.body ?? "{}")) as { confirmation: string };
        serverConfirmation = body.confirmation;
        version = { source: version.source, revision: version.revision + 1 };
        return Response.json({
          ok: true,
          confirmation: serverConfirmation,
          indicators: ["status-line"],
          placements: serverPlacements,
          voiceIndicatorVersion: version,
        });
      }
      if (path.endsWith("/api/voice/placements") && init?.method === "PUT") {
        calls++;
        const body = JSON.parse(String(init.body ?? "{}")) as {
          placements: Partial<typeof serverPlacements>;
          expectedVersion: typeof version;
          writeId?: string;
        };
        putExpectedVersions.push(body.expectedVersion);
        if (deferNextPreCommitPut) {
          deferNextPreCommitPut = false;
          await new Promise<void>((resolve) => {
            deferredPreCommitPuts.push(resolve);
          });
        }
        if (deferNextPut) {
          deferNextPut = false;
          const stalePayload = { ...serverPlacements, ...body.placements };
          return new Promise<Response>((resolve) => {
            releaseDeferredPut = () => resolve(Response.json({
              ok: true,
              confirmation: "pill",
              indicators: ["status-line"],
              placements: stalePayload,
              voiceIndicatorVersion: { source: version.source, revision: version.revision + 10 },
            }));
          });
        }
        if (body.expectedVersion.source !== version.source || body.expectedVersion.revision !== version.revision) {
          const conflictPayload = {
            error: "conflict",
            confirmation: "pill",
            indicators: ["status-line"],
            placements: { ...serverPlacements },
            voiceIndicatorVersion: { ...version },
            writeId: lastWriteId,
          };
          if (deferNextConflicts > 0) {
            deferNextConflicts--;
            return new Promise<Response>((resolve) => {
              deferredConflicts.push(() => resolve(Response.json(conflictPayload, { status: 409 })));
            });
          }
          return Response.json(conflictPayload, { status: 409 });
        }
        serverPlacements = { ...serverPlacements, ...body.placements };
        version = { source: version.source, revision: version.revision + 1 };
        lastWriteId = body.writeId;
        if (deferNextCommittedPut) {
          deferNextCommittedPut = false;
          const committedSnapshot = { ...serverPlacements };
          const committedVersion = { ...version };
          return new Promise<Response>((resolve) => {
            deferredCommittedPuts.push(() => resolve(Response.json({
              ok: true,
              confirmation: "pill",
              indicators: ["status-line"],
              placements: committedSnapshot,
              voiceIndicatorVersion: committedVersion,
            })));
          });
        }
        if (dropNextReply) {
          dropNextReply = false;
          throw new TypeError("simulated lost reply");
        }
        return Response.json({
          ok: true,
          confirmation: "pill",
          indicators: ["status-line"],
          placements: serverPlacements,
          voiceIndicatorVersion: version,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  try {
    // Runs before any other test imports uiConfig.ts, so latestIndicatorVersion starts undefined
    const webUiConfig = await import("../src/web/lib/uiConfig.ts");

    // Cold start with GET /api/ui/config omitting voiceIndicatorVersion: abort with false and zero PUTs
    assert.equal(await webUiConfig.updateVoicePlacements({ notices: "top-right" }), false);
    assert.equal(getCalls, 1, "first save with no cached revision must fetch GET /api/ui/config");
    assert.equal(calls, 0, "GET without voiceIndicatorVersion must return false with zero PUTs");

    // Cold start with GET /api/ui/config returning voiceIndicatorVersion, while older saves' GETs are still pending:
    // start a legacy updateVoicePlacement, a notices edit, and a non-overlapping countdown edit while uncached, let a newer
    // notices save fetch the initial revision and complete, then release all three older GETs with the current revision.
    // The superseded legacy and notices calls must return false and send no PUT; the non-overlapping countdown edit must
    // proceed against the latest revision and commit cleanly so both surfaces keep their choices.
    includeVersionInGet = true;
    deferNextGets = 3;
    const supersededLegacyColdStart = webUiConfig.updateVoicePlacement("toast");
    const supersededColdStart = webUiConfig.updateVoicePlacements({ notices: "bottom-left" });
    const preservedCountdownColdStart = webUiConfig.updateVoicePlacements({ countdown: "top-left" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(deferredGets.length, 3, "all three older cold-start GETs must be held open before starting the newer save");
    assert.equal(getCalls, 4);
    assert.equal(calls, 0);
    assert.equal(confirmationPutCalls, 0);

    assert.equal(await webUiConfig.updateVoicePlacements({ notices: "top-right" }), true);
    assert.equal(getCalls, 5);
    assert.equal(calls, 1);
    assert.equal(confirmationPutCalls, 0);
    assert.deepEqual(putExpectedVersions[0], { source: "daemon-test", revision: 1 });
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, {
      countdown: "top-center",
      notices: "top-right",
      picker: "top-center",
    });

    for (const release of deferredGets.splice(0)) release();
    assert.equal(await supersededLegacyColdStart, false, "superseded legacy cold-start attempt must return false after delayed GET");
    assert.equal(await supersededColdStart, false, "superseded notices cold-start attempt must return false after delayed GET");
    assert.equal(await preservedCountdownColdStart, true, "non-overlapping countdown cold-start attempt must still save after delayed GET");
    assert.equal(confirmationPutCalls, 0, "superseded legacy cold-start attempt must not send a PUT to /api/voice/confirmation");
    assert.equal(calls, 2, "only the newer notices save and the non-overlapping countdown save should send PUT /api/voice/placements");
    assert.deepEqual(serverPlacements, {
      countdown: "top-left",
      notices: "top-right",
      picker: "top-center",
    });
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, {
      countdown: "top-left",
      notices: "top-right",
      picker: "top-center",
    });

    // Leave one local write unconfirmed after a lost reply, then return a same-source 409 with a foreign writeId:
    // the client must NOT retry and must adopt the server's authoritative placements.
    dropNextReply = true;
    assert.equal(await webUiConfig.updateVoicePlacements({ picker: "bottom-left" }), false);
    const peerPlacements: typeof serverPlacements = { countdown: "top-left", notices: "top-right", picker: "bottom-left" };
    serverPlacements = { ...peerPlacements };
    version = { source: version.source, revision: version.revision + 1 };
    lastWriteId = crypto.randomUUID();
    const callsBeforeForeignConflict = calls;
    assert.equal(await webUiConfig.updateVoicePlacements({ notices: "bottom-left" }), false);
    assert.equal(calls, callsBeforeForeignConflict + 1, "foreign 409 while an unconfirmed local write exists must send only one PUT without retrying");
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, peerPlacements);

    // Lost reply with matching local writeId: next edit sees 409 carrying our own unconfirmed writeId and retries once
    dropNextReply = true;
    assert.equal(await webUiConfig.updateVoicePlacements({ picker: "top-right" }), false);
    const callsBeforeRetry = calls;
    assert.equal(await webUiConfig.updateVoicePlacements({ picker: "bottom-right" }), true);
    assert.equal(calls, callsBeforeRetry + 2, "retried once after 409 matching unconfirmed writeId");
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, {
      ...peerPlacements,
      picker: "bottom-right",
    });

    // Superseded client request: defer the first PUT, complete a newer PUT, then release the older response;
    // the superseded attempt must return false and must not overwrite the newer selection.
    deferNextPut = true;
    const supersededPromise = webUiConfig.updateVoicePlacements({ countdown: "bottom-left" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(releaseDeferredPut, "first PUT must be held open before starting the newer attempt");
    assert.equal(await webUiConfig.updateVoicePlacements({ countdown: "top-right" }), true);
    const winningPlacements = {
      ...peerPlacements,
      countdown: "top-right",
      picker: "bottom-right",
    };
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, winningPlacements);
    releaseDeferredPut();
    assert.equal(await supersededPromise, false, "superseded attempt must return false when a newer attempt ran");
    assert.deepEqual(
      webUiConfig.uiConfig().voice.placements,
      winningPlacements,
      "releasing a superseded response must retain the newer selection",
    );

    // Overlapping local write where the FIRST request commits on the server while its reply is still pending:
    // the second request gets a 409 carrying the first write's ID, recognizes it as an owned pending local write,
    // retries once against the committed revision, and wins on both server and client when the first reply lands.
    deferNextCommittedPut = true;
    const olderCommittedPromise = webUiConfig.updateVoicePlacements({ countdown: "top-left" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(deferredCommittedPuts.length, 1, "first committed PUT reply must be held open before starting the second write");
    assert.equal(serverPlacements.countdown, "top-left", "older local write must already be committed on the server");
    const callsBeforeOverlapCommit = calls;
    assert.equal(await webUiConfig.updateVoicePlacements({ countdown: "bottom-right" }), true);
    assert.equal(calls, callsBeforeOverlapCommit + 2, "newer overlapping local write must retry once on owned in-flight 409");
    const overlappedWinningPlacements = {
      ...winningPlacements,
      countdown: "bottom-right",
    };
    assert.deepEqual(serverPlacements, overlappedWinningPlacements);
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, overlappedWinningPlacements);
    for (const releaseCommitted of deferredCommittedPuts.splice(0)) releaseCommitted();
    assert.equal(await olderCommittedPromise, false, "delayed reply from committed older write must return false");
    assert.deepEqual(serverPlacements, overlappedWinningPlacements);
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, overlappedWinningPlacements);

    // Three overlapping distinct-surface saves started from the SAME cached revision:
    // countdown commits first; notices and picker both receive a 409 naming countdown's write before either retry
    // runs, so both retry against the same revision; notices wins the first retry and picker hits a second owned 409
    // before rebasing and committing. All three must succeed and persist on both server and client.
    deferNextCommittedPut = true;
    deferNextConflicts = 2;
    const saveCountdown = webUiConfig.updateVoicePlacements({ countdown: "top-center" });
    const saveNotices = webUiConfig.updateVoicePlacements({ notices: "bottom-left" });
    const savePicker = webUiConfig.updateVoicePlacements({ picker: "top-left" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(deferredCommittedPuts.length, 1, "countdown save must commit first with its reply held open");
    assert.equal(deferredConflicts.length, 2, "both notices and picker must receive the first owned 409 before either retry commits");
    for (const releaseConflict of deferredConflicts.splice(0)) releaseConflict();
    for (const releaseCommitted of deferredCommittedPuts.splice(0)) releaseCommitted();
    const [countdownOk, noticesOk, pickerOk] = await Promise.all([saveCountdown, saveNotices, savePicker]);
    assert.equal(countdownOk, true);
    assert.equal(noticesOk, true);
    assert.equal(pickerOk, true);
    const threeWayPlacements = {
      countdown: "top-center",
      notices: "bottom-left",
      picker: "top-left",
    };
    assert.deepEqual(serverPlacements, threeWayPlacements, "all three overlapping distinct-surface saves must persist on server");
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, threeWayPlacements, "all three overlapping distinct-surface saves must be reflected in client store");

    // Intervening peer edit hidden behind a later local write's writeId:
    // 1. Start a local countdown save at rev R and hold its request before the server sees it.
    // 2. A peer changes countdown at rev R+1, and this window receives that update.
    // 3. This window saves notices locally at rev R+2 (so server's latest writeId is now locally owned).
    // 4. Release the original countdown request (expected rev R). Server returns 409 carrying the local
    //    notices writeId at rev R+2, but rev R+1 was NOT locally owned: client must refuse to rebase,
    //    send zero retries, return false, and keep both peer's countdown and local notices intact.
    deferNextPreCommitPut = true;
    const delayedCountdownSave = webUiConfig.updateVoicePlacements({ countdown: "bottom-right" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(deferredPreCommitPuts.length, 1, "delayed countdown request must be held before server evaluation");

    // Peer edits countdown at rev R+1
    serverPlacements = { ...serverPlacements, countdown: "top-right" };
    version = { source: version.source, revision: version.revision + 1 };
    lastWriteId = crypto.randomUUID();
    webUiConfig.applyVoiceIndicatorSelection(["status-line"], version, "toast", { ...serverPlacements });
    assert.equal(webUiConfig.uiConfig().voice.placements?.countdown, "top-right");

    // Local window saves notices at rev R+2 (making latest server writeId locally owned)
    assert.equal(await webUiConfig.updateVoicePlacements({ notices: "top-right" }), true);
    const expectedAfterPeerAndNotices = {
      countdown: "top-right",
      notices: "top-right",
      picker: "top-left",
    };
    assert.deepEqual(serverPlacements, expectedAfterPeerAndNotices);
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, expectedAfterPeerAndNotices);

    // Release delayed countdown request; must NOT rebase across unowned rev R+1
    const callsBeforeRelease = calls;
    for (const releasePreCommit of deferredPreCommitPuts.splice(0)) releasePreCommit();
    assert.equal(await delayedCountdownSave, false, "rebase across an unowned peer revision must be rejected");
    assert.equal(calls, callsBeforeRelease, "rejected rebase must not send any retry PUT");
    assert.deepEqual(serverPlacements, expectedAfterPeerAndNotices, "peer countdown and local notices must both persist on server");
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, expectedAfterPeerAndNotices, "peer countdown and local notices must both remain in client store");

    // Same-window disjoint saves when SSE arrives ahead of a local HTTP acknowledgement:
    // 1. Start picker (held before server evaluates) and countdown (commits at R+1, HTTP reply held) at rev R.
    // 2. Deliver countdown's SSE voice_indicators frame carrying countdown's writeId at R+1 while HTTP reply is pending.
    // 3. Save notices from the same window at R+2 using the streamed revision.
    // 4. Release the held picker request (expected rev R). Its 409 names the local notices write at R+2;
    //    because R+1 was proven locally owned by SSE writeId and R+2 by notices, picker rebases to R+2 and commits R+3.
    deferNextPreCommitPut = true;
    deferNextCommittedPut = true;
    const delayedPickerSave = webUiConfig.updateVoicePlacements({ picker: "bottom-right" });
    const delayedAckCountdownSave = webUiConfig.updateVoicePlacements({ countdown: "bottom-left" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(deferredPreCommitPuts.length, 1, "picker save must be held before server evaluation");
    assert.equal(deferredCommittedPuts.length, 1, "countdown save must commit at R+1 with its HTTP reply held");
    assert.equal(serverPlacements.countdown, "bottom-left");

    // SSE frame arrives ahead of countdown's HTTP reply, carrying countdown's writeId
    webUiConfig.applyVoiceIndicatorSelection(["status-line"], version, "toast", { ...serverPlacements }, lastWriteId);
    assert.equal(webUiConfig.uiConfig().voice.placements?.countdown, "bottom-left");

    // Local window saves notices at R+2 using the streamed R+1 revision
    assert.equal(await webUiConfig.updateVoicePlacements({ notices: "bottom-left" }), true);

    // Release delayed picker request and countdown's held HTTP reply; all three disjoint edits must survive
    for (const releasePreCommit of deferredPreCommitPuts.splice(0)) releasePreCommit();
    for (const releaseCommitted of deferredCommittedPuts.splice(0)) releaseCommitted();
    const [delayedAckCountdownOk, delayedPickerOk] = await Promise.all([delayedAckCountdownSave, delayedPickerSave]);
    assert.equal(delayedAckCountdownOk, true);
    assert.equal(delayedPickerOk, true, "picker save must rebase cleanly when SSE proved R+1 was locally owned");
    const expectedAfterSseAheadOfAck = {
      countdown: "bottom-left",
      notices: "bottom-left",
      picker: "bottom-right",
    };
    assert.deepEqual(serverPlacements, expectedAfterSseAheadOfAck, "all three disjoint saves must persist on server");
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, expectedAfterSseAheadOfAck, "all three disjoint saves must remain in client store");
  } finally {
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: originalFetch });
  }
});

test("released preview enables PUT /api/feature-flags, migration, downgrade sync, PUT /api/voice/placements, PUT /api/ui/config, mission_settings, and backups", async () => {
  const flagEvents: ServerEvent[] = [];
  const offEvents = registry.subscribe((event) => {
    if (event.type === "feature_flags" || event.type === "voice_indicators") flagEvents.push(event);
  });
  try {
    const versionBeforeEnable = uiConfigView().voiceIndicatorVersion;
    // Enable via HTTP PUT /api/feature-flags
    const enableRes = await json("/api/feature-flags", "PUT", {
      kind: "flag",
      id: VOICE_SURFACE_PLACEMENT_FLAG,
      enabled: true,
    });
    assert.equal(enableRes.status, 200);
    const enableBody = await enableRes.json() as { config: { overrides: Record<string, boolean> } };
    assert.equal(enableBody.config.overrides[VOICE_SURFACE_PLACEMENT_FLAG], true);
    assert.equal(flags.featureEnabled(VOICE_SURFACE_PLACEMENT_FLAG), true);
    assert.equal(resolveFeatureFlags(registry.snapshot().featureFlags)[VOICE_SURFACE_PLACEMENT_FLAG], true);
    assert.ok(
      flagEvents.some(
        (event) => event.type === "feature_flags"
          && resolveFeatureFlags(event.config)[VOICE_SURFACE_PLACEMENT_FLAG] === true,
      ),
    );
    const defaultPlacements = {
      countdown: "bottom-right",
      notices: "bottom-right",
      picker: "bottom-right",
    };
    // Turning voice-surface-placement on while voice is already active must broadcast voice_indicators
    // with the advanced revision and migrated placements so connected dashboards do not 409 on first edit.
    const activationIndicator = flagEvents.find(
      (event): event is Extract<ServerEvent, { type: "voice_indicators" }> => event.type === "voice_indicators",
    );
    assert.ok(activationIndicator, "enabling voice-surface-placement while voice is on must emit voice_indicators");
    const versionAfterEnable = uiConfigView().voiceIndicatorVersion;
    assert.ok(versionBeforeEnable, "voiceIndicatorVersion should exist before enabling voice-surface-placement");
    assert.ok(versionAfterEnable, "voiceIndicatorVersion should exist after enabling voice-surface-placement");
    assert.ok(versionAfterEnable.revision > versionBeforeEnable.revision, "enabling voice-surface-placement advances voiceIndicatorVersion");
    assert.deepEqual(activationIndicator.voiceIndicatorVersion, versionAfterEnable);
    assert.deepEqual(activationIndicator.placements, defaultPlacements);

    assert.deepEqual(resolvedVoicePlacements(getUiConfig().voice), defaultPlacements, "fresh installs use the bottom-right default");

    // Shared SSE frame reader used for opening snapshots, live voice_indicators, and reconnect tests.
    const readSseFrame = async (
      reader: ReadableStreamDefaultReader<Uint8Array>,
      state: { buffer: string; decoder: TextDecoder },
      wantedType: string,
    ): Promise<string> => {
      for (;;) {
        let end: number;
        while ((end = state.buffer.indexOf("\n\n")) >= 0) {
          const frame = state.buffer.slice(0, end);
          state.buffer = state.buffer.slice(end + 2);
          const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
          if (!data) continue;
          if ((JSON.parse(data) as ServerEvent).type === wantedType) return data;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error(`SSE stream closed before ${wantedType}`);
        state.buffer += state.decoder.decode(value, { stream: true });
      }
    };

    const readOpeningSnapshot = async () => {
      const sseRes = await app.request("/events", { headers: { host: "127.0.0.1:7317" } });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      try {
        return JSON.parse(await readSseFrame(reader, { buffer: "", decoder: new TextDecoder() }, "snapshot")) as {
          voiceConfirmation?: string;
          voicePlacements?: Record<string, string>;
          voiceIndicatorVersion?: { source: string; revision: number };
        };
      } finally {
        await reader.cancel();
      }
    };

    // 1. SSE-first migration of a legacy `toast` record while preview is already active
    setAppConfig(APP_CONFIG_ENTRIES.ui, {
      layout: "board",
      voice: { confirmation: "toast", indicators: ["status-line"] },
    } as never);
    assert.equal(
      (getAppConfig(APP_CONFIG_ENTRIES.ui) as { voice?: { placements?: unknown } }).voice?.placements,
      undefined,
      "raw SQLite must hold no placements before opening /events",
    );
    const migratedSnapshot = await readOpeningSnapshot();
    const expectedToastMigration = {
      countdown: "bottom-right",
      notices: "bottom-right",
      picker: "bottom-right",
    };
    assert.equal(migratedSnapshot.voiceConfirmation, "toast");
    assert.deepEqual(
      migratedSnapshot.voicePlacements,
      expectedToastMigration,
      "opening SSE snapshot before any GET must migrate and expose voicePlacements",
    );
    const rawMigratedBeforeGet = getAppConfig(APP_CONFIG_ENTRIES.ui) as { voice?: { placements?: unknown } };
    assert.deepEqual(
      rawMigratedBeforeGet.voice?.placements,
      expectedToastMigration,
      "first SSE connection must persist migrated placements to SQLite before any GET /api/ui/config",
    );
    const getAfterSseMigration = await (await json("/api/ui/config")).json() as {
      config: { voice?: { confirmation?: string; placements?: Record<string, string> } };
      voiceIndicatorVersion?: { source: string; revision: number };
    };
    assert.deepEqual(getAfterSseMigration.config.voice?.placements, expectedToastMigration);
    assert.deepEqual(getAfterSseMigration.voiceIndicatorVersion, migratedSnapshot.voiceIndicatorVersion);

    // 2. HTTP-first and SSE-first reads both migrate an indicators-only record using the toast default.

    // HTTP-first on unmigrated indicators-only voice record (omitting confirmation)
    setAppConfig(APP_CONFIG_ENTRIES.ui, {
      layout: "board",
      voice: { indicators: ["status-line"] },
    } as never);
    assert.equal(
      (getAppConfig(APP_CONFIG_ENTRIES.ui) as { voice?: { placements?: unknown } }).voice?.placements,
      undefined,
      "raw SQLite must hold no placements before HTTP-first GET /api/ui/config",
    );
    const httpFirstDefault = await (await json("/api/ui/config")).json() as {
      config: { voice?: { confirmation?: string; indicators?: string[]; placements?: Record<string, string> } };
      voiceIndicatorVersion?: { source: string; revision: number };
    };
    assert.equal(httpFirstDefault.config.voice?.confirmation, "toast");
    assert.deepEqual(
      httpFirstDefault.config.voice?.placements,
      defaultPlacements,
      "HTTP-first GET must migrate indicators-only voice records using defaulted confirmation",
    );
    const sqliteAfterHttpFirst = getAppConfig(APP_CONFIG_ENTRIES.ui) as { voice?: { confirmation?: string; placements?: unknown } };
    assert.equal(sqliteAfterHttpFirst.voice?.confirmation, "toast");
    assert.deepEqual(sqliteAfterHttpFirst.voice?.placements, defaultPlacements);
    const sseAfterHttpFirst = await readOpeningSnapshot();
    assert.equal(sseAfterHttpFirst.voiceConfirmation, "toast");
    assert.deepEqual(sseAfterHttpFirst.voicePlacements, defaultPlacements);
    assert.deepEqual(sseAfterHttpFirst.voiceIndicatorVersion, httpFirstDefault.voiceIndicatorVersion);

    // SSE-first on unmigrated indicators-only voice record (omitting confirmation)
    setAppConfig(APP_CONFIG_ENTRIES.ui, {
      layout: "board",
      voice: { indicators: ["status-line"] },
    } as never);
    assert.equal(
      (getAppConfig(APP_CONFIG_ENTRIES.ui) as { voice?: { placements?: unknown } }).voice?.placements,
      undefined,
      "raw SQLite must hold no placements before SSE-first /events",
    );
    const sseFirstDefault = await readOpeningSnapshot();
    assert.equal(sseFirstDefault.voiceConfirmation, "toast");
    assert.deepEqual(sseFirstDefault.voicePlacements, defaultPlacements);
    const sqliteAfterSseFirst = getAppConfig(APP_CONFIG_ENTRIES.ui) as { voice?: { confirmation?: string; placements?: unknown } };
    assert.equal(sqliteAfterSseFirst.voice?.confirmation, "toast");
    assert.deepEqual(sqliteAfterSseFirst.voice?.placements, defaultPlacements);
    const httpAfterSseFirst = await (await json("/api/ui/config")).json() as {
      config: { voice?: { confirmation?: string; placements?: Record<string, string> } };
      voiceIndicatorVersion?: { source: string; revision: number };
    };
    assert.deepEqual(httpAfterSseFirst.config.voice?.placements, defaultPlacements);
    assert.deepEqual(httpAfterSseFirst.voiceIndicatorVersion, sseFirstDefault.voiceIndicatorVersion);

    // Upgrade migration for stored pill, toast, and popover
    for (const [legacy, expected] of [
      ["pill", "top-center"],
      ["toast", "bottom-right"],
      ["popover", "tray-popover"],
    ] as const) {
      setAppConfig(APP_CONFIG_ENTRIES.ui, {
        layout: "board",
        voice: { confirmation: legacy, indicators: ["status-line"] },
      } as never);
      const migrated = getUiConfig();
      assert.deepEqual(migrated.voice.placements, {
        countdown: expected,
        notices: expected,
        picker: expected,
      }, `migrate ${legacy}`);
      const storedRaw = getAppConfig(APP_CONFIG_ENTRIES.ui) as { voice?: { placements?: unknown } };
      assert.deepEqual(storedRaw.voice?.placements, {
        countdown: expected,
        notices: expected,
        picker: expected,
      }, `persisted migration ${legacy}`);
    }

    // Downgrade sync: split placements keep confirmation synced to countdown's legacy value
    const split = setVoicePlacements({ countdown: "top-center", notices: "top-right", picker: "bottom-right" });
    assert.equal(split.confirmation, "pill");
    assert.deepEqual(split.placements, { countdown: "top-center", notices: "top-right", picker: "bottom-right" });

    const cornerCountdown = setVoicePlacements({ countdown: "top-left" });
    assert.equal(cornerCountdown.confirmation, "toast");
    assert.deepEqual(cornerCountdown.placements, {
      countdown: "top-left",
      notices: "top-right",
      picker: "bottom-right",
    });

    const trayAll = setVoicePlacements({
      countdown: "tray-popover",
      notices: "tray-popover",
      picker: "tray-popover",
    });
    assert.equal(trayAll.confirmation, "popover");

    // Open a real /events SSE stream before saving, then verify live delivery and reconnect snapshot through processEventStreamFrame
    const { processEventStreamFrame } = await import("../src/web/useEventStream.ts");
    const webUiConfig = await import("../src/web/lib/uiConfig.ts");

    const sseRes = await app.request("/events", { headers: { host: "127.0.0.1:7317" } });
    assert.equal(sseRes.status, 200);
    const sseReader = sseRes.body!.getReader();
    const sseState = { buffer: "", decoder: new TextDecoder() };
    let patchBody!: {
      ok: boolean;
      confirmation: string;
      placements: Record<string, string>;
      voiceIndicatorVersion: { source: string; revision: number };
    };
    const viewBefore = uiConfigView();
    const version0 = viewBefore.voiceIndicatorVersion!;
    const writeId1 = crypto.randomUUID();
    try {
      // Seed client with initial snapshot from the real SSE stream (all tray-popover)
      const initialSnapshotRaw = await readSseFrame(sseReader, sseState, "snapshot");
      processEventStreamFrame(initialSnapshotRaw);
      assert.deepEqual(webUiConfig.uiConfig().voice.placements, {
        countdown: "tray-popover",
        notices: "tray-popover",
        picker: "tray-popover",
      });

      // HTTP PUT /api/voice/placements: 200 partial patch
      flagEvents.length = 0;
      const patchRes = await json("/api/voice/placements", "PUT", {
        placements: { picker: "bottom-right" },
        expectedVersion: version0,
        writeId: writeId1,
      });
      assert.equal(patchRes.status, 200);
      patchBody = await patchRes.json() as typeof patchBody;
      assert.equal(patchBody.ok, true);
      assert.deepEqual(patchBody.placements, {
        countdown: "tray-popover",
        notices: "tray-popover",
        picker: "bottom-right",
      });
      assert.equal(patchBody.confirmation, "popover");
      assert.ok(patchBody.voiceIndicatorVersion.revision > version0.revision);
      assert.deepEqual(registry.snapshot().voicePlacements, patchBody.placements);

      // Live voice_indicators frame arrives over /events and updates subscribed web uiConfig via production stream dispatch
      const liveFrameRaw = await readSseFrame(sseReader, sseState, "voice_indicators");
      const liveFrame = JSON.parse(liveFrameRaw) as Extract<ServerEvent, { type: "voice_indicators" }>;
      assert.deepEqual(liveFrame.placements, patchBody.placements);
      assert.deepEqual(liveFrame.voiceIndicatorVersion, patchBody.voiceIndicatorVersion);
      assert.equal(liveFrame.writeId, writeId1, "live voice_indicators frame must carry the committing writeId");
      processEventStreamFrame(liveFrameRaw);
      assert.deepEqual(webUiConfig.uiConfig().voice.placements, patchBody.placements);
    } finally {
      await sseReader.cancel();
    }

    // Reconnect: start client with DIFFERENT placements from a prior daemon, then open a fresh /events stream and assert snapshot replaces them
    webUiConfig.applyVoiceIndicatorSelection(
      ["status-line"],
      { source: "previous-daemon", revision: 99 },
      "toast",
      { countdown: "bottom-left", notices: "bottom-left", picker: "bottom-left" },
    );
    assert.deepEqual(webUiConfig.uiConfig().voice.placements, {
      countdown: "bottom-left",
      notices: "bottom-left",
      picker: "bottom-left",
    });
    const reconnectRes = await app.request("/events", { headers: { host: "127.0.0.1:7317" } });
    assert.equal(reconnectRes.status, 200);
    const reconnectReader = reconnectRes.body!.getReader();
    try {
      const reconnectSnapshotRaw = await readSseFrame(reconnectReader, { buffer: "", decoder: new TextDecoder() }, "snapshot");
      processEventStreamFrame(reconnectSnapshotRaw);
      assert.deepEqual(webUiConfig.uiConfig().voice.placements, patchBody.placements);

      // Reconnecting to an authoritative snapshot that omits voicePlacements must CLEAR stale cached placements
      // so placement resolution falls back to the new daemon's legacy confirmation instead of keeping stale choices.
      const legacySnapshot = JSON.parse(reconnectSnapshotRaw) as Record<string, unknown>;
      delete legacySnapshot.voicePlacements;
      legacySnapshot.voiceConfirmation = "toast";
      legacySnapshot.voiceIndicatorVersion = { source: "legacy-daemon-without-placements", revision: 1 };
      processEventStreamFrame(JSON.stringify(legacySnapshot));
      assert.equal(webUiConfig.uiConfig().voice.confirmation, "toast");
      assert.equal("placements" in webUiConfig.uiConfig().voice, false, "authoritative snapshot omitting voicePlacements must clear stale cached placements");
      assert.deepEqual(resolvedVoicePlacements(webUiConfig.uiConfig().voice), {
        countdown: "bottom-right",
        notices: "bottom-right",
        picker: "bottom-right",
      });
      // Re-applying the live snapshot restores the independent map cleanly
      processEventStreamFrame(reconnectSnapshotRaw);
      assert.deepEqual(webUiConfig.uiConfig().voice.placements, patchBody.placements);
    } finally {
      await reconnectReader.cancel();
    }

    // 400 on empty patch, bogus placement, or unknown key without mutating saved state
    for (const invalidBody of [
      { placements: {} },
      { placements: { countdown: "invalid-zone" } },
      { placements: { countdown: "top-left", extra: "top-right" } },
      { unknownField: true, placements: { countdown: "top-left" } },
    ]) {
      const bad = await json("/api/voice/placements", "PUT", invalidBody);
      assert.equal(bad.status, 400, JSON.stringify(invalidBody));
    }
    assert.deepEqual(storedVoiceUi().placements, patchBody.placements, "400 writes must not mutate saved state");

    // 409 conflict carries current placements, version, and last writeId
    const stale = await json("/api/voice/placements", "PUT", {
      placements: { notices: "bottom-left" },
      expectedVersion: version0,
      writeId: crypto.randomUUID(),
    });
    assert.equal(stale.status, 409);
    const staleBody = await stale.json() as {
      placements: Record<string, string>;
      voiceIndicatorVersion: { source: string; revision: number };
      writeId?: string;
    };
    assert.deepEqual(staleBody.placements, patchBody.placements);
    assert.deepEqual(staleBody.voiceIndicatorVersion, patchBody.voiceIndicatorVersion);
    assert.equal(staleBody.writeId, writeId1);

    // Retrying with the 409's version succeeds
    const retryRes = await json("/api/voice/placements", "PUT", {
      placements: { notices: "bottom-left" },
      expectedVersion: staleBody.voiceIndicatorVersion,
      writeId: crypto.randomUUID(),
    });
    assert.equal(retryRes.status, 200);
    const retryBody = await retryRes.json() as {
      placements: Record<string, string>;
      voiceIndicatorVersion: { source: string; revision: number };
    };
    assert.deepEqual(retryBody.placements, {
      countdown: "tray-popover",
      notices: "bottom-left",
      picker: "bottom-right",
    });

    // Legacy PUT /api/voice/confirmation updates both confirmation and all three placements uniformly
    const legacyRes = await json("/api/voice/confirmation", "PUT", {
      confirmation: "toast",
      expectedVersion: retryBody.voiceIndicatorVersion,
    });
    assert.equal(legacyRes.status, 200);
    const legacyBody = await legacyRes.json() as { confirmation: string; placements: Record<string, string> };
    assert.equal(legacyBody.confirmation, "toast");
    assert.deepEqual(legacyBody.placements, {
      countdown: "bottom-right",
      notices: "bottom-right",
      picker: "bottom-right",
    });

    // mission_settings find, get, set across all three categories, and invalid rejection
    setVoicePlacements({ countdown: "top-center", notices: "top-center", picker: "top-center" });
    const catalog = [...flagSettings(), ...specializedSettings({ away: () => { throw new Error("unused"); } })];
    const found = dispatchSetting({ operation: "find", query: "recipient picker" }, catalog, () => null);
    assert.equal(found.ok, true);
    if (found.ok && found.operation === "find") {
      assert.ok(found.matches.some((entry) => entry.key === "ui.voice.placements.picker"));
    }
    const expectedMap = { countdown: "top-center", notices: "top-center", picker: "top-center" };
    for (const [category, nextValue] of [
      ["countdown", "top-left"],
      ["notices", "bottom-left"],
      ["picker", "bottom-right"],
    ] as const) {
      const key = `ui.voice.placements.${category}`;
      const setRes = dispatchSetting({ operation: "set", key, value: nextValue }, catalog, () => null);
      assert.equal(setRes.ok, true, key);
      if (setRes.ok && setRes.operation === "set") {
        assert.equal(setRes.value, nextValue, key);
      }
      expectedMap[category] = nextValue;
      assert.deepEqual(storedVoiceUi().placements, expectedMap, `${key} writes only its own category`);
      const getRes = dispatchSetting({ operation: "get", key }, catalog, () => null);
      assert.equal(getRes.ok, true, key);
      if (getRes.ok && getRes.operation === "get") {
        assert.equal(getRes.value, nextValue, key);
      }
    }
    const invalidSetting = dispatchSetting({
      operation: "set",
      key: "ui.voice.placements.notices",
      value: "nowhere",
    }, catalog, () => null);
    assert.equal(invalidSetting.ok, false);
    if (!invalidSetting.ok) {
      assert.equal(invalidSetting.error, "invalid_value");
    }
    assert.deepEqual(storedVoiceUi().placements, expectedMap, "invalid setting value leaves stored placements unchanged");

    // Full placement map through PUT /api/ui/config requires a current expectedVersion when replacing placements,
    // syncs legacy confirmation to countdown's legacy value, rejects incomplete maps with 400, and refuses stale
    // complete maps interleaved with PUT /api/voice/placements with 409 without reverting the newer choice.
    const fullConfigPlacements = {
      countdown: "top-left",
      notices: "bottom-left",
      picker: "top-right",
    } as const;
    const versionBeforeFullPut = (await (await json("/api/ui/config")).json() as {
      voiceIndicatorVersion: { source: string; revision: number };
    }).voiceIndicatorVersion;
    const putFullUiRes = await json("/api/ui/config", "PUT", {
      voice: {
        confirmation: "pill",
        indicators: ["status-line"],
        placements: fullConfigPlacements,
        expectedVersion: versionBeforeFullPut,
      },
    });
    assert.equal(putFullUiRes.status, 200);
    const putFullUiBody = await putFullUiRes.json() as {
      config: { voice?: { confirmation?: string; placements?: Record<string, string> } };
      voiceIndicatorVersion: { source: string; revision: number };
    };
    assert.equal(putFullUiBody.config.voice?.confirmation, "toast", "PUT /api/ui/config must sync legacy confirmation to countdown placement");
    assert.deepEqual(putFullUiBody.config.voice?.placements, fullConfigPlacements);
    const getAfterPutFullRes = await json("/api/ui/config");
    assert.equal(getAfterPutFullRes.status, 200);
    const getAfterPutFullBody = await getAfterPutFullRes.json() as {
      config: { voice?: { confirmation?: string; placements?: Record<string, string> } };
      voiceIndicatorVersion: { source: string; revision: number };
    };
    assert.equal(getAfterPutFullBody.config.voice?.confirmation, "toast");
    assert.deepEqual(getAfterPutFullBody.config.voice?.placements, fullConfigPlacements);
    assert.equal(storedVoiceUi().confirmation, "toast");

    // Interleaved stale complete map: Window A holds getAfterPutFullBody, Window B updates picker via PUT /api/voice/placements,
    // then Window A submits its older complete map with an indicator edit (with stale expectedVersion OR omitted expectedVersion):
    // both must return 409 and leave Window B's picker choice intact.
    const windowBPickerRes = await json("/api/voice/placements", "PUT", {
      placements: { picker: "bottom-right" },
      expectedVersion: getAfterPutFullBody.voiceIndicatorVersion,
    });
    assert.equal(windowBPickerRes.status, 200);
    const windowBPlacements = {
      countdown: "top-left",
      notices: "bottom-left",
      picker: "bottom-right",
    };
    assert.deepEqual(storedVoiceUi().placements, windowBPlacements);

    for (const stalePayload of [
      {
        voice: {
          confirmation: "toast",
          indicators: ["status-line", "edge"],
          placements: fullConfigPlacements,
          expectedVersion: getAfterPutFullBody.voiceIndicatorVersion,
        },
      },
      {
        voice: {
          confirmation: "toast",
          indicators: ["status-line", "edge"],
          placements: fullConfigPlacements,
        },
      },
    ]) {
      const staleFullPutRes = await json("/api/ui/config", "PUT", stalePayload);
      assert.equal(staleFullPutRes.status, 409, "stale complete placement map on PUT /api/ui/config must return 409");
      assert.deepEqual(storedVoiceUi().placements, windowBPlacements, "stale complete placement map must not revert Window B's picker choice");
    }

    // Explicit-map PUT /api/ui/config ALWAYS requires a current expectedVersion (even when placements match),
    // preventing an unversioned full-map write from overwriting concurrent indicator edits.
    const unversionedSameMapRes = await json("/api/ui/config", "PUT", {
      voice: {
        confirmation: "toast",
        indicators: ["status-line", "edge"],
        placements: windowBPlacements,
      },
    });
    assert.equal(
      unversionedSameMapRes.status,
      409,
      "unversioned explicit-map PUT /api/ui/config must return 409 even when placements match",
    );

    const versionBeforeIndicatorEdit = (await (await json("/api/ui/config")).json() as {
      voiceIndicatorVersion: { source: string; revision: number };
    }).voiceIndicatorVersion;
    const sameMapIndicatorRes = await json("/api/ui/config", "PUT", {
      voice: {
        confirmation: "toast",
        indicators: ["status-line", "edge"],
        placements: windowBPlacements,
        expectedVersion: versionBeforeIndicatorEdit,
      },
    });
    assert.equal(sameMapIndicatorRes.status, 200);
    const sameMapIndicatorBody = await sameMapIndicatorRes.json() as {
      voiceIndicatorVersion: { source: string; revision: number };
    };
    assert.deepEqual(storedVoiceUi().placements, windowBPlacements);
    assert.deepEqual(storedVoiceUi().indicators, ["status-line", "edge"]);

    // Supplied stale expectedVersion (or omitted expectedVersion) on PUT /api/ui/config MUST be rejected with 409
    // even when placements match: Window A holds sameMapIndicatorBody, Window B enables "topbar" via PUT /api/voice/indicators,
    // then Window A submits its old indicators + matching map with stale or omitted expectedVersion.
    const windowBIndicatorRes = await json("/api/voice/indicators", "PUT", { id: "topbar", enabled: true });
    assert.equal(windowBIndicatorRes.status, 200);
    assert.deepEqual(storedVoiceUi().indicators, ["status-line", "edge", "topbar"]);
    for (const staleSameMapPayload of [
      {
        voice: {
          confirmation: "toast",
          indicators: ["status-line", "edge"],
          placements: windowBPlacements,
          expectedVersion: sameMapIndicatorBody.voiceIndicatorVersion,
        },
      },
      {
        voice: {
          confirmation: "toast",
          indicators: ["status-line", "edge"],
          placements: windowBPlacements,
        },
      },
    ]) {
      const staleVersionSameMapRes = await json("/api/ui/config", "PUT", staleSameMapPayload);
      assert.equal(
        staleVersionSameMapRes.status,
        409,
        "stale or unversioned explicit-map PUT /api/ui/config must be rejected even when placements match",
      );
      assert.deepEqual(
        storedVoiceUi().indicators,
        ["status-line", "edge", "topbar"],
        "rejected full-map write must not overwrite Window B's indicator edit",
      );
    }

    const putIncompleteUiRes = await json("/api/ui/config", "PUT", {
      voice: {
        confirmation: "pill",
        indicators: ["status-line"],
        placements: { countdown: "top-center", notices: "top-right" },
      },
    });
    assert.equal(putIncompleteUiRes.status, 400);
    const getAfterIncompleteRes = await json("/api/ui/config");
    assert.equal(getAfterIncompleteRes.status, 200);
    const getAfterIncompleteBody = await getAfterIncompleteRes.json() as {
      config: { voice?: { confirmation?: string; placements?: Record<string, string> } };
    };
    assert.equal(getAfterIncompleteBody.config.voice?.confirmation, "toast");
    assert.deepEqual(
      getAfterIncompleteBody.config.voice?.placements,
      windowBPlacements,
      "incomplete PUT /api/ui/config placements must return 400 and leave saved placements unchanged",
    );

    // Interleaved stale legacy PUT /api/ui/config vs split placement save:
    // 1. Legacy caller reads confirmation "pill" (uniform top-center).
    // 2. Window 2 saves a split map with countdown "top-left" (updating confirmation to "toast").
    // 3. Legacy caller sends its stale mapless PUT /api/ui/config carrying old confirmation "pill":
    //    must be refused with 409 so it cannot reset Window 2's independent placements.
    // 4. Non-stale indicator-only mapless PUT /api/ui/config (matching current confirmation "toast")
    //    succeeds and preserves the split map, while explicit legacy confirmation changes use
    //    revision-aware PUT /api/voice/confirmation.
    setVoicePlacements({ countdown: "top-center", notices: "top-center", picker: "top-center" });
    const legacyRead = await (await json("/api/ui/config")).json() as {
      config: { voice: { confirmation: string; indicators: string[] } };
    };
    assert.equal(legacyRead.config.voice.confirmation, "pill");

    const splitByWindow2 = {
      countdown: "top-left",
      notices: "bottom-left",
      picker: "top-right",
    } as const;
    const window2Res = await json("/api/voice/placements", "PUT", { placements: splitByWindow2 });
    assert.equal(window2Res.status, 200);
    const window2Body = await window2Res.json() as {
      confirmation: string;
      placements: Record<string, string>;
      voiceIndicatorVersion: { source: string; revision: number };
    };
    assert.equal(window2Body.confirmation, "toast");

    const staleLegacyUiRes = await json("/api/ui/config", "PUT", {
      voice: {
        confirmation: legacyRead.config.voice.confirmation,
        indicators: ["status-line", "edge"],
      },
    });
    assert.equal(staleLegacyUiRes.status, 409, "stale mapless PUT /api/ui/config must not reset independent placements");
    assert.equal(storedVoiceUi().confirmation, "toast");
    assert.deepEqual(storedVoiceUi().placements, splitByWindow2);

    const indicatorOnlyUiRes = await json("/api/ui/config", "PUT", {
      voice: {
        confirmation: "toast",
        indicators: ["status-line", "edge"],
      },
    });
    assert.equal(indicatorOnlyUiRes.status, 200);
    const indicatorOnlyUiBody = await indicatorOnlyUiRes.json() as {
      config: { voice?: { confirmation?: string; indicators?: string[]; placements?: Record<string, string> } };
      voiceIndicatorVersion: { source: string; revision: number };
    };
    assert.equal(indicatorOnlyUiBody.config.voice?.confirmation, "toast");
    assert.deepEqual(indicatorOnlyUiBody.config.voice?.indicators, ["status-line", "edge"]);
    assert.deepEqual(
      indicatorOnlyUiBody.config.voice?.placements,
      splitByWindow2,
      "indicator-only PUT /api/ui/config without placements must preserve split placements",
    );
    assert.deepEqual(storedVoiceUi().placements, splitByWindow2);

    const explicitLegacyConfirmRes = await json("/api/voice/confirmation", "PUT", {
      confirmation: "popover",
      expectedVersion: indicatorOnlyUiBody.voiceIndicatorVersion,
    });
    assert.equal(explicitLegacyConfirmRes.status, 200);
    assert.equal(storedVoiceUi().confirmation, "popover");
    assert.deepEqual(storedVoiceUi().placements, {
      countdown: "tray-popover",
      notices: "tray-popover",
      picker: "tray-popover",
    });

    // Settings backup & restore round-trip for ui.voice.placements
    setVoicePlacements({ countdown: "top-center", notices: "top-right", picker: "bottom-left" });
    const backupStore = new SettingsBackupStore(join(home, "snapshots"));
    const backupService = new SettingsBackupService(
      new WorkflowStore(openDb()),
      backupStore,
      () => new Date("2026-12-16T12:00:00Z"),
      "test",
      {
        preflightSkills: () => [],
        preflightCost: () => {},
        reconcileSkills: () => {},
        reconcileCost: () => {},
      },
    );
    const snapshot = await backupService.ensureDailySnapshot();
    assert.equal(snapshot.status, "ready");
    setVoiceConfirmation("popover");
    assert.deepEqual(storedVoiceUi().placements, {
      countdown: "tray-popover",
      notices: "tray-popover",
      picker: "tray-popover",
    });
    const restored = await backupService.restore(snapshot.snapshot.id, snapshot.snapshot.digest);
    assert.equal(restored.status, "restored");
    assert.deepEqual(storedVoiceUi().placements, {
      countdown: "top-center",
      notices: "top-right",
      picker: "bottom-left",
    });
  } finally {
    offEvents();
  }
});

test("turning off the placement preview hides placements on wire, live events, and conflicts while preserving saved independent placements", async () => {
  assert.equal((await json("/api/feature-flags", "PUT", { kind: "flag", id: VOICE_SURFACE_PLACEMENT_FLAG, enabled: true })).status, 200);
  const distinct = { countdown: "top-center", notices: "top-right", picker: "bottom-left" } as const;
  const savedRes = await json("/api/voice/placements", "PUT", { placements: distinct });
  assert.equal(savedRes.status, 200);
  assert.deepEqual(storedVoiceUi().placements, distinct);

  // Turn off ONLY the placement preview (keep Voice addressing enabled)
  assert.equal((await json("/api/feature-flags", "PUT", { kind: "flag", id: VOICE_SURFACE_PLACEMENT_FLAG, enabled: false })).status, 200);
  assert.equal(flags.featureEnabled(VOICE_FLAG), true);
  assert.equal(flags.featureEnabled(VOICE_SURFACE_PLACEMENT_FLAG), false);

  const indicatorEvents: Array<Extract<ServerEvent, { type: "voice_indicators" }>> = [];
  const offIndicatorEvents = registry.subscribe((event) => {
    if (event.type === "voice_indicators") indicatorEvents.push(event);
  });
  try {
    // GET /api/ui/config and Registry snapshot omit placements while preview is off
    const uiRes = await json("/api/ui/config");
    assert.equal(uiRes.status, 200);
    const uiBody = await uiRes.json() as { config: { voice: Record<string, unknown> } };
    assert.equal("placements" in uiBody.config.voice, false, "GET /api/ui/config must omit placements while preview is off");
    assert.equal("voicePlacements" in registry.snapshot(), false, "snapshot must omit voicePlacements while preview is off");

    // Legacy indicator edit succeeds, omits placements on wire, and keeps stored placements intact
    const indicatorRes = await json("/api/voice/indicators", "PUT", { id: "edge", enabled: true });
    assert.equal(indicatorRes.status, 200);
    const indicatorBody = await indicatorRes.json() as {
      confirmation: string;
      indicators: string[];
      voiceIndicatorVersion: { source: string; revision: number };
    };
    assert.equal("placements" in indicatorBody, false, "PUT /api/voice/indicators must omit placements while preview is off");
    assert.deepEqual(storedVoiceUi().placements, distinct);

    // Legacy confirmation edit with writeId takes effect, emits legacy voice_indicators without placements or writeId,
    // and preserves saved independent placements while keeping writeId on HTTP 409 conflict receipts.
    indicatorEvents.length = 0;
    const legacyWriteId = crypto.randomUUID();
    const confirmationRes = await json("/api/voice/confirmation", "PUT", {
      confirmation: "toast",
      expectedVersion: indicatorBody.voiceIndicatorVersion,
      writeId: legacyWriteId,
    });
    assert.equal(confirmationRes.status, 200);
    const confirmationBody = await confirmationRes.json() as {
      ok: boolean;
      confirmation: string;
      indicators: string[];
      voiceIndicatorVersion: { source: string; revision: number };
    };
    assert.equal(confirmationBody.confirmation, "toast");
    assert.equal("placements" in confirmationBody, false, "PUT /api/voice/confirmation must omit placements while preview is off");
    assert.equal(indicatorEvents.length, 1);
    assert.equal(indicatorEvents[0]!.confirmation, "toast");
    assert.deepEqual(indicatorEvents[0]!.indicators, confirmationBody.indicators);
    assert.deepEqual(indicatorEvents[0]!.voiceIndicatorVersion, confirmationBody.voiceIndicatorVersion);
    assert.equal("placements" in indicatorEvents[0]!, false, "live voice_indicators event must omit placements while preview is off");
    assert.equal("writeId" in indicatorEvents[0]!, false, "live voice_indicators event must omit writeId while preview is off");
    assert.equal(storedVoiceUi().confirmation, "toast");
    assert.deepEqual(storedVoiceUi().placements, distinct, "legacy confirmation edit while preview is off must preserve independent placements");

    // Stale legacy confirmation conflict returns 409 with current selection + revision + legacy writeId receipt, omits placements, and retains storage
    const conflictRes = await json("/api/voice/confirmation", "PUT", {
      confirmation: "popover",
      expectedVersion: indicatorBody.voiceIndicatorVersion,
    });
    assert.equal(conflictRes.status, 409);
    const conflictBody = await conflictRes.json() as {
      confirmation: string;
      indicators: string[];
      voiceIndicatorVersion: { source: string; revision: number };
      writeId?: string;
    };
    assert.equal(conflictBody.confirmation, "toast");
    assert.deepEqual(conflictBody.indicators, confirmationBody.indicators);
    assert.deepEqual(conflictBody.voiceIndicatorVersion, confirmationBody.voiceIndicatorVersion);
    assert.equal(conflictBody.writeId, legacyWriteId, "409 legacy confirmation conflict must retain writeId receipt while preview is off");
    assert.equal("placements" in conflictBody, false, "409 legacy confirmation response must omit placements while preview is off");
    assert.equal(storedVoiceUi().confirmation, "toast");
    assert.deepEqual(storedVoiceUi().placements, distinct);

    // Legacy PUT /api/ui/config omitting placements takes effect, omits placements in response, and preserves saved independent placements
    const legacyUiPutRes = await json("/api/ui/config", "PUT", {
      voice: {
        confirmation: "popover",
        indicators: ["status-line"],
      },
    });
    assert.equal(legacyUiPutRes.status, 200);
    const legacyUiPutBody = await legacyUiPutRes.json() as { config: { voice: Record<string, unknown> } };
    assert.equal(legacyUiPutBody.config.voice.confirmation, "popover");
    assert.equal("placements" in legacyUiPutBody.config.voice, false, "PUT /api/ui/config response must omit placements while preview is off");
    assert.equal(storedVoiceUi().confirmation, "popover");
    assert.deepEqual(storedVoiceUi().placements, distinct, "legacy PUT /api/ui/config omitting placements must preserve saved independent placements");

    // Full placement map via PUT /api/ui/config is refused with 404 while preview is off and cannot alter stored placements
    const gatedUiPutRes = await json("/api/ui/config", "PUT", {
      voice: {
        confirmation: "pill",
        indicators: ["status-line"],
        placements: {
          countdown: "top-left",
          notices: "bottom-right",
          picker: "top-left",
        },
      },
    });
    assert.equal(gatedUiPutRes.status, 404);
    assert.deepEqual(await gatedUiPutRes.json(), {
      error: "This feature is disabled.",
      feature: VOICE_SURFACE_PLACEMENT_FLAG,
    });
    assert.equal(storedVoiceUi().confirmation, "popover", "refused PUT /api/ui/config must not modify confirmation");
    assert.deepEqual(storedVoiceUi().placements, distinct, "refused PUT /api/ui/config must not modify stored placements");
    // Legacy edit remains honored across HTTP and SSE snapshot throughout the preview-off period
    assert.equal(registry.snapshot().voiceConfirmation, "popover");
    assert.equal("voicePlacements" in registry.snapshot(), false);

    // Re-enable the preview: the reconciliation MUST persist to SQLite BEFORE publishing preview-enabled
    // placements on the first snapshot, without waiting for any subsequent GET /api/ui/config or write.
    assert.equal((await json("/api/feature-flags", "PUT", { kind: "flag", id: VOICE_SURFACE_PLACEMENT_FLAG, enabled: true })).status, 200);
    const reactivatedSnapshot = registry.snapshot();
    assert.equal(reactivatedSnapshot.voiceConfirmation, "pill", "first preview-enabled snapshot must reconcile legacy confirmation to countdown placement");
    assert.deepEqual(reactivatedSnapshot.voicePlacements, distinct);
    const persistedAfterSnapshot = getAppConfig(APP_CONFIG_ENTRIES.ui) as { voice?: { confirmation?: string; placements?: unknown } };
    assert.equal(
      persistedAfterSnapshot.voice?.confirmation,
      "pill",
      "reconciled confirmation must already be persisted to SQLite immediately after the first snapshot (before any GET or write)",
    );
    assert.deepEqual(persistedAfterSnapshot.voice?.placements, distinct);

    const reactivatedUi = await (await json("/api/ui/config")).json() as { config: { voice: { confirmation: string; placements?: unknown } } };
    assert.equal(reactivatedUi.config.voice.confirmation, "pill", "first preview-enabled GET must reconcile legacy confirmation to countdown placement");
    assert.deepEqual(reactivatedUi.config.voice.placements, distinct);
    assert.equal(storedVoiceUi().confirmation, "pill");
    assert.deepEqual(storedVoiceUi().placements, distinct);

    // Keep placement migration and reconciliation completely dormant while base Voice is disabled,
    // even when the placement preview override is enabled.
    assert.equal((await json("/api/feature-flags", "PUT", { kind: "flag", id: VOICE_FLAG, enabled: false })).status, 200);
    assert.equal(flags.featureEnabled(VOICE_FLAG), false);
    assert.equal(flags.featureEnabled(VOICE_SURFACE_PLACEMENT_FLAG), true);

    // 1. Legacy record without placements must NOT be migrated by GET /api/ui/config or unrelated UI writes while Voice is off
    setAppConfig(APP_CONFIG_ENTRIES.ui, {
      layout: "board",
      voice: { confirmation: "toast", indicators: ["status-line"] },
    } as never);
    const voiceOffGet1 = await json("/api/ui/config");
    assert.equal(voiceOffGet1.status, 200);
    assert.equal("voice" in (await voiceOffGet1.json() as { config: Record<string, unknown> }).config, false);
    assert.equal((await json("/api/ui/config", "PUT", { skin: "daylight" })).status, 200);
    const rawVoiceOffLegacy = getAppConfig(APP_CONFIG_ENTRIES.ui) as { voice?: { confirmation?: string; placements?: unknown } };
    assert.equal(rawVoiceOffLegacy.voice?.confirmation, "toast");
    assert.equal(rawVoiceOffLegacy.voice?.placements, undefined, "base Voice off must keep placement migration dormant");

    // 2. Stored split record with a preview-off confirmation must NOT be reconciled while base Voice is off
    setAppConfig(APP_CONFIG_ENTRIES.ui, {
      layout: "board",
      voice: { confirmation: "popover", indicators: ["status-line"], placements: distinct },
    } as never);
    assert.equal((await json("/api/ui/config")).status, 200);
    assert.equal((await json("/api/ui/config", "PUT", { skin: "default" })).status, 200);
    const rawVoiceOffSplit = getAppConfig(APP_CONFIG_ENTRIES.ui) as { voice?: { confirmation?: string; placements?: unknown } };
    assert.equal(rawVoiceOffSplit.voice?.confirmation, "popover", "base Voice off must not overwrite stored confirmation");
    assert.deepEqual(rawVoiceOffSplit.voice?.placements, distinct);

    // Re-enabling base Voice with preview already enabled reconciles before publishing
    assert.equal((await json("/api/feature-flags", "PUT", { kind: "flag", id: VOICE_FLAG, enabled: true })).status, 200);
    const rawAfterVoiceReenabled = getAppConfig(APP_CONFIG_ENTRIES.ui) as { voice?: { confirmation?: string; placements?: unknown } };
    assert.equal(rawAfterVoiceReenabled.voice?.confirmation, "pill");
    assert.deepEqual(rawAfterVoiceReenabled.voice?.placements, distinct);
  } finally {
    offIndicatorEvents();
  }
});

test("in-flight PUT /api/voice/placements handles omitted-version conflicts and post-body flag disablement", async () => {
  assert.equal((await json("/api/feature-flags", "PUT", { kind: "flag", id: VOICE_SURFACE_PLACEMENT_FLAG, enabled: true })).status, 200);
  const initialRes = await json("/api/voice/placements", "PUT", {
    placements: { countdown: "top-center", notices: "top-right", picker: "bottom-left" },
  });
  assert.equal(initialRes.status, 200);
  const initial = await initialRes.json() as { voiceIndicatorVersion: { source: string; revision: number } };

  // Case 1: unversioned placement request becomes stale while its body is pending
  const staleStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const newer = await json("/api/voice/confirmation", "PUT", {
        confirmation: "popover",
        expectedVersion: initial.voiceIndicatorVersion,
      });
      assert.equal(newer.status, 200);
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ placements: { countdown: "top-left" } })));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const staleRes = await app.request("/api/voice/placements", {
    method: "PUT",
    headers,
    body: staleStream,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  assert.equal(staleRes.status, 409);
  const staleBody = await staleRes.json() as { confirmation: string; placements: Record<string, string> };
  assert.equal(staleBody.confirmation, "popover");
  assert.deepEqual(staleBody.placements, {
    countdown: "tray-popover",
    notices: "tray-popover",
    picker: "tray-popover",
  });
  assert.deepEqual(storedVoiceUi().placements, staleBody.placements);

  // Case 2: placement preview is turned off while a valid placement body is pending
  const disabledStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      assert.equal(
        flags.applyFeatureFlagIntent({ kind: "flag", id: VOICE_SURFACE_PLACEMENT_FLAG, enabled: false }).ok,
        true,
      );
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ placements: { notices: "bottom-left" } })));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const disabledRes = await app.request("/api/voice/placements", {
    method: "PUT",
    headers,
    body: disabledStream,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  assert.equal(disabledRes.status, 404);
  assert.deepEqual(await disabledRes.json(), {
    error: "This feature is disabled.",
    feature: VOICE_SURFACE_PLACEMENT_FLAG,
  });
  assert.deepEqual(storedVoiceUi().placements, staleBody.placements, "post-body 404 must leave stored placements unchanged");

  // Case 3: base Voice flag is turned off while placement preview remains enabled and a valid body is pending
  assert.equal(
    flags.applyFeatureFlagIntent({ kind: "flag", id: VOICE_SURFACE_PLACEMENT_FLAG, enabled: true }).ok,
    true,
  );
  const voiceDisabledStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      assert.equal(
        flags.applyFeatureFlagIntent({ kind: "flag", id: VOICE_FLAG, enabled: false }).ok,
        true,
      );
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ placements: { picker: "top-left" } })));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const voiceDisabledRes = await app.request("/api/voice/placements", {
    method: "PUT",
    headers,
    body: voiceDisabledStream,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  assert.equal(voiceDisabledRes.status, 404);
  assert.deepEqual(await voiceDisabledRes.json(), {
    error: "This feature is disabled.",
    feature: VOICE_FLAG,
  });
  assert.deepEqual(storedVoiceUi().placements, staleBody.placements, "post-body base Voice 404 must leave stored placements unchanged");

  // Case 4: legacy PUT /api/voice/confirmation started while preview is OFF (with confirmation already synced to countdown)
  // must NOT reset saved independent placements if preview turns ON before the request body commits.
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: VOICE_FLAG, enabled: true }).ok, true);
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: VOICE_SURFACE_PLACEMENT_FLAG, enabled: true }).ok, true);
  const splitBeforeToggle = { countdown: "top-center", notices: "top-right", picker: "bottom-left" } as const;
  assert.equal((await json("/api/voice/placements", "PUT", { placements: splitBeforeToggle })).status, 200);
  assert.equal(storedVoiceUi().confirmation, "pill");
  assert.deepEqual(storedVoiceUi().placements, splitBeforeToggle);

  // Turn preview OFF without changing confirmation ("pill" already matches countdown "top-center")
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: VOICE_SURFACE_PLACEMENT_FLAG, enabled: false }).ok, true);
  const previewOffVersion = (await (await json("/api/ui/config")).json() as {
    voiceIndicatorVersion: { source: string; revision: number };
  }).voiceIndicatorVersion;

  // Start an unversioned legacy confirmation PUT while preview is OFF and hold its body open;
  // re-enable preview before releasing the body. Revision must advance on preview activation and return 409.
  const crossedActivationStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      assert.equal(
        flags.applyFeatureFlagIntent({ kind: "flag", id: VOICE_SURFACE_PLACEMENT_FLAG, enabled: true }).ok,
        true,
      );
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ confirmation: "toast" })));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const crossedActivationRes = await app.request("/api/voice/confirmation", {
    method: "PUT",
    headers,
    body: crossedActivationStream,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  assert.equal(
    crossedActivationRes.status,
    409,
    "legacy confirmation PUT started before preview activation must conflict with 409 instead of resetting split placements",
  );
  const crossedActivationBody = await crossedActivationRes.json() as {
    confirmation: string;
    placements: Record<string, string>;
  };
  assert.equal(crossedActivationBody.confirmation, "pill");
  assert.deepEqual(crossedActivationBody.placements, splitBeforeToggle);
  assert.equal(storedVoiceUi().confirmation, "pill");
  assert.deepEqual(storedVoiceUi().placements, splitBeforeToggle);

  // Explicit preview-off expectedVersion must also return 409 after preview activation
  const explicitPreviewOffRes = await json("/api/voice/confirmation", "PUT", {
    confirmation: "toast",
    expectedVersion: previewOffVersion,
  });
  assert.equal(explicitPreviewOffRes.status, 409);
  assert.deepEqual(storedVoiceUi().placements, splitBeforeToggle);
});


test("isCompactTopCenterNotice separates short settled notices from preserved transcripts, Relaunch/follow-up offers, and split cards", () => {
  assert.equal(
    isCompactTopCenterNotice({
      state: "cancelled",
      reason: "not-sent",
      detail: "Not sent. No recipients are running.",
      parts: [],
      candidates: [],
    }),
    true,
    "short not-sent notice with no preserved words uses compact pill",
  );
  assert.equal(
    isCompactTopCenterNotice({
      state: "cancelled",
      reason: "not-sent",
      detail: "Not sent: voice capture changed.",
      parts: [{ target: null, text: "check the build" }],
      candidates: [],
    }),
    false,
    "not-sent with preserved transcript words expands to full card",
  );
  assert.equal(
    isCompactTopCenterNotice({
      state: "not-running",
      reason: "addressed",
      parts: [{
        target: {
          key: "resident:r1",
          kind: "resident",
          name: "Sidekick",
          state: "not-running",
          role: "Helper",
          taskId: null,
          sessionId: null,
          colorId: "cyan",
          agent: "claude",
        },
        text: "check the build",
      }],
      candidates: [],
    }),
    false,
    "stopped resident with Relaunch offer expands to full card",
  );
  assert.equal(
    isCompactTopCenterNotice({
      state: "not-running",
      reason: "addressed",
      parts: [{
        target: null,
        text: "check the build",
        detail: "The selected session is unavailable.",
      }],
      candidates: [],
    }),
    true,
    "unavailable recipient with no offer stays compact",
  );
  assert.equal(
    isCompactTopCenterNotice({
      state: "not-running",
      reason: "addressed",
      parts: [{
        target: {
          key: "resident:r1",
          kind: "resident",
          name: "Steve",
          state: "not-running",
          role: "Helper",
          taskId: null,
          sessionId: null,
          colorId: "cyan",
          agent: "claude",
        },
        text: "check the build",
        unavailable: true,
        detail: "Session removed.",
      }],
      candidates: [],
    }),
    true,
    "typed unavailable marker keeps not-running card compact even if detail text is reworded",
  );
  assert.equal(
    isCompactTopCenterNotice({
      state: "failed",
      reason: "addressed",
      detail: "Daemon busy",
      parts: [{ target: null, text: "check the build" }],
      candidates: [],
    }),
    true,
    "single-part failed notice uses compact pill",
  );
  assert.equal(
    isCompactTopCenterNotice({
      state: "failed",
      reason: "split",
      parts: [
        { target: null, text: "first", outcome: "failed" },
        { target: null, text: "second", outcome: "failed" },
      ],
      candidates: [],
    }),
    false,
    "split failed card expands to full card",
  );
  assert.equal(
    isCompactTopCenterNotice({
      state: "cancelled",
      reason: "capture-limit",
      detail: "Capture reached its limit.",
      parts: [],
      candidates: [],
    }),
    true,
  );
  assert.equal(
    isCompactTopCenterNotice({
      state: "cancelled",
      reason: "resend-expired",
      detail: "That message is too old to resend.",
      parts: [{ target: null, text: "preserved words" }],
      candidates: [],
    }),
    false,
  );
  assert.equal(
    isCompactTopCenterNotice({
      state: "pending",
      reason: "addressed",
      parts: [{ target: null, text: "hi" }],
      candidates: [],
    }),
    false,
  );
});

test("createVoiceCardOperationsStore preserves in-flight busy, feedback, and Relaunch launchIds across host moves until eviction", async () => {
  let changeCount = 0;
  let seq = 0;
  const store = createVoiceCardOperationsStore(() => { changeCount++; }, () => `req-${++seq}`);
  const cardA = { id: "card-relaunch", state: "not-running" as const };
  let resolveLaunch!: (result: { ok: boolean; error?: string }) => void;
  const opBeforeMove = store.getOperation(cardA);
  const opSameRender = store.getOperation(cardA);
  assert.equal(opSameRender.run, opBeforeMove.run, "run callback must remain referentially stable across renders for the same card and state");
  assert.equal(opSameRender.getLaunchId, opBeforeMove.getLaunchId, "getLaunchId callback must remain referentially stable across renders");
  const firstId = opBeforeMove.getLaunchId("resident:r1");
  assert.equal(firstId, "req-1");
  const inflight = opBeforeMove.run(() => new Promise((resolve) => { resolveLaunch = resolve; }), "Relaunch requested.");
  assert.equal(store.getOperation(cardA).busy, true);

  // Simulate moving card-relaunch to another host: card stays in active set, so busy and launchId survive
  store.evictMissing(new Set(["card-relaunch"]));
  const opAfterMove = store.getOperation(cardA);
  assert.equal(opAfterMove.busy, true);
  assert.equal(opAfterMove.getLaunchId("resident:r1"), firstId, "Relaunch requestId must be preserved across host move");

  // Simulate lost-reply failure, then retry on destination host
  resolveLaunch({ ok: false, error: "Network error" });
  await inflight;
  const opRetry = store.getOperation(cardA);
  assert.equal(opRetry.busy, false);
  assert.equal(opRetry.feedback, "Network error");
  assert.equal(opRetry.getLaunchId("resident:r1"), firstId, "retry after lost reply reuses exact same requestId");
  assert.ok(changeCount > 0);

  // Evicting card-relaunch releases its state and launchIds
  store.evictMissing(new Set());
  assert.equal(store.getOperation(cardA).feedback, "");
  assert.equal(store.getOperation(cardA).getLaunchId("resident:r1"), "req-2");
  // StrictMode effect cleanup + replay: dispose() followed by revive() re-enables actions
  store.dispose();
  store.revive();
  await store.getOperation(cardA).run(() => Promise.resolve({ ok: true }), "Revived ok.");
  assert.equal(store.getOperation(cardA).feedback, "Revived ok.", "revive() must re-enable card operations after StrictMode cleanup");

  // Countdown republished with same card ID and new deadline does not inherit picker's in-flight busy state
  let resolvePick!: (result: { ok: boolean }) => void;
  const pickCard = { id: "card-repub", state: "unsure" as const, deadline: null };
  const pickFlight = store.getOperation(pickCard).run(() => new Promise((resolve) => { resolvePick = resolve; }));
  assert.equal(store.getOperation(pickCard).busy, true);
  const republishedCountdown = { id: "card-repub", state: "pending" as const, deadline: 50_000 };
  assert.equal(store.getOperation(republishedCountdown).busy, false, "republished countdown must not inherit picker busy state");
  resolvePick({ ok: true });
  await pickFlight;
  store.dispose();
});

test("createVoiceCardOperationsStore handles perform rejections, retryAfterMs timeout feedback, and timer cleanup on eviction", async () => {
  let changes = 0;
  const store = createVoiceCardOperationsStore(() => { changes++; });
  const cardReject = { id: "card-reject", state: "not-running" as const };

  // 1. Rejected perform() promise produces generic failure message and clears busy
  await store.getOperation(cardReject).run(
    () => Promise.reject(new Error("socket hang up")),
    "Done.",
    "Relaunch failed. ",
  );
  assert.equal(store.getOperation(cardReject).busy, false);
  assert.equal(
    store.getOperation(cardReject).feedback,
    "Relaunch failed. Mission Control could not complete that action.",
  );

  // 2. retryAfterMs timer fires while perform() is still pending, surfacing timeout feedback and clearing busy
  const cardTimeout = { id: "card-timeout", state: "pending" as const };
  let resolveStale!: (result: { ok: boolean; error?: string }) => void;
  const pendingRun = store.getOperation(cardTimeout).run(
    () => new Promise((resolve) => { resolveStale = resolve; }),
    "Sent.",
    "Desktop Cancel was not confirmed. ",
    15,
  );
  assert.equal(store.getOperation(cardTimeout).busy, true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(store.getOperation(cardTimeout).busy, false);
  assert.equal(
    store.getOperation(cardTimeout).feedback,
    "Desktop Cancel was not confirmed. Still waiting for the daemon.",
  );

  // Starting a retry supersedes the stale first attempt so its late resolution cannot overwrite feedback
  await store.getOperation(cardTimeout).run(
    () => Promise.resolve({ ok: true }),
    "Retry succeeded.",
    "",
  );
  assert.equal(store.getOperation(cardTimeout).feedback, "Retry succeeded.");
  resolveStale({ ok: false, error: "Stale error" });
  await pendingRun;
  assert.equal(store.getOperation(cardTimeout).feedback, "Retry succeeded.");

  // 3. Evicting a card with an active retryAfterMs timer clears the timer so it never fires after eviction
  const cardEvict = { id: "card-evict", state: "pending" as const };
  let resolveEvicted!: (result: { ok: boolean }) => void;
  const evictedRun = store.getOperation(cardEvict).run(
    () => new Promise((resolve) => { resolveEvicted = resolve; }),
    "Done.",
    "Prefix ",
    25,
  );
  store.evictMissing(new Set([cardReject.id, cardTimeout.id]));
  const changesAfterEvict = changes;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(changes, changesAfterEvict, "evicted retry timer must not fire after eviction");
  assert.equal(store.getOperation(cardEvict).busy, false);
  assert.equal(store.getOperation(cardEvict).feedback, "");
  resolveEvicted({ ok: true });
  await evictedRun;
  assert.equal(changes, changesAfterEvict, "late settlement of evicted operation must not mutate store");

  store.dispose();
});

test("mute failure routing covers floating pill, floating popover, in-window zones, and mode-match retirement", () => {
  const baseProps = {
    cards: new Map(),
    fadingCards: new Set<string>(),
    actions: {
      sessions: [],
      roster: [],
      reviews: [],
      setVoiceCardRetention() {},
      dismiss() {},
      openRecentlyHeard() {},
      openQuestion() {},
      followUp: async () => ({ ok: true }),
      relaunch: async () => ({ ok: true }),
    },
    sound: false,
    notifications: false,
    suppressLiveRegion: true,
    disableHostNotifications: true,
  };
  const muteFailure = { message: "Could not mute voice.", onDismiss() {} };

  // Floating pill target renders compact pill alert with role="alert" and Dismiss button
  const pillHtml = renderToStaticMarkup(
    createElement(VoiceCardHost, { ...baseProps, surface: "pill", muteFailure }),
  );
  assert.match(pillHtml, /vc-mute-failure vc-notice-pill/);
  assert.match(pillHtml, /data-pill=""/);
  assert.match(pillHtml, /role="alert"[^>]*>Could not mute voice\.</);
  assert.match(pillHtml, /aria-label="Dismiss voice error"/);

  // Floating popover target renders expanded alert card (no data-pill) with role="alert" and Dismiss
  const popoverHtml = renderToStaticMarkup(
    createElement(VoiceCardHost, { ...baseProps, surface: "popover", muteFailure }),
  );
  assert.match(popoverHtml, /vc-mute-failure"/);
  assert.doesNotMatch(popoverHtml, /data-pill/);
  assert.match(popoverHtml, /role="alert"[^>]*>Could not mute voice\.</);
  assert.match(popoverHtml, /aria-label="Dismiss voice error"/);

  // In-window corner target tags data-origin-zone and renders expanded alert card
  const cornerHtml = renderToStaticMarkup(
    createElement(VoiceCardHost, {
      ...baseProps,
      zone: "top-left",
      muteFailure: { ...muteFailure, originZone: "top-left" },
    }),
  );
  assert.match(cornerHtml, /data-zone="top-left"/);
  assert.match(cornerHtml, /data-origin-zone="top-left"/);
  assert.match(cornerHtml, /role="alert"[^>]*>Could not mute voice\.</);

  // Mode-match retirement predicate: failure stays visible while mode disagrees or is unavailable,
  // and retires once mode matches the requested muted state, goes off, or voice is disabled.
  assert.equal(shouldShowVoiceMuteFailure({ muted: true }, true, "listening"), true);
  assert.equal(shouldShowVoiceMuteFailure({ muted: true }, true, "unavailable"), true);
  assert.equal(shouldShowVoiceMuteFailure({ muted: true }, true, "muted"), false, "mute failure retires when mode becomes muted");
  assert.equal(shouldShowVoiceMuteFailure({ muted: false }, true, "muted"), true);
  assert.equal(shouldShowVoiceMuteFailure({ muted: false }, true, "listening"), false, "unmute failure retires when mode becomes listening");
  assert.equal(shouldShowVoiceMuteFailure({ muted: true }, true, "off"), false);
  assert.equal(shouldShowVoiceMuteFailure({ muted: true }, false, "listening"), false);
  assert.equal(shouldShowVoiceMuteFailure(null, true, "listening"), false);
});

test("solveVoiceStackCollisions covers Branch 1 (top-only mic clearance + bottom-right 370x600 compact mic), Case 2a, Case 2b two-pass, Case 2c 130x104 two-pass, and fixed-point merge", () => {
  // (a1) Branch 1: top-only column (countdown = top-left, N_bottom = 0) with .vi-floating active clears undockedMicTop - 8
  const topOnly = solveVoiceStackCollisions({
    viewportWidth: 800,
    viewportHeight: 360,
    safeTop: 60,
    safeBottom: 320,
    hasFloatingMic: true,
    hasStatusLine: true,
    topOverlays: [],
    stacks: [{ zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 500 }],
  });
  assert.equal(topOnly.compactLanes.length, 0);
  const topLeftPlaced = topOnly.zones.get("top-left");
  assert.ok(topLeftPlaced);
  assert.ok(topLeftPlaced.maxHeight >= MIN_STACK_HEIGHT);
  assert.ok(topLeftPlaced.bottom <= topOnly.undockedMicTop - 8, "top-only column must stay above .vi-floating");
  assert.equal(topOnly.suppressMicExpand, false);

  // (a2) Branch 1: lone 300px bottom-right stack at 370x600 ([58, 358], status line off, .vi-floating active)
  // stays bottom-anchored (columnIntersectsFloatingMic = false) while unified post-solve guard sets suppressMicExpand = true
  const loneBottomRight = solveVoiceStackCollisions({
    viewportWidth: 370,
    viewportHeight: 600,
    safeTop: 60,
    safeBottom: 588,
    hasFloatingMic: true,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [{ zone: "bottom-right", wide: false, topCenterPill: false, priority: 1, naturalHeight: 100 }],
  });
  assert.equal(loneBottomRight.compactLanes.length, 0);
  const brPlaced = loneBottomRight.zones.get("bottom-right");
  assert.ok(brPlaced);
  assert.equal(brPlaced.left, 58);
  assert.equal(brPlaced.right, 358);
  assert.equal(brPlaced.bottom, 588, "lone bottom-right stack stays bottom-anchored");
  assert.ok(brPlaced.left - 48 >= 8, "10px clearance from resting .vi-floating [12, 48]");
  assert.equal(loneBottomRight.suppressMicExpand, true, "unified post-solve guard locks .vi-floating to compact circle");

  // (b1) Branch 2 Case 2a: single-column collapse at 480x280 (countdown = top-center, notices = top-right, picker = bottom-left)
  // Canonical column span [12, 468] sets intersectsFloatingMic = true even though centered laneLeft = 62
  const c6 = solveVoiceStackCollisions({
    viewportWidth: 480,
    viewportHeight: 280,
    safeTop: 60,
    safeBottom: 242,
    hasFloatingMic: true,
    hasStatusLine: true,
    topOverlays: [{ left: 200, right: 460, top: 60, bottom: 120 }],
    stacks: [
      { zone: "top-center", wide: false, topCenterPill: true, priority: 3, naturalHeight: 120 },
      { zone: "top-right", wide: false, topCenterPill: false, priority: 1, naturalHeight: 120 },
      { zone: "bottom-left", wide: true, topCenterPill: false, priority: 2, naturalHeight: 200 },
    ],
  });
  assert.equal(c6.compactLanes.length, 1);
  const c6Lane = c6.compactLanes[0]!;
  assert.equal(c6Lane.intersectsFloatingMic, true);
  assert.equal(c6Lane.left, 62);
  assert.ok(c6Lane.maxHeight >= MIN_STACK_HEIGHT);
  assert.ok(c6Lane.bottom <= c6.undockedMicTop - 8);
  assert.equal(c6.suppressMicExpand, false);

  // Hysteresis check: 16px above requiredForSeparate restores separate mode; <16px stays compact
  const requiredForTwo = 2 * MIN_STACK_HEIGHT + 8; // 152
  const hystStay = solveVoiceStackCollisions({
    viewportWidth: 480,
    viewportHeight: 300,
    safeTop: 60,
    safeBottom: 60 + requiredForTwo + 10, // 222 -> usable 162 < 168
    hasFloatingMic: false,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-center", wide: false, topCenterPill: true, priority: 3, naturalHeight: 90 },
      { zone: "bottom-right", wide: false, topCenterPill: false, priority: 2, naturalHeight: 90 },
    ],
    previouslyCompactZones: new Set(["top-center", "bottom-right"]),
  });
  assert.equal(hystStay.compactLanes.length, 1, "stays compact inside 16px hysteresis band");
  const hystRestore = solveVoiceStackCollisions({
    viewportWidth: 480,
    viewportHeight: 300,
    safeTop: 60,
    safeBottom: 60 + requiredForTwo + 16,
    hasFloatingMic: false,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-center", wide: false, topCenterPill: true, priority: 3, naturalHeight: 90 },
      { zone: "bottom-right", wide: false, topCenterPill: false, priority: 2, naturalHeight: 90 },
    ],
    previouslyCompactZones: new Set(["top-center", "bottom-right"]),
  });
  assert.equal(hystRestore.compactLanes.length, 0, "restores separate stacks once >= required + 16px");

  // (b2) Non-mic top-space reclamation at 720x100 where safeBottom - safeTop < 44px
  const nonMicShort = solveVoiceStackCollisions({
    viewportWidth: 720,
    viewportHeight: 100,
    safeTop: 64,
    safeBottom: 88,
    hasFloatingMic: false,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-right", wide: false, topCenterPill: false, priority: 1, naturalHeight: 90 },
      { zone: "bottom-right", wide: false, topCenterPill: false, priority: 2, naturalHeight: 90 },
    ],
  });
  assert.equal(nonMicShort.compactLanes.length, 1);
  assert.ok(nonMicShort.compactLanes[0]!.maxHeight >= MIN_OPERABLE_LANE_HEIGHT);
  assert.ok(nonMicShort.compactLanes[0]!.top + nonMicShort.compactLanes[0]!.maxHeight <= 100 - 8);

  // (c) Case 2a partial-column collapse beside an independent right stack & .vi-floating (720x250)
  const c7 = solveVoiceStackCollisions({
    viewportWidth: 720,
    viewportHeight: 250,
    safeTop: 60,
    safeBottom: 212,
    hasFloatingMic: true,
    hasStatusLine: true,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 160 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 1, naturalHeight: 160 },
      { zone: "bottom-right", wide: true, topCenterPill: false, priority: 2, naturalHeight: 140 },
    ],
  });
  assert.equal(c7.compactLanes.length, 1);
  assert.equal(c7.zones.size, 1);
  const c7Lane = c7.compactLanes[0]!;
  const c7Neighbor = c7.zones.get("bottom-right")!;
  assert.ok(c7Lane.right + 8 <= c7Neighbor.left, "left compact lane clears independent bottom-right neighbor by >= 8px");
  assert.ok(c7Lane.bottom <= c7.undockedMicTop - 8, "left compact lane clears .vi-floating by >= 8px");
  assert.ok(c7Lane.maxHeight >= MIN_STACK_HEIGHT);

  // (d1) Case 2b extreme-height side-shift clamping at 240x160
  const c8a = solveVoiceStackCollisions({
    viewportWidth: 240,
    viewportHeight: 160,
    safeTop: 60,
    safeBottom: 148,
    hasFloatingMic: true,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 90 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 1, naturalHeight: 90 },
    ],
  });
  assert.equal(c8a.compactLanes.length, 1);
  assert.equal(c8a.compactLanes[0]!.left, 56);
  assert.equal(c8a.compactLanes[0]!.right, 228);
  assert.ok(c8a.compactLanes[0]!.maxHeight >= MIN_OPERABLE_LANE_HEIGHT);
  assert.equal(c8a.suppressMicExpand, true);

  // (d2) Case 2b at 160x160 across two consecutive layout passes while consolidated, then restore at 1280x800
  const pass1_160 = solveVoiceStackCollisions({
    viewportWidth: 160,
    viewportHeight: 160,
    safeTop: 60,
    safeBottom: 148,
    hasFloatingMic: true,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 90 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 1, naturalHeight: 90 },
    ],
  });
  const pass2_160 = solveVoiceStackCollisions({
    viewportWidth: 160,
    viewportHeight: 160,
    safeTop: 60,
    safeBottom: 148,
    hasFloatingMic: true,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 95 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 1, naturalHeight: 95 },
    ],
    previouslyCompactZones: pass1_160.compactZones,
  });
  for (const res of [pass1_160, pass2_160]) {
    assert.equal(res.compactLanes.length, 1);
    const lane = res.compactLanes[0]!;
    assert.deepEqual([...lane.zones].sort(), ["bottom-left", "top-left"]);
    assert.equal(lane.intersectsFloatingMic, true);
    assert.equal(lane.left, 56);
    assert.equal(lane.width, 92);
    assert.equal(lane.right, 148);
    assert.ok(lane.maxHeight >= MIN_OPERABLE_LANE_HEIGHT);
    assert.equal(res.suppressMicExpand, true);
  }
  const restored160 = solveVoiceStackCollisions({
    viewportWidth: 1280,
    viewportHeight: 800,
    safeTop: 60,
    safeBottom: 788,
    hasFloatingMic: true,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 90 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 1, naturalHeight: 90 },
    ],
    previouslyCompactZones: pass2_160.compactZones,
  });
  assert.equal(restored160.compactLanes.length, 0);
  assert.equal(restored160.zones.size, 2);

  // (d3) Case 2b multi-column 720x160 trimming inside [56, 312] (>= 180px)
  const multiCol720 = solveVoiceStackCollisions({
    viewportWidth: 720,
    viewportHeight: 160,
    safeTop: 60,
    safeBottom: 148,
    hasFloatingMic: true,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 100 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 1, naturalHeight: 100 },
      { zone: "bottom-right", wide: true, topCenterPill: false, priority: 2, naturalHeight: 100 },
    ],
  });
  assert.equal(multiCol720.compactLanes.length, 1);
  assert.equal(multiCol720.zones.size, 1);
  assert.equal(multiCol720.compactLanes[0]!.left, 56);
  assert.equal(multiCol720.compactLanes[0]!.right, 312);
  assert.ok(multiCol720.compactLanes[0]!.right + 8 <= multiCol720.zones.get("bottom-right")!.left);

  // (e1) Case 2c ultra-narrow 130x160
  const c8c160 = solveVoiceStackCollisions({
    viewportWidth: 130,
    viewportHeight: 160,
    safeTop: 68,
    safeBottom: 122,
    hasFloatingMic: true,
    hasStatusLine: true,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 80 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 1, naturalHeight: 80 },
    ],
  });
  assert.equal(c8c160.compactLanes.length, 1);
  assert.equal(c8c160.compactLanes[0]!.top, 8);
  assert.ok(c8c160.compactLanes[0]!.maxHeight >= MIN_OPERABLE_LANE_HEIGHT);
  assert.equal(c8c160.dockMicBottom, false);

  // (e1b) Compact lanes clear horizontally overlapping top overlays when an operable lane fits below
  const compactWithTopOverlay = solveVoiceStackCollisions({
    viewportWidth: 380,
    viewportHeight: 300,
    safeTop: 56,
    safeBottom: 270,
    hasFloatingMic: false,
    hasStatusLine: false,
    topOverlays: [{ left: 100, right: 372, top: 48, bottom: 112 }],
    stacks: [
      { zone: "top-right", wide: false, topCenterPill: false, priority: 3, naturalHeight: 110 },
      { zone: "bottom-right", wide: false, topCenterPill: false, priority: 1, naturalHeight: 110 },
    ],
  });
  assert.equal(compactWithTopOverlay.compactLanes.length, 1);
  assert.ok(
    compactWithTopOverlay.compactLanes[0]!.top >= 120,
    "compact lane must start below horizontally conflicting top overlay when an operable lane fits",
  );
  assert.ok(compactWithTopOverlay.compactLanes[0]!.maxHeight >= MIN_OPERABLE_LANE_HEIGHT);

  // (e2) Case 2c ultra-narrow 130x104 with .vi-status-line OFF across two consecutive passes, then restore at 1280x800
  const pass1_104 = solveVoiceStackCollisions({
    viewportWidth: 130,
    viewportHeight: 104,
    safeTop: 56,
    safeBottom: 92,
    hasFloatingMic: true,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 80 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 1, naturalHeight: 80 },
    ],
  });
  const pass2_104 = solveVoiceStackCollisions({
    viewportWidth: 130,
    viewportHeight: 104,
    safeTop: 56,
    safeBottom: 92,
    hasFloatingMic: true,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 85 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 1, naturalHeight: 85 },
    ],
    previouslyCompactZones: pass1_104.compactZones,
  });
  for (const res of [pass1_104, pass2_104]) {
    assert.equal(res.compactLanes.length, 1);
    const lane = res.compactLanes[0]!;
    assert.deepEqual([...lane.zones].sort(), ["bottom-left", "top-left"]);
    assert.equal(res.undockedMicTop, 56);
    assert.equal(res.dockMicBottom, true);
    assert.equal(res.suppressMicExpand, false);
    assert.equal(res.effectiveMicTop, 60);
    assert.equal(lane.top, 8);
    assert.equal(lane.bottom, 52);
    assert.equal(lane.maxHeight, 44);
    assert.equal(res.effectiveMicTop - lane.bottom, 8);
    assert.equal(lane.right, 118);
  }
  const restored104 = solveVoiceStackCollisions({
    viewportWidth: 1280,
    viewportHeight: 800,
    safeTop: 56,
    safeBottom: 788,
    hasFloatingMic: true,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 80 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 1, naturalHeight: 80 },
    ],
    previouslyCompactZones: pass2_104.compactZones,
  });
  assert.equal(restored104.dockMicBottom, false);
  assert.equal(restored104.compactLanes.length, 0);
  assert.equal(restored104.zones.size, 2);

  // (f) Post-collapse fixed-point merge when a side-shifted left column runs within 8px of a right column
  const fixedPoint = solveVoiceStackCollisions({
    viewportWidth: 630,
    viewportHeight: 160,
    safeTop: 60,
    safeBottom: 148,
    hasFloatingMic: true,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 100 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 1, naturalHeight: 100 },
      { zone: "bottom-right", wide: false, topCenterPill: false, priority: 2, naturalHeight: 100 },
    ],
  });
  assert.equal(fixedPoint.zones.size, 0, "fixed-point merge must consolidate all colliding zones into compact lanes");
  assert.equal(fixedPoint.compactLanes.length, 1);
  assert.deepEqual(
    fixedPoint.compactLanes[0]!.zones.slice().sort(),
    ["bottom-left", "bottom-right", "top-left"],
    "fixed-point compact lane must include all three merged zones",
  );
  for (const lane of fixedPoint.compactLanes) {
    assert.ok(lane.right <= 630 - 12);
    assert.ok(lane.maxHeight >= MIN_OPERABLE_LANE_HEIGHT);
  }

  // (g) Fractional natural heights must not over-allocate separate budgets, and bottom-only stacks clear top overlays
  const fractionalSeparate = solveVoiceStackCollisions({
    viewportWidth: 1280,
    viewportHeight: 400,
    safeTop: 50,
    safeBottom: 399,
    hasFloatingMic: false,
    hasStatusLine: false,
    topOverlays: [],
    stacks: [
      { zone: "top-left", wide: false, topCenterPill: false, priority: 3, naturalHeight: 111.125 },
      { zone: "bottom-left", wide: false, topCenterPill: false, priority: 2, naturalHeight: 111.125 },
      { zone: "top-center", wide: false, topCenterPill: false, priority: 1, naturalHeight: 112.125 },
    ],
  });
  for (const placed of fractionalSeparate.zones.values()) {
    assert.ok(placed.top >= 50 && placed.bottom <= 399, "fractional stacks must stay inside safe band");
  }
  const bottomUnderOverlay = solveVoiceStackCollisions({
    viewportWidth: 1280,
    viewportHeight: 420,
    safeTop: 60,
    safeBottom: 400,
    hasFloatingMic: false,
    hasStatusLine: false,
    topOverlays: [{ left: 900, right: 1268, top: 60, bottom: 210 }],
    stacks: [
      { zone: "bottom-right", wide: false, topCenterPill: false, priority: 2, naturalHeight: 300 },
    ],
  });
  const brOverlayPlaced = bottomUnderOverlay.zones.get("bottom-right");
  assert.ok(brOverlayPlaced, "bottom-right stack stays separate under Speaker overlay");
  assert.ok(brOverlayPlaced.top >= 218, "separate bottom-right stack must not overlap horizontally conflicting top overlay");
});

test("VoiceAwayNotificationController preserves live corner picker notifications across consolidation/restoration and leaves Ask-aloud intact when notifications are off", async () => {
  let focused = false;
  let permission: NotificationPermission = "granted";
  const shown: Array<{ id: string; kind: string; title: string; body: string }> = [];
  const dismissed: string[] = [];
  const pendingResolvers = new Map<string, (choice: "cancel" | "send-now" | "window-focused" | null) => void>();
  let idSeq = 0;

  const controller = new VoiceAwayNotificationController({
    hasFocus: () => focused,
    notificationPermission: () => permission,
    showDesktopNotice: (input) => {
      shown.push({ id: input.id, kind: input.kind ?? "countdown", title: input.title, body: input.body });
      return new Promise((resolve) => { pendingResolvers.set(input.id, resolve); });
    },
    dismissDesktopNotice: (id) => {
      dismissed.push(id);
      pendingResolvers.get(id)?.(null);
      pendingResolvers.delete(id);
    },
    playInfoChime: () => {},
    now: () => 1000,
    newId: () => `notice-${++idSeq}`,
    runCardAction: () => {},
  });

  const makePickerCard = (id: string, text = "check the build"): VoiceCard => ({
    id,
    state: "unsure",
    parts: [{ target: null, text }],
    deadline: null,
    candidates: [
      { kind: "agent", id: "a1", title: "Steve", detail: "idle" },
      { kind: "agent", id: "a2", title: "Stevie", detail: "idle" },
    ],
    reason: "ambiguous-name",
    openQuestions: 0,
  });

  const placements = { countdown: "top-center" as const, notices: "top-center" as const, picker: "bottom-right" as const };
  const baseInput = {
    enabled: true,
    independentPlacement: true,
    desktopVoice: true,
    desktopFloating: true,
    legacyInWindow: false,
    placements,
    sound: false,
    notifications: true,
  };

  // (a) Unfocused eligible corner unsure card emits kind: "picker" once
  const card1 = makePickerCard("picker-1");
  controller.sync({ ...baseInput, cards: new Map([[card1.id, card1]]) });
  assert.equal(shown.length, 1);
  assert.equal(shown[0]!.kind, "picker");
  assert.equal(shown[0]!.title, "Who is this for?");
  assert.equal(dismissed.length, 0);

  // (b) Re-syncing across compact-lane consolidation and restoration neither dismisses nor duplicates
  controller.sync({ ...baseInput, cards: new Map([[card1.id, card1]]) });
  controller.sync({ ...baseInput, cards: new Map([[card1.id, card1]]) });
  assert.equal(shown.length, 1, "consolidation/restoration must not re-issue duplicate notification");
  assert.equal(dismissed.length, 0, "consolidation/restoration must not dismiss live notification");

  // (c) Second eligible corner picker opening while consolidated emits once
  const card2 = makePickerCard("picker-2", "run lint");
  controller.sync({ ...baseInput, cards: new Map([[card1.id, card1], [card2.id, card2]]) });
  assert.equal(shown.length, 2);
  assert.equal(dismissed.length, 0);

  // (d1) Moving picker placement off a corner to a floating surface dismisses both live picker notices
  controller.sync({
    ...baseInput,
    placements: { ...placements, picker: "top-center" },
    cards: new Map([[card1.id, card1], [card2.id, card2]]),
  });
  assert.equal(dismissed.length, 2);

  // Re-anchor at corner while blurred, then focus window -> dismisses cleanly
  controller.sync({ ...baseInput, cards: new Map([[card1.id, card1]]) });
  assert.equal(shown.length, 3);
  focused = true;
  controller.onFocus();
  assert.equal(dismissed.length, 3);

  // (d2) Disabling notifications suppresses native picker notices while actual Ask-aloud dispatch still emits one speech job
  focused = false;
  controller.sync({ ...baseInput, notifications: false, cards: new Map([[card1.id, card1]]) });
  assert.equal(shown.length, 3, "notifications=false suppresses native picker notice");
  const { Hono } = await import("hono");
  const { registerVoiceUtteranceRoutes } = await import("../src/server/voice/routes.ts");
  const { VoiceStateStore } = await import("../src/server/voice/state.ts");
  const { voiceAnswersUnsure } = await import("../src/shared/voice-decide.ts");
  const { VOICE_CONFIG_DEFAULTS } = await import("../src/shared/voice.ts");
  const { applyFeatureFlagIntent, featureEnabled } = await import("../src/server/feature-flags/index.ts");
  const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
  const prevVoiceEnabled = featureEnabled("voice");
  const prevVoice = getVoiceConfig();
  const openedSpeech: Array<{ purpose: string; text: string; cardId: string | null }> = [];
  const publishedUnsure: VoiceCard[] = [];
  try {
    if (!prevVoiceEnabled) applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
    setVoiceConfig({ ...VOICE_CONFIG_DEFAULTS, whenUnsure: "ask" });
    const fakeState = {
      mode: "listening" as const,
      capabilities: { "speech-output": { available: true, reason: null } },
      speech: { voice: { id: "v1", engine: "apple" } },
    };
    const roster = [
      { key: "task:t1", name: "Steve", kind: "session" as const, taskId: "t1", sessionId: "s1", role: "API work", colorId: null, agent: "claude" as const, state: "running" as const },
      { key: "task:t2", name: "Steve", kind: "session" as const, taskId: "t2", sessionId: "s2", role: "Web work", colorId: null, agent: "claude" as const, state: "running" as const },
    ];
    const fakeStore = {
      state: () => fakeState,
      routingState: () => ({ mode: "listening" as const, roster, backend: "fluidaudio" as const }),
      hostNowUs: () => Date.now() * 1000,
      warmForAsk: () => {},
      setCancelWindowOpen: () => {},
      setResolvingOpen: () => {},
      beginOnsetWindow: () => {},
      callDetected: () => false,
      onHoldNotSent: () => () => {},
      speech: {
        open(purpose: string, text: string, cardId: string | null) {
          openedSpeech.push({ purpose, text, cardId });
          return { id: "speech-1" };
        },
        stopCard: () => {},
      },
    } as unknown as InstanceType<typeof VoiceStateStore>;
    const voiceRouter = registerVoiceUtteranceRoutes(
      new Hono(),
      { deliver: async () => "sent" as const },
      (card) => { publishedUnsure.push(card); },
      { ask: async (questions) => ({ rung: "none" as const, answers: voiceAnswersUnsure(questions), detail: "ambiguous" }) },
      undefined,
      () => false,
      fakeStore,
    );
    await voiceRouter.accept({ id: "u-ask-1", text: "Steve, check tests", words: [], capturedAt: Date.now(), backend: "fluidaudio" });
    await voiceRouter.resolution("u-ask-1");
    assert.equal(openedSpeech.length, 1, "Ask-aloud must still dispatch one speech job when desktop notifications are disabled");
    assert.equal(openedSpeech[0]!.purpose, "ask");
    assert.ok(openedSpeech[0]!.text.includes(" or ") && openedSpeech[0]!.text.endsWith("?"));
    const dispatchedUnsure = publishedUnsure.find((c) => c.state === "unsure");
    assert.ok(dispatchedUnsure, "router published unsure card");
    const shownBefore = shown.length;
    controller.sync({ ...baseInput, notifications: false, cards: new Map([[dispatchedUnsure.id, dispatchedUnsure]]) });
    assert.equal(shown.length, shownBefore, "disabling desktop notifications suppresses native notice for dispatched unsure card");
  } finally {
    setVoiceConfig(prevVoice);
    if (!prevVoiceEnabled) applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false });
  }

  // (d3) Browser notice creation failure returns null and does not register a bogus notice
  let browserAttempts = 0;
  let browserFail = true;
  const browserController = new VoiceAwayNotificationController({
    hasFocus: () => false,
    notificationPermission: () => "granted",
    showBrowserNotice: () => {
      browserAttempts++;
      if (browserFail) return null;
      return () => {};
    },
    playInfoChime: () => {},
    now: () => 1_000,
    newId: () => "b-1",
    runCardAction: () => {},
  });
  const pendingCard: VoiceCard & { localDeadline: number } = {
    id: "card-browser-retry",
    state: "pending",
    reason: "addressed",
    deadline: 30_000,
    localDeadline: 30_000,
    parts: [{
      target: { key: "task:t1", name: "Steve", kind: "session", taskId: "t1", sessionId: "s1", role: "API work", colorId: null, agent: "claude", state: "running" },
      text: "run tests",
    }],
    candidates: [],
    openQuestions: 0,
  };
  browserController.sync({
    enabled: true,
    independentPlacement: true,
    legacyInWindow: false,
    desktopFloating: false,
    desktopVoice: false,
    placements: { countdown: "bottom-right", notices: "top-center", picker: "bottom-right" },
    cards: new Map([[pendingCard.id, pendingCard]]),
    notifications: true,
    sound: false,
  });
  assert.equal(browserAttempts, 1);
  browserFail = false;
  browserController.sync({
    enabled: true,
    independentPlacement: true,
    legacyInWindow: false,
    desktopFloating: false,
    desktopVoice: false,
    placements: { countdown: "bottom-right", notices: "top-center", picker: "bottom-right" },
    cards: new Map([[pendingCard.id, pendingCard]]),
    notifications: true,
    sound: false,
  });
  assert.equal(browserAttempts, 2, "failed browser notice creation must not block subsequent sync attempts");
  browserController.dispose();

  // (d4) Unavailable chime is retried on next sync, and user-dismissed countdown stays suppressed until focus resets
  let chimeCalls = 0;
  let chimeMode: "unavailable" | "played" = "unavailable";
  let countdownShown = 0;
  let resolveCountdown!: (choice: "cancel" | "send-now" | "window-focused" | null) => void;
  const countdownController = new VoiceAwayNotificationController({
    hasFocus: () => false,
    notificationPermission: () => "granted",
    showDesktopNotice: () => {
      countdownShown++;
      return new Promise((resolve) => { resolveCountdown = resolve; });
    },
    dismissDesktopNotice: () => {},
    playInfoChime: () => {
      chimeCalls++;
      return chimeMode;
    },
    now: () => 1_000,
    newId: () => `cd-${countdownShown}`,
    runCardAction: () => {},
  });
  const cdInput = {
    enabled: true,
    independentPlacement: true,
    legacyInWindow: false,
    desktopFloating: false,
    desktopVoice: true,
    placements: { countdown: "bottom-right" as const, notices: "top-center" as const, picker: "bottom-right" as const },
    cards: new Map([[pendingCard.id, pendingCard]]),
    notifications: true,
    sound: true,
  };
  countdownController.sync(cdInput);
  assert.equal(chimeCalls, 1);
  assert.equal(countdownShown, 1);
  // Unavailable chime was not recorded, so once audio becomes available it plays once then deduplicates
  chimeMode = "played";
  countdownController.sync(cdInput);
  assert.equal(chimeCalls, 2);
  countdownController.sync(cdInput);
  assert.equal(chimeCalls, 2, "played chime must deduplicate on subsequent syncs");
  // User closes the countdown notice while unfocused -> must not re-emit on sync until focus resets
  resolveCountdown(null);
  await Promise.resolve();
  countdownController.sync(cdInput);
  assert.equal(countdownShown, 1, "dismissed countdown notice must stay suppressed while still unfocused");
  countdownController.onFocus();
  countdownController.onBlur();
  assert.equal(countdownShown, 2, "regaining focus clears dismissed countdown suppression for a later blur");
  countdownController.dispose();

  // Permission denied also suppresses native picker notice
  permission = "denied";
  controller.sync({ ...baseInput, notifications: true, cards: new Map([[card1.id, card1]]) });
  assert.equal(shown.length, 3);
  controller.dispose();
});

test("cross-window Cmd+Opt+V priority selection and control targeting cover floating-pill, floating-popover, in-window:top-center, and settled offers", () => {
  // Priority order: pending (4) > unsure (3) > held (2) > settled (1)
  assert.equal(voiceCardFocusPriority({ state: "pending", parts: [] }), VOICE_FOCUS_PRIORITIES.pending);
  assert.equal(voiceCardFocusPriority({ state: "unsure", parts: [] }), VOICE_FOCUS_PRIORITIES.unsure);
  assert.equal(voiceCardFocusPriority({ state: "held", parts: [] }), VOICE_FOCUS_PRIORITIES.held);
  assert.equal(voiceCardFocusPriority({ state: "not-running", parts: [] }), VOICE_FOCUS_PRIORITIES.settled);
  assert.equal(voiceCardFocusPriority({ state: "sent", parts: [] }), VOICE_FOCUS_PRIORITIES.settled);

  // Target selection across all four competing priority tiers: pending > unsure > held > settled
  const allFour = [
    { host: "dashboard" as const, cardId: "settled-1", priority: VOICE_FOCUS_PRIORITIES.settled, zone: "top-center" as const },
    { host: "dashboard" as const, cardId: "held-1", priority: VOICE_FOCUS_PRIORITIES.held, zone: "bottom-left" as const },
    { host: "dashboard" as const, cardId: "picker-1", priority: VOICE_FOCUS_PRIORITIES.unsure, zone: "bottom-right" as const },
    { host: "floating-pill" as const, cardId: "pending-1", priority: VOICE_FOCUS_PRIORITIES.pending },
  ];
  assert.deepEqual(selectVoiceFocusTarget(allFour), { host: "floating-pill", cardId: "pending-1", priority: 4 });
  assert.deepEqual(
    selectVoiceFocusTarget(allFour.filter((c) => c.cardId !== "pending-1")),
    { host: "dashboard", cardId: "picker-1", priority: 3, zone: "bottom-right" },
  );
  assert.deepEqual(
    selectVoiceFocusTarget(allFour.filter((c) => c.cardId !== "pending-1" && c.cardId !== "picker-1")),
    { host: "dashboard", cardId: "held-1", priority: 2, zone: "bottom-left" },
  );
  assert.deepEqual(
    selectVoiceFocusTarget(allFour.filter((c) => c.cardId === "settled-1")),
    { host: "dashboard", cardId: "settled-1", priority: 1, zone: "top-center" },
  );

  const selectedInWindowTopCenter = selectVoiceFocusTarget([
    { host: "dashboard", cardId: "settled-br", priority: VOICE_FOCUS_PRIORITIES.settled, zone: "bottom-right" },
    { host: "dashboard", cardId: "pending-tc", priority: VOICE_FOCUS_PRIORITIES.pending, zone: "top-center" },
  ]);
  assert.deepEqual(selectedInWindowTopCenter, {
    host: "dashboard",
    cardId: "pending-tc",
    priority: 4,
    zone: "top-center",
  });

  // Coordinator dispatches to winning window with exact cardId across floating-pill, floating-popover, and dashboard
  const coordinator = new VoiceFocusCoordinator();
  const focusedCalls: Array<{ host: string; cardId?: string }> = [];
  coordinator.registerHost("floating-pill", (cardId) => focusedCalls.push({ host: "floating-pill", cardId }));
  coordinator.registerHost("floating-popover", (cardId) => focusedCalls.push({ host: "floating-popover", cardId }));
  coordinator.registerHost("dashboard", (cardId) => focusedCalls.push({ host: "dashboard", cardId }));

  // Non-floating Electron shell (desktopFloating === false): card in dashboard in-window:top-center
  coordinator.setReportedTarget({ host: "dashboard", cardId: "pending-tc", priority: 4, zone: "top-center" });
  assert.equal(coordinator.hasTarget(), true);
  assert.equal(coordinator.focusBest(), true);
  assert.deepEqual(focusedCalls.at(-1), { host: "dashboard", cardId: "pending-tc" });

  // Floating pill visible + higher priority wins over dashboard
  coordinator.setHostVisible("floating-pill", true);
  coordinator.setReportedTarget({ host: "floating-pill", cardId: "pending-pill", priority: 4 });
  assert.equal(coordinator.focusBest(), true);
  assert.deepEqual(focusedCalls.at(-1), { host: "floating-pill", cardId: "pending-pill" });

  // Stale reported target on hidden floating-pill falls through to visible floating-popover
  coordinator.setHostVisible("floating-pill", false);
  coordinator.setHostVisible("floating-popover", true);
  assert.equal(coordinator.hasTarget(), true);
  assert.equal(coordinator.focusBest(), true);
  assert.deepEqual(focusedCalls.at(-1), { host: "floating-popover", cardId: undefined });

  // Unregistered dashboard target falls through to visible floating-pill -> floating-popover -> legacy -> none
  const fallbackCoordinator = new VoiceFocusCoordinator();
  const fallbackCalls: Array<{ host: string; cardId?: string }> = [];
  const unregisterPill = fallbackCoordinator.registerHost("floating-pill", (cardId) => fallbackCalls.push({ host: "floating-pill", cardId }));
  const unregisterPopover = fallbackCoordinator.registerHost("floating-popover", (cardId) => fallbackCalls.push({ host: "floating-popover", cardId }));
  const legacyHandler = (cardId?: string) => fallbackCalls.push({ host: "legacy", cardId });
  fallbackCoordinator.setReportedTarget({ host: "dashboard", cardId: "unregistered-dash", priority: 4, zone: "bottom-right" });
  fallbackCoordinator.setHostVisible("floating-pill", true);
  fallbackCoordinator.setHostVisible("floating-popover", true);
  fallbackCoordinator.setLegacyFocus(legacyHandler, true);

  assert.equal(fallbackCoordinator.focusBest(), true);
  assert.deepEqual(fallbackCalls.at(-1), { host: "floating-pill", cardId: undefined });

  unregisterPill();
  assert.equal(fallbackCoordinator.focusBest(), true);
  assert.deepEqual(fallbackCalls.at(-1), { host: "floating-popover", cardId: undefined });

  unregisterPopover();
  assert.equal(fallbackCoordinator.focusBest(), true);
  assert.deepEqual(fallbackCalls.at(-1), { host: "legacy", cardId: undefined });

  fallbackCoordinator.setLegacyFocus(legacyHandler, false);
  assert.equal(fallbackCoordinator.hasTarget(), false, "no registered/visible host disables Cmd+Opt+V");
  assert.equal(fallbackCoordinator.focusBest(), false);

  // setReportedTarget(null) clears reported dashboard target when no floating host is visible
  const clearCoordinator = new VoiceFocusCoordinator();
  const clearCalls: Array<string | undefined> = [];
  clearCoordinator.registerHost("dashboard", (cardId) => clearCalls.push(cardId));
  clearCoordinator.setReportedTarget({ host: "dashboard", cardId: "card-1", priority: 3, zone: "bottom-left" });
  assert.equal(clearCoordinator.hasTarget(), true);
  clearCoordinator.setReportedTarget(null);
  assert.equal(clearCoordinator.hasTarget(), false);
  assert.equal(clearCoordinator.focusBest(), false);
  assert.equal(clearCalls.length, 0);

  // VoiceFocusTargetReportSchema validation: accepts valid targets and strictly rejects malformed payloads
  assert.equal(
    VoiceFocusTargetReportSchema.safeParse({ host: "dashboard", cardId: "c1", priority: 4, zone: "top-center" }).success,
    true,
  );
  assert.equal(
    VoiceFocusTargetReportSchema.safeParse({ host: "floating-pill", cardId: "c2", priority: 1 }).success,
    true,
  );
  for (const malformed of [
    { host: "sidebar", cardId: "c1", priority: 4 },
    { host: "dashboard", cardId: "", priority: 4 },
    { host: "dashboard", cardId: "c1", priority: 0 },
    { host: "dashboard", cardId: "c1", priority: 5 },
    { host: "dashboard", cardId: "c1", priority: 2.5 },
    { host: "dashboard", cardId: "c1", priority: "4" },
    { host: "dashboard", cardId: "c1", priority: 4, zone: "middle" },
    { host: "dashboard", cardId: "c1", priority: 4, extra: true },
  ]) {
    assert.equal(
      VoiceFocusTargetReportSchema.safeParse(malformed).success,
      false,
      `malformed focus target must be rejected: ${JSON.stringify(malformed)}`,
    );
  }

  // Control selector precedence per card kind
  const makeFakeCard = (state: string, selectors: Record<string, string>) => ({
    getAttribute: (name: string) => name === "data-card-state" ? state : null,
    querySelector: <T = HTMLElement>(selector: string): T | null => (selectors[selector] ? { id: selectors[selector] } : null) as T | null,
  });

  const pendingControl = resolveVoiceCardFocusControl(
    makeFakeCard("pending", { "button.vc-cancel:enabled": "cancel-btn", "button:enabled": "send-btn" }),
  );
  assert.deepEqual(pendingControl, { id: "cancel-btn" });

  const unsureControl = resolveVoiceCardFocusControl(
    makeFakeCard("unsure", { "button.vc-roster:enabled": "candidate-1", "button.vc-cancel:enabled": "cancel-btn" }),
  );
  assert.deepEqual(unsureControl, { id: "candidate-1" });

  const heldControl = resolveVoiceCardFocusControl(
    makeFakeCard("held", { "button:enabled": "open-question-btn" }),
  );
  assert.deepEqual(heldControl, { id: "open-question-btn" });

  // Settled stopped-agent notice with Relaunch offer: button.vc-dismiss selected FIRST, fallback button:enabled ?? card
  const settledOfferControl = resolveVoiceCardFocusControl(
    makeFakeCard("not-running", { "button.vc-dismiss": "dismiss-btn", "button:enabled": "relaunch-btn" }),
  );
  assert.deepEqual(settledOfferControl, { id: "dismiss-btn" });

  const settledFallbackButton = resolveVoiceCardFocusControl(
    makeFakeCard("failed", { "button:enabled": "mute-dismiss-btn" }),
  );
  assert.deepEqual(settledFallbackButton, { id: "mute-dismiss-btn" });

  const settledFallbackCard = makeFakeCard("sent", {});
  assert.equal(resolveVoiceCardFocusControl(settledFallbackCard), settledFallbackCard);
});
