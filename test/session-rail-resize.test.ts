import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  clampSessionRailWidth,
  SESSION_RAIL_WIDTH_MAX,
  SESSION_RAIL_WIDTH_MIN,
  UiConfigPatchSchema,
  UiConfigSchema,
} from "../src/shared/protocol.ts";
import type { SessionViewProps } from "../src/web/components/layouts/types.ts";
import type { Session } from "../src/shared/types.ts";
import type { SessionFilesController } from "../src/web/lib/sessionFiles.ts";
import { mkSession } from "./helpers/session-fixture.ts";

const cache = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => cache.get(key) ?? null,
    setItem: (key: string, value: string) => void cache.set(key, value),
    removeItem: (key: string) => void cache.delete(key),
  },
});
Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  value: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
});

const { BoardView } = await import("../src/web/components/layouts/BoardView.tsx");
const { ConsoleView } = await import("../src/web/components/layouts/ConsoleView.tsx");
const { updateUiConfig } = await import("../src/web/lib/uiConfig.ts");

const css = readFileSync(fileURLToPath(new URL("../src/web/styles.css", import.meta.url)), "utf8");
const rules = css.replace(/\/\*[\s\S]*?\*\//g, " ");

const noop = (): void => {};

function viewProps(sessions: Session[], over: Partial<SessionViewProps> = {}): SessionViewProps {
  return {
    sessions,
    tasks: [],
    backlog: [],
    onEditTask: noop,
    backlogPlan: null,
    selectedId: null,
    consoleZone: "rail",
    onConsoleZoneChange: noop,
    onSelect: noop,
    onCursorTo: noop,
    onDeselect: noop,
    detailId: null,
    onOpenReviews: noop,
    onRequeue: noop,
    onOpenFiles: noop,
    onOpenFile: () => false,
    onOpenFilePath: noop,
    fileTabRequest: null,
    conversationTabRequest: null,
    workflowsTabRequest: null,
    diffTabRequest: null,
    files: {} as SessionFilesController,
    onReset: noop,
    onComplete: noop,
    onKill: noop,
    onKilled: noop,
    resetNonces: {},
    registerEl: noop,
    registerActions: noop,
    registerLaunchers: noop,
    registerFind: noop,
    registerDetailScroll: noop,
    registerReaderTab: noop,
    renamingId: null,
    onRenameStart: noop,
    onRenameClose: noop,
    foremanMode: "dry-run",
    foremanEnabled: false,
    foremanAllowlist: [],
    inputReviewBySession: new Map<string, string>(),
    pendingReviewIds: new Set<string>(),
    reviews: [],
    ...over,
  };
}

test("sessionRailWidth clamps on read, defaults to null, and validates strictly on write", () => {
  assert.equal(UiConfigSchema.parse({}).sessionRailWidth, null);
  assert.equal(UiConfigSchema.parse({ sessionRailWidth: 420.6 }).sessionRailWidth, 421);
  assert.equal(UiConfigSchema.parse({ sessionRailWidth: 50 }).sessionRailWidth, SESSION_RAIL_WIDTH_MIN);
  assert.equal(UiConfigSchema.parse({ sessionRailWidth: 2000 }).sessionRailWidth, SESSION_RAIL_WIDTH_MAX);
  assert.equal(UiConfigSchema.parse({ sessionRailWidth: "wide" }).sessionRailWidth, null);
  assert.equal(clampSessionRailWidth(SESSION_RAIL_WIDTH_MIN - 20), SESSION_RAIL_WIDTH_MIN);
  assert.equal(clampSessionRailWidth(SESSION_RAIL_WIDTH_MAX + 20), SESSION_RAIL_WIDTH_MAX);

  assert.deepEqual(UiConfigPatchSchema.parse({ sessionRailWidth: 380 }), { sessionRailWidth: 380 });
  assert.deepEqual(UiConfigPatchSchema.parse({ sessionRailWidth: null }), { sessionRailWidth: null });
  assert.throws(() => UiConfigPatchSchema.parse({ sessionRailWidth: SESSION_RAIL_WIDTH_MIN - 1 }));
  assert.throws(() => UiConfigPatchSchema.parse({ sessionRailWidth: SESSION_RAIL_WIDTH_MAX + 1 }));
  assert.throws(() => UiConfigPatchSchema.parse({ sessionRailWidth: 320.5 }));
});

test("ConsoleView renders the session rail divider when open and omits it when folded", async () => {
  const session = mkSession({ id: "s1", state: "working" });
  await updateUiConfig({ sessionRailFolded: false });
  const openHtml = renderToStaticMarkup(
    createElement(ConsoleView, viewProps([session], { selectedId: session.id })),
  );
  assert.match(openHtml, /role="separator"[^>]*aria-label="Resize session rail"/);
  assert.match(openHtml, /class="pane-divider session-rail-divider"/);

  await updateUiConfig({ sessionRailFolded: true });
  try {
    const foldedHtml = renderToStaticMarkup(
      createElement(ConsoleView, viewProps([session], { selectedId: session.id })),
    );
    assert.doesNotMatch(foldedHtml, /Resize session rail/);
  } finally {
    await updateUiConfig({ sessionRailFolded: false });
  }
});

test("BoardView renders the session rail divider only on an open drill-in rail", async () => {
  const session = mkSession({ id: "s1", state: "working" });
  const resident = mkSession({ id: "r1", state: "idle" });
  await updateUiConfig({ sessionRailFolded: false, boardSidebarAllSessions: false });

  // Overview: no drill-in rail, no divider.
  const overview = renderToStaticMarkup(createElement(BoardView, viewProps([session])));
  assert.doesNotMatch(overview, /Resize session rail/);

  // Drilled in with an open column rail: divider is rendered.
  const drilled = renderToStaticMarkup(
    createElement(BoardView, viewProps([session], { detailId: session.id, selectedId: session.id })),
  );
  assert.match(drilled, /role="separator"[^>]*aria-label="Resize session rail"/);

  // Drilled in with no rail (drawer resident whose column has no card): no divider.
  const noRail = renderToStaticMarkup(
    createElement(BoardView, viewProps([session], { detailId: resident.id, detailSession: resident })),
  );
  assert.doesNotMatch(noRail, /Resize session rail/);

  // Drilled in with folded rail: no divider.
  await updateUiConfig({ sessionRailFolded: true });
  try {
    const folded = renderToStaticMarkup(
      createElement(BoardView, viewProps([session], { detailId: session.id, selectedId: session.id })),
    );
    assert.doesNotMatch(folded, /Resize session rail/);
  } finally {
    await updateUiConfig({ sessionRailFolded: false });
  }
});

test("stylesheet wires --session-rail-width and zero-transition drag rules for Console and Board", () => {
  assert.match(rules, /\.console\s*\{[^}]*grid-template-columns:\s*var\(--session-rail-width,\s*var\(--session-rail-saved-width,\s*minmax\(260px,\s*340px\)\)\)/);
  assert.match(rules, /\.board\s*\{[^}]*--board-rail-width:\s*var\(--session-rail-width,\s*var\(--session-rail-saved-width,\s*320px\)\)/);
  assert.match(rules, /\.console\s*>\s*\.session-rail-divider\s*\{/);
  assert.match(rules, /\.board\s*>\s*\.session-rail-divider\s*\{/);
  assert.match(rules, /body\.is-pane-resizing\s+\.board-col[\s\S]*?transition:\s*none/);
});
