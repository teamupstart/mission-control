import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectDashboardReady, waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { holdToTalk, runningAgent } from "../fixtures/voice-cards.ts";
import { beSpeaker, enableVoice, startModelServer, type ModelServer } from "../fixtures/voice.ts";
import { downloadSpeakerVoices, openSpokenRepliesSection } from "../fixtures/voice-settings.ts";

/**
 * Orca restyle Phase 3 (Triage & Interactive Overlays):
 * Attention Inbox & Reviews, Dispatch & Guided Dispatch, Command Palette,
 * Recurring Missions, Roundup / Sitrep, lifecycle confirm modals, and floating Voice cards.
 *
 * Drives the built dashboard against an isolated daemon with faked agent and voice fixtures
 * (zero model tokens) across Orca Dark and Orca Light skins.
 */

const EVIDENCE = artifactsDir("orca-overlays");
// `chordFromEvent` derives `cmd` from `e.metaKey` on every platform (see `palette.spec.ts`).
const PALETTE_SHORTCUT = "Meta+k";

interface SkinExpectation {
  skin: "orca-dark" | "orca-light";
  dialogSurface: string;
  dialogBorder: string;
  fg: string;
  panel: string;
  bg2: string;
  border: string;
  borderStrong: string;
  primaryFill: string;
  primaryInk: string;
  /** Neutral active wash channel: white (255) in Dark, black (0) in Light. */
  neutralChannel: 255 | 0;
  activeAlpha: number;
  activeBorderAlpha: number;
}

const ORCA_SKINS: Record<"orca-dark" | "orca-light", SkinExpectation> = {
  "orca-dark": {
    skin: "orca-dark",
    dialogSurface: "rgb(23, 23, 23)",
    dialogBorder: "rgb(56, 56, 56)",
    fg: "rgb(240, 240, 240)",
    panel: "rgb(23, 23, 23)",
    bg2: "rgb(20, 20, 20)",
    border: "rgb(42, 42, 42)",
    borderStrong: "rgb(56, 56, 56)",
    primaryFill: "rgb(229, 229, 229)",
    primaryInk: "rgb(23, 23, 23)",
    neutralChannel: 255,
    activeAlpha: 0.095,
    activeBorderAlpha: 0.12,
  },
  "orca-light": {
    skin: "orca-light",
    dialogSurface: "rgb(255, 255, 255)",
    dialogBorder: "rgb(212, 212, 212)",
    fg: "rgb(10, 10, 10)",
    panel: "rgb(255, 255, 255)",
    bg2: "rgb(250, 250, 250)",
    border: "rgb(229, 229, 229)",
    borderStrong: "rgb(212, 212, 212)",
    primaryFill: "rgb(23, 23, 23)",
    primaryInk: "rgb(250, 250, 250)",
    neutralChannel: 0,
    activeAlpha: 0.075,
    activeBorderAlpha: 0.1,
  },
};

function parseRgba(value: string | null): { r: number; g: number; b: number; a: number } | null {
  if (!value) return null;
  const match = value.match(
    /^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/,
  );
  if (!match) return null;
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function isNeutralRgba(
  actual: string | null,
  channel: 0 | 255,
  expectedAlpha: number,
): boolean {
  const parsed = parseRgba(actual);
  if (!parsed) return false;
  return (
    parsed.r === channel &&
    parsed.g === channel &&
    parsed.b === channel &&
    Math.abs(parsed.a - expectedAlpha) < 0.01
  );
}

async function expectSettledNeutralSelection(
  locator: Locator,
  expected: SkinExpectation,
  label: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const colors = await locator.evaluate((el) => ({
          bg: getComputedStyle(el).backgroundColor,
          border: getComputedStyle(el).borderTopColor,
        }));
        return (
          isNeutralRgba(colors.bg, expected.neutralChannel, expected.activeAlpha) &&
          isNeutralRgba(colors.border, expected.neutralChannel, expected.activeBorderAlpha)
        );
      },
      { message: `${label} should settle to neutral --surface-active background and border` },
    )
    .toBe(true);
}

async function shoot(page: Page, name: string, target?: Locator): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await (target ?? page).screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/orca-overlays/${name}.png`);
}

async function setUiConfig(daemon: DaemonHandle, patch: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  expect(response.ok, "daemon should accept ui config update").toBe(true);
}

async function setAway(daemon: DaemonHandle, away: boolean): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/away`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ away }),
  });
  expect(response.ok, `daemon should accept away=${String(away)}`).toBe(true);
}

async function seedPausedMission(daemon: DaemonHandle, name: string): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/schedules`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name,
      expression: "0 3 * * *",
      timezone: "UTC",
      overlapPolicy: "skip-active",
      missedPolicy: "coalesce-latest",
      enabled: false,
      template: {
        title: `${name} task`,
        intent: `Run ${name} against the repository.`,
        repoRoot: daemon.repo,
        kind: "ship",
      },
    }),
  });
  expect(response.ok, `daemon should create schedule ${name}: ${await response.clone().text()}`).toBe(true);
}

function daemonToken(daemon: DaemonHandle): string {
  return readFileSync(join(daemon.home, "token"), "utf8").trim();
}

async function dispatchFakeSession(page: Page, daemon: DaemonHandle, goal: string): Promise<string> {
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(goal);
  await dialog
    .locator("select")
    .filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let cwd: string | null = null;
  await expect
    .poll(async () => {
      const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{
        cwd: string | null;
      }>;
      cwd = sessions[0]?.cwd ?? null;
      return cwd;
    }, { message: "dispatched session never reported a working directory" })
    .not.toBeNull();
  return cwd!;
}

async function seedPendingDecision(
  daemon: DaemonHandle,
  cwd: string,
  title = "Which cache eviction policy should the worker use?",
): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-harness-token": daemonToken(daemon),
    },
    body: JSON.stringify({
      env: {},
      cwd,
      kind: "input",
      title,
      body: `${title}\n\nBoth options fit the current memory budget; pick the tradeoff you want before implementation starts.`,
      snoozable: true,
      decisions: [
        {
          id: "q",
          question: title,
          allowOther: true,
          options: [
            {
              id: "lru",
              label: "Bounded LRU with size cap",
              detail: "Predictable memory ceiling with zero background sweeps.",
              recommended: true,
            },
            {
              id: "ttl",
              label: "Sliding 15-minute TTL",
              detail: "Drops stale entries automatically even under low traffic.",
            },
          ],
        },
      ],
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

async function openAttentionInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toAnswer = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toAnswer.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 30_000 });
  return inbox;
}

async function waitUiConfigPut(page: Page): Promise<void> {
  const res = await page.waitForResponse(
    (r) => r.url().endsWith("/api/ui/config") && r.request().method() === "PUT",
  );
  expect(res.ok(), "daemon should accept ui config toggle").toBe(true);
}

async function verifyGuidedDispatch(
  page: Page,
  dispatch: Locator,
  expected: SkinExpectation,
): Promise<void> {
  const guidedSwitch = dispatch.getByRole("switch", { name: "Guided" });
  await Promise.all([waitUiConfigPut(page), guidedSwitch.click()]);
  await expect(guidedSwitch).toHaveAttribute("aria-checked", "true");
  const rail = dispatch.getByRole("navigation", { name: "Guided dispatch" });
  await expect(rail).toBeVisible();

  // Commit the Repo step so the floating Kind picker opens and Repo moves to completed state.
  await expect(dispatch.getByPlaceholder("search repos or type a path…")).toBeFocused();
  await page.keyboard.press("Enter");

  const kindListbox = dispatch.getByRole("listbox", { name: "What kind of run is this?" });
  await expect(kindListbox).toBeVisible();

  // Repo rung transitioned to completed with Lucide Check icon.
  await expect(rail.locator(".dispatch-guided-rung.is-done")).toHaveCount(1);
  await expect(
    rail.locator(".dispatch-guided-rung.is-done .dispatch-guided-num svg[aria-hidden='true']"),
  ).toHaveCount(1);

  // Assert floating picker surface, active option neutral wash + border, and monochrome keycap.
  await expect
    .poll(async () => {
      const m = await dispatch.evaluate((el) => {
        const picker = el.querySelector<HTMLElement>(".dispatch-guided-picker");
        const active = el.querySelector<HTMLElement>(".dispatch-guided-option.is-on");
        const cap = el.querySelector<HTMLElement>(".dispatch-guided-option.is-on .dispatch-guided-cap");
        return {
          pickerBg: picker ? getComputedStyle(picker).backgroundColor : null,
          pickerBorder: picker ? getComputedStyle(picker).borderTopColor : null,
          pickerRadius: picker ? getComputedStyle(picker).borderRadius : null,
          optBg: active ? getComputedStyle(active).backgroundColor : null,
          optBorder: active ? getComputedStyle(active).borderTopColor : null,
          optRadius: active ? getComputedStyle(active).borderRadius : null,
          capBg: cap ? getComputedStyle(cap).backgroundColor : null,
          capColor: cap ? getComputedStyle(cap).color : null,
        };
      });
      return m;
    })
    .toMatchObject({
      pickerBg: expected.dialogSurface,
      pickerBorder: expected.dialogBorder,
      pickerRadius: "8px",
      optRadius: "6px",
      capBg: expected.primaryFill,
      capColor: expected.primaryInk,
    });

  await expectSettledNeutralSelection(
    dispatch.locator(".dispatch-guided-option.is-on"),
    expected,
    `${expected.skin} guided option`,
  );
  await shoot(page, `${expected.skin}-guided-dispatch`);

  // Pick an option in the Kind picker and verify the completed-step transition to Harness.
  await kindListbox.getByRole("option", { name: /^plan\b/i }).click();
  await expect(dispatch.getByRole("listbox", { name: "Which harness runs it?" })).toBeVisible();
  await expect(rail.locator(".dispatch-guided-rung.is-done")).toHaveCount(2);
  await expect(
    rail.locator(".dispatch-guided-rung.is-done .dispatch-guided-num svg[aria-hidden='true']"),
  ).toHaveCount(2);
  await expect(rail.getByRole("button", { name: /^Kind:/ })).toBeVisible();

  await Promise.all([waitUiConfigPut(page), guidedSwitch.click()]);
  await expect(guidedSwitch).toHaveAttribute("aria-checked", "false");
  await expect(rail).toHaveCount(0);
}

async function verifyCommandPalette(
  page: Page,
  expected: SkinExpectation,
  screenshotName: string,
): Promise<void> {
  await page.keyboard.press(PALETTE_SHORTCUT);
  const palette = page.getByRole("dialog", { name: "Search everything" });
  await expect(palette).toBeVisible();
  await expect(palette.locator(".pal-glass svg[aria-hidden='true']")).toHaveCount(1);
  expect(await palette.locator(".pal-row-icon svg[aria-hidden='true']").count()).toBeGreaterThan(0);

  // Verify keyboard navigation moves active selection.
  await expect(palette.getByRole("option").first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await expect(palette.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");

  // Assert Orca dialog surface and exact achromatic neutral selection background and border.
  const palMetrics = await palette.evaluate((el) => {
    const activeRow = el.querySelector<HTMLElement>(".pal-row.is-active");
    return {
      bg: getComputedStyle(el).backgroundColor,
      border: getComputedStyle(el).borderTopColor,
      radius: getComputedStyle(el).borderRadius,
      activeBg: activeRow ? getComputedStyle(activeRow).backgroundColor : null,
      activeBorder: activeRow ? getComputedStyle(activeRow).borderTopColor : null,
      activeRadius: activeRow ? getComputedStyle(activeRow).borderRadius : null,
    };
  });
  expect(palMetrics.bg).toBe(expected.dialogSurface);
  expect(palMetrics.border).toBe(expected.dialogBorder);
  expect(palMetrics.radius).toBe("10px");
  expect(palMetrics.activeRadius).toBe("6px");
  await expectSettledNeutralSelection(
    palette.locator(".pal-row.is-active"),
    expected,
    `${expected.skin} palette active row`,
  );

  await shoot(page, screenshotName);

  // Verify category-default Lucide icon rendering (command -> Terminal) and explicit row-level icon override (page:shipped -> Flag, not generic page Compass).
  const commandRow = palette.getByRole("option", { name: /^Dispatch an agent…, command/ });
  await expect(commandRow.locator(".pal-row-icon svg.lucide-terminal[aria-hidden='true']")).toHaveCount(1);

  const searchInput = palette.getByRole("combobox", { name: "Search everything" });
  await searchInput.fill("Ship log");
  const shippedRow = palette.getByRole("option", { name: /^Ship log, page/ });
  await expect(shippedRow).toBeVisible();
  await expect(shippedRow.locator(".pal-row-icon svg.lucide-flag[aria-hidden='true']")).toHaveCount(1);
  await expect(shippedRow.locator(".pal-row-icon svg.lucide-compass")).toHaveCount(0);

  // Exercise the inline setting switch in both OFF and ON rendered states.
  await searchInput.fill("Guided dispatch");
  const toggleRow = palette.getByRole("option", { name: /Guided dispatch/i }).first();
  await expect(toggleRow).toBeVisible();
  const sw = toggleRow.locator(".pal-switch");
  await expect(sw).toHaveAttribute("data-on", "false");
  await expect
    .poll(() =>
      sw.evaluate((el) => ({
        bg: getComputedStyle(el).backgroundColor,
        thumbLeft: getComputedStyle(el, "::after").left,
      })),
    )
    .toEqual({ bg: expected.borderStrong, thumbLeft: "2px" });

  await Promise.all([waitUiConfigPut(page), toggleRow.click()]);
  await expect(sw).toHaveAttribute("data-on", "true");
  await expect
    .poll(() =>
      sw.evaluate((el) => ({
        bg: getComputedStyle(el).backgroundColor,
        thumbBg: getComputedStyle(el, "::after").backgroundColor,
        thumbLeft: getComputedStyle(el, "::after").left,
      })),
    )
    .toEqual({ bg: expected.primaryFill, thumbBg: expected.primaryInk, thumbLeft: "14px" });

  // Restore OFF state so subsequent Dispatch checks keep Guided off.
  await Promise.all([waitUiConfigPut(page), toggleRow.click()]);
  await expect(sw).toHaveAttribute("data-on", "false");
  await expect
    .poll(() =>
      sw.evaluate((el) => ({
        bg: getComputedStyle(el).backgroundColor,
        thumbLeft: getComputedStyle(el, "::after").left,
      })),
    )
    .toEqual({ bg: expected.borderStrong, thumbLeft: "2px" });

  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
}

async function verifyRecurringMissions(
  page: Page,
  expected: SkinExpectation,
  selectName: string,
): Promise<void> {
  await page.getByRole("button", { name: "Recurring missions", exact: true }).click();
  const missions = page.getByRole("dialog", { name: "Recurring missions" });
  await expect(missions).toBeVisible();
  await expect(missions.getByRole("button", { name: "Create mission" }).locator("svg[aria-hidden='true']")).toHaveCount(1);
  await expect(missions.getByRole("button", { name: "Close", exact: true }).locator("svg[aria-hidden='true']")).toHaveCount(1);

  // Select the seeded mission row and verify catalog selection and detail surface styling.
  const targetRow = missions.locator("button.rm-row", { hasText: selectName });
  await expect(targetRow).toBeVisible();
  await targetRow.click();
  await expect(targetRow).toHaveClass(/\bis-selected\b/);

  const detail = missions.locator(".rm-detail");
  await expect(detail.getByRole("heading", { name: selectName })).toBeVisible();
  await expect(detail.locator(".rm-row-icon svg[aria-hidden='true']")).toHaveCount(1);

  await expect
    .poll(() =>
      missions.evaluate((el) => {
        const catalog = el.querySelector<HTMLElement>(".rm-catalog");
        const detailEl = el.querySelector<HTMLElement>(".rm-detail");
        const selRow = el.querySelector<HTMLElement>(".rm-row.is-selected");
        const selIcon = el.querySelector<HTMLElement>(".rm-row.is-selected .rm-row-icon");
        return {
          panelBg: getComputedStyle(el).backgroundColor,
          panelBorder: getComputedStyle(el).borderTopColor,
          panelRadius: getComputedStyle(el).borderRadius,
          catalogBg: catalog ? getComputedStyle(catalog).backgroundColor : null,
          catalogBorder: catalog ? getComputedStyle(catalog).borderTopColor : null,
          detailBg: detailEl ? getComputedStyle(detailEl).backgroundColor : null,
          detailBorder: detailEl ? getComputedStyle(detailEl).borderTopColor : null,
          rowRadius: selRow ? getComputedStyle(selRow).borderRadius : null,
          selIconBg: selIcon ? getComputedStyle(selIcon).backgroundColor : null,
        };
      }),
    )
    .toEqual({
      panelBg: expected.dialogSurface,
      panelBorder: expected.dialogBorder,
      panelRadius: "10px",
      catalogBg: expected.bg2,
      catalogBorder: expected.border,
      detailBg: expected.panel,
      detailBorder: expected.border,
      rowRadius: "6px",
      selIconBg: expected.panel,
    });

  await expectSettledNeutralSelection(
    targetRow,
    expected,
    `${expected.skin} recurring missions selected row`,
  );
  await shoot(page, `${expected.skin}-recurring-missions`);

  await page.keyboard.press("Escape");
  await expect(missions).toBeHidden();
}

async function verifyAwayDigestAndRoundup(
  page: Page,
  daemon: DaemonHandle,
  cwd: string,
  expected: SkinExpectation,
  questionTitle: string,
): Promise<void> {
  // Enter Away mode and confirm the browser observed away=true before buffering an event.
  const sawAwayOn = page.waitForResponse(
    async (res) =>
      res.url().endsWith("/api/away") &&
      res.request().method() === "GET" &&
      ((await res.json().catch(() => null)) as { away?: boolean } | null)?.away === true,
  );
  await setAway(daemon, true);
  await sawAwayOn;
  await expect
    .poll(async () => {
      const buf = (await (await fetch(`${daemon.baseURL}/api/away/buffer`)).json()) as {
        since: number | null;
      };
      return buf.since;
    })
    .not.toBeNull();

  // Seed a review while away so returning produces a non-empty digest.
  await seedPendingDecision(daemon, cwd, questionTitle);
  await expect
    .poll(async () => {
      const buf = (await (await fetch(`${daemon.baseURL}/api/away/buffer`)).json()) as {
        count: number;
      };
      return buf.count;
    })
    .toBeGreaterThan(0);

  // Return from Away mode; the return digest modal opens automatically.
  await setAway(daemon, false);
  const digest = page.getByRole("dialog", { name: "While you were away" });
  await expect(digest).toBeVisible({ timeout: 15_000 });
  await expect(digest.getByRole("button", { name: "Dismiss", exact: true }).locator("svg[aria-hidden='true']")).toHaveCount(1);

  const digestMetrics = await digest.evaluate((el) => {
    const primary = el.querySelector<HTMLElement>("button.btn-primary");
    return {
      bg: getComputedStyle(el).backgroundColor,
      border: getComputedStyle(el).borderTopColor,
      radius: getComputedStyle(el).borderRadius,
      primaryBg: primary ? getComputedStyle(primary).backgroundColor : null,
      primaryColor: primary ? getComputedStyle(primary).color : null,
    };
  });
  expect(digestMetrics).toEqual({
    bg: expected.dialogSurface,
    border: expected.dialogBorder,
    radius: "10px",
    primaryBg: expected.primaryFill,
    primaryColor: expected.primaryInk,
  });
  await shoot(page, `${expected.skin}-away-digest`);

  // Transition directly into the Roundup / Sitrep slide-over from the digest card.
  await digest.getByRole("button", { name: "Open sitrep", exact: true }).click();
  await expect(digest).toBeHidden();
  const sitrep = page.getByRole("dialog", { name: "Sitrep" });
  await expect(sitrep).toBeVisible();
  await expect(sitrep.getByRole("button", { name: "Close", exact: true }).locator("svg[aria-hidden='true']")).toHaveCount(1);

  const sitrepMetrics = await sitrep.evaluate((el) => ({
    bg: getComputedStyle(el).backgroundColor,
    borderLeft: getComputedStyle(el).borderLeftColor,
  }));
  expect(sitrepMetrics).toEqual({
    bg: expected.dialogSurface,
    borderLeft: expected.dialogBorder,
  });
  await shoot(page, `${expected.skin}-roundup-sitrep`);

  await sitrep.getByRole("button", { name: "Close", exact: true }).click();
  await expect(sitrep).toBeHidden();
}

async function verifyConfirmModals(page: Page, expected: SkinExpectation): Promise<void> {
  const railRow = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first();
  await railRow.click();

  const killTrigger = page.locator(".console-detail").getByRole("button", { name: "kill", exact: true });
  await expect(killTrigger).toBeVisible();
  await killTrigger.click();
  const killDialog = page.getByRole("dialog", { name: "Kill session" });
  await expect(killDialog).toBeVisible();
  await expectContentClearsBorder(killDialog);
  await expect(killDialog.getByRole("button", { name: "Close", exact: true }).locator("svg[aria-hidden='true']")).toHaveCount(1);
  await expect(killDialog.getByRole("button", { name: "Kill", exact: true })).toHaveClass(/\bbtn-danger\b/);
  await shoot(page, `${expected.skin}-kill-confirm`);
  await killDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(killDialog).toBeHidden();

  const completeTrigger = page.locator(".console-detail").getByRole("button", { name: "complete", exact: true });
  await expect(completeTrigger).toBeVisible();
  await completeTrigger.click();
  const completeDialog = page.getByRole("dialog", { name: "Complete task and close session" });
  await expect(completeDialog).toBeVisible();
  await expectContentClearsBorder(completeDialog);
  await expect(completeDialog.getByRole("button", { name: "Close", exact: true }).locator("svg[aria-hidden='true']")).toHaveCount(1);
  const completeBtn = completeDialog.getByRole("button", { name: "Complete & close" });
  await expect(completeBtn).toHaveClass(/\bbtn-primary\b/);
  const completeColors = await completeBtn.evaluate((el) => ({
    bg: getComputedStyle(el).backgroundColor,
    color: getComputedStyle(el).color,
  }));
  expect(completeColors).toEqual({
    bg: expected.primaryFill,
    color: expected.primaryInk,
  });
  await shoot(page, `${expected.skin}-complete-confirm`);
  await completeDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(completeDialog).toBeHidden();
}

async function verifyInboxDecisionAndSnooze(
  inbox: Locator,
  expected: SkinExpectation,
  screenshotName: string,
): Promise<void> {
  const radio = inbox.getByRole("radio", { name: /Bounded LRU with size cap/ });
  if (!(await radio.isChecked())) await radio.click();
  await expect(radio).toBeChecked();
  const pickedOption = inbox.locator(".decision-option.is-picked");
  await expect(pickedOption).toHaveCount(1);
  await expect
    .poll(async () => {
      const styles = await pickedOption.evaluate((el) => ({
        bg: getComputedStyle(el).backgroundColor,
        border: getComputedStyle(el).borderTopColor,
      }));
      return (
        styles.border === expected.fg &&
        isNeutralRgba(styles.bg, expected.neutralChannel, expected.activeAlpha)
      );
    })
    .toBe(true);
  await expect(inbox.getByRole("button", { name: "Submit", exact: true })).toBeEnabled();
  await shoot(inbox.page(), screenshotName);

  // Open Remind me later sheet, change the delay, and verify snooze chip + primary confirm button styling.
  const remindBtn = inbox.getByRole("button", { name: "Remind me later" });
  await remindBtn.click();
  await expect(inbox.getByRole("group", { name: "Remind me later" })).toBeVisible();
  await expectContentClearsBorder(inbox);

  const delayLabels = inbox.locator("label.snooze-delay");
  const alternateIdx = await delayLabels.evaluateAll((els) =>
    els.findIndex((el) => !el.classList.contains("is-picked")),
  );
  expect(alternateIdx).toBeGreaterThanOrEqual(0);
  const alternateDelay = delayLabels.nth(alternateIdx);
  await alternateDelay.click();
  await expect(alternateDelay).toHaveClass(/\bis-picked\b/);
  await expect
    .poll(async () => {
      const spanStyles = await alternateDelay.locator("span").evaluate((el) => ({
        bg: getComputedStyle(el).backgroundColor,
        border: getComputedStyle(el).borderTopColor,
        color: getComputedStyle(el).color,
        weight: getComputedStyle(el).fontWeight,
      }));
      return (
        isNeutralRgba(spanStyles.bg, expected.neutralChannel, expected.activeAlpha) &&
        spanStyles.border === expected.fg &&
        spanStyles.color === expected.fg &&
        spanStyles.weight === "600"
      );
    })
    .toBe(true);

  const snoozeConfirm = inbox.locator("button.btn-primary.btn-snooze");
  await expect(snoozeConfirm).toBeVisible();
  await expect(snoozeConfirm.locator("svg.clock-glyph[aria-hidden='true']")).toHaveCount(1);
  const snoozeBtnColors = await snoozeConfirm.evaluate((el) => ({
    bg: getComputedStyle(el).backgroundColor,
    color: getComputedStyle(el).color,
  }));
  expect(snoozeBtnColors).toEqual({
    bg: expected.primaryFill,
    color: expected.primaryInk,
  });

  await inbox.getByRole("button", { name: "Back", exact: true }).click();
  await expect(inbox.getByRole("group", { name: "Remind me later" })).toHaveCount(0);
}

async function verifyAlternativeDispatchModes(
  page: Page,
  expected: SkinExpectation,
): Promise<void> {
  const dispatch = page.getByRole("dialog", { name: "Dispatch an agent" });
  const modeGroup = dispatch.getByRole("radiogroup", { name: "Launch mode" });

  // Activate Ensemble mode and verify active switcher styling and Ensemble controls.
  const ensembleRadio = modeGroup.getByRole("radio", { name: "Ensemble" });
  await ensembleRadio.click();
  await expect(ensembleRadio).toHaveAttribute("aria-checked", "true");
  await expect(ensembleRadio).toHaveClass(/\bactive\b/);
  await expect
    .poll(() =>
      ensembleRadio.evaluate((el) => ({
        bg: getComputedStyle(el).backgroundColor,
        color: getComputedStyle(el).color,
        weight: getComputedStyle(el).fontWeight,
      })),
    )
    .toEqual({ bg: expected.panel, color: expected.fg, weight: "600" });

  await expect(dispatch.locator(".ensemble-dispatch")).toBeVisible();
  const activeStrategy = dispatch.locator(".ensemble-strategy-seg button.active");
  await expect(activeStrategy).toBeVisible();
  await expect
    .poll(() =>
      activeStrategy.evaluate((el) => ({
        bg: getComputedStyle(el).backgroundColor,
        color: getComputedStyle(el).color,
      })),
    )
    .toEqual({ bg: expected.panel, color: expected.fg });
  await expect(dispatch.locator(".ensemble-roster")).toBeVisible();

  // Activate Resident mode and verify active switcher styling and active profile card styling.
  const residentRadio = modeGroup.getByRole("radio", { name: "Resident" });
  await residentRadio.click();
  const residentDialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  const residentModeGroup = residentDialog.getByRole("radiogroup", { name: "Launch mode" });
  const activeResidentRadio = residentModeGroup.getByRole("radio", { name: "Resident" });
  await expect(activeResidentRadio).toHaveAttribute("aria-checked", "true");
  await expect(activeResidentRadio).toHaveClass(/\bactive\b/);
  await expect
    .poll(() =>
      activeResidentRadio.evaluate((el) => ({
        bg: getComputedStyle(el).backgroundColor,
        color: getComputedStyle(el).color,
        weight: getComputedStyle(el).fontWeight,
      })),
    )
    .toEqual({ bg: expected.panel, color: expected.fg, weight: "600" });

  const profileCards = residentDialog.locator("button.resident-profile-card");
  await expect(profileCards.first()).toBeVisible();
  const targetProfile = (await profileCards.count()) > 1 ? profileCards.nth(1) : profileCards.first();
  await targetProfile.click();
  await expect(targetProfile).toHaveAttribute("aria-checked", "true");
  await expect(targetProfile).toHaveClass(/\bactive\b/);
  await expect
    .poll(async () => {
      const cardStyles = await targetProfile.evaluate((el) => ({
        bg: getComputedStyle(el).backgroundColor,
        border: getComputedStyle(el).borderTopColor,
      }));
      return (
        cardStyles.border === expected.fg &&
        isNeutralRgba(cardStyles.bg, expected.neutralChannel, expected.activeAlpha)
      );
    })
    .toBe(true);
  await expect(residentDialog.locator("button.btn-primary")).toBeVisible();

  // Switch cleanly back to Single agent mode.
  await residentModeGroup.getByRole("radio", { name: "Single agent" }).click();
  await expect(
    page
      .getByRole("dialog", { name: "Dispatch an agent" })
      .getByRole("radiogroup", { name: "Launch mode" })
      .getByRole("radio", { name: "Single agent" }),
  ).toHaveAttribute("aria-checked", "true");
}

async function verifyCoreOverlaysForSkin(
  page: Page,
  daemon: DaemonHandle,
  skin: "orca-dark" | "orca-light",
): Promise<void> {
  const expected = ORCA_SKINS[skin];
  await page.setViewportSize({ width: 1440, height: 900 });
  await setUiConfig(daemon, { skin, layout: "console", guidedDispatch: false });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expectDashboardReady(page);
  await expect(page.locator("html")).toHaveAttribute("data-skin", skin);

  const cwd = await dispatchFakeSession(page, daemon, `Review overlay surfaces in ${skin}`);
  await seedPendingDecision(daemon, cwd);

  // ---- 1. Attention Inbox ----
  const inbox = await openAttentionInbox(page);
  await expectContentClearsBorder(inbox);

  // Pill filter tabs, quiet active row selection, flat option cards, ghost Remind/Dismiss, monochrome Submit.
  const inboxMetrics = await inbox.evaluate((el) => {
    const tabOn = el.querySelector<HTMLElement>(".inbox-split-tab.is-on");
    const rowSel = el.querySelector<HTMLElement>(".inbox-split-row.is-selected");
    const opt = el.querySelector<HTMLElement>(".decision-option");
    const submit = el.querySelector<HTMLElement>("button.btn-approve");
    const remind = el.querySelector<HTMLElement>("button.btn-later");
    return {
      modalRadius: getComputedStyle(el).borderRadius,
      tabRadius: tabOn ? getComputedStyle(tabOn).borderRadius : null,
      tabBg: tabOn ? getComputedStyle(tabOn).backgroundColor : null,
      rowRadius: rowSel ? getComputedStyle(rowSel).borderRadius : null,
      rowShadow: rowSel ? getComputedStyle(rowSel).boxShadow : null,
      optRadius: opt ? getComputedStyle(opt).borderRadius : null,
      submitBg: submit ? getComputedStyle(submit).backgroundColor : null,
      submitColor: submit ? getComputedStyle(submit).color : null,
      remindGhost: remind ? remind.classList.contains("btn-ghost") : false,
    };
  });
  expect(inboxMetrics.modalRadius).toBe("10px");
  expect(inboxMetrics.tabRadius).toBe("6px");
  expect(inboxMetrics.tabBg).not.toBe("rgba(0, 0, 0, 0)");
  expect(inboxMetrics.rowRadius).toBe("6px");
  expect(inboxMetrics.rowShadow).toBe("none");
  expect(inboxMetrics.optRadius).toBe("8px");
  expect(inboxMetrics.submitBg).toBe(expected.primaryFill);
  expect(inboxMetrics.submitColor).toBe(expected.primaryInk);
  expect(inboxMetrics.remindGhost).toBe(true);

  // Decorative Lucide icons on Remind and Chat about it, with preserved accessible names.
  const remindBtn = inbox.getByRole("button", { name: "Remind me later" });
  await expect(remindBtn).toBeVisible();
  await expect(remindBtn.locator("svg.clock-glyph[aria-hidden='true']")).toHaveCount(1);
  await expect(inbox.locator("svg.chat-glyph[aria-hidden='true']")).toHaveCount(1);

  // Pick the recommended option card, assert selection colors, and exercise Remind me later sheet.
  await verifyInboxDecisionAndSnooze(inbox, expected, `${skin}-attention-inbox`);
  await inbox.getByRole("button", { name: "Close (esc)" }).click();
  await expect(inbox).toBeHidden();

  // ---- 2. Dispatch Modal & Guided Dispatch ----
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dispatch = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dispatch).toBeVisible();
  await expectContentClearsBorder(dispatch);

  const modeGroup = dispatch.getByRole("radiogroup", { name: "Launch mode" });
  await expect(modeGroup.getByRole("radio", { name: "Single agent" })).toHaveAttribute("aria-checked", "true");
  await expect(modeGroup.getByRole("radio", { name: "Ensemble" })).toBeVisible();
  await expect(modeGroup.getByRole("radio", { name: "Resident" })).toBeVisible();
  await expect(dispatch.getByRole("button", { name: "Close", exact: true }).locator("svg[aria-hidden='true']")).toHaveCount(1);
  await expect(dispatch.locator(".dispatch-workflow-mark svg[aria-hidden='true']")).toHaveCount(1);

  const dispatchMetrics = await dispatch.evaluate((el) => {
    const primary = el.querySelector<HTMLElement>("button.btn-primary");
    const seg = el.querySelector<HTMLElement>(".dispatch-mode-toggle");
    return {
      modalRadius: getComputedStyle(el).borderRadius,
      segRadius: seg ? getComputedStyle(seg).borderRadius : null,
      primaryBg: primary ? getComputedStyle(primary).backgroundColor : null,
      primaryColor: primary ? getComputedStyle(primary).color : null,
    };
  });
  expect(dispatchMetrics.modalRadius).toBe("10px");
  expect(dispatchMetrics.segRadius).toBe("6px");
  expect(dispatchMetrics.primaryBg).toBe(expected.primaryFill);
  expect(dispatchMetrics.primaryColor).toBe(expected.primaryInk);
  // Fill a short brief so the monochrome primary CTA renders at full contrast before capturing.
  await dispatch.getByPlaceholder("What should this agent do?").fill("Verify Orca dialog tokens across Dark and Light skins");
  await expect(dispatch.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
  await shoot(page, `${skin}-dispatch-modal`);
  await dispatch.getByRole("button", { name: "Clear", exact: true }).click();

  // Exercise Guided Dispatch floating picker, active option styling, and completed-step checkmarks.
  await verifyGuidedDispatch(page, dispatch, expected);
  // Exercise Ensemble and Resident launch modes and their active selection styling.
  await verifyAlternativeDispatchModes(page, expected);
  await dispatch.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dispatch).toBeHidden();

  // ---- 3. Command Palette ----
  await verifyCommandPalette(page, expected, `${skin}-command-palette`);

  // ---- 4. Feedback & Lifecycle Confirm Modals ----
  await page.getByRole("button", { name: "Report product feedback", exact: true }).click();
  const feedback = page.getByRole("dialog", { name: "Report product feedback" });
  await expect(feedback).toBeVisible();
  await expectContentClearsBorder(feedback);
  await expect(feedback.getByRole("button", { name: "Close feedback form" }).locator("svg[aria-hidden='true']")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(feedback).toBeHidden();

  // Kill & Complete confirm modals from Console detail.
  await verifyConfirmModals(page, expected);
}

test.describe("Phase 3 overlay surfaces", () => {
  test.use({ daemonEnv: { MISSION_AWAY_POLL_MS: "100" } });

  test("Attention Inbox, Dispatch, Guided Dispatch, Command Palette, and confirm modals conform to Orca Dark", async ({
    page,
    daemon,
  }) => {
    await verifyCoreOverlaysForSkin(page, daemon, "orca-dark");
  });

  test("Attention Inbox, Dispatch, Guided Dispatch, Command Palette, and confirm modals conform to Orca Light", async ({
    page,
    daemon,
  }) => {
    await verifyCoreOverlaysForSkin(page, daemon, "orca-light");
  });

test("Populated Recurring Missions, Away Digest, and Roundup (Sitrep) conform to Orca across Dark and Light skins", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setUiConfig(daemon, { skin: "orca-dark", layout: "console", guidedDispatch: false });
  await seedPausedMission(daemon, "Nightly build audit");
  await seedPausedMission(daemon, "Weekly dependency check");

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expectDashboardReady(page);
  const cwd = await dispatchFakeSession(page, daemon, "Verify missions, away digest, and roundup");

  // Orca Dark: populated Recurring Missions selection + detail, Away Digest -> Roundup (Sitrep).
  await verifyRecurringMissions(page, ORCA_SKINS["orca-dark"], "Weekly dependency check");
  await verifyAwayDigestAndRoundup(
    page,
    daemon,
    cwd,
    ORCA_SKINS["orca-dark"],
    "Should the Dark away digest flag this change?",
  );

  // Switch to Orca Light and verify the same populated surfaces and selection styles.
  await setUiConfig(daemon, { skin: "orca-light" });
  const initialAwayOff = page.waitForResponse(
    async (res) =>
      res.url().endsWith("/api/away") &&
      res.request().method() === "GET" &&
      ((await res.json().catch(() => null)) as { away?: boolean } | null)?.away === false,
  );
  await page.reload();
  await expectDashboardReady(page);
  await initialAwayOff;
  await expect(page.locator("html")).toHaveAttribute("data-skin", "orca-light");

  await verifyRecurringMissions(page, ORCA_SKINS["orca-light"], "Weekly dependency check");
  await verifyAwayDigestAndRoundup(
    page,
    daemon,
    cwd,
    ORCA_SKINS["orca-light"],
    "Should the Light away digest flag this change?",
  );
});

async function verifyVoiceDisambiguation(
  page: Page,
  hold: (text: string) => Promise<void>,
  expected: SkinExpectation,
): Promise<void> {
  await hold("Check the release status");
  const picker = page.getByRole("status").filter({ hasText: "Who is this for?" });
  await expect(picker).toBeVisible();
  await expect(picker.locator("svg.vc-icon[aria-hidden='true']")).toHaveCount(1);
  const rosterRows = picker.locator("button.vc-roster");
  await expect(rosterRows).toHaveCount(2);

  const disambigMetrics = await picker.evaluate((el) => {
    const row = el.querySelector<HTMLElement>("button.vc-roster");
    return {
      cardBg: getComputedStyle(el).backgroundColor,
      cardBorder: getComputedStyle(el).borderTopColor,
      cardRadius: getComputedStyle(el).borderRadius,
      rowBg: row ? getComputedStyle(row).backgroundColor : null,
      rowBorder: row ? getComputedStyle(row).borderTopColor : null,
      rowRadius: row ? getComputedStyle(row).borderRadius : null,
    };
  });
  expect(disambigMetrics).toEqual({
    cardBg: expected.dialogSurface,
    cardBorder: expected.dialogBorder,
    cardRadius: "10px",
    rowBg: expected.bg2,
    rowBorder: expected.border,
    rowRadius: "8px",
  });
  await shoot(page, `${expected.skin}-voice-disambiguation`);

  await picker.getByRole("button", { name: "Cancel", exact: true }).click();
  const cancelled = page.getByRole("status").filter({ hasText: "Cancelled" });
  await expect(cancelled).toBeVisible();
  await cancelled.click();
  await expect(cancelled).toHaveCount(0, { timeout: 2000 });
}

test("Floating Voice cards and disambiguation roster render in Orca Dark and Orca Light with Lucide icons and preserve click-to-dismiss rules", async ({
  dashboard: page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setUiConfig(daemon, { skin: "orca-dark" });
  await page.reload();
  await expectDashboardReady(page);

  await runningAgent(page, daemon, "Steve");
  await runningAgent(page, daemon, "Will");
  const { hold, stop } = await holdToTalk(page, daemon);
  try {
    // Open a pending countdown card alongside a settled click-to-dismiss status notice.
    await hold("Steve, check the release notes");
    const pending = page.getByRole("status").filter({ hasText: "check the release notes" });
    await expect(pending.getByRole("button", { name: "Send now" })).toBeVisible();

    await hold("Steve.");
    const notice = page.getByRole("status").filter({ hasText: "Not sent. Say a message after the name." });
    await expect(notice).toBeVisible();

    const voiceDark = await pending.evaluate((el) => {
      const sendBtn = el.querySelector<HTMLElement>("button.btn-send");
      return {
        radius: getComputedStyle(el).borderRadius,
        iconCount: el.querySelectorAll("svg.vc-icon[aria-hidden='true']").length,
        sendBg: sendBtn ? getComputedStyle(sendBtn).backgroundColor : null,
        sendColor: sendBtn ? getComputedStyle(sendBtn).color : null,
      };
    });
    expect(voiceDark.radius).toBe("10px");
    expect(voiceDark.iconCount).toBe(1);
    expect(voiceDark.sendBg).toBe("rgb(229, 229, 229)");
    expect(voiceDark.sendColor).toBe("rgb(23, 23, 23)");
    await expect(notice).toHaveCSS("cursor", "pointer");
    await shoot(page, "orca-dark-voice-cards");

    // Clicking the settled notice dismisses it; clicking the pending countdown card's body does not.
    await notice.click();
    await expect(notice).toHaveCount(0, { timeout: 2000 });
    await pending.getByText("check the release notes").click();
    await expect(pending.getByRole("button", { name: "Send now" })).toBeVisible();
    await pending.getByRole("button", { name: "Cancel", exact: true }).click();
    const cancelledDark = page.getByRole("status").filter({ hasText: "Cancelled" });
    await expect(cancelledDark).toBeVisible();
    await cancelledDark.click();
    await expect(cancelledDark).toHaveCount(0, { timeout: 2000 });

    // Exercise the recipient disambiguation roster in Orca Dark.
    await verifyVoiceDisambiguation(page, hold, ORCA_SKINS["orca-dark"]);

    // Switch to Orca Light and verify the same voice surfaces, disambiguation roster, and keyboard Dismiss.
    await setUiConfig(daemon, { skin: "orca-light" });
    await page.reload();
    await expectDashboardReady(page);
    await expect(page.locator("html")).toHaveAttribute("data-skin", "orca-light");

    await hold("Steve, verify the light voice card");
    const pendingLight = page.getByRole("status").filter({ hasText: "verify the light voice card" });
    await expect(pendingLight.getByRole("button", { name: "Send now" })).toBeVisible();
    await hold("Steve.");
    const noticeLight = page.getByRole("status").filter({ hasText: "Not sent. Say a message after the name." });
    await expect(noticeLight).toBeVisible();

    const lightSend = await pendingLight.locator("button.btn-send").evaluate((el) => ({
      bg: getComputedStyle(el).backgroundColor,
      color: getComputedStyle(el).color,
    }));
    expect(lightSend.bg).toBe("rgb(23, 23, 23)");
    expect(lightSend.color).toBe("rgb(250, 250, 250)");
    await shoot(page, "orca-light-voice-cards");

    const dismissButton = noticeLight.getByRole("button", {
      name: "Dismiss: Not sent. Say a message after the name.",
    });
    await dismissButton.focus();
    await page.keyboard.press("Enter");
    await expect(noticeLight).toHaveCount(0, { timeout: 2000 });
    await pendingLight.getByRole("button", { name: "Cancel", exact: true }).click();
    const cancelledLight = page.getByRole("status").filter({ hasText: "Cancelled" });
    await expect(cancelledLight).toBeVisible();
    await cancelledLight.click();
    await expect(cancelledLight).toHaveCount(0, { timeout: 2000 });

    // Exercise the recipient disambiguation roster in Orca Light.
    await verifyVoiceDisambiguation(page, hold, ORCA_SKINS["orca-light"]);
  } finally {
    stop();
  }
  });
});

const speakerTest = test.extend<{ models: ModelServer }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture argument.
  models: async ({}, provide) => {
    const models = await startModelServer();
    try {
      await provide(models);
    } finally {
      await models.close();
    }
  },
  daemonEnv: async ({ models }, provide) => {
    await provide({
      ...fixtureSupervisorEnv,
      ...models.env,
      MISSION_VOICE_SPEECH_MODEL_MANIFEST: models.env.MISSION_VOICE_MODEL_MANIFEST!,
      NODE_OPTIONS: `--import=${new URL("../fixtures/spoken-replies-synth.mjs", import.meta.url).href}`,
    });
  },
});

speakerTest(
  "Active Speaker Overlay conforms to Orca dialog styling across Dark and Light skins",
  async ({ dashboard: page, daemon }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await enableVoice(daemon);
    for (const flag of ["voice-spoken-replies", "voice-speaker-overlay"]) {
      const res = await fetch(`${daemon.baseURL}/api/feature-flags`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "flag", id: flag, enabled: true }),
      });
      expect(res.ok, `enable ${flag}`).toBe(true);
    }
    const voiceCfg = await fetch(`${daemon.baseURL}/api/voice/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ spokenReplies: { speakerOverlay: true, liveCaptions: true } }),
    });
    expect(voiceCfg.ok, "enable speaker overlay and live captions").toBe(true);

    const speaker = await beSpeaker(daemon, { audioParts: true, holdPlayback: true });
    try {
      await openSpokenRepliesSection(page, "Playback", daemon.baseURL);
      await downloadSpeakerVoices(page);
      const session = await runningAgent(page, daemon, "Finch");

      for (const skin of ["orca-dark", "orca-light"] as const) {
        const expected = ORCA_SKINS[skin];
        await setUiConfig(daemon, { skin, layout: "console" });
        await page.goto(`${daemon.baseURL}/#/fleet`);
        await expectDashboardReady(page);
        await expect(page.locator("html")).toHaveAttribute("data-skin", skin);

        const sent = await fetch(
          `${daemon.baseURL}/api/sessions/${encodeURIComponent(session.id)}/send`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              text: "Did the probe pass? This is the spoken adapter probe. Answer aloud.",
              submit: true,
            }),
          },
        );
        expect(sent.ok, `send spoken probe in ${skin}`).toBe(true);

        const overlay = page.getByRole("complementary", { name: "Current speaker" });
        await expect(overlay.locator("strong")).toHaveText("Finch", { timeout: 20_000 });
        await expect(overlay.locator("p")).toBeVisible({ timeout: 20_000 });

        const overlayMetrics = await overlay.evaluate((el) => {
          const pill = el.querySelector<HTMLElement>("strong");
          const bubble = el.querySelector<HTMLElement>("p");
          return {
            pillBg: pill ? getComputedStyle(pill).backgroundColor : null,
            pillBorder: pill ? getComputedStyle(pill).borderTopColor : null,
            pillRadius: pill ? getComputedStyle(pill).borderRadius : null,
            bubbleBg: bubble ? getComputedStyle(bubble).backgroundColor : null,
            bubbleBorder: bubble ? getComputedStyle(bubble).borderTopColor : null,
          };
        });
        expect(overlayMetrics).toEqual({
          pillBg: expected.dialogSurface,
          pillBorder: expected.dialogBorder,
          pillRadius: "18px",
          bubbleBg: expected.dialogSurface,
          bubbleBorder: expected.dialogBorder,
        });
        await shoot(page, `${skin}-speaker-overlay`);

        await speaker.end("stopped");
        await expect(overlay).toHaveCount(0, { timeout: 10_000 });
      }
    } finally {
      await speaker.exit();
    }
  },
);
