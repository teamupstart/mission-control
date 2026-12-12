import { before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CopilotConsoleConfig } from "../src/shared/copilot-console.ts";
import { assertElectronGuiLaunchAllowed, electronGuiCommand } from "./helpers/electron-gui.ts";
import { tempDir } from "./temp-root.mjs";

/**
 * Where the Copilot console lands, measured in a real browser beside what it shares the window
 * with (`docs/plans/copilot/plan.md`, "Coexisting with other surfaces"): the bottom dock ends on
 * the voice status line, Peek takes its room from the page, the floating voice button rides the
 * console's header, the left dock sits beside an open Residents drawer, and toasts and voice
 * cards stay on top. Each page renders the REAL `CopilotConsole` and the REAL stylesheets.
 *
 * createElement, not JSX, because the runner's glob only matches .test.ts.
 */

// `uiConfig.ts` seeds itself from this cache at import, and a layout change commits at once.
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
});
globalThis.fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch;

const { CopilotConsole } = await import("../src/web/copilot/CopilotConsole.tsx");
const { updateUiConfig } = await import("../src/web/lib/uiConfig.ts");
const { COPILOT_CONSOLE_DEFAULTS } = await import("../src/shared/copilot-console.ts");

const require = createRequire(import.meta.url);
const ELECTRON_TIMEOUT_MS = 240_000;
const FIXTURE_BUDGET_MS = ELECTRON_TIMEOUT_MS - 30_000;
const VIEWPORT = { width: 1400, height: 900 };

/** The console's markup in one layout. The layout commits synchronously before the render. */
function consoleMarkup(layout: Partial<CopilotConsoleConfig>): string {
  void updateUiConfig({ copilot: { ...COPILOT_CONSOLE_DEFAULTS, open: true, ...layout } }).catch(() => {});
  return renderToStaticMarkup(createElement(CopilotConsole, { session: null, run: null, onOpenSettings: () => {} }));
}

interface Case {
  layout: Partial<CopilotConsoleConfig>;
  voice: boolean;
  /** What the console publishes on the shell from its layout effect, which a static page never runs. */
  footprint: string;
}

const CASES: Record<string, Case> = {
  half: { layout: { size: "half" }, voice: true, footprint: "--copilot-console-height:40dvh" },
  tall: { layout: { size: "tall" }, voice: true, footprint: "--copilot-console-height:85dvh" },
  peek: { layout: { size: "peek" }, voice: true, footprint: "--copilot-console-height:44px" },
  left: { layout: { dock: "left" }, voice: true, footprint: "--copilot-left-width:380px" },
  closed: { layout: { open: false }, voice: true, footprint: "" },
  "half-no-voice": { layout: { size: "half" }, voice: false, footprint: "--copilot-console-height:40dvh" },
};

function page(styles: string, c: Case): string {
  const voice = c.voice
    ? '<button type="button" class="vi-floating" aria-label="Voice"></button><div class="vi-status-line">Listening</div>'
    : "";
  // Measured at rest: the bottom dock's rise is motion, not layout.
  return `<!doctype html><meta charset="utf-8"><style>${styles}\n*, *::before, *::after { animation: none !important; }</style>
<div class="app app-console" style="${c.footprint}">
  <header class="topbar" style="height:56px;flex:none"></header>
  <div class="residents-pinned-row"><div class="copilot-geometry-content" style="flex:1"></div><aside class="residents-drawer" aria-label="Residents"></aside></div>
  ${consoleMarkup(c.layout)}
  ${voice}
</div>
<!-- The card is raised off the toast's corner, so each one's stacking is read on its own. -->
<div class="lf-toasts"><div class="lf-toast" style="height:64px">Launch failed</div></div>
<div class="voice-card-stack" style="bottom:240px"><div class="voice-card" style="width:300px;height:90px">Sent to Steve</div></div>`;
}

interface Rect { top: number; right: number; bottom: number; left: number; width: number; height: number }
interface Measured {
  console: Rect | null;
  head: Rect | null;
  tab: Rect | null;
  status: Rect | null;
  floating: Rect | null;
  drawer: Rect;
  content: Rect;
  toast: Rect;
  card: Rect;
  onTop: { toast: string; card: string; floating: string | null; status: string | null };
  pageOverflowX: number;
  viewport: { width: number; height: number };
}

const measured: Record<string, Measured> = {};

before(() => {
  assertElectronGuiLaunchAllowed();
  const electron = require("electron") as string;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const styles = ["styles.css", "voice-cards.css"]
    .map((file) => readFileSync(fileURLToPath(new URL(`../src/web/${file}`, import.meta.url)), "utf8"))
    .join("\n");
  const dir = tempDir("mission-copilot-console-");
  const userData = tempDir("mission-copilot-console-profile-");
  try {
    const paths = Object.entries(CASES).map(([name, c]) => {
      const path = join(dir, `${name}.html`);
      writeFileSync(path, page(styles, c));
      return path;
    });
    const output = execFileSync(...electronGuiCommand(electron, [
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      `--user-data-dir=${userData}`,
      fileURLToPath(new URL("fixtures/copilot-console-browser.cjs", import.meta.url)),
      "--viewport",
      `${VIEWPORT.width}x${VIEWPORT.height}`,
      "--budget-ms",
      String(FIXTURE_BUDGET_MS),
      "--pages",
      ...paths,
    ]), { encoding: "utf8", env, timeout: ELECTRON_TIMEOUT_MS });
    Object.assign(measured, JSON.parse(output.trim()) as Record<string, Measured>);
  } finally {
    rmSync(dir, { force: true, recursive: true });
    rmSync(userData, { force: true, recursive: true });
  }
});

function at(name: keyof typeof CASES): Measured {
  const m = measured[name];
  assert.ok(m, `the fixture measured no case called ${name}`);
  assert.equal(`${m.viewport.width}x${m.viewport.height}`, `${VIEWPORT.width}x${VIEWPORT.height}`, `${name} was measured in the wrong window`);
  return m;
}

const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) <= 1, `${what}: ${a} is not ${b}`);

test("the bottom dock ends on the voice status line, full width, at its size", () => {
  for (const [name, percent] of [["half", 40], ["tall", 85]] as const) {
    const m = at(name);
    assert.ok(m.console && m.status, `${name}: the console or the status line did not render`);
    near(m.console.bottom, m.status.top, `${name}: the console's lowest edge`);
    near(m.status.bottom, VIEWPORT.height, `${name}: the status line`);
    near(m.console.left, 0, `${name}: left edge`);
    near(m.console.right, VIEWPORT.width, `${name}: right edge`);
    near(m.console.height, VIEWPORT.height * percent / 100, `${name}: height`);
    assert.equal(m.onTop.status, "status-line", `${name}: the status line is covered`);
  }
  const bare = at("half-no-voice");
  near(bare.console!.bottom, VIEWPORT.height, "without voice the console ends on the window's edge");
});

test("Peek is a 44px bar the page makes room for, above the status line", () => {
  const m = at("peek");
  near(m.console!.height, 44, "Peek's height");
  near(m.console!.bottom, m.status!.top, "Peek's lowest edge");
  assert.ok(m.content.bottom <= m.console!.top + 0.5, `the page runs ${m.content.bottom - m.console!.top}px under Peek`);
});

test("docked at the bottom, the floating voice button rides the console header's left edge", () => {
  for (const name of ["half", "tall", "peek"] as const) {
    const m = at(name);
    assert.ok(m.floating && m.head, `${name}: no floating button or header`);
    assert.ok(m.floating.top >= m.head.top - 0.5 && m.floating.bottom <= m.head.bottom + 0.5, `${name}: the button is not inside the header's height`);
    assert.ok(m.floating.left < 20, `${name}: the button is not at the header's left edge`);
    assert.equal(m.onTop.floating, "voice-button", `${name}: the console covers the voice button`);
  }
});

test("the left dock sits beside the Residents drawer and ends above the floating voice button", () => {
  const m = at("left");
  near(m.console!.left, 0, "left dock edge");
  near(m.console!.width, 380, "left dock width");
  near(m.console!.top, 0, "left dock top");
  assert.ok(m.console!.bottom <= m.floating!.top - 12, `the dock ends ${m.floating!.top - m.console!.bottom}px above the button`);
  near(m.drawer.right, VIEWPORT.width, "the drawer keeps the right edge");
  assert.ok(m.drawer.left >= m.console!.right, "the drawer and the left dock overlap");
  assert.ok(m.content.left >= m.console!.right - 0.5, "the page runs under the left dock");
  assert.equal(m.pageOverflowX, 0, `the page overflows ${m.pageOverflowX}px sideways`);
});

test("toasts and voice cards stay above the console", () => {
  for (const name of ["half", "tall", "left", "peek"] as const) {
    const m = at(name);
    assert.equal(m.onTop.toast, "toast", `${name}: the console covers the launch-failure toast`);
    assert.equal(m.onTop.card, "voice-card", `${name}: the console covers the voice card`);
  }
});

test("closed, the tab sits on the bottom edge above the status line, clear of the voice button", () => {
  const m = at("closed");
  assert.equal(m.console, null);
  assert.ok(m.tab, "the tab did not render");
  near(m.tab.bottom, m.status!.top, "the tab's lowest edge");
  assert.ok(m.tab.left >= m.floating!.right, "the tab sits under the floating voice button");
});
