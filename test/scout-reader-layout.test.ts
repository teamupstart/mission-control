import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ArchiveDetail } from "../src/shared/archives.ts";
import { resolveFeatureFlag } from "../src/shared/feature-flags.ts";
import { SCOUT_READER_LAYOUT_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { ACTIONS } from "../src/shared/keyboard-settings.ts";
import {
  clampScoutPromptHeight,
  SCOUT_PROMPT_HEIGHT_MAX,
  SCOUT_PROMPT_HEIGHT_MIN,
  UiConfigPatchSchema,
  UiConfigSchema,
} from "../src/shared/protocol.ts";
import { ScoutReader } from "../src/web/components/scouts/ScoutReader.tsx";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";

/**
 * The `scout-reader-layout` preview's markup and stored values. The behaviour - a drag, the
 * folded header, what survives a reload - is `e2e/specs/scout-reader-layout.spec.ts`.
 */

function detail(over: Partial<ArchiveDetail> = {}): ArchiveDetail {
  return {
    key: "00000000-0000-4000-8000-000000000000~11111111-1111-4111-8111-111111111111",
    producerId: "00000000-0000-4000-8000-000000000000",
    producerLabel: null,
    archiveId: "11111111-1111-4111-8111-111111111111",
    kind: "scout",
    status: "ready",
    captureStatus: "complete",
    title: "Reconnect finding",
    question: null,
    summary: null,
    tags: [],
    agent: "codex",
    model: "gpt-5.6",
    source: "manual",
    repositories: [],
    createdAt: Date.parse("2026-08-14T15:00:00.000Z"),
    completedAt: Date.parse("2026-08-14T15:20:00.000Z"),
    indexedAt: Date.parse("2026-08-14T15:20:01.000Z"),
    artifactCount: 1,
    bytes: 1,
    hasPrimaryReport: true,
    missingCount: 0,
    error: null,
    snippet: null,
    formatVersion: 1,
    contentDigest: null,
    bundlePath: "/tmp/archives/reader-test",
    relativePath: "00000000-0000-4000-8000-000000000000/11111111-1111-4111-8111-111111111111",
    primaryArtifactId: "report",
    prompts: { entries: [{ kind: "initial", text: "Why?", at: null }], truncated: false },
    artifacts: [{
      id: "report", role: "primary_report", archivePath: "report/report.html",
      repoSlot: null, originalPath: null, bytes: 1, sha256: "sha256:0", mediaType: "text/html",
    }],
    missing: [],
    ...over,
  };
}

function render(flagOn: boolean, archive: ArchiveDetail = detail()): string {
  return renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: { enableAll: false, overrides: { [SCOUT_READER_LAYOUT_FLAG_ID]: flagOn } } },
      createElement(ScoutReader, {
        detail: archive,
        state: "ready",
        error: null,
        libraryPath: null,
        onDelete: () => {},
        onBack: () => {},
        renaming: false,
        onRenameStart: () => {},
        onRenameClose: () => {},
        onRename: async () => ({ ok: true }),
      }),
    ),
  );
}

test("the preview starts off, and off draws neither control", () => {
  assert.equal(resolveFeatureFlag(SCOUT_READER_LAYOUT_FLAG_ID, { enableAll: false, overrides: {} }), false);
  const html = render(false);
  assert.doesNotMatch(html, /Full reader/);
  assert.doesNotMatch(html, /role="separator"/);
  assert.match(html, /<section class="scouts-reader" aria-label="Scout report">/);
});

test("on, the reader offers the toggle and a horizontal divider under the prompt", () => {
  const html = render(true);
  assert.match(html, /<button type="button" class="btn btn-ghost scouts-reader-toggle" aria-expanded="true" aria-keyshortcuts="\]"[^>]*>.*Full reader<\/button>/);
  assert.match(html, /role="separator" aria-label="Resize prompt text" aria-orientation="horizontal"/);
  // Below the prompt trail and above the report.
  assert.ok(html.indexOf("scouts-prompt-scroll") < html.indexOf("Resize prompt text"));
  assert.ok(html.indexOf("Resize prompt text") < html.indexOf("scouts-doc"));
});

test("an archive with no prompt trail has no divider, and one with nothing to read no toggle", () => {
  const legacy = render(true, detail({ prompts: null, question: "Why did it drop?" }));
  assert.match(legacy, /Full reader/);
  assert.doesNotMatch(legacy, /role="separator"/);

  const unreadable = render(true, detail({ artifacts: [], primaryArtifactId: null, error: "bad manifest" }));
  assert.doesNotMatch(unreadable, /Full reader/);
});

test("the prompt height is clamped on read and refused out of bounds on write", () => {
  assert.equal(clampScoutPromptHeight(1), SCOUT_PROMPT_HEIGHT_MIN);
  assert.equal(clampScoutPromptHeight(99_999), SCOUT_PROMPT_HEIGHT_MAX);
  assert.equal(clampScoutPromptHeight(200.4), 200);
  assert.equal(UiConfigSchema.parse({ scoutPromptHeight: 10 }).scoutPromptHeight, SCOUT_PROMPT_HEIGHT_MIN);
  assert.equal(UiConfigSchema.parse({ scoutPromptHeight: "tall" }).scoutPromptHeight, null);
  assert.equal(UiConfigPatchSchema.safeParse({ scoutPromptHeight: 320 }).success, true);
  assert.equal(UiConfigPatchSchema.safeParse({ scoutPromptHeight: null }).success, true);
  assert.equal(UiConfigPatchSchema.safeParse({ scoutPromptHeight: 10 }).success, false);
  assert.equal(UiConfigPatchSchema.safeParse({ scoutPromptHeight: 320.5 }).success, false);
  // A patch of something else must not reset either value.
  assert.deepEqual(UiConfigPatchSchema.parse({ richText: false }), { richText: false });
});

test("the reader view shortcut is gated with the preview", () => {
  const action = ACTIONS.find((a) => a.id === "scoutReaderView");
  assert.equal(action?.defaultBinding, "]");
  assert.equal(action?.featureFlag, SCOUT_READER_LAYOUT_FLAG_ID);
});
