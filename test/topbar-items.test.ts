import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * The Top bar preference: the registry, the two lists it writes, and the bar that reads them.
 *
 * Static markup is the right layer for "what does the bar draw for a given layout", and it is
 * cheap enough to sweep every item. Whether a click in Settings reaches the real bar is
 * `e2e/specs/topbar-customization.spec.ts`; whether the bar still fits one row is the ladder's
 * own spec.
 */

// A fake `localStorage` and an accepting fetch, installed BEFORE the modules below load, for
// the reason `board-card-items.test.ts` gives: `uiConfig.ts` seeds itself from the cache at
// import, and a refused write would undo every optimistic toggle in this file.
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
});
Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  value: async () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
});

const {
  DEFAULT_TOPBAR_LAYOUT,
  PAGE_SEGMENTS,
  TOPBAR_ITEMS,
  nextCompactTopbarItems,
  nextHiddenTopbarItems,
} = await import("../src/web/lib/topbar-items.ts");
const { PREVIEW_FOREMAN, PREVIEW_TOPBAR_FLEET, PREVIEW_TOPBAR_WORKFLOWS, previewFleetCost } = await import(
  "../src/web/lib/topbar-preview.ts"
);
const { Topbar } = await import("../src/web/components/Topbar.tsx");
const { TopbarPanel } = await import("../src/web/components/TopbarPanel.tsx");
const { UI_CONFIG_DEFAULTS, UiConfigSchema } = await import("../src/shared/protocol.ts");
const { uiConfig, updateUiConfig } = await import("../src/web/lib/uiConfig.ts");

type Layout = { hidden: readonly string[]; compact: readonly string[] };

const noop = (): void => {};

/** The bar against the preview's fixture fleet, which populates every optional item. */
function bar(layout: Layout, scheduleAttentionCount = 0): string {
  return renderToStaticMarkup(createElement(Topbar, barProps(layout, scheduleAttentionCount)));
}

type BarProps = Parameters<typeof Topbar>[0];

function barProps(layout: Layout, scheduleAttentionCount = 0): BarProps {
  return {
      layout,
      page: "fleet",
      onNavigatePage: noop,
      filter: "",
      onFilterChange: noop,
      connected: true,
      keepAwake: null,
      ...PREVIEW_TOPBAR_FLEET,
      // Present while the `top-bar-workflows` preview is on.
      workflows: PREVIEW_TOPBAR_WORKFLOWS,
      onOpenInbox: noop,
      fleetCost: previewFleetCost(Date.now()),
      costView: "usd",
      onOpenCostSettings: noop,
      scheduleAttentionCount,
      onOpenMissions: noop,
      foreman: PREVIEW_FOREMAN,
      onOpenModels: noop,
      onOpenForemanSettings: noop,
      onOpenDispatch: noop,
      onOpenFeedback: noop,
      // Present while achievements are shown, which is the only time the ✦ glyph can draw.
      onOpenAchievements: noop,
      // Present while a plugin adds a page.
      plugins: { label: "Plugins", hint: "Plugins", onOpen: noop },
      gearDot: null,
      gearPhrase: null,
      onGear: noop,
      alertSettings: UI_CONFIG_DEFAULTS.alerts,
      updateAlerts: noop,
      away: null,
      setAway: async () => {},
      buffered: null,
  } as BarProps;
}

/** What each optional item draws on the bar - present by default, absent once hidden. */
const OPTIONAL_MARKERS: Record<string, RegExp> = {
  sessions: /<span class="pulse-n">4<\/span><span class="tb-label">sessions<\/span>/,
  needYou: /<span class="tb-label">need you<\/span>/,
  working: /<span class="tb-label">working<\/span>/,
  workflows: /<span class="pulse-n">2<\/span><span class="tb-label">in workflows<\/span>/,
  search: /class="filter-box"/,
  cost: /class="spend-chip"/,
  feedback: /aria-label="Report product feedback"/,
  achievements: /aria-label="Achievements"/,
  alerts: /aria-label="Alerts &amp; away mode - muted"/,
  pauseAll: /aria-label="Pause all"/,
};

/** Every control that may be minimized, located by the class the bar puts on it. */
const COMPACT_MARKERS: Record<string, RegExp> = {
  ...Object.fromEntries(
    PAGE_SEGMENTS.map(({ label }) => [
      label.toLowerCase(),
      new RegExp(`<button class="page-seg-btn[^"]*"[^>]*>(?:(?!</button>).)*>${label}</span>`),
    ]),
  ),
  plugins: /<button class="page-seg-btn page-seg-plugins[^"]*"/,
  missions: /<button class="ghost-btn missions-btn[^"]*"/,
  foreman: /<button class="ghost-btn foreman-btn[^"]*"/,
  residents: /<button class="ghost-btn residents-btn[^"]*"/,
};

test("the registry is the two lists the request names, and nothing else", () => {
  assert.deepEqual(
    TOPBAR_ITEMS.filter((item) => item.kind === "optional").map((item) => item.id),
    ["sessions", "needYou", "working", "workflows", "search", "cost", "feedback", "achievements", "alerts", "pauseAll"],
  );
  assert.deepEqual(
    TOPBAR_ITEMS.filter((item) => item.kind === "compactable").map((item) => item.id),
    ["fleet", "library", "runs", "scouts", "plugins", "missions", "foreman", "residents"],
  );
  // Every id is unique, so one stored id can only ever mean one item.
  assert.equal(new Set(TOPBAR_ITEMS.map((item) => item.id)).size, TOPBAR_ITEMS.length);
  // Neither marker table can drift from the registry it is testing.
  assert.deepEqual(
    Object.keys(OPTIONAL_MARKERS).sort(),
    TOPBAR_ITEMS.filter((item) => item.kind === "optional").map((item) => item.id).sort(),
  );
  assert.deepEqual(
    Object.keys(COMPACT_MARKERS).sort(),
    TOPBAR_ITEMS.filter((item) => item.kind === "compactable").map((item) => item.id).sort(),
  );
});

test("the shipped bar hides nothing and minimizes nothing", () => {
  assert.deepEqual(UI_CONFIG_DEFAULTS.hiddenTopbarItems, []);
  assert.deepEqual(UI_CONFIG_DEFAULTS.compactTopbarItems, []);
  // A stored record from before this build parses to the same, so an upgrade moves nothing.
  const parsed = UiConfigSchema.parse({ layout: "console" });
  assert.deepEqual(parsed.hiddenTopbarItems, []);
  assert.deepEqual(parsed.compactTopbarItems, []);
  // And the default bar draws every optional item with no control minimized.
  const html = bar(DEFAULT_TOPBAR_LAYOUT);
  for (const [id, marker] of Object.entries(OPTIONAL_MARKERS)) {
    assert.match(html, marker, `${id} is not drawn on the default bar`);
  }
  assert.doesNotMatch(html, /tb-compact/);
});

test("hiding an optional item removes exactly that item from the bar", () => {
  for (const [id, marker] of Object.entries(OPTIONAL_MARKERS)) {
    const html = bar({ hidden: [id], compact: [] });
    assert.doesNotMatch(html, marker, `hiding ${id} left it on the bar`);
    for (const [other, otherMarker] of Object.entries(OPTIONAL_MARKERS)) {
      if (other !== id) assert.match(html, otherMarker, `hiding ${id} also took ${other}`);
    }
  }
});

test("hiding every optional item leaves the controls and the inbox route in place", () => {
  const html = bar({ hidden: Object.keys(OPTIONAL_MARKERS), compact: [] });
  for (const [id, marker] of Object.entries(OPTIONAL_MARKERS)) {
    assert.doesNotMatch(html, marker, `${id} survived`);
  }
  // The pulse's connection segment and its `to answer` button are not optional: the second is
  // the only way into the attention inbox.
  assert.match(html, /<span class="tb-label">to answer<\/span>/);
  assert.match(html, /class="dispatch-btn"/);
  assert.match(html, /aria-label="Settings"/);
  assert.match(html, /aria-label="Pages"/);
  for (const [id, marker] of Object.entries(COMPACT_MARKERS)) {
    assert.match(html, marker, `${id} is not optional and must stay`);
  }
});

test("minimizing a control marks exactly that control, and keeps its name", () => {
  for (const [id, marker] of Object.entries(COMPACT_MARKERS)) {
    const html = bar({ hidden: [], compact: [id] });
    const button = html.match(marker)?.[0] ?? "";
    assert.match(button, /tb-compact/, `minimizing ${id} did not mark it`);
    assert.equal(html.match(/tb-compact/g)?.length, 1, `minimizing ${id} marked another control`);
  }
  // The visually hidden word is still the page segment's accessible name.
  assert.match(
    bar({ hidden: [], compact: ["library"] }),
    /class="page-seg-btn tb-compact"[^>]*>(?:(?!<\/button>).)*<span class="tb-label">Library<\/span>/,
  );
});

test("the list helpers toggle one id without duplicating or dropping others", () => {
  assert.deepEqual(nextHiddenTopbarItems([], "cost", false), ["cost"]);
  assert.deepEqual(nextHiddenTopbarItems(["cost"], "cost", false), ["cost"]);
  assert.deepEqual(nextHiddenTopbarItems(["cost", "search"], "cost", true), ["search"]);
  assert.deepEqual(nextCompactTopbarItems(["fleet"], "foreman", true), ["fleet", "foreman"]);
  assert.deepEqual(nextCompactTopbarItems(["fleet", "foreman"], "fleet", false), ["foreman"]);
  // An id a later build retired survives an unrelated toggle rather than being silently swept.
  assert.deepEqual(nextHiddenTopbarItems(["retired"], "cost", false), ["retired", "cost"]);
});

test("the panel offers a checkbox per optional item and a size choice per control", async () => {
  await updateUiConfig({ hiddenTopbarItems: ["cost"], compactTopbarItems: ["scouts"] });
  assert.deepEqual(uiConfig().hiddenTopbarItems, ["cost"]);
  const { FeatureFlagsContext } = await import("../src/web/useFeatureFlag.ts");
  // Achievements are on by default; switched off here, so the glyph's row is the one exception below.
  const flagsOff = { enableAll: false, overrides: { achievements: false, "top-bar-workflows": true } };
  const html = renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: flagsOff }, createElement(TopbarPanel)));
  assert.match(html, /data-anchor="display\/topbar"/);
  for (const item of TOPBAR_ITEMS) {
    // Listed only while achievements are shown; the flag is switched off here. Pinned in its own test.
    if (item.id === "achievements") {
      assert.doesNotMatch(html, /aria-label="Achievements"/, "the glyph row is listed while achievements are off");
      continue;
    }
    // The same for the button a plugin's page gets, whose flag is off unless somebody turns it on.
    if (item.id === "plugins") {
      assert.doesNotMatch(html, /Top bar: Plugins|page-seg-plugins/);
      continue;
    }
    if (item.kind === "optional") {
      const box = html.match(new RegExp(`<input type="checkbox"[^>]*aria-label="${item.label}"[^>]*>`))?.[0];
      assert.ok(box, `no checkbox for ${item.label}`);
      assert.equal(/checked=""/.test(box), item.id !== "cost", `${item.label} checkbox state`);
    } else {
      assert.match(html, new RegExp(`role="radiogroup" aria-label="Top bar: ${item.label}"`));
      const minimized = html.match(
        new RegExp(`<input type="radio"[^>]*name="topbar-size-${item.id}"[^>]*value="minimized"[^>]*>`),
      )?.[0];
      assert.ok(minimized, `no Minimized option for ${item.label}`);
      assert.equal(/checked=""/.test(minimized), item.id === "scouts", `${item.label} size`);
    }
  }
  // The preview is the real bar, configured the same way, and out of the accessibility tree.
  const preview = html.slice(html.indexOf("topbar-preview-stage"));
  assert.match(html, /class="board-card-preview-stage topbar-preview-stage"[^>]*inert=""[^>]*aria-hidden="true"/);
  assert.match(preview, /class="topbar topbar-preview"/);
  assert.doesNotMatch(preview, /class="spend-chip"/, "the hidden cost chip is still in the preview");
  assert.match(preview, /class="page-seg-btn tb-compact"[^>]*>(?:(?!<\/button>).)*Scouts/);
  // Customized, so the section offers the way back.
  assert.match(html, />Reset all</);
  await updateUiConfig({ hiddenTopbarItems: [], compactTopbarItems: [] });
  assert.doesNotMatch(renderToStaticMarkup(createElement(TopbarPanel)), />Reset all</);
});

test("the workflow figure stands apart from working, and is gone at zero and without its preview", async () => {
  const workflows = (runs: number, waiting = 0) => ({ runs, withMembers: runs, reviewers: runs, commands: 0, preparing: 0, waiting });
  const draw = (over: Partial<BarProps>): string =>
    renderToStaticMarkup(createElement(Topbar, { ...barProps(DEFAULT_TOPBAR_LAYOUT), ...over }));
  const figure = (html: string): string | undefined => html.match(/pulse-workflows[^>]*>.*?<span class="pulse-n">(\d+)<\/span>/)?.[1];
  // One session at work under its own running workflow: one in each figure, in that order.
  const both = draw({ working: 1, workflows: workflows(1) });
  assert.equal(figure(both), "1");
  assert.match(both, /<span class="pulse-n">1<\/span><span class="tb-label">working<\/span>.*<span class="pulse-n">1<\/span><span class="tb-label">in workflows<\/span>/);
  assert.equal(figure(draw({ working: 0, workflows: workflows(3) })), "3");
  assert.equal(figure(draw({ workflows: workflows(0) })), undefined);
  assert.equal(figure(draw({ workflows: workflows(0, 5) })), undefined, "what only waits draws nothing");
  assert.equal(figure(draw({ workflows: undefined })), undefined);
  const panel = renderToStaticMarkup(createElement(TopbarPanel));
  assert.doesNotMatch(panel, /aria-label="In workflows"|in workflows</, "the preview is off by default");
});

test("a plugin's page gets one button after Scouts, by the name it is given", async () => {
  const draw = (over: Partial<BarProps>): string => renderToStaticMarkup(createElement(Topbar, { ...barProps(DEFAULT_TOPBAR_LAYOUT), ...over }));
  const pages = (html: string): string[] => [...html.slice(html.indexOf('aria-label="Pages"'), html.indexOf("</nav>")).matchAll(/class="tb-label">([^<]+)</g)].map(([, label]) => label!);
  assert.deepEqual(pages(draw({ plugins: undefined })), ["Fleet", "Library", "Runs", "Scouts"]);
  const named = draw({ page: "plugins", plugins: { label: "Stats", hint: "Stats", onOpen: noop } });
  assert.deepEqual(pages(named), ["Fleet", "Library", "Runs", "Scouts", "Stats"]);
  assert.match(named, /class="page-seg-btn page-seg-plugins is-current"[^>]*aria-current="page"/);
  const { FeatureFlagsContext } = await import("../src/web/useFeatureFlag.ts");
  const panel = renderToStaticMarkup(createElement(FeatureFlagsContext.Provider,
    { value: { enableAll: false, overrides: { plugins: true } } }, createElement(TopbarPanel)));
  assert.match(panel, /aria-label="Top bar: Plugins"/);
  assert.match(panel, /page-seg-plugins/, "the preview draws it too");
});

test("minimizing Foreman hides its mode chip but never its issue count", () => {
  // The browser spec proves the cascade; this pins the selector so a cheaper run catches the
  // exemption being dropped. An issue count is the one thing on that chip that is not a mode.
  const css = readFileSync(new URL("../src/web/styles.css", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
  const hiding = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(
    ([, selector = "", body = ""]) =>
      /\.tb-compact/.test(selector) && /\.foreman-chip/.test(selector) && /display:\s*none/.test(body),
  );
  assert.equal(hiding.length, 1, "exactly one rule hides a minimized Foreman's chip");
  const selector = hiding[0]![1]!.split(",").map((part) => part.trim())
    .find((part) => part.includes(".foreman-chip"))!;
  assert.match(selector, /\.tb-compact:not\(\.has-errors\)/, `"${selector}" hides the issue count too`);
});

test("minimizing Recurring missions keeps its attention badge in the markup", () => {
  const html = bar({ hidden: [], compact: ["missions"] }, 2);
  const button = html.match(/<button class="ghost-btn missions-btn tb-compact"(?:(?!<\/button>).)*<\/button>/)?.[0];
  assert.ok(button, "the minimized Missions button is not marked tb-compact");
  assert.match(button, /aria-label="Recurring missions - 2 need attention"/);
  assert.match(button, /<span class="ghost-badge">2<\/span>/, "the attention badge was dropped");
  // And nothing in the stylesheet hides a badge on a minimized control.
  const css = readFileSync(new URL("../src/web/styles.css", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
  for (const [, selector = ""] of css.matchAll(/([^{}]+)\{[^{}]*display:\s*none[^{}]*\}/g)) {
    for (const part of selector.split(",")) {
      assert.ok(
        !(/\.tb-compact/.test(part) && /\.ghost-badge/.test(part)),
        `"${part.trim()}" hides an attention badge on a minimized control`,
      );
    }
  }
});


test("the ✦ glyph draws only with a handler, and its Display row only while achievements are shown", async () => {
  const { FeatureFlagsContext } = await import("../src/web/useFeatureFlag.ts");
  // No handler (the flag is off, or Settings > Achievements turned them off): no glyph, whatever
  // the operator's Top bar choice says.
  const { onOpenAchievements: _omitted, ...withoutAchievements } = barProps(DEFAULT_TOPBAR_LAYOUT);
  const withoutHandler = renderToStaticMarkup(createElement(Topbar, withoutAchievements));
  assert.doesNotMatch(withoutHandler, /aria-label="Achievements"/);
  // On its own page it takes the gear's active tint and says it is the current page.
  const onPage = renderToStaticMarkup(createElement(Topbar, {
    ...barProps(DEFAULT_TOPBAR_LAYOUT),
    page: "achievements",
  }));
  assert.match(onPage, /class="ghost-btn glyph-btn achievements-btn is-active"[^>]*aria-label="Achievements"[^>]*aria-current="page"/);
  // It sits before the gear and carries only a decorative SVG icon (no level, count or dot).
  const glyph = onPage.match(/<button class="ghost-btn glyph-btn achievements-btn[^"]*"[^>]*>(?:(?!<\/button>).)*<\/button>/)?.[0] ?? "";
  assert.match(glyph, /<svg[^>]*aria-hidden="true"/);
  assert.equal(glyph.replace(/<[^>]+>/g, ""), "");
  assert.ok(onPage.indexOf("achievements-btn") < onPage.indexOf("gear-btn"));

  const flagsOn = { enableAll: false, overrides: { achievements: true } };
  const panel = (enabled: boolean): string => {
    void updateUiConfig({ achievementsEnabled: enabled });
    return renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: flagsOn }, createElement(TopbarPanel)));
  };
  const listed = panel(true);
  assert.match(listed, /<input type="checkbox"[^>]*aria-label="Achievements"[^>]*checked=""/);
  assert.match(listed, /The ✦ glyph that opens your achievements\./);
  // The preview draws the glyph too, between the feedback button and the gear.
  const preview = listed.slice(listed.indexOf("topbar-preview-stage"));
  assert.match(preview, /achievements-btn/);
  // Achievements turned off in Settings: the row and the preview glyph are both gone.
  const off = panel(false);
  assert.doesNotMatch(off, /aria-label="Achievements"/);
  assert.doesNotMatch(off, /achievements-btn/);
  await updateUiConfig({ achievementsEnabled: true });
});
