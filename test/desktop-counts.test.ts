import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import {
  applyDesktopCounts,
  clearDesktopCounts,
  countsChanged,
  desktopCountsView,
  type DesktopCountsSurfaces,
} from "../src/main/desktop-counts.ts";
import type { TrayCounts } from "../src/main/tray-counts.ts";
import { countsFrame, trayFixture } from "./helpers/tray-counts-fixture.ts";

// The desktop consumer of the counts stream: the tray title, its tooltip and the macOS dock badge,
// written through stub surfaces exactly as `tray.ts` writes them through the `Tray` and `app.dock`.

const base = { needsYou: 3, working: 5, idle: 2, backlog: 0 };
const inbox = (asks: number, held = false) => ({
  asks, blocking: asks, stillWorking: 0, unreadReports: 1, held, needYou: 3, working: 5,
});

/** Stub surfaces recording every write, wired to the stream through `countsChanged` as `tray.ts` is. */
function desktop(
  t: Parameters<typeof trayFixture>[0],
  readFallback: Parameters<typeof trayFixture>[1] = async () => new Response(null, { status: 503 }),
  readHealth?: Parameters<typeof trayFixture>[2],
) {
  const badges: string[] = [];
  const titles: string[] = [];
  const tooltips: string[] = [];
  const surfaces: DesktopCountsSurfaces = {
    setTitle: (title) => titles.push(title),
    setToolTip: (tooltip) => tooltips.push(tooltip),
    setDockBadge: (badge) => badges.push(badge),
  };
  let last: TrayCounts | null = null;
  let renders = 0;
  const fixture = trayFixture(t, readFallback, readHealth, (counts) => {
    if (!countsChanged(last, counts)) return;
    last = counts;
    renders += 1;
    applyDesktopCounts(counts, surfaces);
  });
  const send = async (counts: Record<string, unknown>) => {
    fixture.frame(countsFrame(counts));
    await setImmediate();
  };
  return { ...fixture, surfaces, badges, titles, tooltips, send, renders: () => renders };
}

test("the dock badge and the tray title follow the streamed asks, in full, and clear at zero", async (t) => {
  const d = desktop(t);
  await d.send({ ...base, inbox: inbox(3) });
  assert.equal(d.badges.at(-1), "3");
  assert.equal(d.titles.at(-1)?.trim(), "3");
  assert.equal(d.tooltips.at(-1), "Mission Control - 3 to answer · 3 need you · 5 working");

  await d.send({ ...base, inbox: inbox(2) });
  assert.equal(d.badges.at(-1), "2", "the asks alone changing re-renders, the session counts unchanged");
  assert.equal(d.renders(), 2);

  await d.send({ ...base, inbox: inbox(0) });
  assert.equal(d.badges.at(-1), "");
  assert.equal(d.titles.at(-1), "");

  await d.send({ ...base, inbox: inbox(100) });
  assert.equal(d.badges.at(-1), "100");
  assert.equal(d.titles.at(-1)?.trim(), "100", "no 99+ cap on the desktop");
});

test("without inbox the dock badge clears and the title falls back to needsYou", async (t) => {
  const d = desktop(t);
  await d.send({ ...base, inbox: inbox(4) });
  assert.equal(d.badges.at(-1), "4");
  await d.send(base);
  assert.equal(d.badges.at(-1), "", "the dock shows the Inbox figure only while the preview is on");
  assert.equal(d.titles.at(-1)?.trim(), "3");
  assert.equal(d.tooltips.at(-1), "Mission Control - 3 need you · 5 working · 2 idle");
});

test("counts going unavailable clear the dock badge", async (t) => {
  // A daemon that drops back to one without the counts stream: its default snapshot arrives on
  // the stream, the fallback route is missing and its health lacks the capability, so the tray
  // reads counts as unavailable (`null`).
  const d = desktop(
    t,
    async () => new Response(null, { status: 404 }),
    async () => Response.json({ service: "mission-control", capabilities: [] }),
  );
  await d.send({ ...base, inbox: inbox(3) });
  assert.equal(d.badges.at(-1), "3");
  d.frame('data: {"type":"snapshot"}\n\n');
  await setImmediate();
  await setImmediate();
  assert.equal(d.received.at(-1), null);
  assert.equal(d.badges.at(-1), "");
  assert.equal(d.titles.at(-1), "");
  assert.equal(d.tooltips.at(-1), "Mission Control - Session counts unavailable · Update daemon");
});

test("the held state alone re-renders, its tooltip appears and clears, and the figure stays", async (t) => {
  const d = desktop(t);
  await d.send({ ...base, inbox: inbox(3) });
  await d.send({ ...base, inbox: inbox(3, true) });
  assert.equal(d.renders(), 2);
  assert.match(d.tooltips.at(-1)!, /^Mission Control - Inbox held · 3 to answer/);
  assert.equal(d.badges.at(-1), "3");
  assert.equal(d.titles.at(-1)?.trim(), "3");
  await d.send({ ...base, inbox: inbox(3) });
  assert.equal(d.renders(), 3);
  assert.doesNotMatch(d.tooltips.at(-1)!, /held/);
  assert.equal(d.badges.at(-1), "3");
});

test("stopping the stream and clearing on quit empties the dock badge", async (t) => {
  const d = desktop(t);
  await d.send({ ...base, inbox: inbox(3) });
  d.stop();
  clearDesktopCounts(d.surfaces);
  assert.equal(d.badges.at(-1), "");
});

test("desktopCountsView: tooltip text, the held tooltip, the needsYou fallback and the display rule", () => {
  assert.deepEqual(desktopCountsView({ ...base, inbox: { ...inbox(6), needYou: 3, working: 5 } }), {
    title: " 6",
    summary: "6 to answer · 3 need you · 5 working",
    tooltip: "Mission Control - 6 to answer · 3 need you · 5 working",
    dockBadge: "6",
  });
  assert.equal(desktopCountsView({ ...base, inbox: inbox(6, true) }).tooltip, "Mission Control - Inbox held · 6 to answer · 3 need you · 5 working");
  assert.deepEqual(desktopCountsView(base), {
    title: " 3",
    summary: "3 need you · 5 working · 2 idle",
    tooltip: "Mission Control - 3 need you · 5 working · 2 idle",
    dockBadge: "",
  });
  assert.equal(desktopCountsView({ ...base, needsYou: 0 }).title, "");
  for (const [asks, shown] of [[0, ""], [3, "3"], [100, "100"]] as const) {
    const view = desktopCountsView({ ...base, inbox: inbox(asks) });
    assert.equal(view.title.trim(), shown);
    assert.equal(view.dockBadge, shown);
  }
  assert.equal(desktopCountsView(null).dockBadge, "");
  // Figures from a daemon that sends no column counts read the session counts instead.
  const { needYou: _n, working: _w, ...bare } = inbox(1);
  assert.equal(desktopCountsView({ ...base, inbox: bare }).summary, "1 to answer · 3 need you · 5 working");
});

test("countsChanged watches the session counts, the asks and the held state", () => {
  const a: TrayCounts = { ...base, inbox: inbox(3) };
  assert.equal(countsChanged(a, { ...a }), false);
  assert.equal(countsChanged(a, { ...a, backlog: 9 }), false, "the backlog is not drawn");
  assert.equal(countsChanged(a, { ...a, inbox: inbox(4) }), true);
  assert.equal(countsChanged(a, { ...a, inbox: inbox(3, true) }), true);
  assert.equal(countsChanged(a, base), true);
  assert.equal(countsChanged(a, null), true);
});

test("held spoken replies follow the count in the title and tooltip, and never reach the dock badge", () => {
  const writes = { title: "", tooltip: "", badge: "" };
  const surfaces: DesktopCountsSurfaces = {
    setTitle: (title) => { writes.title = title; },
    setToolTip: (tooltip) => { writes.tooltip = tooltip; },
    setDockBadge: (badge) => { writes.badge = badge; },
  };
  const held = { title: "4 held", tooltip: "4 spoken replies held during the call" };
  applyDesktopCounts({ ...base, inbox: inbox(2) }, surfaces, held);
  assert.deepEqual(writes, { title: " 2 · 4 held", tooltip: "Mission Control - 2 to answer · 3 need you · 5 working · 4 spoken replies held during the call", badge: "2" });
  applyDesktopCounts({ ...base, inbox: inbox(0) }, surfaces, held);
  assert.deepEqual([writes.title, writes.badge], [" 4 held", ""]);
  applyDesktopCounts({ ...base, inbox: inbox(0) }, surfaces, null);
  assert.equal(writes.title, "", "nothing held, nothing beside the icon");
});
