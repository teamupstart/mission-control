import { FEATURE_FLAGS } from "../src/shared/feature-flag-registry.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CostDashboardConfigSchema } from "../src/shared/cost-dashboard.ts";
import { SizeForm } from "../src/web/components/cost/CostSizeSettings.tsx";
import { SettingsPageFixture } from "./helpers/settings-page.ts";
import { SetupPanel } from "../src/web/components/SetupPanel.tsx";
import { SETUP_FAMILY_IDS } from "../src/shared/setup-catalog.ts";
import { StorageSettingsPanelView } from "../src/web/components/StorageSettingsPanel.tsx";
import { STORAGE_TABS } from "../src/web/lib/storage-view.ts";
import { VoiceSettingsPanel } from "../src/web/components/VoiceSettingsPanel.tsx";
import { DisplaySettingsPanel } from "../src/web/components/DisplaySettingsPanel.tsx";
import { InboxSettingsPanel } from "../src/web/components/InboxSettingsPanel.tsx";
import { INBOX_SETTINGS_SECTIONS } from "../src/web/lib/inbox-settings-sections.ts";
import { WorktreeSettingsPanel } from "../src/web/components/WorktreeSettingsPanel.tsx";
import { WorktreesSplitView } from "../src/web/components/worktrees/WorktreesSplitView.tsx";
import { inventoryFixture, worktreesStateFixture } from "./helpers/worktree-inventory.ts";
import { DISPLAY_SETTINGS_SECTIONS } from "../src/web/components/DisplaySettingsPanel.tsx";
import { NAMES_AND_ROUTING_SECTIONS, SPOKEN_REPLIES_SECTIONS, VOICE_SETTINGS_TABS } from "../src/web/lib/voice-settings-tabs.ts";
import type { VoiceConfigState } from "../src/web/useVoiceConfig.ts";
import {
  IDLE_ACTIONS,
  idleStateFixture,
  STORAGE_ACTIONS,
  storageStateFixture,
} from "./helpers/storage-fixtures.ts";
import {
  BINDABLE_CONTROL_IDS,
  buildSettingsBindings,
  settingsControls,
} from "../src/web/lib/settings-search.ts";
import {
  SETTINGS_CATEGORIES,
  visibleSettingsCategories,
  type SettingsCategoryId,
} from "../src/web/lib/settings-registry.ts";
import { ALL_SETTINGS_CONTROLS } from "../src/shared/settings-controls.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import { SHAPING_CONFIG_DEFAULTS } from "../src/shared/shaping.ts";
import { daemonShapingView } from "../src/server/shaping/revisions.ts";
import type { ShapingSettings } from "../src/web/useShapingSettings.ts";

/**
 * Every preview on, so a category behind a flag is swept like any other: this file asks whether
 * each control's panel renders its anchor, and a panel withheld by its flag would pass for the
 * wrong reason. Availability under each flag is pinned below and in the sidebar render test.
 */
// `enableAll` leaves opt-in previews off, so each is named here too: a category behind one is
// swept like any other.
const FLAGS_ON = {
  enableAll: true,
  overrides: Object.fromEntries(
    (FEATURE_FLAGS as readonly { id: string; optIn?: boolean }[]).filter((flag) => flag.optIn).map((flag) => [flag.id, true]),
  ),
};
const FLAGS_OFF = { enableAll: false, overrides: {} };
const SETTINGS_CONTROLS = settingsControls(FLAGS_ON);
const VISIBLE_SETTINGS_CATEGORIES = visibleSettingsCategories(FLAGS_ON);
const SHAPING: ShapingSettings = {
  config: daemonShapingView(SHAPING_CONFIG_DEFAULTS),
  confirmed: daemonShapingView(SHAPING_CONFIG_DEFAULTS),
  pending: null,
  pendingKey: null,
  errors: {}, earlier: {}, outcomeArrivals: {}, outcomeSubjects: {}, locked: new Set<string>(), awaitingRevision: new Set<string>(),
  ready: true,
  set: async () => "saved" as const,
  dismiss: () => {},
};
import { ACTIONS } from "../src/web/lib/keybindings.ts";
import type { ForemanState } from "../src/web/useForeman.ts";
import type { CostState } from "../src/web/useCost.ts";
import type { LlmState } from "../src/web/useLlm.ts";
import type { SetupChecksState } from "../src/web/useSetupChecks.ts";
import type { SettingsStatus } from "../src/shared/types.ts";

// What is at stake: the palette is the only way to reach a control by half-remembering it,
// and it reaches it by ANCHOR. An index entry whose anchor names a control the page does
// not render is a search hit that jumps to nothing - worse than no hit, because the
// operator believes the setting is gone. So the load-bearing test here is the same one
// Phase 1 pinned for the anchors themselves, run from the other side: every entry in the
// one control-level index points at an anchor the rendered page actually carries.
//
// This file is the INDEX. What the ⌘K palette draws over it - the provider registry, the
// grouped rows, the kind chips - is `palette-index.test.ts` and `palette-render.test.ts`.
//
// It is also where the risky-toggle exemption (D5) is held to account: the set of controls
// the page may flip from a result must never include one whose consent copy has to be on
// screen when it changes.

// Owned-by-App states passed to the page. Null is the pre-poll instant, which the panels
// render as disabled controls behind an "unknown" banner - the controls (and their
// anchors) are present, which is exactly what this test needs. Static render runs no
// effects, so nothing fetches.
const FOREMAN: ForemanState = {
  config: null,
  status: null,
  backlogPlan: null,
  episodes: [],
  update: async () => true,
  refresh: async () => {},
  error: null,
};
const COST: CostState = { status: null, update: async () => {}, error: null };
const LLM: LlmState = {
  config: null,
  status: null,
  personaDefaults: null,
  update: async () => {},
  error: null,
};
const SETUP: SetupChecksState = {
  view: null,
  loading: false,
  error: null,
  refresh: async () => {},
  dismissBanner: async () => null,
};

/**
 * A status with every conditional category AVAILABLE.
 *
 * This file asks whether the panel that owns an anchor renders it - a question about the
 * panels, not about which of them a particular operator has. Rendering with `null` here
 * would silently exclude every conditional category from the sweeps below, so a control
 * pointing at an anchor no panel renders would pass for the wrong reason.
 * `settings-sidebar-render.test.ts` is where availability itself is pinned.
 */
const EVERY_CATEGORY: SettingsStatus = {
  inspector: { enabled: false, mode: "dry-run" },
  shipping: { autoMerge: false },
  taskSources: { failing: 0 },
  pipelines: { present: true, observing: 0 },
};

/** Voice settings before the daemon has answered: enough to draw every tab's rows. */
const VOICE_STATE = {
  config: null,
  error: null,
  update: async () => true,
  confirmedDecisionProvider: undefined,
  pendingDecisionProvider: undefined,
  keyReportVersion: "",
  observeProvider: () => true,
  clock: { observe: () => {} },
} as unknown as VoiceConfigState;

function renderCategory(category: SettingsCategoryId, flags = FLAGS_ON): string {
  return renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flags }, createElement(SettingsPageFixture, {
      category,
      shapingSettings: SHAPING,
      onNavigate: () => {},
      onLeave: () => {},
      foreman: FOREMAN,
      cost: COST,
      llm: LLM,
      setup: SETUP,
      layout: "console",
      onLayoutChange: () => {},
      settingsStatus: EVERY_CATEGORY,
      onStartTour: () => {},
      onBrowseTours: () => {},
    })),
  );
}

/** Every anchor Settings > Worktrees draws once its inventory is read, in one of its two layouts. */
function worktreeAnchors(splitView: boolean): Set<string> {
  const state = worktreesStateFixture(inventoryFixture([]));
  const drawn = splitView
    ? WORKTREE_JUMPS.map((jumpAnchor) => createElement(WorktreesSplitView, { state, jumpAnchor, jumpRequestId: 1 }))
    : [createElement(WorktreeSettingsPanel, { state })];
  return new Set(drawn.flatMap((panel) => Array.from(
    renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: FLAGS_ON }, panel)).matchAll(/data-anchor="([^"]+)"/g),
    (m) => m[1]!,
  )));
}
const WORKTREE_JUMPS = ["worktrees/native-pools", "worktrees/cleanup", "worktrees/policy"];

/**
 * Every `data-anchor` the page renders, across all categories - the Phase 1 anchor
 * collection walked from the search side. Only the active category's panel renders, so the
 * whole set is the union over every category.
 */
function renderedAnchors(): Set<string> {
  const anchors = new Set<string>();
  for (const c of SETTINGS_CATEGORIES) {
    for (const m of renderCategory(c.id).matchAll(/data-anchor="([^"]+)"/g)) {
      anchors.add(m[1]!);
    }
  }
  // Setup shows one family at a time, so a control inside a family that is not the opening
  // one (the Repositories family's directory editor) is rendered only once that family is
  // selected. A deep link selects it during render, which is the path a palette jump takes.
  for (const family of SETUP_FAMILY_IDS) {
    // With previews on, so a row a preview draws (the Clone folder row) is among them.
    const html = renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: FLAGS_ON }, createElement(SetupPanel, {
      state: SETUP,
      jumpAnchor: `setup/family-${family}`,
      jumpRequestId: 1,
    })));
    for (const m of html.matchAll(/data-anchor="([^"]+)"/g)) anchors.add(m[1]!);
  }
  // Storage shows one tab at a time, and a deep link selects its tab during render the same way.
  for (const tab of STORAGE_TABS) {
    const html = renderToStaticMarkup(createElement(StorageSettingsPanelView, {
      state: storageStateFixture(),
      actions: STORAGE_ACTIONS,
      idle: idleStateFixture(),
      idleActions: IDLE_ACTIONS,
      onNavigate: () => {},
      jumpAnchor: tab.anchor,
      jumpRequestId: 1,
    }));
    for (const m of html.matchAll(/data-anchor="([^"]+)"/g)) anchors.add(m[1]!);
  }
  // Its settings need the inventory, and the split view draws one tab at a time.
  for (const anchor of worktreeAnchors(true)) anchors.add(anchor);
  // A jump to Names & routing or Spoken replies alone shows only its first section. Visit each
  // nested section too, with previews on so the panel renders its flag-gated controls.
  for (const destination of [...VOICE_SETTINGS_TABS, ...NAMES_AND_ROUTING_SECTIONS, ...SPOKEN_REPLIES_SECTIONS]) {
    const html = renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: FLAGS_ON }, createElement(VoiceSettingsPanel, {
      state: VOICE_STATE,
      voice: null,
      onNavigate: () => {},
      jumpAnchor: destination.anchors[0],
      jumpRequestId: 1,
    })));
    for (const m of html.matchAll(/data-anchor="([^"]+)"/g)) anchors.add(m[1]!);
  }
  // Display opens on its overview card hub and renders one sub-panel at a time. A deep link
  // opens the owning sub-panel during render, so visit every Display sub-panel here too.
  for (const section of DISPLAY_SETTINGS_SECTIONS) {
    const html = renderToStaticMarkup(
      createElement(
        FeatureFlagsContext.Provider,
        { value: FLAGS_ON },
        createElement(DisplaySettingsPanel, {
          layout: "console",
          onLayoutChange: () => {},
          jumpAnchor: section.anchors[0],
          jumpRequestId: 1,
        }),
      ),
    );
    for (const m of html.matchAll(/data-anchor="([^"]+)"/g)) anchors.add(m[1]!);
  }
  // Cost opens on its dashboard. Its other tab is the page as it is without the preview, and the
  // sizes need the stored settings.
  for (const m of renderCategory("cost", FLAGS_OFF).matchAll(/data-anchor="([^"]+)"/g)) anchors.add(m[1]!);
  const sizes = renderToStaticMarkup(createElement(SizeForm, { config: CostDashboardConfigSchema.parse({}), save: async () => null }));
  for (const m of sizes.matchAll(/data-anchor="([^"]+)"/g)) anchors.add(m[1]!);
  // Inbox opens on its overview the same way, and draws one page at a time.
  for (const anchor of inboxAnchors(true)) anchors.add(anchor);
  return anchors;
}

/** Every anchor Settings > Inbox draws, with every page of its hub visited while the hub is on. */
function inboxAnchors(hub: boolean): Set<string> {
  const flags = { ...FLAGS_ON, overrides: { ...FLAGS_ON.overrides, "inbox-settings-hub": hub } };
  const anchors = new Set<string>();
  for (const section of INBOX_SETTINGS_SECTIONS) {
    const html = renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: flags }, createElement(InboxSettingsPanel, {
      jumpAnchor: section.anchors[0],
      jumpRequestId: 1,
    })));
    for (const m of html.matchAll(/data-anchor="([^"]+)"/g)) anchors.add(m[1]!);
  }
  return anchors;
}

test("every control names a category that exists, with a matching anchor prefix", () => {
  const ids = new Set<string>(SETTINGS_CATEGORIES.map((c) => c.id));
  for (const c of SETTINGS_CONTROLS) {
    assert.ok(ids.has(c.category), `${c.id} names missing category "${c.category}"`);
    assert.equal(
      c.anchor.split("/")[0],
      c.category,
      `${c.id}'s anchor "${c.anchor}" is not under its own category`,
    );
  }
});

test("no two controls share an id", () => {
  const seen = new Set<string>();
  for (const c of SETTINGS_CONTROLS) {
    assert.ok(!seen.has(c.id), `duplicate control id "${c.id}"`);
    seen.add(c.id);
  }
});

test("the Clone folder control is searchable unless repository-clone is switched off, and Setup draws its row", () => {
  const anchor = "setup/repositories-clone-folder";
  const declared = ALL_SETTINGS_CONTROLS.find((control) => control.anchor === anchor);
  assert.equal(declared?.featureFlag, "repository-clone");
  // Setup > Repositories draws it now, so it is no longer withheld from search.
  assert.equal(declared?.withheld, undefined);
  assert.ok(SETTINGS_CONTROLS.some((control) => control.anchor === anchor), `${anchor} is offered with every preview on`);
  // Default-on: an untouched install is offered it, and only an explicit off withdraws it.
  assert.ok(settingsControls(FLAGS_OFF).some((control) => control.anchor === anchor), `${anchor} is offered with the flag untouched`);
  assert.ok(
    !settingsControls({ enableAll: false, overrides: { "repository-clone": false } }).some((control) => control.anchor === anchor),
    `${anchor} is not offered once repository-clone is switched off`,
  );
  assert.ok(renderedAnchors().has(anchor), `${anchor} is drawn by the Repositories family`);
});

test("every control's anchor is one the page actually renders", () => {
  const anchors = renderedAnchors();
  for (const c of SETTINGS_CONTROLS) {
    assert.ok(
      anchors.has(c.anchor),
      `control "${c.id}" points at "${c.anchor}", which no panel renders - a jump to nothing`,
    );
  }
});

test("every Display control anchor is rendered both with the Display hub flag off and on", () => {
  const stackedHtml = renderCategory("display", { enableAll: false, overrides: { "display-settings-hub": false } });
  const stackedAnchors = new Set(Array.from(stackedHtml.matchAll(/data-anchor="([^"]+)"/g), (m) => m[1]!));
  const hubAnchors = new Set<string>();
  for (const section of DISPLAY_SETTINGS_SECTIONS) {
    const html = renderToStaticMarkup(
      createElement(
        FeatureFlagsContext.Provider,
        { value: FLAGS_ON },
        createElement(DisplaySettingsPanel, {
          layout: "console",
          onLayoutChange: () => {},
          jumpAnchor: section.anchors[0],
          jumpRequestId: 1,
        }),
      ),
    );
    for (const m of html.matchAll(/data-anchor="([^"]+)"/g)) hubAnchors.add(m[1]!);
  }
  const displayControls = SETTINGS_CONTROLS.filter((c) => c.category === "display");
  assert.ok(displayControls.length > 0);
  for (const c of displayControls) {
    assert.ok(
      stackedAnchors.has(c.anchor),
      `control "${c.id}" anchor "${c.anchor}" missing when display-settings-hub is off`,
    );
    assert.ok(
      hubAnchors.has(c.anchor),
      `control "${c.id}" anchor "${c.anchor}" missing when display-settings-hub is on`,
    );
  }
});

test("every Worktrees control anchor is rendered both with the split view flag off and on", () => {
  const controls = SETTINGS_CONTROLS.filter((c) => c.category === "worktrees");
  assert.ok(controls.length > 0);
  for (const splitView of [false, true]) {
    const anchors = worktreeAnchors(splitView);
    for (const c of controls) {
      assert.ok(anchors.has(c.anchor), `control "${c.id}" anchor "${c.anchor}" missing when worktrees-split-view is ${splitView ? "on" : "off"}`);
    }
  }
});

test("every Inbox control anchor is rendered both with the Inbox hub flag off and on", () => {
  const controls = SETTINGS_CONTROLS.filter((c) => c.category === "inbox");
  assert.ok(controls.length > 0);
  for (const hub of [false, true]) {
    const anchors = inboxAnchors(hub);
    for (const c of controls) {
      assert.ok(anchors.has(c.anchor), `control "${c.id}" anchor "${c.anchor}" missing when inbox-settings-hub is ${hub ? "on" : "off"}`);
    }
  }
});

test("every category has at least one control indexed", () => {
  const covered = new Set(SETTINGS_CONTROLS.map((c) => c.category));
  // Every category this build draws; a withheld one (Conductor) indexes nothing on purpose.
  for (const c of VISIBLE_SETTINGS_CATEGORIES) {
    assert.ok(covered.has(c.id), `category "${c.id}" has no searchable control`);
  }
});

test("Task shaping's category and controls are offered exactly while its flag is on", () => {
  const shapingIds = ["task-shaping-verify", "task-shaping-shapers", "task-shaping-import", "task-shaping-identity", "task-shaping-limits"];
  const offered = (flags: typeof FLAGS_ON) => settingsControls(flags).filter((c) => c.category === "task-shaping").map((c) => c.id);
  assert.deepEqual(offered(FLAGS_OFF), []);
  assert.ok(!visibleSettingsCategories(FLAGS_OFF).some((c) => c.id === "task-shaping"));
  const on = { enableAll: false, overrides: { "task-shaping": true } };
  assert.deepEqual(offered(on), shapingIds);
  assert.ok(visibleSettingsCategories(on).some((c) => c.id === "task-shaping"));
  // A stored off wins over Enable all, as it does for the flag itself.
  assert.deepEqual(offered({ enableAll: true, overrides: { "task-shaping": false } }), []);
  for (const id of shapingIds) {
    const control = SETTINGS_CONTROLS.find((c) => c.id === id)!;
    assert.match(control.anchor, /^task-shaping\//);
    // The checklist is derived status; every other control writes the shaping domain.
    if (id === "task-shaping-verify") assert.equal(control.backup.kind, "not-applicable");
    else assert.deepEqual(control.backup, { kind: "domain", domains: ["shaping"] });
  }
});

// The Conversation rendering picker, named on its own rather than left to the sweeps above.
//
// The sweeps are the reason this index holds together, but each of them only asks its
// question of whatever happens to be in the array: a control that was never added passes
// every one of them by not existing. This is the other half - that this particular control
// IS in the index, points where it says it points, and behaves as the kind it declares -
// and it is the shape a new control should copy.
test("the Conversation rendering picker is indexed under Display, anchored at the panel that draws it", () => {
  const control = SETTINGS_CONTROLS.find((c) => c.id === "conversation-view");
  assert.ok(control, "the Conversation rendering picker is not in the search index at all");
  assert.equal(control.category, "display");
  assert.equal(control.anchor, "display/conversation-view");
  // Anchored at a control the DISPLAY panel renders, specifically. The sweep above proves
  // every anchor is rendered by some category; this proves the jump lands on the page the
  // row promises, which is the failure a union over all categories cannot see.
  const displayHtml = renderToStaticMarkup(
    createElement(DisplaySettingsPanel, {
      layout: "console",
      onLayoutChange: () => {},
      jumpAnchor: "display/conversation-view",
      jumpRequestId: 1,
    }),
  );
  assert.match(displayHtml, /data-anchor="display\/conversation-view"/);
});

test("the Conversation rendering picker jumps, because a picker has nothing to flip", () => {
  const control = SETTINGS_CONTROLS.find((c) => c.id === "conversation-view")!;
  // `toggle` is for a boolean the palette can flip in place. This is a choice between named
  // renderings, so there is no "on" to set from a search row - and declaring it a toggle
  // would draw a switch whose state means nothing.
  assert.equal(control.kind, "jump");
  assert.ok(!control.risky, "a display preference is not consent-gated");
  assert.ok(
    !BINDABLE_CONTROL_IDS.includes("conversation-view"),
    "a jump must never be handed a binding - that is what makes it a jump",
  );
});

test("the Conversation rendering is reachable by the words someone would half-remember", () => {
  const control = SETTINGS_CONTROLS.find((c) => c.id === "conversation-view")!;
  // The palette matches over the row's title, detail and keywords, so what this pins is
  // that the INDEX carries the vocabulary - that the operator who wants this setting can
  // arrive from either side of the choice, and from the words the feature is described
  // with rather than only its label. How the matcher walks that text is palette-index's
  // own test; what it has to walk is this.
  const searchable = [control.label, control.description, ...control.keywords]
    .join(" ")
    .toLowerCase();
  // Spelled out rather than looped from `control.keywords`, which would pass whatever that
  // array happened to hold - the keywords ARE most of the haystack, so reading them back
  // out of it asserts nothing.
  //
  // What this loop guards is that each word REACHES the control, by whichever field carries
  // it. That is the operator-facing property, and it is narrower than "the keywords contain
  // these": `pty`, `shell`, `stdout`, `prompt` and `transcript` live only in the keywords,
  // so dropping one of those fails here - but `terminal`, `chat` and `stream` also appear in
  // the description ("a chat log or as a terminal stream"), so removing those from the
  // keywords leaves the loop green. The check below is what catches that, and is NOT
  // redundant with this one.
  const TERMS = ["terminal", "pty", "shell", "stdout", "prompt", "transcript", "chat", "stream"];
  for (const term of TERMS) {
    assert.ok(searchable.includes(term), `"${term}" reaches nothing in the settings index`);
  }
  // The literal list held to the entry itself. Two failures live here and nowhere else: a
  // keyword leaving `control.keywords` while the description still happens to carry the
  // word, and a hand-written subset falling behind the entry - the first version of this
  // test pinned seven of the eight words declared, and nothing said so.
  assert.deepEqual(
    [...control.keywords].sort(),
    [...TERMS].sort(),
    "the entry's keywords and the vocabulary this test pins have drifted apart",
  );
  // And it is not findable only as a synonym of another control: the label is its own.
  const labels = SETTINGS_CONTROLS.filter((c) => c.id !== control.id).map((c) => c.label);
  assert.ok(!labels.includes(control.label), "two controls answer to the same name");
});

// The Skin picker, named on its own for the Conversation picker's reason: a control that
// was never indexed passes every sweep above by not existing.
test("the Skin picker is indexed under Display, jumps, and answers to theme, dark and light", () => {
  const control = SETTINGS_CONTROLS.find((c) => c.id === "skin");
  assert.ok(control, "the Skin picker is not in the search index at all");
  assert.equal(control.label, "Skin");
  assert.equal(control.category, "display");
  assert.equal(control.anchor, "display/skin");
  assert.equal(control.kind, "jump", "a picker has nothing to flip from a search row");
  const displayHtml = renderToStaticMarkup(
    createElement(DisplaySettingsPanel, {
      layout: "console",
      onLayoutChange: () => {},
      jumpAnchor: "display/skin",
      jumpRequestId: 1,
    }),
  );
  assert.match(displayHtml, /data-anchor="display\/skin"/);
  const searchable = [control.label, control.description, ...control.keywords].join(" ").toLowerCase();
  for (const term of ["skin", "theme", "dark", "light", "colour", "color", "appearance"]) {
    assert.ok(searchable.includes(term), `"${term}" does not reach the Skin picker`);
    assert.ok(control.keywords.includes(term), `"${term}" left the Skin picker's keywords`);
  }
});

// Guided dispatch, named on its own for the reason above the Conversation picker: the
// sweeps only ask their questions of whatever the array happens to hold, so a control that
// was never added passes every one of them by not existing. This one has a second thing to
// pin that the picker does not - it is the whole point of the Settings home. The preference
// was reachable ONLY from the dispatch modal's header, which is to say only to someone
// already dispatching. If it stops being indexed, it goes back to being undiscoverable and
// nothing else in the suite notices.
test("guided dispatch is indexed under Dispatch, anchored at the panel that draws it", () => {
  const control = SETTINGS_CONTROLS.find((c) => c.id === "guided-dispatch");
  assert.ok(control, "the guided-dispatch preference is not in the search index at all");
  assert.equal(control.category, "dispatch");
  assert.equal(control.anchor, "dispatch/guided");
  // Rendered by the DISPATCH panel specifically. The sweep above proves every anchor is
  // rendered by some category; this proves the jump lands on the page the row promises.
  assert.match(renderCategory("dispatch"), /data-anchor="dispatch\/guided"/);
  // And the panel draws the control itself, not merely an anchored container: the row is a
  // checkbox, which is what makes the palette's in-place flip and the panel agree.
  assert.match(renderCategory("dispatch"), /data-anchor="dispatch\/guided"[^>]*>.*?type="checkbox"/s);
});

test("guided dispatch flips from a search row rather than jumping", () => {
  const control = SETTINGS_CONTROLS.find((c) => c.id === "guided-dispatch")!;
  // A boolean with shipped defaults and no consent copy to read first, so the palette can
  // set it in place. Declaring it a `jump` would still work and be worse: ⌘K would open the
  // panel and leave the operator to find the switch they already named.
  assert.equal(control.kind, "toggle");
  assert.ok(!control.risky, "a preference about how a form asks questions is not consent-gated");
  assert.ok(
    BINDABLE_CONTROL_IDS.includes("guided-dispatch"),
    "a non-risky toggle must be bindable, or the palette row degrades to a jump",
  );
});

test("guided dispatch is reachable by the words someone would half-remember", () => {
  const control = SETTINGS_CONTROLS.find((c) => c.id === "guided-dispatch")!;
  const searchable = [control.label, control.description, ...control.keywords]
    .join(" ")
    .toLowerCase();
  // Spelled out rather than looped from `control.keywords`, which would pass whatever that
  // array happened to hold. "wizard" and "walkthrough" are the words for this feature that
  // are nowhere in its own label or description - someone who never read either will type
  // one of them - and "kind", "harness" and "after work" are the questions themselves, which
  // is what an operator who met the pass and wants it gone actually remembers about it.
  const TERMS = [
    "guided",
    "wizard",
    "walkthrough",
    "steps",
    "questions",
    "kind",
    "harness",
    "after work",
  ];
  for (const term of TERMS) {
    assert.ok(searchable.includes(term), `"${term}" reaches nothing in the settings index`);
  }
  assert.deepEqual(
    [...control.keywords].sort(),
    [...TERMS].sort(),
    "the entry's keywords and the vocabulary this test pins have drifted apart",
  );
  // "dispatch" alone must NOT be what this row rests on: the Dispatch shortcut, both harness
  // cards and the Harnesses category already answer to that word, so a preference findable
  // only as "dispatch" is a preference buried under four better-matching rows.
  assert.ok(
    !control.keywords.includes("dispatch"),
    "leaning on the word four other controls already carry is not being findable",
  );
  const labels = SETTINGS_CONTROLS.filter((c) => c.id !== control.id).map((c) => c.label);
  assert.ok(!labels.includes(control.label), "two controls answer to the same name");
});

// The D5 exemption set: booleans whose consent copy has to be on screen when they change,
// so they always jump to their panel rather than flipping from a search row. YOLO merges
// code and the Inspector's two publish under the operator's GitHub account; Live workflow
// delivery is the local member of the same class - it is what lets Mission Control type a
// repair packet into somebody's running agent session, and the sentence saying so lives in
// the panel it jumps to.
//
// Workflow check commands are the newest member, and the clearest case for the rule: the
// switch authorizes running a command that loads scripts and source from the branch under
// review, with the daemon's own filesystem authority. Flipping that from a one-line search
// row would grant it without the paragraph that explains what was granted ever being read.
//
// The two telemetry switches join them because they are CONSENT, which is the same rule read
// from the other end: the copy that says local-only means local-only, that a destination is a
// separate decision, and that a withdrawal drops the backlog is the whole substance of the
// choice. A consent flipped anonymously from a search row is consent nobody gave.
test("controls that need operator context stay on their settings panels", () => {
  const risky = SETTINGS_CONTROLS.filter((c) => c.risky).map((c) => c.id).sort();
  assert.deepEqual(risky, [
    "inspector-enabled",
    "inspector-mode",
    "session-settings-access",
    "skills-global-install",
    "telemetry-collect",
    "telemetry-product",
    "workflow-checks",
    "workflow-live-delivery",
    "yolo",
  ]);
});

test("risky controls never appear in the bindable set - they can only jump", () => {
  for (const c of SETTINGS_CONTROLS) {
    if (c.risky) {
      assert.ok(!BINDABLE_CONTROL_IDS.includes(c.id), `risky "${c.id}" must never be bindable`);
    }
  }
  // And the bindable set is exactly the non-risky toggles: nothing else, so the page can
  // never wire a switch onto a jump or a risky control.
  const expected = SETTINGS_CONTROLS.filter((c) => c.kind === "toggle" && !c.risky).map((c) => c.id);
  assert.deepEqual([...BINDABLE_CONTROL_IDS], expected);
});

// The Keyboard panel exposes many independently rebindable controls, each with its own
// `keyboard/<id>` anchor, so collapsing them to one index entry would leave a search for a
// specific action (dispatch, kill) landing on the wrong row - or the top of the panel.
// Every shortcut in the ACTIONS registry must have its own index entry on its own anchor.
test("every keyboard shortcut is indexed on its own binding, not collapsed into one", () => {
  for (const a of ACTIONS) {
    const entry = SETTINGS_CONTROLS.find((c) => c.anchor === `keyboard/${a.id}`);
    assert.ok(entry, `no index entry lands on keyboard/${a.id} (${a.label})`);
    assert.equal(entry.category, "keyboard");
  }
});

// A daemon-backed toggle must not be flippable from the palette before its config has
// loaded: the panels disable the control until the first read, and a pre-poll flip would
// write against an assumed default or no-op on a refused update. `buildSettingsBindings`
// withholds the binding until the source is present, so the control degrades to a jump.
test("daemon-backed toggles get no binding until their config has loaded", () => {
  const noop = () => {};
  const loading = buildSettingsBindings({
    formatMessages: { value: true, set: noop },
    guidedDispatch: { value: false, set: noop },
    autoMode: null,
    skillsEnabled: null,
    costTrack: null,
  });
  // The two browser-local toggles are always bindable (shipped defaults, no poll).
  assert.ok(loading.has("format-messages"));
  assert.ok(loading.has("guided-dispatch"));
  // The three daemon-backed toggles are withheld until loaded.
  assert.ok(!loading.has("auto-mode"));
  assert.ok(!loading.has("skills-enabled"));
  assert.ok(!loading.has("cost-track"));

  const loaded = buildSettingsBindings({
    formatMessages: { value: true, set: noop },
    guidedDispatch: { value: false, set: noop },
    autoMode: { value: false, set: noop },
    skillsEnabled: { value: true, set: noop },
    costTrack: { value: false, set: noop },
  });
  assert.ok(loaded.has("auto-mode"));
  assert.ok(loaded.has("skills-enabled"));
  assert.ok(loaded.has("cost-track"));
  // The switch reads its source's live value, and never binds anything outside the
  // non-risky toggle set.
  assert.equal(loaded.get("auto-mode")!.get(), false);
  assert.equal(loaded.get("skills-enabled")!.get(), true);
  for (const id of loaded.keys()) assert.ok(BINDABLE_CONTROL_IDS.includes(id), `${id} is not bindable`);
});

test("Guided tours is a Setup jump only while the gallery is available", () => {
  const tours = (flags: typeof FLAGS_ON) => settingsControls(flags).find(control => control.id === "setup-tours");
  // On by default: an untouched install finds it, and only a stored off removes it.
  assert.equal(tours(FLAGS_OFF)?.anchor, "setup/tours");
  assert.equal(tours({ enableAll: false, overrides: { "setup-tours": false } }), undefined);
  assert.equal(tours(FLAGS_ON)?.anchor, "setup/tours");
  assert.equal(tours(FLAGS_ON)?.kind, "jump");
});

test("workflow alerts stay searchable without the title-bar Inbox in either layout", () => {
  for (const focused of [false, true]) {
    const controls = settingsControls({ enableAll: false, overrides: {
      "inbox-title-bar": false, "focused-inbox": focused, "workflow-inbox-cards": true,
    } });
    const ids = controls.map(control => control.id);
    assert.ok(ids.includes("inbox-workflow-alerts"));
    assert.ok(!ids.includes("inbox-workflow-stall"));
    assert.ok(!ids.includes("inbox-workflowRuns"));
  }
});

test("Plugins is offered exactly while its own switch is on, and Enable all leaves it off", () => {
  const offered = (flags: typeof FLAGS_ON) => settingsControls(flags).filter((c) => c.category === "plugins").map((c) => c.id);
  const category = (flags: typeof FLAGS_ON) => visibleSettingsCategories(flags).some((c) => c.id === "plugins");
  for (const off of [FLAGS_OFF, { enableAll: true, overrides: {} }]) {
    assert.deepEqual(offered(off), []);
    assert.equal(category(off), false);
  }
  const on = { enableAll: false, overrides: { plugins: true } };
  assert.deepEqual(offered(on), ["plugins-add", "plugins-list"]);
  assert.equal(category(on), true);
  const pickers = (flags: typeof FLAGS_ON) => settingsControls(flags).some((c) => c.id === "plugin-screens");
  assert.deepEqual([pickers(FLAGS_OFF), pickers(on)], [false, true], "nor are the plugin screens under Layout offered without it");
  // An approval names files on one computer, so a settings backup never carries one.
  for (const id of [...offered(on), "plugin-screens"]) assert.equal(SETTINGS_CONTROLS.find((c) => c.id === id)!.backup.kind, "not-applicable");
});
