import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

// What is at stake: this is the rescue path for settings the product's own renames
// stranded, and it only ever runs once per machine.
//
// The dashboard's preferences were per-setting localStorage keys under three product
// names in turn - `ai-harness.` (6862653), `fleet-control.` (52f220f), `mission-control.`
// - and each rename left the previous generation unreadable. The fallback that shipped
// knew about ONE generation, and named the wrong one, so it could never fire. Walking
// every generation newest-first is what makes adoption correct, and getting it wrong here
// is silent: the operator just sees defaults and assumes they chose them.

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
});

const { readCache, readLegacySettings, writeCache } = await import("../src/web/lib/uiCache.ts");
const { DISPLAY_ITEM_SEEDS, UI_CONFIG_DEFAULTS } = await import("../src/shared/protocol.ts");

beforeEach(() => store.clear());

test("startup preference defaults on for old caches and legacy imports, preserving explicit false", () => {
  store.set("mission-control.ui", JSON.stringify({ guidedTour: false }));
  store.set("ai-harness.guided-tour-consumption-pending", "true");
  assert.equal(readCache().showToursOnStartup, true);
  store.set("ai-harness.layout", "board");
  assert.equal(readLegacySettings()?.showToursOnStartup, true);
  store.set("mission-control.ui", JSON.stringify({ showToursOnStartup: false }));
  assert.equal(readCache().showToursOnStartup, false);
  store.set("mission-control.ui", JSON.stringify({ showToursOnStartup: "false" }));
  assert.equal(readCache().showToursOnStartup, true);
});

test("a cache without announced tours reads every one as seen, and keeps a stored list", () => {
  // Only the daemon's record can say a profile predates a tour, and the startup picker waits
  // for it, so a cold paint must never invent an announcement the daemon would not make.
  store.set("mission-control.ui", JSON.stringify({ showToursOnStartup: false }));
  assert.deepEqual(readCache().announcedTours, [...UI_CONFIG_DEFAULTS.announcedTours]);
  store.set("mission-control.ui", JSON.stringify({ announcedTours: [] }));
  assert.deepEqual(readCache().announcedTours, []);
  store.set("mission-control.ui", JSON.stringify({ announcedTours: ["residents", 7, "from-a-newer-build"] }));
  assert.deepEqual(readCache().announcedTours, ["residents", "from-a-newer-build"]);
});

test("nothing stored anywhere reads as the shipped defaults", () => {
  const config = readCache();
  // Board. Retiring Cards moved this to Console by accident; see `UI_CONFIG_DEFAULTS`.
  assert.equal(config.layout, "board");
  assert.equal(config.conversationView, "terminal");
  // The Line ships Disabled, with condensed as the default density if re-enabled.
  assert.equal(config.lineDensity, "condensed");
  assert.equal(config.lineHidden, true);
  assert.equal(config.lineHiddenDefaultApplied, true);
  // Today's look: a skin is opt-in.
  assert.equal(config.skin, "default");
  // A task's kind is marked on both surfaces out of the box, in the styles the operator
  // chose from the mockups: a badge before the console's title, a tab on the card's edge.
  assert.equal(config.taskKindHeader, "badge");
  assert.equal(config.taskKindCard, "tab");
  // Nested sub-cards, the recommended treatment, for an install that never chose.
  assert.equal(config.backgroundAgentsStyle, "nested");
  assert.deepEqual(config.residentCardNameStyles, []);
  assert.equal(config.richText, true);
  // Every "What notifies you" switch is on: what each kind of item did before they existed.
  assert.deepEqual(config.alerts, {
    notifications: false,
    sound: true,
    notify: { blockingQuestions: true, filedQuestions: true, reports: true, stuck: true, systemAlerts: false },
    reportsInInbox: true,
  });
  // Every Inbox category on, and the Reports seed not yet taken.
  assert.deepEqual(config.inbox.categories, {
    sessionControl: true, parkedMenus: true, ensembleGates: true, pipelines: true,
    stuck: true, waitingOnYou: true, worktreeCleanup: true, systemAlerts: true, replies: true, reports: true, workflowRuns: true,
  });
  assert.equal(config.inboxCategoriesSeeded, false);
  assert.equal(config.keybindingHints, true);
  assert.equal(config.guidedDispatch, true);
  assert.equal(config.guidedTour, true);
  assert.equal(config.boardSidebarAllSessions, false);
  assert.equal(config.conversationRailCollapsed, false);
  // The drawer, floating: residents leave the fleet for an install that never chose.
  assert.equal(config.residentPlacement, "drawer");
  assert.equal(config.residentDrawerPinned, false);
  // The rail every earlier build drew: open, at the layout's default width.
  assert.equal(config.sessionRailFolded, false);
  assert.equal(config.sessionRailWidth, null);
  // The Scouts reader every earlier build drew: header shown, prompt at its own cap.
  assert.equal(config.scoutHeaderCollapsed, false);
  assert.equal(config.scoutPromptHeight, null);
  assert.equal(config.blockedPlacement, "needs-you");
  assert.equal(config.blockedFrameCollapsed, false);
  // NOT empty. `worktree` is a card item no card drew before; `workflowDetails` and
  // `detailMode` previously showed unconditionally; and `mode` previously defaulted on
  // behind its card toggle. All four now ship hidden on fresh profiles, with one-time
  // `DISPLAY_ITEM_SEEDS` migrations hiding `workflowDetails`, `mode`, and `detailMode` on
  // upgraded profiles too. The two working marks ship on. See `UI_CONFIG_DEFAULTS` for the
  // whole reasoning.
  assert.deepEqual(config.hiddenDisplayItems, ["worktree", "workflowDetails", "mode", "detailMode"]);
  // The shipped topbar: every item drawn, every control expanded.
  assert.deepEqual(config.hiddenTopbarItems, []);
  assert.deepEqual(config.compactTopbarItems, []);
  // Voice's half: the corner toast, and the status line and edge light as the default indicators.
  assert.deepEqual(config.voice, { confirmation: "toast", indicators: ["status-line", "edge"] });
  // The Copilot console: closed, at half height, docked at the bottom, 380px when docked left.
  assert.deepEqual(config.copilot, { dock: "bottom", size: "half", open: false, leftWidth: 380, heightPercent: null });
});

test("the sign-in reminders read as none from a cache without them, and only finite times survive", () => {
  store.set("mission-control.ui", JSON.stringify({}));
  assert.deepEqual(readCache().shapingSignInReminders, {});
  store.set("mission-control.ui", JSON.stringify({ shapingSignInReminders: { a: 5, b: "soon", c: -1, d: null } }));
  assert.deepEqual(readCache().shapingSignInReminders, { a: 5 });
  store.set("mission-control.ui", JSON.stringify({ shapingSignInReminders: ["x"] }));
  assert.deepEqual(readCache().shapingSignInReminders, {});
});

test("a written cache round-trips", () => {
  writeCache({
    layout: "console",
    // Both off their defaults, so neither round-trips by falling back.
    residentPlacement: "fleet",
    residentDrawerPinned: true,
    // Both off their defaults, for the same reason.
    blockedPlacement: "column",
    blockedFrameCollapsed: true,
    conversationView: "chat",
    lineDensity: "expanded",
    // Off its default (Disabled), so it cannot round-trip by falling back.
    lineHidden: false,
    lineHiddenDefaultApplied: true,
    idleBandHidden: true,
    // Not Default, so it cannot round-trip by falling back to the default.
    skin: "daylight",
    // Off on both, so neither round-trips by falling back to its default.
    taskKindHeader: "off",
    taskKindCard: "off",
    // Off its default, so it cannot round-trip by falling back.
    backgroundAgentsStyle: "chip",
    // Off its default, so it cannot round-trip by falling back.
    callSignCardStyle: "tab",
    // Both on, off the default, so it cannot round-trip by falling back.
    residentCardNameStyles: ["subtitle", "chip"],
    keybindings: { select: "shift+Tab" },
    // Every switch off its default, so none round-trips by falling back.
    alerts: {
      notifications: true,
      sound: false,
      notify: { blockingQuestions: false, filedQuestions: false, reports: false, stuck: false, systemAlerts: true },
      reportsInInbox: false,
    },
    // Two categories off, writtenDetail off its default, and automaticSummaries off its default.
    inbox: {
      categories: {
        sessionControl: true, parkedMenus: true, ensembleGates: true, pipelines: false,
        stuck: true, waitingOnYou: true, worktreeCleanup: true, systemAlerts: true, replies: true, reports: false, workflowRuns: true,
      },
      workflowRuns: { stallMinutes: 42, alerts: "hard" },
      writtenDetail: "detailed",
      automaticSummaries: false,
    },
    // Seeded, off its default, so only a copied field round-trips it.
    inboxCategoriesSeeded: true,
    workflowStallDefaultApplied: true,
    richText: false,
    keybindingHints: false,
    guidedDispatch: false,
    guidedTour: false,
    showToursOnStartup: false,
    operatorName: "Zoë",
    namePromptSeen: false,
    // Empty, off the all-seen default, so only a copied field round-trips it.
    announcedTours: [],
    trustStaged: ["/work/staged"],
    shapingSignInReminders: { ["a".repeat(32)]: 1_800_000_000_000 },
    hiddenDisplayItems: ["cost"],
    // Head-seeded, which is what any record this build writes looks like. That is what makes
    // the list below round-trip VERBATIM rather than gaining the ships-hidden ids: a cache
    // already given its seeds is the operator's answer and is never added to again.
    hiddenDisplayItemsSeed: DISPLAY_ITEM_SEEDS.length,
    // FALSE, deliberately, because this field's default is true: a cache that read a stored
    // `false` with `||` would hand back the default and re-group the board on every cold paint
    // for the one operator who turned it off. Asserting the non-default value is the only way
    // round-tripping this field says anything.
    groupBoardByRepo: false,
    boardSidebarAllSessions: true,
    // Off its default, so it cannot round-trip by falling back.
    conversationRailCollapsed: true,
    // Non-empty for the same reason: an empty list is the default, so only a fold that
    // survives the cache proves the field is copied at all.
    collapsedBoardColumns: ["backlog", "attention"],
    // Folded, the non-default, so only a copied field round-trips it.
    sessionRailFolded: true,
    // Custom dragged width, off its null default.
    sessionRailWidth: 420,
    // Both off their defaults, so only copied fields round-trip them.
    scoutHeaderCollapsed: true,
    scoutPromptHeight: 320,
    // Non-empty, both: the shipped bar hides and minimizes nothing.
    hiddenTopbarItems: ["cost", "feedback"],
    compactTopbarItems: ["fleet", "foreman"],
    // Off their defaults: one is emptied, the other picks a set the build does not ship.
    pauseCardControls: [],
    pauseConsoleControls: ["composer", "badge"],
    // Off their defaults, so only a copied field round-trips them.
    achievementsEnabled: false,
    achievementsChime: false,
    // Off both defaults, so only a copied field round-trips it.
    voice: { confirmation: "toast", indicators: ["topbar", "edge"] },
    // Off every default, so only a copied field round-trips it.
    copilot: { dock: "left", size: "tall", open: true, leftWidth: 512, heightPercent: 70 },
  });
  const config = readCache();
  assert.deepEqual(config.copilot, { dock: "left", size: "tall", open: true, leftWidth: 512, heightPercent: 70 });
  assert.equal(config.layout, "console");
  assert.equal(config.residentPlacement, "fleet");
  assert.equal(config.residentDrawerPinned, true);
  assert.equal(config.blockedPlacement, "column");
  assert.equal(config.blockedFrameCollapsed, true);
  assert.equal(config.conversationView, "chat");
  assert.equal(config.lineDensity, "expanded");
  assert.equal(config.lineHidden, false);
  assert.equal(config.lineHiddenDefaultApplied, true);
  assert.equal(config.idleBandHidden, true);
  assert.equal(config.skin, "daylight");
  assert.equal(config.taskKindHeader, "off");
  assert.equal(config.taskKindCard, "off");
  assert.equal(config.backgroundAgentsStyle, "chip");
  assert.equal(config.callSignCardStyle, "tab");
  assert.deepEqual(config.residentCardNameStyles, ["subtitle", "chip"]);
  assert.deepEqual(config.keybindings, { select: "shift+Tab" });
  assert.deepEqual(config.alerts, {
    notifications: true,
    sound: false,
    notify: { blockingQuestions: false, filedQuestions: false, reports: false, stuck: false, systemAlerts: true },
    reportsInInbox: false,
  });
  assert.equal(config.inbox.categories.pipelines, false);
  assert.equal(config.inbox.categories.reports, false);
  assert.equal(config.inbox.categories.stuck, true);
  assert.equal(config.inbox.writtenDetail, "detailed");
  assert.equal(config.inbox.workflowRuns.stallMinutes, 42);
  assert.equal(config.inbox.workflowRuns.alerts, "hard");
  assert.equal(config.inboxCategoriesSeeded, true);
  assert.equal(config.richText, false);
  assert.equal(config.keybindingHints, false);
  assert.equal(config.guidedDispatch, false);
  assert.equal(config.guidedTour, false);
  assert.equal(config.showToursOnStartup, false);
  assert.equal(config.operatorName, "Zoë");
  assert.equal(config.namePromptSeen, false);
  assert.deepEqual(config.announcedTours, []);
  assert.deepEqual(config.trustStaged, ["/work/staged"]);
  assert.deepEqual(config.shapingSignInReminders, { ["a".repeat(32)]: 1_800_000_000_000 });
  assert.deepEqual(config.hiddenDisplayItems, ["cost"]);
  assert.equal(config.groupBoardByRepo, false);
  assert.equal(config.boardSidebarAllSessions, true);
  assert.equal(config.conversationRailCollapsed, true);
  assert.deepEqual(config.collapsedBoardColumns, ["backlog", "attention"]);
  assert.equal(config.sessionRailFolded, true);
  assert.equal(config.sessionRailWidth, 420);
  assert.equal(config.scoutHeaderCollapsed, true);
  assert.equal(config.scoutPromptHeight, 320);
  assert.deepEqual(config.voice, { confirmation: "toast", indicators: ["topbar", "edge"] });
  assert.deepEqual(config.hiddenTopbarItems, ["cost", "feedback"]);
  assert.deepEqual(config.compactTopbarItems, ["fleet", "foreman"]);
  // An emptied list is the operator's answer, never the default coming back.
  assert.deepEqual(config.pauseCardControls, []);
  assert.deepEqual(config.pauseConsoleControls, ["composer", "badge"]);
  assert.equal(config.achievementsEnabled, false);
  assert.equal(config.achievementsChime, false);
});

test("a preference this cache forgets to copy would reset on every cold paint", () => {
  // `coerce` picks field by field on purpose (see its comment), which makes an omitted
  // field the ONE failure mode this module has: it type-checks, it round-trips through the
  // daemon, and the setting silently snaps back to the default on every fresh load - only
  // on a cold cache, so never where you are looking. Named for `guidedDispatch` because it
  // is the newest field, and it is really a test of the copy.
  store.set("mission-control.ui", JSON.stringify({ guidedDispatch: false }));
  assert.equal(readCache().guidedDispatch, false, "the cached preference was dropped");

  // The same failure, for the newest field, in both directions - because this one has a
  // NON-empty default and so can be dropped two ways. A hidden item forgotten by `coerce`
  // comes back on the next cold paint, and an item the operator switched ON is hidden
  // again by a fallback that reaches for `[]` instead of the shipped default.
  // `hiddenDisplayItemsSeed` at the head in both, so this stays a test of the COPY. Without
  // it these records look like an upgrade from a build with no marker, and the seeding would
  // add the ships-hidden ids - a real behaviour, tested on its own below.
  store.set("mission-control.ui", JSON.stringify({
    hiddenDisplayItems: ["cost", "model"],
    hiddenDisplayItemsSeed: DISPLAY_ITEM_SEEDS.length,
  }));
  assert.deepEqual(readCache().hiddenDisplayItems, ["cost", "model"]);
  store.set("mission-control.ui", JSON.stringify({
    hiddenDisplayItems: [],
    hiddenDisplayItemsSeed: DISPLAY_ITEM_SEEDS.length,
  }));
  assert.deepEqual(
    readCache().hiddenDisplayItems,
    [],
    "a stored empty list is a real answer, not a miss",
  );

  // And the same failure for the density, where dropping the copy is VISIBLE rather than
  // merely wrong: the default is `condensed`, so an operator who chose `expanded` would
  // get a 38.5px strip on the first frame and an 86px one the moment the daemon answered,
  // stepping the whole conversation pane down a line on every cold load.
  store.set("mission-control.ui", JSON.stringify({ lineDensity: "expanded" }));
  assert.equal(readCache().lineDensity, "expanded", "the cached density was dropped");
});

test("the hidden list is handed back as a fresh array the panel can build a patch from", () => {
  // Same rule `trustStaged` follows: the default is a shared frozen literal, and the panel
  // computes its next patch from what it reads here. Mutating the constant would change
  // the default for every later cold paint in this process.
  store.set("mission-control.ui", JSON.stringify({
    hiddenDisplayItems: ["cost"],
    hiddenDisplayItemsSeed: DISPLAY_ITEM_SEEDS.length,
  }));
  readCache().hiddenDisplayItems.push("model");
  assert.deepEqual(readCache().hiddenDisplayItems, ["cost"]);
  store.clear();
  readCache().hiddenDisplayItems.push("goal");
  assert.deepEqual(readCache().hiddenDisplayItems, [...UI_CONFIG_DEFAULTS.hiddenDisplayItems]);
});

test("a rendering this build does not ship reads as the shipped one", () => {
  // Same rule the layout has, and for the same reason: a hand-edit or a mode from a future
  // build must not be adopted out of this cache and PUT to the daemon as if it were real.
  store.set("mission-control.ui", JSON.stringify({ conversationView: "hologram" }));
  assert.equal(readCache().conversationView, "terminal");
});

test("a density this build does not ship reads as the shipped one", () => {
  // A profile that used a build which shipped some other density must not paint a strip
  // this build cannot draw, and must not PUT the value back as if it were real. It falls
  // to the shipped default, which is a strip you can see. `hidden` included: switching the
  // Line off is `lineHidden`, never a density.
  for (const lineDensity of ["hairline", "hidden"]) {
    store.set("mission-control.ui", JSON.stringify({ lineDensity }));
    assert.equal(readCache().lineDensity, "condensed");
  }
});

test("the Line ships Disabled in a cold cache, migrates pre-upgrade caches once, and preserves re-enabling", () => {
  // Empty cache reads as the shipped default: Disabled.
  store.clear();
  assert.equal(readCache().lineHidden, true);
  assert.equal(readCache().lineHiddenDefaultApplied, true);

  // Pre-upgrade cache (no marker) with the Line enabled is migrated to Disabled for first paint,
  // while keeping its stored lineDensity.
  store.set("mission-control.ui", JSON.stringify({ lineHidden: false, lineDensity: "expanded" }));
  const migrated = readCache();
  assert.equal(migrated.lineHidden, true);
  assert.equal(migrated.lineDensity, "expanded", "switching off keeps the density to return to");
  assert.equal(migrated.lineHiddenDefaultApplied, true);

  // Post-upgrade cache (marker present) with the Line re-enabled survives a cold paint.
  store.set("mission-control.ui", JSON.stringify({
    lineHidden: false,
    lineDensity: "expanded",
    lineHiddenDefaultApplied: true,
  }));
  assert.equal(readCache().lineHidden, false);
  assert.equal(readCache().lineDensity, "expanded");

  // Post-upgrade cache with Disabled keeps the density to return to.
  store.set("mission-control.ui", JSON.stringify({
    lineHidden: true,
    lineDensity: "expanded",
    lineHiddenDefaultApplied: true,
  }));
  assert.equal(readCache().lineHidden, true);
  assert.equal(readCache().lineDensity, "expanded", "switching off keeps the density to return to");

  // A cache from the build that stored Disabled as a density still reads as switched off.
  store.set("mission-control.ui", JSON.stringify({ lineDensity: "hidden" }));
  assert.equal(readCache().lineHidden, true);
  assert.equal(readCache().lineDensity, "condensed");

  // Malformed values fall back to the shipped default (Disabled).
  store.set("mission-control.ui", JSON.stringify({ lineHidden: "yes", lineHiddenDefaultApplied: true }));
  assert.equal(readCache().lineHidden, true);
});

test("the workflow stall threshold ships at 30 in a cold cache, migrates saved 15 once, and preserves other values and explicit 15", () => {
  store.clear();
  assert.equal(readCache().inbox.workflowRuns.stallMinutes, 30);
  assert.equal(readCache().workflowStallDefaultApplied, true);

  // Pre-upgrade cache with saved 15 migrates to 30 once while keeping sibling fields.
  store.set("mission-control.ui", JSON.stringify({
    inbox: { workflowRuns: { stallMinutes: 15, alerts: "hard" } },
  }));
  const migrated = readCache();
  assert.equal(migrated.inbox.workflowRuns.stallMinutes, 30);
  assert.equal(migrated.inbox.workflowRuns.alerts, "hard");
  assert.equal(migrated.workflowStallDefaultApplied, true);

  // Pre-upgrade cache with another chosen value keeps it.
  store.set("mission-control.ui", JSON.stringify({
    inbox: { workflowRuns: { stallMinutes: 22, alerts: "all" } },
  }));
  const kept = readCache();
  assert.equal(kept.inbox.workflowRuns.stallMinutes, 22);
  assert.equal(kept.inbox.workflowRuns.alerts, "all");
  assert.equal(kept.workflowStallDefaultApplied, true);

  // Post-upgrade cache with explicit 15 survives cold paint.
  store.set("mission-control.ui", JSON.stringify({
    inbox: { workflowRuns: { stallMinutes: 15, alerts: "off" } },
    workflowStallDefaultApplied: true,
  }));
  assert.equal(readCache().inbox.workflowRuns.stallMinutes, 15);
});

test("a skin this build does not ship reads as Default, and a cached one paints first", () => {
  // The first frame is painted from this cache, so dropping a real skin here would flash
  // Default on every cold load; adopting an unknown one would PUT it to the daemon as real.
  store.set("mission-control.ui", JSON.stringify({ skin: "daylight" }));
  assert.equal(readCache().skin, "daylight", "the cached skin was dropped");
  for (const stray of ["neon-dusk-from-the-future", 7, null, ""]) {
    store.set("mission-control.ui", JSON.stringify({ skin: stray }));
    assert.equal(readCache().skin, "default", `${JSON.stringify(stray)} was adopted as a skin`);
  }
});

test("a task-kind style this build does not ship reads as the shipped one", () => {
  // A hand-edit, or a style from a later build, must not be painted or PUT back as real.
  store.set(
    "mission-control.ui",
    JSON.stringify({ taskKindHeader: "neon", taskKindCard: "ribbon" }),
  );
  assert.equal(readCache().taskKindHeader, "badge");
  assert.equal(readCache().taskKindCard, "tab");
});

test("a background sub-agents treatment this build does not ship reads as Nested sub-cards", () => {
  // An `off` was never offered, and a treatment from a later build is not this one's to draw.
  for (const stray of ["off", "lane", 3, null]) {
    store.set("mission-control.ui", JSON.stringify({ backgroundAgentsStyle: stray }));
    assert.equal(readCache().backgroundAgentsStyle, "nested", `${JSON.stringify(stray)} was adopted`);
  }
});

test("a cached resident name style this build does not ship is dropped, and the known ones kept in order", () => {
  // A style from a later build, or a hand-edit, must not be drawn or PUT back as real.
  for (const stray of ["chip", "tooltip", 2, null, { chip: true }]) {
    store.set("mission-control.ui", JSON.stringify({ residentCardNameStyles: stray }));
    assert.deepEqual(readCache().residentCardNameStyles, [], `${JSON.stringify(stray)} was adopted`);
  }
  store.set("mission-control.ui", JSON.stringify({ residentCardNameStyles: ["chip", "tooltip", "subtitle", "chip"] }));
  assert.deepEqual(readCache().residentCardNameStyles, ["subtitle", "chip"]);
});

test("a corrupt cache falls back to the defaults instead of throwing", () => {
  // A half-written value must cost a fetch, never a crash on the first paint.
  store.set("mission-control.ui", "{not json");
  assert.equal(readCache().layout, "board");
});

test("no legacy settings on this origin reports nothing, not empty defaults", () => {
  // The caller only PUTs a real find. "Found, and it says use the defaults" has to stay
  // distinguishable from "found nothing", or every cold origin would write to the daemon.
  assert.equal(readLegacySettings(), null);
});

test("settings from any generation of the product name are adopted", () => {
  store.set("ai-harness.layout", "board");
  const found = readLegacySettings();
  assert.ok(found, "a pre-rename setting was left behind");
  assert.equal(found.layout, "board");
});

test("the newest generation wins when several are present", () => {
  // A machine that lived through both renames has all three. The last one the operator
  // actually used is the newest, so it takes precedence rather than being overwritten.
  store.set("ai-harness.layout", "grid");
  store.set("fleet-control.layout", "console");
  store.set("mission-control.layout", "board");
  assert.equal(readLegacySettings()?.layout, "board");
});

test("a retired Cards preference is adopted as the shipped default", () => {
  store.set("mission-control.ui", JSON.stringify({ layout: "grid" }));
  assert.equal(readCache().layout, "board");
  store.clear();
  store.set("mission-control.layout", "grid");
  assert.equal(readLegacySettings()?.layout, "board");
});

test("the generations are read per setting, not as one block", () => {
  // The renames landed at different times, so a machine can hold keybindings from one
  // generation and alerts from another. Picking a single generation would drop half.
  store.set("fleet-control.keybindings", JSON.stringify({ select: "shift+Tab" }));
  store.set("ai-harness.rich-text", "0");
  const found = readLegacySettings();
  assert.deepEqual(found?.keybindings, { select: "shift+Tab" });
  assert.equal(found?.richText, false);
});

test("dead fields from before away mode moved server-side are dropped", () => {
  // The stored alerts blob still carries `afk` and `digestMinutes` on old installs.
  // Forwarding them would store them in the daemon forever; nothing reads them.
  store.set(
    "fleet-control.alerts",
    JSON.stringify({ notifications: false, sound: true, afk: false, digestMinutes: 15 }),
  );
  const found = readLegacySettings();
  assert.deepEqual(found?.alerts, { ...UI_CONFIG_DEFAULTS.alerts, notifications: false, sound: true });
});

test("an unrecognised layout is not adopted as if it were real", () => {
  // A mode from a future build (or a hand-edit) must not be PUT to the daemon looking
  // valid. Store the default the renderer will draw.
  store.set("mission-control.layout", "kanban");
  assert.equal(readLegacySettings()?.layout, "board");
});

test("a corrupt legacy value falls back rather than discarding the rest", () => {
  store.set("mission-control.keybindings", "{not json");
  store.set("mission-control.layout", "console");
  const found = readLegacySettings();
  assert.ok(found);
  assert.deepEqual(found.keybindings, {}, "a bad chord map should not survive");
  assert.equal(found.layout, "console", "one bad key discarded a good one");
});

test("rich text is only off when the old build explicitly wrote off", () => {
  // An unset key means "never chosen", which is the default (on) - not off.
  store.set("mission-control.rich-text", "1");
  assert.equal(readLegacySettings()?.richText, true);
  store.clear();
  store.set("mission-control.rich-text", "0");
  assert.equal(readLegacySettings()?.richText, false);
});

// ---- a ships-hidden item on an UPGRADE, which the default list alone cannot deliver ----
//
// `UI_CONFIG_DEFAULTS.hiddenDisplayItems` only reaches a record that stored NO list, because
// a stored list is the operator's own answer and is handed back verbatim - which is the whole
// point of the field. So an operator who has ever unchecked one card item carries a list that
// cannot mention an id invented later, and a "ships off" item would arrive switched ON for
// exactly the people most likely to notice. `DISPLAY_ITEM_SEEDS` plus the
// `hiddenDisplayItemsSeed` marker is what closes that, and these are its two directions.

test("an upgraded cache that stored its own list is given the ships-hidden ids once", () => {
  // The upgrade, exactly as an existing operator has it: a list they wrote, and no marker,
  // because no build that wrote it had one.
  store.set("mission-control.ui", JSON.stringify({ hiddenDisplayItems: ["cost"] }));
  const upgraded = readCache();
  assert.deepEqual(
    upgraded.hiddenDisplayItems,
    ["cost", "workflowDetails", "mode", "detailMode"],
    "an operator who had ever hidden another item would have got a ships-off item switched ON",
  );
  // Their own choice is preserved rather than replaced by the default list.
  assert.ok(upgraded.hiddenDisplayItems.includes("cost"));
  assert.ok(!upgraded.hiddenDisplayItems.includes("worktree"), "worktree is not re-hidden");
  assert.equal(upgraded.hiddenDisplayItemsSeed, DISPLAY_ITEM_SEEDS.length);
});

test("a record with no list of its own takes the marker without gaining ids twice", () => {
  // An operator who changed some OTHER preference and never touched this panel. The schema
  // default already carries every ships-hidden id, so seeding must not append them again.
  store.set("mission-control.ui", JSON.stringify({ layout: "board" }));
  const upgraded = readCache();
  assert.deepEqual(upgraded.hiddenDisplayItems, [...UI_CONFIG_DEFAULTS.hiddenDisplayItems]);
  assert.equal(upgraded.hiddenDisplayItemsSeed, DISPLAY_ITEM_SEEDS.length);
});

test("a cache the previous build seeded has the working marks switched back on, once", () => {
  // The `show` rung: the build before this one hid the working marks in every cached list.
  // This build owes that cache their return and nothing else - the operator's own `cost`
  // and the still-hidden `workflowDetails` stay exactly where they were.
  store.set("mission-control.ui", JSON.stringify({
    hiddenDisplayItems: ["cost", "workflowDetails", "workingPinned", "workingProgressBar"],
    hiddenDisplayItemsSeed: 2,
  }));
  const upgraded = readCache();
  assert.deepEqual(upgraded.hiddenDisplayItems, ["cost", "workflowDetails", "mode", "detailMode"]);
  assert.equal(upgraded.hiddenDisplayItemsSeed, DISPLAY_ITEM_SEEDS.length);
});

test("a seed-3 cache hides both mode indicators on first paint, and re-enabling sticks", () => {
  store.set("mission-control.ui", JSON.stringify({
    hiddenDisplayItems: ["worktree", "workflowDetails"],
    hiddenDisplayItemsSeed: 3,
  }));
  const upgraded = readCache();
  assert.deepEqual(upgraded.hiddenDisplayItems, ["worktree", "workflowDetails", "mode", "detailMode"]);
  assert.equal(upgraded.hiddenDisplayItemsSeed, DISPLAY_ITEM_SEEDS.length);

  store.set("mission-control.ui", JSON.stringify({
    hiddenDisplayItems: ["worktree", "workflowDetails"],
    hiddenDisplayItemsSeed: DISPLAY_ITEM_SEEDS.length,
  }));
  assert.deepEqual(readCache().hiddenDisplayItems, ["worktree", "workflowDetails"]);
});

test("switching a ships-hidden item on survives the next cold paint", () => {
  // The other direction, and the one a seeding migration gets wrong by being unconditional:
  // once the marker is at the head, an absent id means the operator turned it ON and it must
  // stay on. Without this the checkbox would appear to work and then undo itself on reload.
  store.set("mission-control.ui", JSON.stringify({
    hiddenDisplayItems: ["cost"],
    hiddenDisplayItemsSeed: DISPLAY_ITEM_SEEDS.length,
  }));
  assert.deepEqual(
    readCache().hiddenDisplayItems,
    ["cost"],
    "a seeded record was seeded again, re-hiding an item the operator switched on",
  );
});

test("a cached ui.voice this build cannot read falls back alone, keeping every other cached preference", () => {
  const unreadable = [
    // A newer build's longer list: over the VOICE_INDICATORS_MAX bound.
    { confirmation: "toast", indicators: Array.from({ length: 40 }, (_, i) => `indicator-${i}`) },
    // An id that is not a string, and one over 64 characters.
    { confirmation: "toast", indicators: ["status-line", 7] },
    { confirmation: "toast", indicators: ["x".repeat(65)] },
  ];
  for (const voice of unreadable) {
    store.set("mission-control.ui", JSON.stringify({ layout: "console", richText: false, keybindings: { select: "shift+Tab" }, voice }));
    const config = readCache();
    assert.deepEqual(config.voice, { confirmation: "toast", indicators: ["status-line", "edge"] }, "only the voice field falls back");
    assert.equal(config.layout, "console", "the rest of the cache is kept");
    assert.equal(config.richText, false);
    assert.deepEqual(config.keybindings, { select: "shift+Tab" });
  }
  // A readable value is kept, and an unknown placement alone reads as the default toast.
  store.set("mission-control.ui", JSON.stringify({ voice: { confirmation: "banner", indicators: ["edge"] } }));
  assert.deepEqual(readCache().voice, { confirmation: "toast", indicators: ["edge"] });
});
