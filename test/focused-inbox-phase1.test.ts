import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tempDir } from "./temp-root.mjs";
import { mkReport, mkReportControls, reportCardProps } from "./helpers/report-fixture.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";

const home = tempDir("mission-focused-inbox-phase1-");
process.env.MISSION_HOME = join(home, "state");
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { getUiConfig, setUiConfig, seedInboxCategories } = await import("../src/server/ui-config.ts");
const { applyFeatureFlagIntent, getFeatureFlagsConfig } = await import("../src/server/feature-flags/index.ts");
const { readReportGuidance, writeReportGuidance } = await import("../src/server/report-guidance.ts");
const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
const { markOperatorRequest, operatorAnswerLevel, operatorAnswerPolicy } = await import("../src/server/voice/direct-answer-policy.ts");
const { VOICE_ANSWER_LENGTH_FLAG, VOICE_SPOKEN_REPLIES_FLAG } = await import("../src/shared/voice-announcements.ts");
const { VOICE_INBOX_REPLIES_FLAG } = await import("../src/shared/voice-replies.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { dispatchSetting } = await import("../src/server/settings-dispatcher.ts");
const { baseSessionSettings } = await import("../src/server/session-settings.ts");
const { typedSettings } = await import("../src/server/session-settings-owners.ts");
const { specializedSettings } = await import("../src/server/session-settings-specialized.ts");
const {
  captureSettingsConfig,
  mergeSettingPayload,
  settingPayloadForEntry,
} = await import("../src/server/settings-backups/config-registry.ts");
const { SettingsBackupService } = await import("../src/server/settings-backups/service.ts");
const { SettingsBackupStore } = await import("../src/server/settings-backups/store.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const {
  FOCUSED_INBOX_FLAG_ID,
  INBOX_SETTINGS_HUB_FLAG_ID,
  INBOX_TITLE_BAR_FLAG_ID,
  REPLY_BRIEFS_FLAG_ID,
  REPORT_BRIEFS_FLAG_ID,
} = await import("../src/shared/feature-flag-registry.ts");
const { buildInboxWrittenPreview, inboxListPreview } = await import("../src/shared/inbox/preview.ts");
const { UiConfigPatchSchema, UiConfigSchema } = await import("../src/shared/protocol.ts");
const { DEFAULT_REPORT_GUIDANCE, REPORT_GUIDANCE_LIMIT, REPORT_GUIDANCE_RULES, effectiveReportStyle, postReportGuidance } = await import("../src/shared/reports.ts");
const { settingsControls } = await import("../src/shared/settings-controls.ts");
const { settingsCategoryAvailable } = await import("../src/shared/settings-registry.ts");
const { FeatureFlagsContext } = await import("../src/web/useFeatureFlag.ts");
const { InboxSettingsPanel } = await import("../src/web/components/InboxSettingsPanel.tsx");
const { ReportsSettingsPanel } = await import("../src/web/components/ReportsSettingsPanel.tsx");
const { ReplyCard } = await import("../src/web/components/ReplyCard.tsx");
const { ReportCard } = await import("../src/web/components/ReportCard.tsx");
const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
const { foldAttention } = await import("../src/web/lib/attention.ts");
const { inboxSplitEntries } = await import("../src/web/lib/inbox-split.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled: true });
});

const LOOPBACK = { host: "127.0.0.1:7317" };

function buildTestApp() {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const tasks = new TaskManager(registry);
  const queues = new QueueManager(registry);
  return buildApp({ registry, reviews, tasks, queues });
}

test("buildInboxWrittenPreview enforces Concise (2) and Detailed (5) targets, surfaces caveats and safe refs, and preserves originals", () => {
  const original = [
    "Finished the parser refactor and updated the call sites. All 42 unit tests pass on Node 24.",
    "The formatter now preserves inline comments across rounds.",
    "Review the pull request at https://github.com/example/repo/pull/99 and check `src/server/parser.ts`.",
    "Do not treat and/or or yes/no or 3/4 as file paths, and ignore [bad](javascript:alert(1)).",
    "However, the nightly migration check failed with a timeout and needs manual retry.",
    "",
    "```ts",
    "export const ok = true;",
    "```",
  ].join("\n");

  const concise = buildInboxWrittenPreview(original, "concise");
  assert.equal(concise.detail, "concise");
  assert.equal(concise.shownSentenceCount, 2);
  assert.equal(concise.hasOverflow, true);
  assert.equal(concise.hasStructuredContent, true);
  assert.match(concise.overflowLabel ?? "", /Concise preview · 2 of \d+ sentences/);
  assert.ok(concise.exceptions.some((line) => /nightly migration check failed/i.test(line)));
  assert.ok(concise.references.some((ref) => ref.kind === "url" && ref.href === "https://github.com/example/repo/pull/99"));
  assert.ok(concise.references.some((ref) => ref.kind === "path" && ref.label === "src/server/parser.ts"));
  assert.ok(!concise.references.some((ref) => ref.label.includes("and/or") || ref.label.includes("yes/no") || ref.label.includes("3/4")));
  assert.ok(!concise.references.some((ref) => ref.kind === "url" && ref.href.startsWith("javascript:")));

  const detailed = buildInboxWrittenPreview(original, "detailed");
  assert.equal(detailed.detail, "detailed");
  assert.equal(detailed.shownSentenceCount, 5);
  assert.equal(detailed.hasOverflow, true);
  assert.ok(detailed.lead.length > concise.lead.length);
  assert.ok(detailed.exceptions.some((line) => /nightly migration check failed/i.test(line)));

  const short = buildInboxWrittenPreview("CI passed. Ready to merge.", "concise");
  assert.equal(short.hasOverflow, false);
  assert.equal(short.overflowLabel, null);

  const listSnippet = inboxListPreview(original, "concise", "Parser refactor");
  assert.ok(listSnippet && listSnippet.includes("Finished the parser refactor"));
  assert.ok(listSnippet && listSnippet.includes("nightly migration check failed"));
});

test("buildInboxWrittenPreview isolates plain-text sentence and character-cap boundaries for Concise and Detailed", () => {
  const sentences = [
    "Sentence one finished cleanly.",
    "Sentence two updated indexes.",
    "Sentence three trimmed cache.",
    "Sentence four verified routes.",
    "Sentence five refreshed docs.",
    "Sentence six closed cleanup.",
  ];

  // Plain-text sentence target cases: below, at, and above each target without code blocks or tables.
  const sentenceCases: Array<{
    name: string;
    detail: "concise" | "detailed";
    count: number;
    shown: number;
    overflow: boolean;
    included: string;
    omitted?: string;
    label?: RegExp;
  }> = [
    { name: "concise below target (1)", detail: "concise", count: 1, shown: 1, overflow: false, included: sentences[0]! },
    { name: "concise at target (2)", detail: "concise", count: 2, shown: 2, overflow: false, included: sentences[1]! },
    {
      name: "concise above target (3)",
      detail: "concise",
      count: 3,
      shown: 2,
      overflow: true,
      included: sentences[1]!,
      omitted: sentences[2]!,
      label: /^Concise preview · 2 of 3 sentences$/,
    },
    { name: "detailed below target (4)", detail: "detailed", count: 4, shown: 4, overflow: false, included: sentences[3]! },
    { name: "detailed at target (5)", detail: "detailed", count: 5, shown: 5, overflow: false, included: sentences[4]! },
    {
      name: "detailed above target (6)",
      detail: "detailed",
      count: 6,
      shown: 5,
      overflow: true,
      included: sentences[4]!,
      omitted: sentences[5]!,
      label: /^Detailed preview · 5 of 6 sentences$/,
    },
  ];

  for (const tc of sentenceCases) {
    const input = sentences.slice(0, tc.count).join(" ");
    const preview = buildInboxWrittenPreview(input, tc.detail);
    assert.equal(preview.hasStructuredContent, false, tc.name);
    assert.equal(preview.sentenceCount, tc.count, tc.name);
    assert.equal(preview.shownSentenceCount, tc.shown, tc.name);
    assert.equal(preview.hasOverflow, tc.overflow, tc.name);
    assert.ok(preview.lead.includes(tc.included), tc.name);
    if (tc.omitted) assert.ok(!preview.lead.includes(tc.omitted), `${tc.name} omits later sentence`);
    if (tc.label) assert.match(preview.overflowLabel ?? "", tc.label, tc.name);
    else assert.equal(preview.overflowLabel, null, tc.name);
  }

  // Single-sentence character cap cases: below, at, and above each cap (280 concise, 760 detailed).
  const singleSentenceOfLength = (len: number): string => {
    const prefix = "Summary ";
    const words = "alpha ".repeat(Math.ceil(len / 6));
    const body = `${prefix}${words}`.slice(0, len - 1).replace(/\s$/, "x");
    return `${body}.`;
  };

  for (const { detail, cap, label } of [
    { detail: "concise" as const, cap: 280, label: "Concise preview" },
    { detail: "detailed" as const, cap: 760, label: "Detailed preview" },
  ]) {
    for (const delta of [-1, 0, 20]) {
      const input = singleSentenceOfLength(cap + delta);
      assert.equal(input.length, cap + delta);
      const preview = buildInboxWrittenPreview(input, detail);
      assert.equal(preview.sentenceCount, 1, `${detail} delta=${delta}`);
      assert.equal(preview.shownSentenceCount, 1, `${detail} delta=${delta}`);
      if (delta <= 0) {
        assert.equal(preview.lead, input, `${detail} delta=${delta} is not clipped`);
        assert.equal(preview.lead.endsWith("…"), false, `${detail} delta=${delta}`);
        assert.equal(preview.hasOverflow, false, `${detail} delta=${delta}`);
        assert.equal(preview.overflowLabel, null, `${detail} delta=${delta}`);
      } else {
        assert.equal(preview.lead.endsWith("…"), true, `${detail} delta=${delta} clips first sentence`);
        assert.ok(preview.lead.length <= cap, `${detail} delta=${delta} stays within cap`);
        assert.equal(preview.hasOverflow, true, `${detail} delta=${delta}`);
        assert.equal(preview.overflowLabel, `${label} · more text available`, `${detail} delta=${delta}`);
      }
    }

    // Two plain sentences whose combined length sits right at the cap vs 1 char above it:
    // above the cap drops sentence two without clipping sentence one.
    const first = singleSentenceOfLength(Math.floor(cap / 2));
    const exactSecondLen = cap - first.length - 1;
    const secondFits = singleSentenceOfLength(exactSecondLen);
    const secondOver = singleSentenceOfLength(exactSecondLen + 1);

    const atCap = buildInboxWrittenPreview(`${first} ${secondFits}`, detail);
    assert.equal(atCap.shownSentenceCount, 2, `${detail} two sentences at cap`);
    assert.equal(atCap.hasOverflow, false, `${detail} two sentences at cap`);
    assert.equal(atCap.lead, `${first} ${secondFits}`, `${detail} two sentences at cap`);

    const overCap = buildInboxWrittenPreview(`${first} ${secondOver}`, detail);
    assert.equal(overCap.shownSentenceCount, 1, `${detail} two sentences 1 char over cap`);
    assert.equal(overCap.hasOverflow, true, `${detail} two sentences 1 char over cap`);
    assert.equal(overCap.lead, first, `${detail} first sentence stays unclipped`);
    assert.equal(overCap.lead.endsWith("…"), false, `${detail} first sentence not ellipsized`);
    assert.equal(overCap.overflowLabel, `${label} · 1 of 2 sentences`, `${detail} overflow label`);
  }
});

test("buildInboxWrittenPreview and collapsed cards isolate overflow caused solely by a fence, table, or image", () => {
  const formattedCases: Array<{
    name: string;
    body: string;
    prose: string;
    omittedFromLead: RegExp;
    omittedFromCollapsedHtml: RegExp;
    presentInFullHtml: RegExp;
  }> = [
    {
      name: "fenced code block",
      body: ["Build passed cleanly.", "", "```ts", "export const formattedFenceSentinel = 42;", "```"].join("\n"),
      prose: "Build passed cleanly.",
      omittedFromLead: /formattedFenceSentinel/,
      omittedFromCollapsedHtml: /<pre|formattedFenceSentinel/,
      presentInFullHtml: /formattedFenceSentinel/,
    },
    {
      name: "Markdown table",
      body: [
        "Benchmarks completed.",
        "",
        "| Metric | Value |",
        "| --- | --- |",
        "| tableLatencySentinel | 12ms |",
      ].join("\n"),
      prose: "Benchmarks completed.",
      omittedFromLead: /tableLatencySentinel/,
      omittedFromCollapsedHtml: /<table|tableLatencySentinel/,
      presentInFullHtml: /<table[\s\S]*tableLatencySentinel/,
    },
    {
      name: "one-column Markdown table",
      body: [
        "Build passed.",
        "",
        "| Check |",
        "| --- |",
        "| oneColumnReadySentinel |",
      ].join("\n"),
      prose: "Build passed.",
      omittedFromLead: /oneColumnReadySentinel|Check/,
      omittedFromCollapsedHtml: /<table|oneColumnReadySentinel/,
      presentInFullHtml: /<table[\s\S]*oneColumnReadySentinel/,
    },
    {
      name: "Markdown image",
      body: [
        "Chart rendered cleanly.",
        "",
        "![Architecture diagram](https://example.com/chart-image-sentinel.png)",
      ].join("\n"),
      prose: "Chart rendered cleanly.",
      omittedFromLead: /chart-image-sentinel|!\[/,
      omittedFromCollapsedHtml: /<img\b/,
      presentInFullHtml: /<img\b/,
    },
    {
      name: "reference-style Markdown image",
      body: [
        "Build passed.",
        "",
        "![Chart][chart]",
        "",
        "[chart]: https://example.com/chart-ref-sentinel.png",
      ].join("\n"),
      prose: "Build passed.",
      omittedFromLead: /chart-ref-sentinel|!\[/,
      omittedFromCollapsedHtml: /<img\b|chart-ref-sentinel/,
      presentInFullHtml: /<img\b/,
    },
    {
      name: "emphasized image nested inside a link",
      body: [
        "Build passed.",
        "",
        "[**![Chart](https://example.com/chart-nested-sentinel.png)**](https://example.com/results)",
      ].join("\n"),
      prose: "Build passed.",
      omittedFromLead: /chart-nested-sentinel|!\[/,
      omittedFromCollapsedHtml: /<img\b|chart-nested-sentinel/,
      presentInFullHtml: /<img\b[\s\S]*chart-nested-sentinel/,
    },
    {
      name: "four-backtick fence containing triple backticks",
      body: [
        "Build passed.",
        "",
        "````md",
        "```",
        "fourTickInsideSentinel();",
        "```",
        "````",
      ].join("\n"),
      prose: "Build passed.",
      omittedFromLead: /fourTickInsideSentinel/,
      omittedFromCollapsedHtml: /<pre|fourTickInsideSentinel/,
      presentInFullHtml: /fourTickInsideSentinel/,
    },
    {
      name: "four-space indented code block",
      body: [
        "Build passed.",
        "",
        "    const indentedCodeSentinel = 99;",
      ].join("\n"),
      prose: "Build passed.",
      omittedFromLead: /indentedCodeSentinel/,
      omittedFromCollapsedHtml: /<pre|indentedCodeSentinel/,
      presentInFullHtml: /<pre[\s\S]*indentedCodeSentinel/,
    },
  ];

  const flagsFocused = {
    enableAll: false,
    overrides: {
      [FOCUSED_INBOX_FLAG_ID]: true,
      [INBOX_TITLE_BAR_FLAG_ID]: true,
      [REPORT_BRIEFS_FLAG_ID]: false,
      [REPLY_BRIEFS_FLAG_ID]: false,
    },
  };
  const flagsOff = { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: false, [INBOX_TITLE_BAR_FLAG_ID]: true } };

  for (const tc of formattedCases) {
    for (const detail of ["concise", "detailed"] as const) {
      const preview = buildInboxWrittenPreview(tc.body, detail);
      const detailName = detail === "concise" ? "Concise preview" : "Detailed preview";
      assert.ok(preview.sentenceCount <= 2, `${tc.name} (${detail}) prose stays within sentence budget`);
      assert.equal(preview.shownSentenceCount, preview.sentenceCount, `${tc.name} (${detail}) omits no prose sentences`);
      assert.equal(preview.hasStructuredContent, true, `${tc.name} (${detail}) marks structured content`);
      assert.equal(preview.hasOverflow, true, `${tc.name} (${detail}) triggers overflow from formatted content alone`);
      assert.equal(preview.overflowLabel, `${detailName} · full formatted Markdown available`, `${tc.name} (${detail})`);
      assert.ok(preview.lead.includes(tc.prose), `${tc.name} (${detail}) keeps prose`);
      assert.doesNotMatch(preview.lead, tc.omittedFromLead, `${tc.name} (${detail}) omits formatted block from lead`);
    }

    // Collapsed ReportCard and ReplyCard under focused-inbox offer Show full text and omit the formatted block.
    const report = mkReport({ id: `r-fmt-${tc.name}`, title: tc.name, body: tc.body });
    const collapsedReport = renderToStaticMarkup(
      createElement(FeatureFlagsContext.Provider, { value: flagsFocused }, createElement(ReportCard, {
        report,
        open: true,
        ...reportCardProps(),
        now: 1,
      })),
    );
    assert.match(collapsedReport, /data-inbox-action="toggle-full-text"/, `${tc.name} report offers disclosure`);
    assert.match(collapsedReport, /Show full text/, `${tc.name} report offers Show full text`);
    assert.doesNotMatch(collapsedReport, tc.omittedFromCollapsedHtml, `${tc.name} report omits formatted block while collapsed`);

    const fullReport = renderToStaticMarkup(
      createElement(FeatureFlagsContext.Provider, { value: flagsOff }, createElement(ReportCard, {
        report,
        open: true,
        ...reportCardProps(),
        now: 1,
      })),
    );
    assert.match(fullReport, tc.presentInFullHtml, `${tc.name} full Markdown renders formatted block`);

    const collapsedReply = renderToStaticMarkup(
      createElement(FeatureFlagsContext.Provider, { value: flagsFocused }, createElement(ReplyCard, {
        reply: {
          id: `req-fmt-${tc.name}`,
          sessionId: "s-1",
          taskId: null,
          repository: null,
          author: { key: "session:s-1", name: "Finch", residentProfileId: null },
          text: tc.body,
          filedAt: 1000,
          truncated: false,
          playable: false,
          voiceId: "neural:default",
          channel: "voice" as const,
          followUpTaskId: null,
        },
        controls: {
          targetFor: () => ({ kind: "gone-no-repository" as const }),
          onReply: async () => null,
          onFollowUp: async () => null,
          onMarkRead: async () => null,
          onPlay: async () => null,
          onMute: async () => null,
          playing: () => null,
          voiceRevision: 0,
          playUnavailable: async () => null,
        },
      })),
    );
    assert.match(collapsedReply, /data-inbox-action="toggle-full-text"/, `${tc.name} reply offers disclosure`);
    assert.match(collapsedReply, /Show full text/, `${tc.name} reply offers Show full text`);
    assert.doesNotMatch(collapsedReply, tc.omittedFromCollapsedHtml, `${tc.name} reply omits formatted block while collapsed`);
  }
});

test("buildInboxWrittenPreview isolates overflow caused solely by excess URL or path references (3, 4, 5)", () => {
  const urlRefs = [
    "https://a.co/1",
    "https://a.co/2",
    "https://a.co/3",
    "https://a.co/4",
    "https://a.co/5",
  ];
  const pathRefs = [
    "src/a1.ts",
    "src/a2.ts",
    "src/a3.ts",
    "src/a4.ts",
    "src/a5.ts",
  ];

  const cases: Array<{ kind: "url" | "path"; refs: readonly string[]; count: 3 | 4 | 5 }> = [
    { kind: "url", refs: urlRefs, count: 3 },
    { kind: "url", refs: urlRefs, count: 4 },
    { kind: "url", refs: urlRefs, count: 5 },
    { kind: "path", refs: pathRefs, count: 3 },
    { kind: "path", refs: pathRefs, count: 4 },
    { kind: "path", refs: pathRefs, count: 5 },
  ];

  for (const tc of cases) {
    const items = tc.refs.slice(0, tc.count);
    const body = `Checked ${items.join(" ")} cleanly.`;
    for (const detail of ["concise", "detailed"] as const) {
      const detailName = detail === "concise" ? "Concise preview" : "Detailed preview";
      const preview = buildInboxWrittenPreview(body, detail);
      assert.equal(preview.sentenceCount, 1, `${tc.kind} count=${tc.count} (${detail}) single sentence`);
      assert.equal(preview.shownSentenceCount, 1, `${tc.kind} count=${tc.count} (${detail}) no omitted prose`);
      assert.equal(preview.hasStructuredContent, false, `${tc.kind} count=${tc.count} (${detail}) plain text only`);
      assert.equal(preview.lead, body, `${tc.kind} count=${tc.count} (${detail}) unclipped lead`);

      const retained = preview.references.map((ref) => (ref.kind === "url" ? ref.href : ref.label));
      const expectedRetained = items.slice(0, 4);
      assert.deepEqual(retained, expectedRetained, `${tc.kind} count=${tc.count} (${detail}) retained refs`);

      if (tc.count <= 4) {
        assert.equal(preview.hasOverflow, false, `${tc.kind} count=${tc.count} (${detail}) fits without disclosure`);
        assert.equal(preview.overflowLabel, null, `${tc.kind} count=${tc.count} (${detail}) no overflow label`);
      } else {
        assert.equal(preview.hasOverflow, true, `${tc.kind} count=5 (${detail}) fifth ref triggers disclosure`);
        assert.equal(
          preview.overflowLabel,
          `${detailName} · more text available`,
          `${tc.kind} count=5 (${detail}) overflow label`,
        );
      }
    }
  }
});

test("buildInboxWrittenPreview isolates the four-caveat limit (3, 4, 5 caveats) and keeps the fifth available in full text", () => {
  const lead = [
    "Completed the release verification pass.",
    "Primary services booted cleanly.",
  ];
  const caveats = [
    "Warning: caveat-alpha check timed out during staging.",
    "Error: caveat-beta migration failed on shard two.",
    "Caveat: caveat-gamma fixture remains unverified.",
    "Blocked: caveat-delta sign-off waits on review.",
    "Caution: caveat-epsilon cleanup still needs manual retry.",
  ];

  const flagsFocused = {
    enableAll: false,
    overrides: {
      [FOCUSED_INBOX_FLAG_ID]: true,
      [INBOX_TITLE_BAR_FLAG_ID]: true,
      [REPORT_BRIEFS_FLAG_ID]: false,
      [REPLY_BRIEFS_FLAG_ID]: false,
    },
  };
  const flagsOff = { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: false, [INBOX_TITLE_BAR_FLAG_ID]: true } };

  for (const count of [3, 4, 5] as const) {
    const body = [...lead, ...caveats.slice(0, count)].join(" ");
    const preview = buildInboxWrittenPreview(body, "concise");
    const expectedCaveats = caveats.slice(0, Math.min(count, 4));
    assert.equal(preview.shownSentenceCount, 2, `count=${count} keeps 2-sentence lead`);
    assert.deepEqual(preview.exceptions, expectedCaveats, `count=${count} retains exact caveats up to 4`);
    assert.equal(preview.hasOverflow, true, `count=${count} offers full text`);

    const report = mkReport({ id: `r-cav-${count}`, title: `Caveats ${count}`, body });
    const collapsed = renderToStaticMarkup(
      createElement(FeatureFlagsContext.Provider, { value: flagsFocused }, createElement(ReportCard, {
        report,
        open: true,
        ...reportCardProps(),
        now: 1,
      })),
    );
    for (const kept of expectedCaveats) {
      assert.ok(collapsed.includes(kept), `count=${count} collapsed card shows ${kept}`);
    }
    assert.match(collapsed, /data-inbox-action="toggle-full-text"/, `count=${count} offers Show full text`);
    if (count === 5) {
      assert.ok(!collapsed.includes("caveat-epsilon"), "fifth caveat is omitted from collapsed preview");
      const full = renderToStaticMarkup(
        createElement(FeatureFlagsContext.Provider, { value: flagsOff }, createElement(ReportCard, {
          report,
          open: true,
          ...reportCardProps(),
          now: 1,
        })),
      );
      assert.ok(full.includes("caveat-epsilon"), "fifth caveat remains available in full text");
    }
  }
});

test("buildInboxWrittenPreview surfaces caveats beyond a clipped lead cutoff and preserves explicit Markdown link destinations", () => {
  // 1. Long first sentence (>280 chars) with a successful opening and a blocker beyond the cutoff.
  const clippedSentence =
    "Completed the database schema verification pass and confirmed primary table reads, index selectivity, " +
    "and checkpoint latency across every staging shard during the automated overnight verification sweep " +
    "with clean throughput numbers across all baseline workloads; however, rollback is blocked by a locked replica.";
  assert.ok(clippedSentence.length > 280);
  const clippedPreview = buildInboxWrittenPreview(clippedSentence, "concise");
  assert.equal(clippedPreview.shownSentenceCount, 1);
  assert.equal(clippedPreview.hasOverflow, true);
  assert.equal(clippedPreview.lead.endsWith("…"), true);
  assert.ok(!clippedPreview.lead.includes("rollback is blocked"), "blocker is beyond the clipped lead cutoff");
  assert.ok(
    clippedPreview.exceptions.some((item) => /rollback is blocked by a locked replica/i.test(item)),
    "omitted blocker from clipped lead is surfaced in exceptions",
  );

  // 1b. Long first sentence starting with "Warning:" (before cutoff) whose consequence appears
  //     beyond the 280-char cutoff still surfaces the trailing constraint in Caveats.
  const earlyWarningClipped =
    "Warning: automated verification checks passed across all staging clusters, cache warmup finished cleanly, " +
    "latency stayed well within budget across every primary endpoint, and schema checks completed without errors " +
    "across every shard in the rollout pipeline, so production must stay on the old build.";
  assert.ok(earlyWarningClipped.length > 280);
  const earlyWarningClippedPreview = buildInboxWrittenPreview(earlyWarningClipped, "concise");
  assert.ok(earlyWarningClippedPreview.lead.startsWith("Warning:"));
  assert.ok(!earlyWarningClippedPreview.lead.includes("production must stay on the old build"));
  assert.ok(
    earlyWarningClippedPreview.exceptions.some((item) => /production must stay on the old build/i.test(item)),
    "consequence beyond cutoff surfaces even when Warning: appeared before cutoff",
  );

  // 1c. Long first sentence with neutral opening (>280 chars), a concrete failure ~40 chars after
  //     the cutoff, and >220 chars of neutral trailing detail still surfaces the failure in Caveats.
  const clippedMidFailure =
    "Completed the database schema verification pass and confirmed primary table reads, index selectivity, " +
    "and checkpoint latency across every staging shard during the automated overnight verification sweep " +
    "with clean throughput numbers across all baseline workloads during staging; after checking shard nine, " +
    "the migration failed on the replica lock, and subsequent telemetry collectors recorded nominal disk I/O, " +
    "normal memory headroom, steady CPU utilization, clean network packet counters, routine rotation metrics, " +
    "and archived diagnostic bundles for ordinary weekly housekeeping.";
  const clippedMidPreview = buildInboxWrittenPreview(clippedMidFailure, "concise");
  assert.ok(!clippedMidPreview.lead.includes("the migration failed"), "failure is beyond clipped lead cutoff");
  assert.equal(clippedMidPreview.exceptions.length, 1);
  assert.ok(clippedMidPreview.exceptions[0]!.length <= 220);
  assert.match(clippedMidPreview.exceptions[0]!, /the migration failed/i);
  const clippedMidCard = renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: true, [INBOX_TITLE_BAR_FLAG_ID]: true } } },
      createElement(ReportCard, {
        report: mkReport({ id: "r-clipped-mid-fail", title: "Clipped mid failure", body: clippedMidFailure }),
        open: true,
        ...reportCardProps(),
        now: 1,
      }),
    ),
  );
  assert.match(clippedMidCard, /the migration failed/i, "collapsed card Caveats shows failure after clipped lead");

  // 2. Long caveat sentences after a two-sentence Concise lead (>220 chars of happy checks before
  //    the late blocker or constraint, including ones starting with an early "Warning:") keep the
  //    actual failure/constraint visible in Caveats and in the collapsed ReportCard.
  const flagsFocused = {
    enableAll: false,
    overrides: {
      [FOCUSED_INBOX_FLAG_ID]: true,
      [INBOX_TITLE_BAR_FLAG_ID]: true,
      [REPORT_BRIEFS_FLAG_ID]: false,
      [REPLY_BRIEFS_FLAG_ID]: false,
    },
  };
  for (const [label, thirdSentence, expectedFailure] of [
    [
      "late however + blocker",
      "All staging migrations ran cleanly across shards one through twelve with stable read latencies, " +
        "healthy cache hit rates, verified schema checksums, and green integration metrics across every " +
        "worker pool in the cluster during the verification sweep; however, rollback is blocked by a locked replica.",
      /rollback is blocked by a locked replica/i,
    ],
    [
      "early Warning: + late blocker",
      "Warning: all staging migrations ran cleanly across shards one through twelve with stable read latencies, " +
        "healthy cache hit rates, verified schema checksums, and green integration metrics across every " +
        "worker pool in the cluster during the sweep; rollback is blocked by a locked replica.",
      /rollback is blocked by a locked replica/i,
    ],
    [
      "early Warning: + late constraint",
      "Warning: all staging migrations ran cleanly across shards one through twelve with stable read latencies, " +
        "healthy cache hit rates, verified schema checksums, and green integration metrics across every " +
        "worker pool in the cluster during the sweep, so production must stay on the old build.",
      /production must stay on the old build/i,
    ],
    [
      "early Warning: + early strong keyword (manual) + late consequence",
      "Warning: manual review covered the migration plan, staging rollout, cache invalidation, " +
        "fixture verification, smoke suite, telemetry checks, and deployment checklist across " +
        "every primary shard in the cluster, so production remains on the old build.",
      /production remains on the old build/i,
    ],
    [
      "two separated strong matches (early failed + late manual)",
      "Warning: production promotion failed; staging telemetry collectors recorded nominal disk I/O, " +
        "steady CPU utilization, normal memory headroom, clean network counters, verified checksums, " +
        "archived logs, and baseline throughput metrics across all clusters before manual log archival is scheduled for Friday.",
      /production promotion failed/i,
    ],
    [
      "early soft keyword (manual) + interior hard failure + long neutral trailer",
      "Warning: manual review covered the migration plan, staging rollout, cache invalidation, " +
        "fixture verification, smoke suite, telemetry checks, index scans, and baseline throughput " +
        "verification across all twelve staging clusters; production promotion failed on replica lock, " +
        "and subsequent telemetry collectors recorded nominal disk I/O, normal memory headroom, " +
        "steady CPU utilization, clean network packet counters, routine rotation metrics, and archived " +
        "diagnostic bundles for ordinary weekly housekeeping.",
      /production promotion failed/i,
    ],
  ] as const) {
    const body = ["Completed the staging deployment pass.", "All primary pods booted cleanly.", thirdSentence].join(" ");
    const preview = buildInboxWrittenPreview(body, "concise");
    assert.equal(preview.exceptions.length, 1, label);
    assert.ok(preview.exceptions[0]!.length <= 220, label);
    assert.match(preview.exceptions[0]!, expectedFailure, label);
    if (label.includes("early strong keyword")) {
      assert.match(preview.exceptions[0]!, /manual/i, `${label} keeps early failure context too`);
      const listLine = inboxListPreview(body, "concise", "Staging deployment");
      assert.ok(listLine && listLine.length <= 120, `${label} list preview stays within budget`);
      assert.match(listLine ?? "", /old build/i, `${label} list preview preserves trailing consequence`);
    }
    if (label.includes("two separated strong matches")) {
      assert.match(preview.exceptions[0]!, /manual log archival is scheduled for Friday/i, `${label} keeps later match too`);
      const listLine = inboxListPreview(body, "concise", "Staging deployment");
      assert.ok(listLine && listLine.length <= 120, `${label} list preview stays within budget`);
      assert.match(listLine ?? "", /promotion failed/i, `${label} list preview keeps early failure`);
      assert.match(listLine ?? "", /Friday/i, `${label} list preview keeps trailing clause`);
    }
    if (label.includes("interior hard failure")) {
      const listLine = inboxListPreview(body, "concise", "Staging deployment");
      assert.ok(listLine && listLine.length <= 120, `${label} list preview stays within budget`);
      assert.match(listLine ?? "", /production promotion failed/i, `${label} list preview keeps interior hard failure`);
    }
    const collapsed = renderToStaticMarkup(
      createElement(FeatureFlagsContext.Provider, { value: flagsFocused }, createElement(ReportCard, {
        report: mkReport({ id: `r-late-${label}`, title: label, body }),
        open: true,
        ...reportCardProps(),
        now: 1,
      })),
    );
    assert.match(collapsed, expectedFailure, `${label} rendered in collapsed card Caveats`);
  }

  // 3. Explicit inline and reference-style Markdown links decode entities (&amp;), preserve balanced
  //    parentheses and valid trailing punctuation, ignore links inside fenced code blocks, and keep
  //    bare-URL prose cleanup separate.
  const linkBody = [
    "Completed the deployment verification pass across staging and production.",
    "All primary health checks are green.",
    "Follow [Runbook](https://example.com/runbook?env=prod&amp;mode=verify), [OpsGuide][ops], [ProdRunbook](https://example.com/Runbook_(production)), and [Verification](https://example.com/check?state=ready!) for details.",
    "",
    "[ops]: https://example.com/ops-guide",
    "",
    "```md",
    "[ExampleInCode](https://example.com/in-code) and https://example.com/bare-in-code",
    "```",
  ].join("\n");
  const linkPreview = buildInboxWrittenPreview(linkBody, "concise");
  assert.equal(linkPreview.hasOverflow, true);
  assert.deepEqual(linkPreview.references, [
    { kind: "url", label: "Runbook", href: "https://example.com/runbook?env=prod&mode=verify" },
    { kind: "url", label: "OpsGuide", href: "https://example.com/ops-guide" },
    { kind: "url", label: "ProdRunbook", href: "https://example.com/Runbook_(production)" },
    { kind: "url", label: "Verification", href: "https://example.com/check?state=ready!" },
  ]);
  assert.ok(!linkPreview.references.some((ref) => ref.kind === "url" && ref.href.includes("in-code")));

  const bareParenPreview = buildInboxWrittenPreview(
    "One. Two. Details (see https://example.com/notes_(v2).).",
    "concise",
  );
  assert.deepEqual(bareParenPreview.references, [
    { kind: "url", label: "https://example.com/notes_(v2)", href: "https://example.com/notes_(v2)" },
  ]);

  const renderedLinks = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsFocused }, createElement(ReportCard, {
      report: mkReport({ id: "r-links", title: "Link fidelity", body: linkBody }),
      open: true,
      ...reportCardProps(),
      now: 1,
    })),
  );
  assert.ok(
    renderedLinks.includes('href="https://example.com/runbook?env=prod&amp;mode=verify"'),
    "rendered preview link decodes Markdown &amp; before HTML encoding (no double-escaped &amp;amp;)",
  );
  assert.ok(
    renderedLinks.includes('href="https://example.com/ops-guide"'),
    "rendered preview link resolves reference-style Markdown links",
  );
  assert.ok(
    !renderedLinks.includes("&amp;amp;"),
    "rendered preview link never sends amp;mode as a query parameter",
  );
  assert.ok(
    renderedLinks.includes('href="https://example.com/Runbook_(production)"'),
    "rendered preview link preserves balanced parentheses",
  );
  assert.ok(
    renderedLinks.includes('href="https://example.com/check?state=ready!"'),
    "rendered preview link preserves explicit trailing punctuation",
  );

  // 4. First Markdown link definition wins even when empty (`<>`) or non-HTTP(S); never falls
  //    through to a second definition for the same identifier.
  const firstDefWinsBody = [
    "Completed deployment checks.",
    "Primary nodes are healthy.",
    "See [Ops][ops] and [Bad][bad] and [Valid][valid] for details.",
    "",
    "[ops]: <>",
    "[ops]: https://example.com/other",
    "[bad]: javascript:alert(1)",
    "[bad]: https://example.com/fallback",
    "[valid]: https://example.com/valid-first",
    "[valid]: https://example.com/valid-second",
  ].join("\n");
  const firstDefPreview = buildInboxWrittenPreview(firstDefWinsBody, "concise");
  assert.deepEqual(firstDefPreview.references, [
    { kind: "url", label: "Valid", href: "https://example.com/valid-first" },
  ]);
  const flagsOff = { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: false, [INBOX_TITLE_BAR_FLAG_ID]: true } };
  const collapsedFirstDef = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsFocused }, createElement(ReportCard, {
      report: mkReport({ id: "r-first-def", title: "First def", body: firstDefWinsBody }),
      open: true,
      ...reportCardProps(),
      now: 1,
    })),
  );
  const fullFirstDef = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsOff }, createElement(ReportCard, {
      report: mkReport({ id: "r-first-def", title: "First def", body: firstDefWinsBody }),
      open: true,
      ...reportCardProps(),
      now: 1,
    })),
  );
  for (const forbidden of ["https://example.com/other", "https://example.com/fallback", "https://example.com/valid-second"]) {
    assert.ok(!collapsedFirstDef.includes(forbidden), `collapsed preview excludes shadowed definition ${forbidden}`);
    assert.ok(!fullFirstDef.includes(forbidden), `full Markdown excludes shadowed definition ${forbidden}`);
  }
  assert.ok(collapsedFirstDef.includes('href="https://example.com/valid-first"'));
  assert.ok(fullFirstDef.includes('href="https://example.com/valid-first"'));

  // 5. Links inside a hidden GFM table do not consume the 4-URL preview reference budget, so a
  //    prose link following a link-heavy table stays visible in collapsed References.
  const tableThenProseLinkBody = [
    "Completed the cluster audit.",
    "",
    "| Shard | Link |",
    "| --- | --- |",
    "| s1 | [Shard 1](https://example.com/tbl-1) |",
    "| s2 | [Shard 2](https://example.com/tbl-2) |",
    "| s3 | [Shard 3](https://example.com/tbl-3) |",
    "| s4 | [Shard 4](https://example.com/tbl-4) |",
    "",
    "Follow the [Rollback Runbook](https://example.com/rollback) before promoting.",
  ].join("\n");
  const tableBudgetPreview = buildInboxWrittenPreview(tableThenProseLinkBody, "concise");
  assert.equal(tableBudgetPreview.hasStructuredContent, true);
  assert.equal(tableBudgetPreview.hasOverflow, true);
  assert.deepEqual(tableBudgetPreview.references, [
    { kind: "url", label: "Rollback Runbook", href: "https://example.com/rollback" },
  ]);

  // 6. Relative file-path destinations on inline and reference-style Markdown links surface as path
  //    references even when their sentence is omitted by Concise mode, preserving root-level
  //    filenames (`package.json`) and punctuation-bearing paths (`fixtures/case.json)`).
  const fileLinkBody = [
    "Completed parser verification.",
    "All test fixtures passed.",
    "See [the parser](src/server/parser.ts), [manifest](package.json), [fixture](<fixtures/case.json)>), and [the preview][prev] for implementation details.",
    "",
    "[prev]: src/shared/inbox/preview.ts#L1-L20",
  ].join("\n");
  const fileLinkPreview = buildInboxWrittenPreview(fileLinkBody, "concise");
  assert.equal(fileLinkPreview.hasOverflow, true);
  assert.ok(!fileLinkPreview.lead.includes("the parser"));
  assert.deepEqual(fileLinkPreview.references, [
    { kind: "path", label: "src/server/parser.ts" },
    { kind: "path", label: "package.json" },
    { kind: "path", label: "fixtures/case.json)" },
    { kind: "path", label: "src/shared/inbox/preview.ts#L1-L20" },
  ]);

  // 6b. Explicit Markdown file destinations containing spaces (both inline and reference-style)
  //     are preserved in collapsed References.
  const spacedFileBody = [
    "Completed release prep.",
    "Primary artifacts are signed.",
    "Read [release notes](<docs/Release Notes.md>) and [checklist][notes] before shipping.",
    "",
    "[notes]: <docs/Launch Checklist.md>",
  ].join("\n");
  const spacedFilePreview = buildInboxWrittenPreview(spacedFileBody, "concise");
  assert.equal(spacedFilePreview.hasOverflow, true);
  assert.deepEqual(spacedFilePreview.references, [
    { kind: "path", label: "docs/Release Notes.md" },
    { kind: "path", label: "docs/Launch Checklist.md" },
  ]);

  // 7. Inbox list selects caveats against its own final displayed lead budget:
  //    (a) a failure fitting inside the 280-char detail lead but past the 120-char list cutoff;
  //    (b) a failure in sentence 2 fitting in the 120-char provisional lead when sentence 3 triggers
  //        the shorter 45%-head two-part layout;
  //    (c) a failure after char 54 of sentence 1 when sentence 2 triggers the shorter 45%-head layout.
  const listCutoffBody = [
    "Completed the full database schema audit and confirmed primary table reads, index selectivity, and checkpoint latency across every staging shard.",
    "Production promotion failed.",
  ].join(" ");
  assert.ok(listCutoffBody.length < 280, "fits inside Concise detail lead");
  const detailFit = buildInboxWrittenPreview(listCutoffBody, "concise");
  assert.equal(detailFit.shownSentenceCount, 2);
  assert.ok(detailFit.lead.includes("Production promotion failed."));
  assert.deepEqual(detailFit.exceptions, []);
  const listCutoffLine = inboxListPreview(listCutoffBody, "concise", "Schema audit");
  assert.ok(listCutoffLine && listCutoffLine.length <= 120, "list snippet fits within 120-char budget");
  assert.match(listCutoffLine ?? "", /Production promotion failed/, "list snippet surfaces failure omitted past 120-char list cutoff");

  const listReclipSecondSentenceBody = [
    "Completed the nightly verification sweep across staging clusters.",
    "Production promotion failed.",
    "Warning: manual log archival is scheduled after the weekend maintenance window finishes.",
  ].join(" ");
  assert.ok(listReclipSecondSentenceBody.slice(0, 95).includes("Production promotion failed."));
  const listReclipSecondLine = inboxListPreview(listReclipSecondSentenceBody, "concise", "Nightly sweep");
  assert.ok(listReclipSecondLine && listReclipSecondLine.length <= 120, "two-part list snippet stays within 120 chars");
  assert.match(listReclipSecondLine ?? "", /Production promotion failed/, "reclipping to 45% head preserves sentence-2 failure over later archival warning");

  const listReclipFirstSentenceBody = [
    "Completed the nightly staging verification sweep and production promotion failed.",
    "Warning: log archival needs review after the cluster finishes rotating logs.",
  ].join(" ");
  const listReclipFirstLine = inboxListPreview(listReclipFirstSentenceBody, "concise", "Nightly sweep");
  assert.ok(listReclipFirstLine && listReclipFirstLine.length <= 120, "two-part list snippet stays within 120 chars");
  assert.match(listReclipFirstLine ?? "", /production promotion failed/i, "reclipping sentence 1 to 54 chars preserves its failure over later archival warning");
  assert.ok(!renderedLinks.includes("https://example.com/in-code"), "fenced code links are excluded from References");
});

test("buildInboxWrittenPreview preserves negations, dry-run/scope qualifications, and operational-target clauses after positive leads", () => {
  const flagsFocused = {
    enableAll: false,
    overrides: {
      [FOCUSED_INBOX_FLAG_ID]: true,
      [INBOX_TITLE_BAR_FLAG_ID]: true,
      [REPORT_BRIEFS_FLAG_ID]: false,
      [REPLY_BRIEFS_FLAG_ID]: false,
    },
  };

  const qualificationCases: Array<{ name: string; qualification: string; pattern: RegExp }> = [
    {
      name: "explicit negation (Inspector dry-run report)",
      qualification: "No production changes were applied.",
      pattern: /No production changes were applied\./,
    },
    {
      name: "dry-run qualification",
      qualification: "This ran as a dry run against staging.",
      pattern: /dry run/i,
    },
    {
      name: "negative contraction",
      qualification: "Artifacts weren't promoted to the live cluster.",
      pattern: /weren(?:'|&#x27;)t promoted/i,
    },
    {
      name: "scope restriction",
      qualification: "Only staging received the new build.",
      pattern: /Only staging received/i,
    },
    {
      name: "state retention",
      qualification: "Production remains on v2.3.",
      pattern: /remains on v2\.3/i,
    },
    {
      name: "operational target with no negative keywords after positive lead",
      qualification: "Live users are served by cluster B.",
      pattern: /Live users are served by cluster B/i,
    },
    {
      name: "rollout qualification with no negative keywords after positive lead",
      qualification: "Rollout starts tomorrow morning.",
      pattern: /Rollout starts tomorrow morning/i,
    },
  ];

  for (const tc of qualificationCases) {
    const body = `The deployment succeeded. The checks passed. ${tc.qualification}`;
    const preview = buildInboxWrittenPreview(body, "concise");
    assert.equal(preview.shownSentenceCount, 2, tc.name);
    assert.equal(preview.hasOverflow, true, tc.name);
    assert.ok(
      preview.exceptions.some((item) => tc.pattern.test(item)),
      `${tc.name} surfaces qualification in Caveats`,
    );

    const collapsed = renderToStaticMarkup(
      createElement(FeatureFlagsContext.Provider, { value: flagsFocused }, createElement(ReportCard, {
        report: mkReport({ id: `r-qual-${tc.name}`, title: "Deployment", body }),
        open: true,
        ...reportCardProps(),
        now: 1,
      })),
    );
    assert.match(collapsed, tc.pattern, `${tc.name} renders qualification inside collapsed ReportCard`);

    const listLine = inboxListPreview(body, "concise", "Deployment");
    assert.ok(listLine && listLine.length <= 120, `${tc.name} list preview stays bounded`);
    assert.match(listLine ?? "", tc.pattern, `${tc.name} list preview surfaces qualification`);
  }

  // Clipped long positive lead ending with a negation still surfaces the qualification.
  const clippedDryRun =
    "The deployment succeeded across all staging shards and confirmed health checks, index selectivity, " +
    "cache warmup, schema validation, and baseline latency metrics across every worker pool during the " +
    "automated overnight verification sweep across the cluster; no production changes were applied.";
  assert.ok(clippedDryRun.length > 280);
  const clippedDryRunPreview = buildInboxWrittenPreview(clippedDryRun, "concise");
  assert.ok(!clippedDryRunPreview.lead.includes("no production changes were applied"));
  assert.ok(
    clippedDryRunPreview.exceptions.some((item) => /no production changes were applied/i.test(item)),
    "clipped positive lead preserves omitted negation in Caveats",
  );

  // List-row priority: hard failure > negation/dry-run > soft action.
  const negationOverSoftBody =
    "The deployment succeeded. The checks passed. Warning: manual log archival is scheduled for Friday. No production changes were applied.";
  const negationList = inboxListPreview(negationOverSoftBody, "concise", "Deployment");
  assert.match(negationList ?? "", /No production changes were applied/, "negation takes priority over soft archival warning in list row");

  const failureOverNegationBody =
    "The deployment finished staging checks. The smoke suite passed. No production changes were applied. Production promotion failed.";
  const failureList = inboxListPreview(failureOverNegationBody, "concise", "Deployment");
  assert.match(failureList ?? "", /Production promotion failed/, "hard failure still takes priority over negation in list row");

  // Neutral additive sentences do not falsely trigger Caveats.
  const neutralBody = "The probe passed. Every unit check finished cleanly. Staging smoke verification ran across all shards.";
  const neutralPreview = buildInboxWrittenPreview(neutralBody, "concise");
  assert.deepEqual(neutralPreview.exceptions, [], "neutral additive sentence stays out of Caveats");

  // Regression (#17): when the 38% list head clips off the positive lead word ("succeeded"),
  // inboxListPreview must not throw and still surfaces the operational-target caveat.
  const longPositiveOpBody =
    "After checking every worker pool and verifying the staging deployment, the release succeeded. Live users are served by cluster B.";
  const longPositiveOpList = inboxListPreview(longPositiveOpBody, "concise", "Deployment");
  assert.ok(longPositiveOpList && longPositiveOpList.length <= 120, "reselected list row stays bounded without throwing");
  assert.match(longPositiveOpList ?? "", /Live users are served by cluster B/i, "operational caveat survives 38% head clip");

  // Regression (#16): negated failure mentions ("No errors were found") must not beat affirmative
  // hard failures ("Production promotion failed") in list-row selection.
  const negatedThenHardBody =
    "After checking every worker pool and verifying the staging deployment, the release succeeded. The checks passed. No errors were found. Production promotion failed.";
  const negatedThenHardList = inboxListPreview(negatedThenHardBody, "concise", "Deployment");
  assert.match(negatedThenHardList ?? "", /Production promotion failed/, "affirmative hard failure beats negated failure mention");

  // Regression (#2): GFM strikethrough (`~~...~~`) withdrawn text is excluded from plain-text
  // previews and references while keeping full strikethrough Markdown behind Show full text.
  const strikeBody = "~~Production promotion passed. See https://example.com/old-link.~~ Production promotion failed. Roll back now.";
  const strikePreview = buildInboxWrittenPreview(strikeBody, "concise");
  assert.equal(strikePreview.hasStructuredContent, true);
  assert.equal(strikePreview.hasOverflow, true);
  assert.ok(!strikePreview.lead.includes("Production promotion passed"), "withdrawn statement omitted from preview lead");
  assert.ok(strikePreview.lead.includes("Production promotion failed"), "active outcome preserved in preview lead");
  assert.deepEqual(strikePreview.references, [], "links inside withdrawn strikethrough omitted from References");

  // Regression (#3): a long warning with only a discourse marker (no hard/soft keywords) keeps
  // both the opening instruction and trailing context in Caveats.
  const discourseOnlyWarning =
    "Completed the build pass. Artifacts are signed. " +
    "Warning: Hold off on promoting the container image across shards one through twelve while " +
    "baseline latency telemetry, index cardinality checks, cache warmup histograms, and canary " +
    "connection pool gauges finish settling during the overnight window.";
  const discoursePreview = buildInboxWrittenPreview(discourseOnlyWarning, "concise");
  assert.equal(discoursePreview.exceptions.length, 1);
  assert.ok(discoursePreview.exceptions[0]!.length <= 220);
  assert.match(discoursePreview.exceptions[0]!, /Warning: Hold off on promoting/i, "keeps opening warning instruction");
  assert.match(discoursePreview.exceptions[0]!, /overnight window/i, "keeps trailing context");
});

test("inbox.writtenDetail defaults to concise, preserves sibling categories on partial writes, and survives backups/restore", () => {
  assert.equal(getUiConfig().inbox.writtenDetail, "concise");
  assert.equal(UiConfigSchema.parse({ inbox: { writtenDetail: "future-mode" } }).inbox.writtenDetail, "concise");
  assert.equal(UiConfigPatchSchema.safeParse({ inbox: { writtenDetail: "future-mode" } }).success, false);

  // Preserve saved legacy Voice & Report preferences (including nondefault spoken answer length) and one-time reportsInInbox migration.
  setVoiceConfig({
    spokenReplies: {
      replyFiling: "always",
      replyScope: "voice-and-cued",
      replyRetentionDays: 3,
      answerLength: "extended",
    },
  });
  setUiConfig({ alerts: { ...getUiConfig().alerts, reportsInInbox: false } });
  assert.equal(seedInboxCategories(true), true);
  assert.equal(getUiConfig().inbox.categories.reports, false);

  // Partial writtenDetail update keeps categories intact.
  setUiConfig({ inbox: { writtenDetail: "detailed" } });
  assert.equal(getUiConfig().inbox.writtenDetail, "detailed");
  assert.equal(getUiConfig().inbox.categories.reports, false);
  assert.equal(getUiConfig().inbox.categories.stuck, true);

  // Partial category update keeps writtenDetail and other categories intact.
  setUiConfig({ inbox: { categories: { stuck: false } } });
  assert.equal(getUiConfig().inbox.writtenDetail, "detailed");
  assert.equal(getUiConfig().inbox.categories.reports, false);
  assert.equal(getUiConfig().inbox.categories.stuck, false);

  // Saved Voice preferences and nondefault spoken answer length stay untouched across writtenDetail edits.
  assert.equal(getVoiceConfig().spokenReplies.replyFiling, "always");
  assert.equal(getVoiceConfig().spokenReplies.replyScope, "voice-and-cued");
  assert.equal(getVoiceConfig().spokenReplies.replyRetentionDays, 3);
  assert.equal(getVoiceConfig().spokenReplies.answerLength, "extended");

  // Backup capture carries writtenDetail; restoring an older snapshot without writtenDetail defaults only the missing key.
  const captured = captureSettingsConfig().find((entry) => entry.domain === "ui");
  assert.ok(captured);
  assert.equal((captured.payload as { inbox: { writtenDetail: string } }).inbox.writtenDetail, "detailed");

  const olderUi = settingPayloadForEntry(APP_CONFIG_ENTRIES.ui, getUiConfig()) as Record<string, unknown>;
  const legacyPayload = {
    ...olderUi,
    inbox: { categories: { ...(olderUi.inbox as { categories: Record<string, boolean> }).categories, pipelines: false } },
  };
  const merged = mergeSettingPayload(APP_CONFIG_ENTRIES.ui, getUiConfig(), legacyPayload) as {
    inbox: { writtenDetail: string; categories: { pipelines: boolean; reports: boolean } };
  };
  assert.equal(merged.inbox.writtenDetail, "concise");
  assert.equal(merged.inbox.categories.pipelines, false);
  assert.equal(merged.inbox.categories.reports, false);
});

test("real SettingsBackupService.restore reconciles in-memory UI config and Report guidance style", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  setUiConfig({ inbox: { writtenDetail: "detailed", categories: { stuck: false } } });
  assert.equal(getUiConfig().inbox.writtenDetail, "detailed");
  assert.equal(getUiConfig().inbox.categories.stuck, false);

  const backupStore = new SettingsBackupStore(join(home, "phase1-restore-snapshots"));
  const service = new SettingsBackupService(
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
  const saved = await service.ensureDailySnapshot();
  assert.equal(saved.status, "ready");

  // Mutate both writtenDetail and the nondefault category away from the snapshot.
  setUiConfig({ inbox: { writtenDetail: "concise", categories: { stuck: true } } });
  assert.equal(getUiConfig().inbox.writtenDetail, "concise");
  assert.equal(getUiConfig().inbox.categories.stuck, true);
  assert.equal(readReportGuidance().style, effectiveReportStyle("concise"));

  // Restoring the real snapshot reconciles the in-memory UI cache and Report guidance style.
  const restored = await service.restore(saved.snapshot.id, saved.snapshot.digest);
  assert.equal(restored.status, "restored");
  if (restored.status === "restored") assert.deepEqual(restored.warnings, []);
  assert.equal(getUiConfig().inbox.writtenDetail, "detailed");
  assert.equal(getUiConfig().inbox.categories.stuck, false);
  assert.equal(readReportGuidance().writtenDetail, "detailed");
  assert.equal(readReportGuidance().style, effectiveReportStyle("detailed"));
});

test("PUT /api/ui/config and restore route enforce focused-inbox gate and operator-only access for writtenDetail", async () => {
  const app = buildTestApp();

  // Flag off: writing writtenDetail is refused with 404.
  const offRes = await app.request("/api/ui/config", {
    method: "PUT",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ inbox: { writtenDetail: "detailed" } }),
  });
  assert.equal(offRes.status, 404);
  assert.equal(getUiConfig().inbox.writtenDetail, "concise");

  // Flag on: operator write succeeds, agent/foreman write is 403, restore by agent is 403.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });

  const agentWrite = await app.request("/api/ui/config", {
    method: "PUT",
    headers: { ...LOOPBACK, "content-type": "application/json", "x-mission-operation-actor": "agent" },
    body: JSON.stringify({ inbox: { writtenDetail: "detailed" } }),
  });
  assert.equal(agentWrite.status, 403);
  assert.equal(getUiConfig().inbox.writtenDetail, "concise");

  const foremanWrite = await app.request("/api/ui/config", {
    method: "PUT",
    headers: { ...LOOPBACK, "content-type": "application/json", "x-mission-operation-actor": "foreman" },
    body: JSON.stringify({ inbox: { writtenDetail: "detailed" } }),
  });
  assert.equal(foremanWrite.status, 403);
  assert.equal(getUiConfig().inbox.writtenDetail, "concise");

  const agentRestore = await app.request("/api/settings-backups/2026-01-01/restore", {
    method: "POST",
    headers: { ...LOOPBACK, "content-type": "application/json", "x-mission-operation-actor": "agent" },
    body: JSON.stringify({ expectedDigest: "abc", requestId: "req-1" }),
  });
  assert.equal(agentRestore.status, 403);

  const operatorWrite = await app.request("/api/ui/config", {
    method: "PUT",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ inbox: { writtenDetail: "detailed" } }),
  });
  assert.equal(operatorWrite.status, 200);
  assert.equal(getUiConfig().inbox.writtenDetail, "detailed");
});

test("session settings allow find and get for ui.inbox.writtenDetail while focused-inbox is on, and refuse writes as protected", () => {
  const neverWrite = (): never => assert.fail("protected setting must never write");
  const catalog = () => [
    ...baseSessionSettings,
    ...typedSettings({
      harnesses: neverWrite, foreman: neverWrite, inspector: neverWrite, llm: neverWrite, shipping: neverWrite,
      skills: neverWrite, cost: neverWrite, costDashboard: neverWrite, worktrees: neverWrite, storageLimits: neverWrite, backups: neverWrite,
      workflows: neverWrite,
    })(),
    ...specializedSettings({ away: neverWrite, repoIndex: neverWrite }),
  ];

  // Flag off: unavailable.
  const hidden = dispatchSetting({ operation: "get", key: "ui.inbox.writtenDetail" }, catalog(), () => null);
  assert.equal(hidden.ok, false);
  if (!hidden.ok) assert.equal(hidden.error, "unknown_key");

  // Flag on (even with inbox-title-bar off): find and get work, set is protected.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled: false });

  const found = dispatchSetting({ operation: "find", query: "written detail" }, catalog(), () => null);
  assert.ok(found.ok && found.operation === "find", "find must return ok with operation find");
  assert.ok(found.matches.some((m) => m.key === "ui.inbox.writtenDetail"));

  const read = dispatchSetting({ operation: "get", key: "ui.inbox.writtenDetail" }, catalog(), () => null);
  assert.ok(read.ok && read.operation === "get", "get must return ok with operation get");
  assert.equal(read.value, "concise");
  assert.deepEqual(read.choices, [
    { value: "concise", label: "concise" },
    { value: "detailed", label: "detailed" },
  ]);

  // Both changing and writing the same value are refused as protected.
  for (const value of ["detailed", "concise"]) {
    const refused = dispatchSetting({ operation: "set", key: "ui.inbox.writtenDetail", value }, catalog(), () => null);
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.equal(refused.error, "protected");
      assert.match(refused.hint ?? "", /Settings > Inbox/);
    }
  }

  // Category controls stay unavailable while inbox-title-bar is off.
  const catHidden = dispatchSetting({ operation: "get", key: "ui.inbox.categories.reports" }, catalog(), () => null);
  assert.equal(catHidden.ok, false);
  if (!catHidden.ok) assert.equal(catHidden.error, "unknown_key");
});

test("report guidance appends separate effective style under focused-inbox, preserves 2,000-char custom budget, and rolls back cleanly", () => {
  // Flag off: no style field.
  const off = readReportGuidance();
  assert.equal(off.style, undefined);
  assert.equal(off.writtenDetail, undefined);
  assert.equal(postReportGuidance(null), `${DEFAULT_REPORT_GUIDANCE} ${REPORT_GUIDANCE_RULES}`);

  // Flag on: concise style by default; custom 2,000-char text stays intact.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  const maxCustom = "x".repeat(REPORT_GUIDANCE_LIMIT);
  const saved = writeReportGuidance(maxCustom);
  assert.equal(saved.guidance, maxCustom);
  assert.equal(saved.effective, maxCustom);
  assert.equal(saved.writtenDetail, "concise");
  assert.equal(saved.style, effectiveReportStyle("concise"));
  assert.match(saved.style ?? "", /replaces/);
  assert.match(saved.style ?? "", /requested results or review-worthy findings/i);
  assert.match(saved.style ?? "", /two short sentences/i);
  assert.match(saved.style ?? "", /operator's posting instructions above and any explicit request for more or less detail take priority/i);
  assert.doesNotMatch(saved.style ?? "", /post proactively only/i);

  const combined = postReportGuidance(saved.effective, saved.style);
  assert.ok(combined.startsWith(`${maxCustom} ${REPORT_GUIDANCE_RULES} `));
  assert.ok(combined.endsWith(saved.style!));

  // Switch to detailed.
  setUiConfig({ inbox: { writtenDetail: "detailed" } });
  const detailed = readReportGuidance();
  assert.equal(detailed.writtenDetail, "detailed");
  assert.equal(detailed.style, effectiveReportStyle("detailed"));
  assert.match(detailed.style ?? "", /five sentences/i);
  assert.match(detailed.style ?? "", /methods, key findings, limits, and verification/i);
  assert.match(detailed.style ?? "", /operator's posting instructions above and any explicit request for more or less detail take priority/i);
  assert.doesNotMatch(detailed.style ?? "", /post proactively only/i);

  // Turning focused-inbox off restores legacy guidance view without erasing saved preferences.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  const rolledBack = readReportGuidance();
  assert.equal(rolledBack.style, undefined);
  assert.equal(rolledBack.guidance, maxCustom);
  assert.equal(getUiConfig().inbox.writtenDetail, "detailed");
});

test("settings search copy for muted reports follows inbox-title-bar mode, and Settings > Inbox stays reachable in legacy mode under focused-inbox", () => {
  const titleBarOn = { enableAll: false, overrides: { [INBOX_TITLE_BAR_FLAG_ID]: true, [FOCUSED_INBOX_FLAG_ID]: true } };
  const titleBarOff = { enableAll: false, overrides: { [INBOX_TITLE_BAR_FLAG_ID]: false, [FOCUSED_INBOX_FLAG_ID]: true } };
  const bothOff = { enableAll: false, overrides: { [INBOX_TITLE_BAR_FLAG_ID]: false, [FOCUSED_INBOX_FLAG_ID]: false } };

  assert.equal(settingsCategoryAvailable("inbox", titleBarOn), true);
  assert.equal(settingsCategoryAvailable("inbox", titleBarOff), true);
  assert.equal(settingsCategoryAvailable("inbox", bothOff), false);

  const mutedOn = settingsControls(titleBarOn).find((c) => c.id === "reports-muted");
  const mutedOff = settingsControls(titleBarOff).find((c) => c.id === "reports-muted");
  assert.match(mutedOn?.description ?? "", /stay listed in the inbox/i);
  assert.match(mutedOff?.description ?? "", /not listed in the inbox/i);

  assert.ok(settingsControls(titleBarOff).some((c) => c.id === "inbox-written-detail"));
  assert.ok(!settingsControls(titleBarOff).some((c) => c.id === "inbox-reports"));
});

test("InboxSettingsPanel, ReportsSettingsPanel, ReplyCard, ReportCard, and AttentionInbox respect focused-inbox on/off and legacy modes", () => {
  const flagsFocusedNoVoice = {
    enableAll: false,
    overrides: {
      [FOCUSED_INBOX_FLAG_ID]: true,
      [INBOX_TITLE_BAR_FLAG_ID]: true,
      [INBOX_SETTINGS_HUB_FLAG_ID]: false,
      [REPORT_BRIEFS_FLAG_ID]: false,
      [REPLY_BRIEFS_FLAG_ID]: false,
      voice: false,
    },
  };
  const flagsLegacyFocused = {
    enableAll: false,
    overrides: {
      [FOCUSED_INBOX_FLAG_ID]: true,
      [INBOX_TITLE_BAR_FLAG_ID]: false,
      [INBOX_SETTINGS_HUB_FLAG_ID]: false,
      [REPORT_BRIEFS_FLAG_ID]: false,
      [REPLY_BRIEFS_FLAG_ID]: false,
      voice: false,
    },
  };
  const flagsOff = {
    enableAll: false,
    overrides: { [FOCUSED_INBOX_FLAG_ID]: false, [INBOX_TITLE_BAR_FLAG_ID]: true },
  };

  // Off: no written detail control.
  const offSettings = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsOff }, createElement(InboxSettingsPanel)),
  );
  assert.doesNotMatch(offSettings, /inbox\/written-detail/);

  // Focused + Voice off: shows Written detail, effective summary, and blocked Voice prerequisites without enabling them.
  const noVoiceSettings = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsFocusedNoVoice }, createElement(InboxSettingsPanel, {
      onReturnToInbox: () => {},
      onNavigate: () => {},
    })),
  );
  assert.match(noVoiceSettings, /data-anchor="inbox\/written-detail"/);
  assert.match(noVoiceSettings, /Running sessions keep their Report guidance/);
  assert.match(noVoiceSettings, /Reply filing is inactive because/);
  assert.match(noVoiceSettings, /Return to Inbox/);

  // Focused + Voice ready while voiceConfig is still loading: shows loading state instead of defaults.
  const flagsFocusedVoiceLoading = {
    enableAll: false,
    overrides: {
      [FOCUSED_INBOX_FLAG_ID]: true,
      [INBOX_TITLE_BAR_FLAG_ID]: true,
      [INBOX_SETTINGS_HUB_FLAG_ID]: false,
      voice: true,
      "voice-spoken-replies": true,
      "voice-inbox-replies": true,
    },
  };
  const loadingSettings = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsFocusedVoiceLoading }, createElement(InboxSettingsPanel, {
      voiceConfig: { config: null, update: async () => true },
      onNavigate: () => {},
    })),
  );
  assert.match(loadingSettings, /Loading Reply filing preferences/);
  assert.doesNotMatch(loadingSettings, /Unspoken only/);

  // Collapsed ReportCard points aria-controls at the mounted content element id.
  const ariaReport = mkReport({
    id: "r-aria-controls",
    title: "Aria check",
    body: "First sentence done. Second sentence done. Third sentence omitted.",
  });
  const ariaHtml = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsFocusedNoVoice }, createElement(ReportCard, {
      report: ariaReport,
      open: true,
      ...reportCardProps(),
      now: 1,
    })),
  );
  assert.match(ariaHtml, /id="inbox-full-text-report-r-aria-controls" class="inbox-written-preview-content"/);
  assert.match(ariaHtml, /aria-controls="inbox-full-text-report-r-aria-controls"/);

  // Legacy title-bar off + Focused on: exposes legacy reportsInInbox switch and Written detail.
  const legacySettings = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsLegacyFocused }, createElement(InboxSettingsPanel, {
      onNavigate: () => {},
    })),
  );
  assert.match(legacySettings, /Agent reports are listed in the inbox/);
  assert.match(legacySettings, /data-anchor="inbox\/written-detail"/);

  // ReportsSettingsPanel shows active writing style when view.style is present.
  const reportsHtml = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsFocusedNoVoice }, createElement(ReportsSettingsPanel, {
      mutes: [],
      initialGuidance: {
        guidance: null,
        effective: DEFAULT_REPORT_GUIDANCE,
        defaultGuidance: DEFAULT_REPORT_GUIDANCE,
        limit: REPORT_GUIDANCE_LIMIT,
        writtenDetail: "concise",
        style: effectiveReportStyle("concise"),
      },
      onNavigate: () => {},
    })),
  );
  assert.equal((reportsHtml.match(/Writing style \(Concise\):/g) ?? []).length, 1);
  assert.match(reportsHtml, /Change in Inbox settings/);

  // Long Report renders safe preview + Show full text when focused-inbox is on, and plain full Markdown when off.
  const longBody = [
    "Completed the database migration audit.",
    "All primary tables verified cleanly.",
    "Indexed lookups dropped p95 latency from 40ms to 8ms.",
    "However, the staging rollback check failed on `src/server/db.ts` and needs follow-up at https://example.com/pr/42.",
  ].join(" ");
  const report = mkReport({ id: "r-5", title: "Migration audit", body: longBody });
  const previewCard = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsFocusedNoVoice }, createElement(ReportCard, {
      report,
      open: true,
      ...reportCardProps(),
      now: 1,
    })),
  );
  assert.match(previewCard, /data-inbox-action="toggle-full-text"/);
  assert.match(previewCard, /Show full text/);
  assert.match(previewCard, /Caveats/);
  assert.match(previewCard, /https:\/\/example\.com\/pr\/42/);
  assert.doesNotMatch(previewCard, /Indexed lookups dropped p95 latency from 40ms to 8ms/);

  const legacyCard = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsOff }, createElement(ReportCard, {
      report,
      open: true,
      ...reportCardProps(),
      now: 1,
    })),
  );
  assert.doesNotMatch(legacyCard, /data-inbox-action="toggle-full-text"/);
  assert.match(legacyCard, /Indexed lookups dropped p95 latency from 40ms to 8ms/);

  // ReplyCard renders safe preview when focused-inbox is on.
  const replyHtml = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flagsFocusedNoVoice }, createElement(ReplyCard, {
      reply: {
        id: "req-9",
        sessionId: "s-1",
        taskId: null,
        repository: null,
        author: { key: "session:s-1", name: "Finch", residentProfileId: null },
        text: longBody,
        filedAt: 1000,
        truncated: false,
        playable: false,
        voiceId: "neural:default",
        channel: "voice" as const,
        followUpTaskId: null,
      },
      controls: {
        targetFor: () => ({ kind: "gone-no-repository" as const }),
        onReply: async () => null,
        onFollowUp: async () => null,
        onMarkRead: async () => null,
        onPlay: async () => null,
        onMute: async () => null,
        playing: () => null,
        voiceRevision: 0,
        playUnavailable: async () => null,
      },
    })),
  );
  assert.match(replyHtml, /data-inbox-action="toggle-full-text"/);
  assert.match(replyHtml, /Caveats/);
  assert.doesNotMatch(replyHtml, /Indexed lookups dropped p95 latency from 40ms to 8ms/);

  // AttentionInbox header shows Inbox settings in both title-bar and legacy modes when focused-inbox is on.
  const fold = foldAttention({ sessions: [], reviews: [], ensembles: [], reports: [report] });
  const splitWithPreview = inboxSplitEntries(fold, [], null, { focusedInbox: true, writtenDetail: "concise" });
  assert.ok(splitWithPreview[0]?.preview?.includes("Completed the database migration audit"));

  for (const titleBar of [true, false]) {
    const inboxHtml = renderToStaticMarkup(
      withOverlayHost(
        createElement(FeatureFlagsContext.Provider, { value: flagsFocusedNoVoice }, createElement(AttentionInbox, {
          fold,
          titleBar,
          onClose: () => {},
          onDismiss: async () => null,
          onOpenEnsemble: () => {},
          onOpenSession: () => {},
          reports: mkReportControls("r-5").controls,
          onOpenInboxSettings: () => {},
        })),
      ),
    );
    assert.match(inboxHtml, />Inbox settings</, `titleBar=${String(titleBar)} renders Inbox settings`);
  }

  // Restoring a saved null selection (empty To answer tab while a Report exists) keeps null selection
  // instead of falling back to the default Report entry.
  const restoredNullHtml = renderToStaticMarkup(
    withOverlayHost(
      createElement(FeatureFlagsContext.Provider, { value: flagsFocusedNoVoice }, createElement(AttentionInbox, {
        fold,
        titleBar: true,
        onClose: () => {},
        onDismiss: async () => null,
        onOpenEnsemble: () => {},
        onOpenSession: () => {},
        reports: mkReportControls("r-5").controls,
        onOpenInboxSettings: () => {},
        initialView: { tab: "answer", selected: null, detail: false, listScrollTop: 0, paneScrollTop: 0 },
      })),
    ),
  );
  assert.match(restoredNullHtml, /role="tab" aria-selected="true"[^>]*>To answer/);
  assert.doesNotMatch(restoredNullHtml, /Report: Migration audit/);
  const inboxOffHtml = renderToStaticMarkup(
    withOverlayHost(
      createElement(FeatureFlagsContext.Provider, { value: flagsOff }, createElement(AttentionInbox, {
        fold,
        titleBar: true,
        onClose: () => {},
        onDismiss: async () => null,
        onOpenEnsemble: () => {},
        onOpenSession: () => {},
        reports: mkReportControls("r-5").controls,
        onOpenInboxSettings: () => {},
      })),
    ),
  );
  assert.doesNotMatch(inboxOffHtml, />Inbox settings</);
  assert.equal(getFeatureFlagsConfig().overrides[FOCUSED_INBOX_FLAG_ID], false);
});

test("ordinary conversation request instructions and spoken answer length stay identical across Written detail changes", () => {
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_SPOKEN_REPLIES_FLAG, enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_INBOX_REPLIES_FLAG, enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_ANSWER_LENGTH_FLAG, enabled: true });
  setVoiceConfig({
    speech: { playback: true },
    spokenReplies: { directAnswers: true, answerLength: "extended", scope: "addressed", intent: "invitations" },
  });

  const samplePrompt = "Did the parser pass? Answer aloud.";
  const requestId = "req-independence-check";

  setUiConfig({ inbox: { writtenDetail: "concise" } });
  const concisePolicy = operatorAnswerPolicy(samplePrompt, "voice");
  const conciseLevel = operatorAnswerLevel(samplePrompt, concisePolicy);
  const conciseMarked = markOperatorRequest(samplePrompt, requestId, concisePolicy, conciseLevel);
  const conciseReportStyle = readReportGuidance().style;

  setUiConfig({ inbox: { writtenDetail: "detailed" } });
  const detailedPolicy = operatorAnswerPolicy(samplePrompt, "voice");
  const detailedLevel = operatorAnswerLevel(samplePrompt, detailedPolicy);
  const detailedMarked = markOperatorRequest(samplePrompt, requestId, detailedPolicy, detailedLevel);
  const detailedReportStyle = readReportGuidance().style;

  assert.equal(concisePolicy, "explicit");
  assert.equal(detailedPolicy, concisePolicy);
  assert.equal(conciseLevel, "extended");
  assert.equal(detailedLevel, conciseLevel);
  assert.equal(detailedMarked, conciseMarked);
  assert.match(detailedMarked, /spokenAnswer of eight to ten sentences/i);
  assert.notEqual(detailedReportStyle, conciseReportStyle);
  assert.match(conciseReportStyle ?? "", /two short sentences/i);
  assert.match(detailedReportStyle ?? "", /five sentences/i);

  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_SPOKEN_REPLIES_FLAG, enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_INBOX_REPLIES_FLAG, enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_ANSWER_LENGTH_FLAG, enabled: false });
});
