import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { after, test } from "node:test";
import { RETIRED_WHATS_NEW_CARD_IDS, WHATS_NEW_CARDS } from "../src/server/whats-new-registry.ts";
import { releasedCards } from "../src/server/whats-new-release.ts";
import { freshUiConfigSeed, readUiConfigSeed } from "../src/server/ui-config-seed.ts";
import { parseReleaseVersion } from "../src/shared/update.ts";
import { COST_DASHBOARD_FLAG_ID, FEATURE_FLAGS, HERDR_DESKTOP_FLAG_ID, RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID, WORKFLOWS_V2_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { FEATURE_FLAGS_DEFAULTS, type FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import { availableCardCategory, cardEnabled, WhatsNewAckAllSchema, type WhatsNewCard } from "../src/shared/whats-new.ts";
import { VOICE_CONVERSATION_FLAG, VOICE_FORM_FILL_FLAG } from "../src/shared/voice.ts";
import { VOICE_WAKE_WORD_FLAG } from "../src/shared/voice-wake-word.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";
import { WhatsNew } from "../src/web/components/WhatsNew.tsx";
import { tempDir } from "./temp-root.mjs";

process.env.MISSION_HOME = tempDir("mission-whats-new-");
const { closeDb, setAppConfig } = await import("../src/server/db.ts");
const { getUiConfig, setUiConfig, uiConfigView } = await import("../src/server/ui-config.ts");
const { acknowledgeCard, acknowledgeCards, whatsNewSnapshot } = await import("../src/server/whats-new.ts");
const { RELEASED_CARDS } = await import("../src/server/whats-new-release.ts");
const { SERVICE_VERSION } = await import("../src/server/version.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { UiConfigPatchSchema, UI_CONFIG_DEFAULTS } = await import("../src/shared/protocol.ts");
after(closeDb);

const KEPT_2_6_CARD_IDS = [
  "copilot-default-on",
  "achievements-default-on",
  "inbox-title-bar-default-on",
  "voice-on-by-default",
] as const;

// The daemon binds its released set to the package version once at load, so these expectations
// follow the installed version instead of freezing the 2.6.x card list. A card shipped in a later
// release joins the fresh-install seed and the unseen deck without editing this file.
const RELEASED_CARD_IDS = RELEASED_CARDS.map(card => card.id);
const ENABLED_RELEASED_CARD_IDS = RELEASED_CARDS.filter(card => cardEnabled(card, FEATURE_FLAGS_DEFAULTS)).map(card => card.id);
const unseenEnabledIds = (seen: readonly string[]) => ENABLED_RELEASED_CARD_IDS.filter(id => !seen.includes(id));

test("shipped cards have unique ids, valid release and flag references, no retired-id reuse, and bounded reconnect copy", () => {
  assert.ok(Buffer.byteLength(JSON.stringify(WHATS_NEW_CARDS)) < 64 * 1024);
  const retired = new Set<string>();
  for (const id of RETIRED_WHATS_NEW_CARD_IDS) {
    assert.match(id, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
    assert.ok(!retired.has(id), id);
    retired.add(id);
  }
  const ids = new Set<string>();
  for (const card of WHATS_NEW_CARDS) {
    assert.match(card.id, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
    assert.ok(!ids.has(card.id), card.id);
    assert.ok(!retired.has(card.id), `reused retired card id: ${card.id}`);
    ids.add(card.id);
    assert.ok(parseReleaseVersion(card.introducedIn));
    assert.ok(card.title.trim() && card.body.trim());
    if (card.featureFlag) assert.ok(FEATURE_FLAGS.some(flag => flag.id === card.featureFlag));
    if (card.action) assert.ok(card.action.label.trim());
  }
});

test("the timed live run card waits for its shipping release and needs no feature flag or Settings shortcut", () => {
  const card = WHATS_NEW_CARDS.find(c => c.id === "daemon-timed-live-runs");
  assert.ok(card);
  assert.equal(card.introducedIn, "2.7.0");
  assert.equal(card.featureFlag, undefined, "timed runs are opted into through the daemon environment");
  assert.equal(card.action, undefined, "no dashboard setting configures the startup duration");
  assert.equal(cardEnabled(card, FEATURE_FLAGS_DEFAULTS), true);
  assert.ok(!releasedCards(WHATS_NEW_CARDS, "2.6.0").includes(card));
  assert.ok(!releasedCards(WHATS_NEW_CARDS, "2.6.1").includes(card));
  assert.ok(releasedCards(WHATS_NEW_CARDS, "2.7.0").includes(card));
  assert.match(card.body, /MISSION_LIVE_DURATION=1h30m/);
  assert.match(card.body, /waiting for your input can keep the run open/);
});

test("the resident instructions announcement waits for its release and follows its default-on flag", () => {
  const card = WHATS_NEW_CARDS.find(c => c.id === "resident-standing-instructions-preview");
  assert.ok(card);
  assert.ok(!releasedCards(WHATS_NEW_CARDS, "2.7.0").includes(card));
  assert.ok(releasedCards(WHATS_NEW_CARDS, "2.8.0").includes(card));
  assert.equal(cardEnabled(card, FEATURE_FLAGS_DEFAULTS), true);
  assert.equal(availableCardCategory(card, FEATURE_FLAGS_DEFAULTS), "standing-instructions");
  const disabled = {
    ...FEATURE_FLAGS_DEFAULTS,
    overrides: { [RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID]: false },
  };
  assert.equal(cardEnabled(card, disabled), false);
  assert.equal(availableCardCategory(card, disabled), null);
});

test("the Herdr Desktop announcement waits for its release and opt-in preview", () => {
  const card = WHATS_NEW_CARDS.find(c => c.id === "herdr-desktop-backend-preview");
  assert.ok(card);
  assert.ok(!releasedCards(WHATS_NEW_CARDS, "2.7.0").includes(card));
  assert.ok(releasedCards(WHATS_NEW_CARDS, "2.8.0").includes(card));
  assert.equal(cardEnabled(card, FEATURE_FLAGS_DEFAULTS), false);
  const enabled = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [HERDR_DESKTOP_FLAG_ID]: true } };
  assert.equal(cardEnabled(card, enabled), true);
  assert.equal(availableCardCategory(card, enabled), "setup");
});

test("the cost dashboard announcement waits for its release and preview, and opens Settings > Cost", () => {
  const card = WHATS_NEW_CARDS.find(c => c.id === "cost-dashboard-preview");
  assert.ok(card);
  assert.ok(!releasedCards(WHATS_NEW_CARDS, "2.8.0").includes(card));
  assert.ok(releasedCards(WHATS_NEW_CARDS, "2.9.0").includes(card));
  assert.equal(cardEnabled(card, FEATURE_FLAGS_DEFAULTS), false);
  const enabled = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [COST_DASHBOARD_FLAG_ID]: true } };
  assert.equal(cardEnabled(card, enabled), true);
  assert.equal(availableCardCategory(card, enabled), "cost");
});

test("the wake word announcement waits for its release and preview, and opens Settings > Voice", () => {
  const card = WHATS_NEW_CARDS.find(c => c.id === "voice-wake-word-preview");
  assert.ok(card);
  assert.ok(!releasedCards(WHATS_NEW_CARDS, "2.10.0").includes(card));
  assert.ok(releasedCards(WHATS_NEW_CARDS, "2.11.0").includes(card));
  assert.equal(cardEnabled(card, FEATURE_FLAGS_DEFAULTS), false);
  const enabled = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [VOICE_WAKE_WORD_FLAG]: true } };
  assert.equal(cardEnabled(card, enabled), true);
  assert.equal(availableCardCategory(card, enabled), "voice");
});

test("the Workflows V2 announcement waits for its release and preview, and opens Settings > Workflows", () => {
  const card = WHATS_NEW_CARDS.find(c => c.id === "workflows-v2-preview");
  assert.ok(card);
  assert.ok(!releasedCards(WHATS_NEW_CARDS, "2.10.0").includes(card));
  assert.ok(releasedCards(WHATS_NEW_CARDS, "2.11.0").includes(card));
  assert.equal(cardEnabled(card, FEATURE_FLAGS_DEFAULTS), false);
  assert.equal(cardEnabled(card, { ...FEATURE_FLAGS_DEFAULTS, enableAll: true }), false, "Enable all doesn't turn the preview on");
  const enabled = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [WORKFLOWS_V2_FLAG_ID]: true } };
  assert.equal(cardEnabled(card, enabled), true);
  assert.equal(availableCardCategory(card, enabled), "workflows");
});

test("skipped-version upgrades to 2.6.1 only release the kept 2.6.0 subset and never retired cards", () => {
  assert.deepEqual(releasedCards(WHATS_NEW_CARDS, "2.5.0"), []);
  const releasedAt260 = releasedCards(WHATS_NEW_CARDS, "2.6.0");
  const releasedAt261 = releasedCards(WHATS_NEW_CARDS, "2.6.1");
  assert.deepEqual(releasedAt260.map(card => card.id), [...KEPT_2_6_CARD_IDS]);
  assert.deepEqual(releasedAt261.map(card => card.id), [...KEPT_2_6_CARD_IDS]);

  const allOn: FeatureFlagsConfig = {
    enableAll: true,
    overrides: {
      [VOICE_CONVERSATION_FLAG]: true,
      [VOICE_FORM_FILL_FLAG]: true,
    },
  };
  assert.deepEqual(releasedAt261.filter(card => cardEnabled(card, FEATURE_FLAGS_DEFAULTS)).map(card => card.id), [...KEPT_2_6_CARD_IDS]);
  assert.deepEqual(releasedAt261.filter(card => cardEnabled(card, allOn)).map(card => card.id), [...KEPT_2_6_CARD_IDS]);
  for (const retiredId of RETIRED_WHATS_NEW_CARD_IDS) {
    assert.equal(releasedAt261.some(card => card.id === retiredId), false);
  }

  const inbox = releasedAt261.find(card => card.id === "inbox-title-bar-default-on");
  assert.ok(inbox);
  assert.equal(availableCardCategory(inbox, FEATURE_FLAGS_DEFAULTS), "inbox");
  assert.equal(availableCardCategory(inbox, { ...FEATURE_FLAGS_DEFAULTS, overrides: { "inbox-title-bar": false } }), null);
});

test("fresh installs seed kept ids and already-upgraded 2.6.0 installs preserve seen state with retired ids", () => {
  // The released set is exactly what the installed version ships, and it always includes the kept 2.6.0 cards.
  assert.deepEqual(RELEASED_CARD_IDS, releasedCards(WHATS_NEW_CARDS, SERVICE_VERSION).map(card => card.id));
  for (const id of KEPT_2_6_CARD_IDS) assert.ok(RELEASED_CARD_IDS.includes(id), id);

  // Fresh install: seeded with every released card id, unconfigured, nothing shown.
  assert.deepEqual(getUiConfig(false).whatsNewSeen, RELEASED_CARD_IDS);
  assert.equal(uiConfigView().configured, false);
  assert.deepEqual(whatsNewSnapshot(FEATURE_FLAGS_DEFAULTS), { whatsNew: [] });

  // Skipped-version upgrade from <2.6.0: no whatsNewSeen stored -> every enabled released card shows,
  // which always includes the 4 kept cards.
  setAppConfig(APP_CONFIG_ENTRIES.ui, { richText: false } as never);
  const upgradedFromBelow260 = whatsNewSnapshot(FEATURE_FLAGS_DEFAULTS).whatsNew?.map(card => card.id);
  assert.deepEqual(upgradedFromBelow260, ENABLED_RELEASED_CARD_IDS);
  for (const id of KEPT_2_6_CARD_IDS) assert.ok(upgradedFromBelow260?.includes(id), id);

  // Already upgraded to 2.6.0 with mixed kept + retired dismissals: dismissed kept cards stay
  // hidden, unread kept cards remain visible, and retired ids stay harmlessly recorded.
  const partial260Seen = [
    "copilot-default-on",
    "inbox-title-bar-default-on",
    "setup-tours-default-on",
    "setup-skill-every-package",
  ];
  setAppConfig(APP_CONFIG_ENTRIES.ui, { richText: false, whatsNewSeen: partial260Seen } as never);
  const unseenAfterPartial = whatsNewSnapshot(FEATURE_FLAGS_DEFAULTS).whatsNew?.map(card => card.id);
  assert.deepEqual(unseenAfterPartial, unseenEnabledIds(partial260Seen));
  assert.ok(unseenAfterPartial?.includes("achievements-default-on"));
  assert.ok(unseenAfterPartial?.includes("voice-on-by-default"));
  assert.equal(acknowledgeCard("setup-tours-default-on", FEATURE_FLAGS_DEFAULTS), null);
  assert.deepEqual(acknowledgeCard("achievements-default-on", FEATURE_FLAGS_DEFAULTS), { availableCategory: "achievements" });
  assert.deepEqual(getUiConfig(false).whatsNewSeen, [...partial260Seen, "achievements-default-on"]);
  const unseenAfterAck = whatsNewSnapshot(FEATURE_FLAGS_DEFAULTS).whatsNew?.map(card => card.id);
  assert.deepEqual(unseenAfterAck, unseenEnabledIds([...partial260Seen, "achievements-default-on"]));
  assert.ok(!unseenAfterAck?.includes("achievements-default-on"));
  assert.ok(unseenAfterAck?.includes("voice-on-by-default"));

  // Fresh 2.6.0 install upgraded (seed-only record holding all 10 original 2.6.0 ids): the seen
  // history is preserved, and only enabled cards released after 2.6.0 (none on 2.6.x) are shown.
  const full260Seed = [...KEPT_2_6_CARD_IDS, ...RETIRED_WHATS_NEW_CARD_IDS];
  setAppConfig(APP_CONFIG_ENTRIES.ui, freshUiConfigSeed(full260Seed));
  assert.equal(uiConfigView().configured, false);
  assert.deepEqual(getUiConfig(false).whatsNewSeen, full260Seed);
  const unseenAfterFull260 = whatsNewSnapshot(FEATURE_FLAGS_DEFAULTS).whatsNew?.map(card => card.id);
  assert.deepEqual(unseenAfterFull260, unseenEnabledIds(full260Seed));
  for (const id of KEPT_2_6_CARD_IDS) assert.ok(!unseenAfterFull260?.includes(id), id);
});

test("release eligibility includes the installed version, preserves order and compares numeric components", () => {
  const cards: WhatsNewCard[] = ["1.9.0", "1.11.0", "1.10.0", "1.10.1", "invalid"].map(
    version => ({ id: version, introducedIn: version, title: "Title", body: "Details." }),
  );
  assert.deepEqual(releasedCards(cards, "v1.10.0").map(card => card.id), ["1.9.0", "1.10.0"]);
  assert.deepEqual(releasedCards(cards, "unknown"), []);
});

test("only a record containing just whatsNewSeen is a fresh UI seed", () => {
  const seed = freshUiConfigSeed(["board"]);
  assert.deepEqual(readUiConfigSeed(seed), { whatsNewSeen: ["board"] });
  assert.equal(readUiConfigSeed({}), undefined);
  assert.equal(readUiConfigSeed({ richText: false }), undefined);
  assert.equal(readUiConfigSeed({ ...seed, richText: false }), undefined);
});

test("fresh card history preserves unconfigured onboarding and stale writes cannot erase seen ids", () => {
  setAppConfig(APP_CONFIG_ENTRIES.ui, freshUiConfigSeed(["old"]));
  assert.equal(uiConfigView().configured, false);
  assert.equal(getUiConfig().guidedTour, UI_CONFIG_DEFAULTS.guidedTour);
  assert.deepEqual(getUiConfig().announcedTours, UI_CONFIG_DEFAULTS.announcedTours);
  setUiConfig({ richText: false });
  assert.equal(uiConfigView().configured, true);
  assert.deepEqual(getUiConfig().whatsNewSeen, ["old"]);
  setUiConfig({ whatsNewSeen: ["first"] });
  setUiConfig({ whatsNewSeen: ["second", "first"] });
  setUiConfig({ whatsNewSeen: [] });
  assert.equal(UiConfigPatchSchema.safeParse({ whatsNewSeen: ["future"] }).success, false);
  setUiConfig(UiConfigPatchSchema.parse({ whatsNewSeen: [], showToursOnStartup: false }));
  closeDb();
  assert.deepEqual(getUiConfig().whatsNewSeen, ["old", "first", "second"]);
  assert.equal(getUiConfig().showToursOnStartup, false);
});

test("malformed seed history keeps first-run defaults and preserves any valid seen ids", () => {
  for (const [history, expected] of [[null, []], ["broken", []], [["old", null, 42], ["old"]]] as const) {
    setAppConfig(APP_CONFIG_ENTRIES.ui, { whatsNewSeen: history } as never);
    const config = getUiConfig(false);
    assert.deepEqual(config.whatsNewSeen, expected);
    assert.equal(config.guidedTour, UI_CONFIG_DEFAULTS.guidedTour);
    assert.deepEqual(config.announcedTours, UI_CONFIG_DEFAULTS.announcedTours);
    assert.equal(uiConfigView().configured, false);
    setUiConfig({ whatsNewSeen: ["new"] });
    assert.deepEqual(getUiConfig().whatsNewSeen, [...expected, "new"]);
  }
});

test("acknowledgeCards validates schema and marks only supplied released cards seen atomically", () => {
  assert.equal(WhatsNewAckAllSchema.safeParse({}).success, false);
  assert.equal(WhatsNewAckAllSchema.safeParse({ ids: [] }).success, false);
  assert.equal(WhatsNewAckAllSchema.safeParse({ ids: [""] }).success, false);
  assert.equal(WhatsNewAckAllSchema.safeParse({ ids: ["a", "b"] }).success, true);

  assert.equal(acknowledgeCards([]), null);
  assert.equal(acknowledgeCards(["nonexistent-card"]), null);

  if (RELEASED_CARDS.length >= 2) {
    const firstTwo = RELEASED_CARDS.slice(0, 2).map((card) => card.id);
    const untouched = RELEASED_CARDS.slice(2).map((card) => card.id);
    setAppConfig(APP_CONFIG_ENTRIES.ui, freshUiConfigSeed([]));
    assert.deepEqual(acknowledgeCards([firstTwo[0]!, firstTwo[1]!, firstTwo[0]!]), firstTwo);
    assert.deepEqual(getUiConfig(false).whatsNewSeen, firstTwo);
    for (const id of untouched) {
      assert.ok(!getUiConfig(false).whatsNewSeen?.includes(id), `${id} should remain unseen`);
    }
    // Rejecting an unknown id leaves seen history unchanged.
    assert.equal(acknowledgeCards([firstTwo[0]!, "unknown-id"]), null);
    assert.deepEqual(getUiConfig(false).whatsNewSeen, firstTwo);
  }
});

test("WhatsNew renders a centered Tactile Deck modal showing only the top card and deck depth cues", () => {
  const renderDeck = (cards: WhatsNewCard[]) => renderToStaticMarkup(
    withOverlayHost(
      createElement(WhatsNew, {
        cards,
        shortcutsReady: true,
        canOpenShortcut: () => true,
        onAcknowledged: () => {},
        onAcknowledgedAll: () => {},
      }),
    ),
  );

  const sampleCards: WhatsNewCard[] = [
    {
      id: "first",
      introducedIn: "2.6.0",
      title: "First announcement",
      body: "First card details.",
      illustration: "review",
      action: { label: "Open Setup", target: "settings/setup" },
    },
    {
      id: "second",
      introducedIn: "2.6.0",
      title: "Second announcement",
      body: "Second card details.",
      illustration: "setup",
    },
    {
      id: "third",
      introducedIn: "2.6.0",
      title: "Third announcement",
      body: "Third card details.",
    },
  ];

  // Three cards: top card only, two peeking deck layers, progress rail, and Dismiss all (3).
  const threeHtml = renderDeck(sampleCards);
  assert.ok(threeHtml.includes('role="dialog"'));
  assert.ok(threeHtml.includes('aria-modal="true"'));
  assert.ok(threeHtml.includes('aria-label="What&#x27;s new"'));
  assert.ok(threeHtml.includes('aria-label="First announcement"'));
  assert.ok(!threeHtml.includes("Second announcement"));
  assert.ok(!threeHtml.includes("Third announcement"));
  assert.ok(threeHtml.includes("whats-new-deck-layer depth-1"));
  assert.ok(threeHtml.includes("whats-new-deck-layer depth-2"));
  assert.ok(threeHtml.includes("1 of 3"));
  assert.ok(threeHtml.includes("Dismiss all (3)"));
  assert.ok(threeHtml.includes("Open Setup"));

  // Two cards: only depth-1 peeking layer and Dismiss all (2).
  const twoHtml = renderDeck(sampleCards.slice(0, 2));
  assert.ok(twoHtml.includes("whats-new-deck-layer depth-1"));
  assert.ok(!twoHtml.includes("whats-new-deck-layer depth-2"));
  assert.ok(twoHtml.includes("1 of 2"));
  assert.ok(twoHtml.includes("Dismiss all (2)"));

  // Single card: no peeking layers, no progress rail, no Dismiss all.
  const oneHtml = renderDeck(sampleCards.slice(0, 1));
  assert.ok(!oneHtml.includes("whats-new-deck-layer"));
  assert.ok(!oneHtml.includes("whats-new-progress-rail"));
  assert.ok(!oneHtml.includes("Dismiss all"));
  assert.ok(oneHtml.includes("First announcement"));
});
