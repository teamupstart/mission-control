import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { after, test } from "node:test";
import { WHATS_NEW_CARDS } from "../src/server/whats-new-registry.ts";
import { releasedCards } from "../src/server/whats-new-release.ts";
import { freshUiConfigSeed, readUiConfigSeed } from "../src/server/ui-config-seed.ts";
import { parseReleaseVersion } from "../src/shared/update.ts";
import { FEATURE_FLAGS, TRUSTED_FOLDERS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { FEATURE_FLAGS_DEFAULTS, type FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import { availableCardCategory, cardEnabled, WhatsNewAckAllSchema, type WhatsNewCard } from "../src/shared/whats-new.ts";
import { VOICE_CONVERSATION_FLAG } from "../src/shared/voice.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";
import { WhatsNew } from "../src/web/components/WhatsNew.tsx";
import { tempDir } from "./temp-root.mjs";

process.env.MISSION_HOME = tempDir("mission-whats-new-");
const { closeDb, setAppConfig } = await import("../src/server/db.ts");
const { getUiConfig, setUiConfig, uiConfigView } = await import("../src/server/ui-config.ts");
const { acknowledgeCards } = await import("../src/server/whats-new.ts");
const { RELEASED_CARDS } = await import("../src/server/whats-new-release.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { UiConfigPatchSchema, UI_CONFIG_DEFAULTS } = await import("../src/shared/protocol.ts");
after(closeDb);

test("shipped cards have unique ids, valid release and flag references, and bounded reconnect copy", () => {
  assert.ok(Buffer.byteLength(JSON.stringify(WHATS_NEW_CARDS)) < 64 * 1024);
  const ids = new Set<string>();
  for (const card of WHATS_NEW_CARDS) {
    assert.match(card.id, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
    assert.ok(!ids.has(card.id), card.id);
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

test("the 2.6.0 let’s talk card follows the default-off conversation preview, Enable all and individual overrides", () => {
  const card = releasedCards(WHATS_NEW_CARDS, "2.6.0").find(c => c.id === "voice-conversation-lets-talk");
  assert.ok(card);
  assert.equal(card.featureFlag, VOICE_CONVERSATION_FLAG);
  for (const enableAll of [false, true]) {
    assert.equal(cardEnabled(card, { enableAll, overrides: {} }), enableAll);
    assert.equal(cardEnabled(card, { enableAll, overrides: { [VOICE_CONVERSATION_FLAG]: true } }), true);
    assert.equal(cardEnabled(card, { enableAll, overrides: { [VOICE_CONVERSATION_FLAG]: false } }), false);
  }
});

test("the trusted-folders new-arrival card waits for its release and its flag, and then opens Trust", () => {
  const card = WHATS_NEW_CARDS.find(c => c.id === "trusted-folders-new-arrivals-preview");
  assert.ok(card);
  assert.equal(card.featureFlag, TRUSTED_FOLDERS_FLAG_ID);
  // Not released to a build older than the one it ships in, whatever the flag says.
  assert.ok(!releasedCards(WHATS_NEW_CARDS, "2.5.0").includes(card));
  const released = releasedCards(WHATS_NEW_CARDS, "2.6.0");
  assert.ok(released.includes(card));
  // Released, it is eligible only with the flag on, and its shortcut opens Trust only then.
  const off: FeatureFlagsConfig = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [TRUSTED_FOLDERS_FLAG_ID]: false } };
  const on: FeatureFlagsConfig = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [TRUSTED_FOLDERS_FLAG_ID]: true } };
  assert.equal(cardEnabled(card, FEATURE_FLAGS_DEFAULTS), true, "the flag ships default-on");
  assert.equal(cardEnabled(card, off), false);
  assert.equal(availableCardCategory(card, off), null);
  assert.equal(cardEnabled(card, on), true);
  assert.equal(availableCardCategory(card, on), "trust");
  assert.deepEqual(released.filter(c => cardEnabled(c, off)).map(c => c.id).includes(card.id), false);
  assert.deepEqual(released.filter(c => cardEnabled(c, on)).map(c => c.id).includes(card.id), true);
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
