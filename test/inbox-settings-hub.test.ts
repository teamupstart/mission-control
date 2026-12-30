// Settings > Inbox as an overview and four pages (`inbox-settings-hub`): which page owns each
// control, what the cards say is in effect, and which cards each flag combination offers.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import { INBOX_CATEGORIES, type InboxCategory } from "../src/shared/inbox/categories.ts";
import { UI_CONFIG_DEFAULTS } from "../src/shared/protocol.ts";
import { ALL_SETTINGS_CONTROLS } from "../src/shared/settings-controls.ts";
import { VOICE_CONFIG_DEFAULTS } from "../src/shared/voice.ts";
import { InboxSettingsPanel } from "../src/web/components/InboxSettingsPanel.tsx";
import {
  INBOX_SETTINGS_SECTIONS,
  inboxSectionForAnchor,
  inboxSettingsHubDrawn,
  summarizeInboxSections,
  type InboxSummaryInput,
} from "../src/web/lib/inbox-settings-sections.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";

const HUB = { "inbox-settings-hub": true, "workflow-inbox-cards": true, "system-notifications": true };
const ALL_ON: FeatureFlagsConfig = { enableAll: true, overrides: {} };
const flags = (overrides: Record<string, boolean> = {}): FeatureFlagsConfig =>
  ({ enableAll: false, overrides: { ...HUB, ...overrides } });

function render(config: FeatureFlagsConfig, props: Parameters<typeof InboxSettingsPanel>[0] = {}): string {
  return renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: config }, createElement(InboxSettingsPanel, {
      voiceConfig: { config: VOICE_CONFIG_DEFAULTS as never, update: async () => true },
      onNavigate: () => {},
      ...props,
    })),
  );
}
const cards = (html: string): string[] =>
  Array.from(html.matchAll(/class="display-hub-card" aria-label="([^"]+)"/g), (m) => m[1]!.replaceAll("&amp;", "&"));
const summary = (patch: Partial<InboxSummaryInput> = {}) => {
  const pills = summarizeInboxSections({
    offered: INBOX_CATEGORIES,
    categories: UI_CONFIG_DEFAULTS.inbox.categories,
    reportsListed: true,
    filing: { replyFiling: "unspoken", replyRetentionDays: 7 },
    muted: 0,
    writtenDetail: "concise",
    automaticSummaries: true,
    workflowRuns: { alerts: "off", stallMinutes: 15 },
    ...patch,
  });
  return Object.fromEntries(Object.entries(pills).map(([id, list]) => [id, list.map(({ text }) => text)]));
};
const off = (...ids: InboxCategory[]) =>
  ({ ...UI_CONFIG_DEFAULTS.inbox.categories, ...Object.fromEntries(ids.map((id) => [id, false])) });

test("every Inbox control anchor lives on exactly one page", () => {
  const owned = INBOX_SETTINGS_SECTIONS.flatMap((section) => [...section.anchors]);
  assert.equal(new Set(owned).size, owned.length, "no anchor is on two pages");
  const indexed = ALL_SETTINGS_CONTROLS.filter((control) => control.category === "inbox").map((control) => control.anchor);
  assert.deepEqual([...owned].sort(), [...indexed].sort());
  assert.equal(inboxSectionForAnchor("inbox/stuck", ALL_ON), "answer");
  assert.equal(inboxSectionForAnchor("inbox/reports", ALL_ON), "read");
  assert.equal(inboxSectionForAnchor("inbox/written-detail", ALL_ON), "previews");
  assert.equal(inboxSectionForAnchor("inbox/workflowRuns", ALL_ON), "workflows");
  assert.equal(inboxSectionForAnchor("inbox/nonexistent", ALL_ON), null);
  assert.equal(inboxSectionForAnchor("reports/guidance", ALL_ON), null);
});

test("the cards say what is in effect", () => {
  assert.deepEqual(summary(), {
    answer: ["8 of 8 shown", "Questions always shown"],
    read: ["Both listed", "Files replies not fully spoken", "Kept 7 days"],
    previews: ["Concise", "AI summaries on"],
    workflows: ["Listed", "Stalled after 15 min", "Desktop alerts off"],
  });
  assert.deepEqual(summary({
    categories: off("stuck", "pipelines", "replies", "workflowRuns"),
    filing: { replyFiling: "always", replyRetentionDays: 1 },
    muted: 2,
    writtenDetail: "detailed",
    automaticSummaries: false,
    workflowRuns: { alerts: "all", stallMinutes: 30 },
  }), {
    answer: ["6 of 8 shown", "Questions always shown"],
    read: ["Replies hidden", "Files every reply", "Kept 1 day", "2 muted"],
    previews: ["Detailed", "AI summaries off"],
    workflows: ["Hidden", "Stalled after 30 min", "Alerts for hard blocks and stalls"],
  });
  assert.equal(summary({ reportsListed: false }).read![0], "Reports hidden");
  assert.equal(summary({ reportsListed: false, categories: off("replies") }).read![0], "Both hidden");
  // Filing never claims a preference that is paused or has not loaded.
  assert.deepEqual(summary({ filing: "paused" }).read, ["Both listed", "Reply filing paused"]);
  assert.deepEqual(summary({ filing: null }).read, ["Both listed", "Loading reply filing…"]);
  // Title bar off: no category is offered, so no card counts or lists one.
  const legacy = summary({ offered: [] });
  assert.deepEqual(legacy.read![0], "Reports listed");
  assert.deepEqual(legacy.workflows, ["Desktop alerts off"]);
});

test("the hub is drawn only while its flag and Focused Inbox are on", () => {
  assert.equal(inboxSettingsHubDrawn({ enableAll: false, overrides: {} }), true, "on by default on an untouched install");
  assert.equal(inboxSettingsHubDrawn(flags()), true);
  assert.equal(inboxSettingsHubDrawn(flags({ "inbox-settings-hub": false })), false);
  assert.equal(inboxSettingsHubDrawn(flags({ "focused-inbox": false })), false);

  const hubOff = render({ enableAll: false, overrides: { "inbox-settings-hub": false } });
  assert.match(hubOff, /What appears right now/);
  assert.doesNotMatch(hubOff, /display-hub/);
  assert.match(render({ enableAll: false, overrides: {} }), /display-hub/);
  assert.match(render(flags({ "focused-inbox": false })), /Inbox categories/);
});

test("the overview offers only pages that have a control", () => {
  assert.deepEqual(cards(render(flags())), ["Rows to answer", "Replies & reports", "Previews & summaries", "Workflow runs"]);
  assert.deepEqual(cards(render(flags({ "workflow-inbox-cards": false }))), ["Rows to answer", "Replies & reports", "Previews & summaries"]);
  assert.deepEqual(cards(render(flags({ "inbox-title-bar": false }))), ["Replies & reports", "Previews & summaries", "Workflow runs"]);
  // A link to a page that is not offered stays on the overview.
  assert.equal(cards(render(flags({ "workflow-inbox-cards": false }), { jumpAnchor: "inbox/workflow-alerts", jumpRequestId: 1 })).length, 3);
});

test("a deep link opens the page holding its control, and only that page", () => {
  for (const section of INBOX_SETTINGS_SECTIONS) {
    for (const anchor of section.anchors) {
      const html = render(flags(), { jumpAnchor: anchor, jumpRequestId: 1 });
      assert.deepEqual(cards(html), [], `${anchor} opens a page`);
      assert.ok(html.includes(`data-anchor="${anchor}"`), `${anchor} is drawn`);
      const drawn = Array.from(html.matchAll(/data-anchor="([^"]+)"/g), (m) => m[1]!);
      assert.ok(drawn.every((other) => inboxSectionForAnchor(other, flags()) === section.id), `${anchor} draws one page`);
      assert.match(html, new RegExp(`id="inbox-tab-${section.id}"[^>]*aria-selected="true"`));
    }
  }
});

test("an anchor whose control is not offered opens no page", () => {
  const noTitleBar = flags({ "inbox-title-bar": false });
  for (const anchor of ["inbox/replies", "inbox/reports", "inbox/stuck", "inbox/workflowRuns", "inbox/workflow-stall"]) {
    assert.equal(inboxSectionForAnchor(anchor, noTitleBar), null, anchor);
    assert.equal(cards(render(noTitleBar, { jumpAnchor: anchor, jumpRequestId: 1 })).length, 3, `${anchor} stays on the overview`);
  }
  assert.equal(inboxSectionForAnchor("inbox/workflow-alerts", noTitleBar), "workflows");
  assert.equal(inboxSectionForAnchor("inbox/written-detail", noTitleBar), "previews");
  assert.equal(inboxSectionForAnchor("inbox/replies", flags({ "voice-inbox-replies": false })), null);
  assert.equal(inboxSectionForAnchor("inbox/systemAlerts", flags()), "answer");
  assert.equal(inboxSectionForAnchor("inbox/systemAlerts", flags({ "system-notifications": false })), null);
});

test("the hub keeps Return to Inbox, the voice prerequisites and the mute rules", () => {
  assert.match(render(flags(), { onReturnToInbox: () => {} }), /← Return to Inbox/);
  const read = render(flags({ voice: false }), { jumpAnchor: "inbox/reports", jumpRequestId: 1, onReturnToInbox: () => {} });
  assert.match(read, /← Return to Inbox/);
  assert.match(read, /Reply filing is inactive because Voice addressing/);
  assert.match(read, /<strong>Report mute<\/strong> silences notifications and spoken announcements while keeping reports listed\./);
});

test("a failure is named on the other pages and the overview, and drawn beside its control on its own", () => {
  const voiceConfig = { config: VOICE_CONFIG_DEFAULTS as never, update: async () => true, error: "Could not save retention." };
  const alerts = (html: string) => Array.from(html.matchAll(/role="alert"[^>]*>([^<]*)/g), (m) => m[1]!.replaceAll("&amp;", "&"));
  assert.deepEqual(alerts(render(flags(), { voiceConfig })), ["Replies & reports: Could not save retention."]);
  assert.deepEqual(
    alerts(render(flags(), { voiceConfig, jumpAnchor: "inbox/stuck", jumpRequestId: 1 })),
    ["Replies & reports: Could not save retention."],
  );
  const own = render(flags(), { voiceConfig, jumpAnchor: "inbox/replies", jumpRequestId: 1 });
  assert.equal(own.match(/Could not save retention\./g)?.length, 1);
  assert.doesNotMatch(own, /Replies &amp; reports: Could/);
});
