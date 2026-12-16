import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { enableVoice } from "../fixtures/voice.ts";
import { openNamesAndRoutingSection } from "../fixtures/voice-settings.ts";
import type { Session, Task } from "../../src/shared/types.ts";
import type { VoiceState } from "../../src/shared/voice.ts";

// Settings > Voice > Names & routing: the unclear-sentence settings come first and the roster
// last. The roster table lists every resident and only the sessions running now, and past twenty
// rows it scrolls under a header that stays in view. No model tokens are spent: the dispatched
// sessions run the faked Agent SDK.

const EVIDENCE = process.env.MC_E2E_EVIDENCE ? artifactsDir("voice-roster-settings") : null;
const PERSONA_ID = "builtin:code-risk-reviewer";
const VISIBLE_ROWS = 20;
// Distinct from each other and from the call signs, so every row is one line and reads "Distinct".
const FILL_NAMES = ["Alder", "Basalt", "Cobalt", "Dahlia", "Egret", "Falcon", "Heron", "Indigo", "Kestrel", "Lagoon",
  "Magpie", "Nectar", "Orchid", "Pelican", "Quartz", "Raven", "Tundra", "Umber", "Walnut", "Yarrow", "Zephyr", "Bramble",
  "Copper", "Fennel"];

async function capture(target: Locator, name: string): Promise<void> {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  const page = target.page();
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`), animations: "disabled" });
  // oxlint-disable-next-line no-console
  console.log(`CAPTURED ${join(EVIDENCE, `${name}.png`)}`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(daemon.baseURL + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

async function dispatch(daemon: DaemonHandle, title: string, callSign: string): Promise<Task> {
  return api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, intent: title, title, kind: "ship", agent: "claude", runtime: "sdk", workflowId: null, callSign,
  });
}

async function roster(daemon: DaemonHandle): Promise<VoiceState["roster"]> {
  return (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state.roster;
}

const rosterTable = (page: Page) => page.getByRole("table", { name: "Agents that answer to a spoken name" });
const rowFor = (page: Page, say: string) =>
  rosterTable(page).getByRole("row").filter({ has: page.getByRole("cell", { name: say, exact: true }) });

test("the roster follows the routing settings, lists residents and running sessions only, and scrolls past twenty rows", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 1500 });
  await enableVoice(daemon);

  const running = await dispatch(daemon, "Keep the build green", "Granite");
  const stopped = await dispatch(daemon, "Trim the changelog", "Juniper");
  await expect.poll(async () => {
    const sessions = await api<Session[]>(daemon, "/api/sessions");
    return [running, stopped].every((task) => {
      const session = sessions.find((candidate) => candidate.task?.id === task.id);
      return !!session?.agentSessionId && session.state === "idle";
    });
  }, { timeout: 90_000 }).toBe(true);
  await api(daemon, `/api/tasks/${stopped.id}/complete`, { outcome: "Stood down" });
  // The stopped session stays on the roster voice routes by, so "Juniper isn't running" can be said.
  await expect.poll(async () => (await roster(daemon)).find((entry) => entry.name === "Juniper")?.state, { timeout: 30_000 })
    .toBe("not-running");

  await openNamesAndRoutingSection(page, "Addressable names", daemon.baseURL);
  const routing = page.getByRole("tabpanel", { name: "Names & routing", exact: true });

  // Addressable names is its own section pill under Names & routing, separated from routing rules and keys.
  const sectionTabs = routing.getByRole("tablist", { name: "Names & routing sections" });
  const rosterTab = sectionTabs.getByRole("tab", { name: "Addressable names", exact: true });
  const rosterBadge = rosterTab.locator(".voice-section-badge");
  await expect(rosterTab).toHaveAttribute("aria-selected", "true");
  await expect(routing.locator(".settings-group-label")).toHaveText(["Who you can address"]);
  await expect(routing.getByRole("combobox", { name: "Decision model provider" })).toHaveCount(0);

  // Running session listed, stopped session left out, every resident listed.
  await expect(rowFor(page, "Granite").getByRole("cell")).toHaveText(["Keep the build green", "Session", "Granite", "Running", "Distinct"]);
  await expect(rowFor(page, "Juniper")).toHaveCount(0);
  const residents = (await roster(daemon)).filter((entry) => entry.kind === "resident");
  const kinds = rosterTable(page).locator("tbody td.voice-roster-kind");
  await expect(kinds.filter({ hasText: "Resident" })).toHaveCount(residents.length);
  await expect(kinds.filter({ hasText: "Session" })).toHaveCount(1);
  await expect(rosterBadge).toHaveText(String(residents.length + 1));
  await expect(rosterBadge).not.toHaveClass(/is-warn/);

  // A short roster has no scroll bar.
  await expect(routing.getByRole("region", { name: "Who you can address" })).toHaveCount(0);
  const scroller = routing.locator(".voice-roster-scroll");
  expect(await scroller.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
  await capture(routing, "01-short-roster");

  // Fill to the exact 20-row boundary: twenty rows still fit without a scroll bar or region.
  const total = 25;
  const toCap = VISIBLE_ROWS - residents.length - 1;
  const extra = total - residents.length - 1;
  expect(extra).toBeLessThanOrEqual(FILL_NAMES.length);
  for (const name of FILL_NAMES.slice(0, toCap)) {
    await api(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
      identity: { name, description: "Fills the roster" },
      persona: { personaId: PERSONA_ID },
    } });
  }
  const bodyRows = rosterTable(page).locator("tbody tr");
  await expect(bodyRows).toHaveCount(VISIBLE_ROWS);
  await expect(rosterBadge).toHaveText(String(VISIBLE_ROWS));
  await expect(rosterBadge).not.toHaveClass(/is-warn/);
  await expect(routing.getByRole("region", { name: "Who you can address" })).toHaveCount(0);
  expect(await scroller.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);

  // Adding the 21st row crosses the cap: the scroll region appears with row 20 at the bottom edge.
  await api(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
    identity: { name: FILL_NAMES[toCap]!, description: "Fills the roster" },
    persona: { personaId: PERSONA_ID },
  } });
  await expect(bodyRows).toHaveCount(VISIBLE_ROWS + 1);
  await expect(rosterBadge).toHaveText(String(VISIBLE_ROWS + 1));
  const region = routing.getByRole("region", { name: "Who you can address" });
  await expect(region).toBeVisible();
  await region.scrollIntoViewIfNeeded();
  await expect.poll(() => region.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await expect.poll(() => capFit(region, bodyRows).then((fit) => fit.lastFits <= 1 && fit.nextBelow)).toBe(true);

  // Fill through 25 rows and check scrolling to the end keeps the header sticky.
  for (const name of FILL_NAMES.slice(toCap + 1, extra)) {
    await api(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
      identity: { name, description: "Fills the roster" },
      persona: { personaId: PERSONA_ID },
    } });
  }
  await expect(bodyRows).toHaveCount(total);
  await expect(rosterBadge).toHaveText(String(total));
  await expect(rowFor(page, "Juniper")).toHaveCount(0);

  await expect(region).toBeVisible();
  await region.scrollIntoViewIfNeeded();
  await expect.poll(() => region.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  // The visible height ends at the twentieth row: it shows in full, the twenty-first starts below.
  const regionBox = (await region.boundingBox())!;
  const twentieth = (await bodyRows.nth(VISIBLE_ROWS - 1).boundingBox())!;
  const twentyFirst = (await bodyRows.nth(VISIBLE_ROWS).boundingBox())!;
  expect(Math.abs(twentieth.y + twentieth.height - (regionBox.y + regionBox.height))).toBeLessThanOrEqual(1);
  expect(twentyFirst.y).toBeGreaterThanOrEqual(regionBox.y + regionBox.height - 1);
  await capture(routing, "02-capped-roster-top");

  // Scrolled to the end, the last row is in view and the header stays pinned at the top.
  await region.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(bodyRows.last()).toBeInViewport();
  const header = rosterTable(page).getByRole("columnheader", { name: "Agent" });
  const headerBox = (await header.boundingBox())!;
  expect(Math.abs(headerBox.y - regionBox.y)).toBeLessThanOrEqual(1);
  await expect(rosterTable(page).getByRole("columnheader")).toHaveText(["Agent", "Kind", "Say", "State", "Check"]);
  await capture(routing, "03-capped-roster-scrolled");
});

/** The scrollport's bottom against the 20th and 21st rows: both gaps are 0 when exactly twenty rows show. */
async function capFit(region: Locator, rows: Locator): Promise<{ height: number; lastFits: number; nextBelow: boolean }> {
  const box = (await region.boundingBox())!;
  const twentieth = (await rows.nth(VISIBLE_ROWS - 1).boundingBox())!;
  const twentyFirst = (await rows.nth(VISIBLE_ROWS).boundingBox())!;
  return {
    height: Math.round(box.height),
    lastFits: Math.abs(twentieth.y + twentieth.height - (box.y + box.height)),
    nextBelow: twentyFirst.y >= box.y + box.height - 1,
  };
}

test("the capped roster measures its twenty rows again when the pane narrows and rows wrap", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1400, height: 1500 });
  await enableVoice(daemon);
  // Seed distinct residents first so the badge starts clean, then add a long sound-alike name live.
  const residents = (await roster(daemon)).filter((entry) => entry.kind === "resident").length;
  const total = VISIBLE_ROWS + 4;
  for (const name of FILL_NAMES.slice(0, total - residents - 1)) {
    await api(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
      identity: { name, description: "Fills the roster" },
      persona: { personaId: PERSONA_ID },
    } });
  }

  await openNamesAndRoutingSection(page, "Addressable names", daemon.baseURL);
  const routing = page.getByRole("tabpanel", { name: "Names & routing", exact: true });
  const rosterBadge = routing.getByRole("tablist", { name: "Names & routing sections" })
    .getByRole("tab", { name: "Addressable names", exact: true })
    .locator(".voice-section-badge");
  const rows = rosterTable(page).locator("tbody tr");
  await expect(rows).toHaveCount(total - 1);
  await expect(rosterBadge).toHaveText(String(total - 1));
  await expect(rosterBadge).not.toHaveClass(/is-warn/);

  // Adding a sound-alike long name updates the badge live with the warning count and wraps on narrow panes.
  await api(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
    identity: { name: "Alder of the Northern Release Train Steward", description: "Fills the roster" },
    persona: { personaId: PERSONA_ID },
  } });
  await expect(rows).toHaveCount(total);
  await expect(rosterBadge).toHaveText(`${total} · 2 warn`);
  await expect(rosterBadge).toHaveClass(/is-warn/);
  const region = routing.getByRole("region", { name: "Who you can address" });
  await region.scrollIntoViewIfNeeded();
  await expect.poll(() => capFit(region, rows).then((fit) => fit.lastFits <= 1 && fit.nextBelow)).toBe(true);
  const wide = await capFit(region, rows);
  const longRow = rowFor(page, "Alder of the Northern Release Train Steward");
  const wideRowHeight = (await longRow.boundingBox())!.height;
  await capture(routing, "04-capped-roster-wide");

  await page.setViewportSize({ width: 860, height: 1500 });
  // The long row now wraps, so twenty rows need a taller scrollport.
  await expect.poll(async () => (await longRow.boundingBox())!.height).toBeGreaterThan(wideRowHeight + 4);
  await region.scrollIntoViewIfNeeded();
  await expect.poll(() => capFit(region, rows).then((fit) => fit.lastFits <= 1 && fit.nextBelow)).toBe(true);
  const narrow = await capFit(region, rows);
  expect(narrow.height).toBeGreaterThan(wide.height);
  await capture(routing, "05-capped-roster-narrow");

  // The last row is still reachable by scrolling the region.
  await expect(rows.last()).not.toBeInViewport();
  await region.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(rows.last()).toBeInViewport();
  await capture(routing, "06-capped-roster-narrow-scrolled");
});
