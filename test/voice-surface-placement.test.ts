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
delete process.env.MISSION_VOICE_SURFACE_PLACEMENT_TEST;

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
  VOICE_SURFACE_PLACEMENT_RELEASED,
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

function withTestGate(enabled: boolean): void {
  if (enabled) process.env.MISSION_VOICE_SURFACE_PLACEMENT_TEST = "1";
  else delete process.env.MISSION_VOICE_SURFACE_PLACEMENT_TEST;
}

beforeEach(() => {
  withTestGate(false);
  deleteAppConfig(APP_CONFIG_ENTRIES.ui);
  setAppConfig(APP_CONFIG_ENTRIES.featureFlags, { enableAll: false, overrides: {} });
  flags.reloadFeatureFlags();
  localStorageMap.clear();
});

after(() => {
  withTestGate(false);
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

  // Direct handler compatibility test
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
  const owner = { webContents: Object.assign(new EventEmitter(), { mainFrame: {} }), isFocused: () => false, show() {} };
  registerVoiceCardNotifications({ on: register, handle: register }, () => owner, FakeNotification);
  const invoke = (payload: unknown) =>
    handlers.get("mission:voice-card-notice")!({ sender: owner.webContents, senderFrame: owner.webContents.mainFrame }, payload);

  // Picker payload (with or without optional remainingMs) is ignored cleanly without creating a notification or timer
  assert.equal(invoke({ kind: "picker", id: crypto.randomUUID(), title: "Who is this for?", body: "run tests" }), null);
  assert.equal(
    invoke({ kind: "picker", id: crypto.randomUUID(), title: "Who is this for?", body: "run tests", remainingMs: 1 }),
    null,
  );
  assert.equal(notices.length, 0);

  // Legacy countdown payload still creates the countdown notification with Cancel / Send now
  const countdownResult = invoke({
    id: crypto.randomUUID(),
    title: "To Steve · sending in 4s",
    body: "run tests",
    remainingMs: 4000,
  });
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.shown, true);
  assert.deepEqual(notices[0]!.options.actions, [
    { type: "button", text: "Cancel" },
    { type: "button", text: "Send now" },
  ]);
  notices[0]!.emit("action", {}, 0);
  assert.equal(await countdownResult, "cancel");
  assert.equal(notices[0]!.closed, true);
});

test("pre-release operator gate hides and refuses voice-surface-placement without MISSION_VOICE_SURFACE_PLACEMENT_TEST=1", async () => {
  assert.equal(VOICE_SURFACE_PLACEMENT_RELEASED, false);

  // Even with enableAll and a direct SQLite override, the gate keeps it disabled and strips it from broadcasts
  const closedGateFlagEvents: Array<Extract<ServerEvent, { type: "feature_flags" }>> = [];
  const offClosedGate = registry.subscribe((event) => {
    if (event.type === "feature_flags") closedGateFlagEvents.push(event);
  });
  try {
    setAppConfig(APP_CONFIG_ENTRIES.featureFlags, {
      enableAll: true,
      overrides: { [VOICE_FLAG]: true, [VOICE_SURFACE_PLACEMENT_FLAG]: true },
    });
    flags.reloadFeatureFlags();
    assert.equal(flags.featureEnabled(VOICE_SURFACE_PLACEMENT_FLAG), false);
    assert.equal(Object.hasOwn(flags.getFeatureFlagsConfig().overrides, VOICE_SURFACE_PLACEMENT_FLAG), false);
    assert.equal(Object.hasOwn(registry.snapshot().featureFlags.overrides, VOICE_SURFACE_PLACEMENT_FLAG), false);
    assert.equal(closedGateFlagEvents.length, 1, "reloading stale flags emits one feature_flags broadcast");
    assert.equal(
      Object.hasOwn(closedGateFlagEvents[0]!.config.overrides, VOICE_SURFACE_PLACEMENT_FLAG),
      false,
      "closed-gate feature_flags broadcast must strip stale placement override",
    );
    assert.equal(
      resolveFeatureFlags(closedGateFlagEvents[0]!.config)[VOICE_SURFACE_PLACEMENT_FLAG],
      false,
      "closed-gate feature_flags broadcast must resolve preview to false",
    );
  } finally {
    offClosedGate();
  }

  // Direct daemon intent and HTTP PUT reject enabling it
  assert.deepEqual(
    flags.applyFeatureFlagIntent({ kind: "flag", id: VOICE_SURFACE_PLACEMENT_FLAG, enabled: true }),
    { ok: false, error: "unknown_flag" },
  );
  const flagPut = await json("/api/feature-flags", "PUT", {
    kind: "flag",
    id: VOICE_SURFACE_PLACEMENT_FLAG,
    enabled: true,
  });
  assert.equal(flagPut.status, 400);

  // PUT /api/voice/placements returns 404
  const routePut = await json("/api/voice/placements", "PUT", { placements: { picker: "bottom-right" } });
  assert.equal(routePut.status, 404);
  assert.deepEqual(await routePut.json(), {
    error: "This feature is disabled.",
    feature: VOICE_SURFACE_PLACEMENT_FLAG,
  });

  // mission_settings hides ui.voice.placements.* and featureFlags.voice-surface-placement
  const catalog = [...flagSettings(), ...specializedSettings({ away: () => { throw new Error("unused"); } })];
  const findResult = dispatchSetting({ operation: "find", query: "placement" }, catalog, () => null);
  assert.equal(findResult.ok, true);
  if (findResult.ok && findResult.operation === "find") {
    for (const category of VOICE_SURFACE_CATEGORIES) {
      assert.equal(
        findResult.matches.some((entry) => entry.key === `ui.voice.placements.${category}`),
        false,
        `ui.voice.placements.${category} must stay hidden while gated`,
      );
    }
  }
  const getHidden = dispatchSetting({ operation: "get", key: "ui.voice.placements.countdown" }, catalog, () => null);
  assert.equal(getHidden.ok, false);
  const flagHidden = dispatchSetting({ operation: "get", key: `featureFlags.${VOICE_SURFACE_PLACEMENT_FLAG}` }, catalog, () => null);
  assert.equal(flagHidden.ok, false);

  // FeatureFlagsView and settingsControls hide the unreleased toggle from operators
  const html = renderToStaticMarkup(createElement(FeatureFlagsView, {
    definitions: FEATURE_FLAGS,
    config: { enableAll: true, overrides: {} },
    onSet() {},
  }));
  assert.doesNotMatch(html, /voice-surface-placement/);
  assert.doesNotMatch(html, /Independent voice surface placement/);
  assert.equal(
    settingsControls({ enableAll: true, overrides: { [VOICE_SURFACE_PLACEMENT_FLAG]: true } })
      .some((control) => control.id === `feature-flag-${VOICE_SURFACE_PLACEMENT_FLAG}`),
    false,
  );
  assert.equal(BINDABLE_CONTROL_IDS.includes(`feature-flag-${VOICE_SURFACE_PLACEMENT_FLAG}`), false);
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

test("test env gate enables PUT /api/feature-flags, migration, downgrade sync, PUT /api/voice/placements, PUT /api/ui/config, mission_settings, and backups", async () => {
  withTestGate(true);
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
  withTestGate(true);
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
  withTestGate(true);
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
