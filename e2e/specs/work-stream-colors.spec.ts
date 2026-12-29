import { mkdirSync } from "node:fs";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import {
  createTask,
  createWorkStream,
  enableWorkStreams,
  setLayout,
} from "../fixtures/work-streams.ts";
import { SKINS, type SkinId } from "../../src/shared/skins.ts";
import { WORK_STREAM_PALETTE } from "../../src/shared/work-stream.ts";

const COLORS_EVIDENCE_DIR = artifactsDir("work-stream-colors");

async function switchSkin(page: import("@playwright/test").Page, skin: SkinId, scheme: "dark" | "light") {
  await page.evaluate(
    ({ nextSkin, nextScheme }) => {
      if (nextSkin === "default") delete document.documentElement.dataset.skin;
      else document.documentElement.dataset.skin = nextSkin;
      document.documentElement.style.colorScheme = nextScheme;
    },
    { nextSkin: skin, nextScheme: scheme },
  );
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

async function capture(page: import("@playwright/test").Page, filename: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(COLORS_EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: `${COLORS_EVIDENCE_DIR}${filename}`, animations: "disabled" });
}

test("18 work stream colors: modal 3x6 and inline 6x3 pickers, 2D keyboard navigation, and theme contrast across all 7 skins", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(120_000);
  await enableWorkStreams(daemon.baseURL);
  await setLayout(daemon.baseURL, "board");

  // Seed streams using both legacy colors (preserving existing work streams) and new colors.
  const seeded = [];
  for (const entry of WORK_STREAM_PALETTE) {
    seeded.push(await createWorkStream(daemon.baseURL, `${entry.name} Stream`, entry.color));
  }
  await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Verify emerald tag",
    intent: "Verify emerald work stream tag on backlog card",
    workStreamId: seeded.find((s) => s.color === "#22cc64")!.id,
    backlog: true,
  });
  await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Verify crimson tag",
    intent: "Verify crimson work stream tag on backlog card",
    workStreamId: seeded.find((s) => s.color === "#ff4d5a")!.id,
    backlog: true,
  });

  // 1. Work streams page: verify all 18 streams render with theme-adapted contrast in every skin.
  await page.goto(`${daemon.baseURL}/#/work-streams`);
  await expect(page.getByRole("heading", { name: "Work streams", exact: true })).toBeVisible();
  await expect(page.getByText("Slate Stream", { exact: true })).toBeVisible();

  for (const skin of SKINS) {
    await switchSkin(page, skin.id, skin.colorScheme);
    const audit = await page.evaluate((palette) => {
      const parseRgb = (raw: string): [number, number, number] => {
        const match = raw.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!match) throw new Error(`unexpected rgb: ${raw}`);
        return [Number(match[1]), Number(match[2]), Number(match[3])];
      };
      const lum = ([r, g, b]: [number, number, number]): number => {
        const ch = (v: number) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
      };
      const contrast = (a: [number, number, number], b: [number, number, number]): number => {
        const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
        return (hi + 0.05) / (lo + 0.05);
      };

      const rows = Array.from(document.querySelectorAll<HTMLElement>(".ws-open-row"));
      const failures: string[] = [];
      for (const entry of palette) {
        const row = rows.find((el) => el.textContent?.includes(`${entry.name} Stream`));
        if (!row) {
          failures.push(`missing row for ${entry.name}`);
          continue;
        }
        const diamond = row.querySelector<HTMLElement>(".ws-diamond");
        if (!diamond) {
          failures.push(`missing diamond for ${entry.name}`);
          continue;
        }
        const rowBg = parseRgb(getComputedStyle(row).backgroundColor);
        const swatchBg = parseRgb(getComputedStyle(diamond).backgroundColor);
        const ratio = contrast(swatchBg, rowBg);
        if (ratio < 3) {
          failures.push(`${entry.name} contrast ${ratio.toFixed(2)}:1 < 3:1`);
        }
      }
      return { count: rows.length, failures };
    }, WORK_STREAM_PALETTE);
    expect(audit.count, `${skin.id} renders all 18 streams`).toBe(18);
    expect(audit.failures, `${skin.id} live contrast failures`).toEqual([]);

    if (skin.id === "orca-dark" || skin.id === "orca-light" || skin.id === "blueprint" || skin.id === "paper") {
      await capture(page, `work-streams-page-${skin.id}.png`);
    }
  }

  // 2. Modal 3x6 color picker: 18 named swatches, live selected label, 2D keyboard navigation, and persistence.
  await switchSkin(page, "orca-dark", "dark");
  await page.getByRole("button", { name: "New", exact: true }).click();
  const createDialog = page.getByRole("dialog", { name: "New work stream" });
  await expectContentClearsBorder(createDialog);

  const modalRadios = createDialog.getByRole("radio");
  await expect(modalRadios).toHaveCount(18);
  for (const entry of WORK_STREAM_PALETTE) {
    await expect(createDialog.getByRole("radio", { name: entry.name, exact: true })).toBeVisible();
  }

  // Verify 3 columns x 6 rows layout with zero overlap and contained inside the dialog.
  const modalBox = await createDialog.boundingBox();
  expect(modalBox).not.toBeNull();
  const boxes = [];
  for (let i = 0; i < 18; i += 1) {
    const b = await modalRadios.nth(i).boundingBox();
    expect(b, `modal swatch ${i} visible`).not.toBeNull();
    expect(b!.x).toBeGreaterThanOrEqual(modalBox!.x);
    expect(b!.x + b!.width).toBeLessThanOrEqual(modalBox!.x + modalBox!.width);
    boxes.push(b!);
  }
  // Row 0 has indices 0..2, Row 1 has indices 3..5, ..., Row 5 has indices 15..17.
  for (let row = 0; row < 6; row += 1) {
    const y0 = boxes[row * 3]!.y;
    expect(Math.abs(boxes[row * 3 + 1]!.y - y0)).toBeLessThan(3);
    expect(Math.abs(boxes[row * 3 + 2]!.y - y0)).toBeLessThan(3);
    if (row > 0) {
      expect(y0).toBeGreaterThan(boxes[(row - 1) * 3]!.y + boxes[(row - 1) * 3]!.height - 1);
    }
  }

  // 2D keyboard navigation across the 3-column grid (ArrowDown moves +3, ArrowRight moves +1).
  await createDialog.getByRole("radio", { name: "Coral", exact: true }).focus();
  await page.keyboard.press("ArrowDown");
  await expect(createDialog.getByRole("radio", { name: "Gold", exact: true })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowRight");
  await expect(createDialog.getByRole("radio", { name: "Bronze", exact: true })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowDown");
  await expect(createDialog.getByRole("radio", { name: "Emerald", exact: true })).toHaveAttribute("aria-checked", "true");

  // At <=380px the modal swatch grid switches to 2 columns; ArrowDown/ArrowUp must step by 2.
  const originalViewport = page.viewportSize() ?? { width: 1280, height: 800 };
  await page.setViewportSize({ width: 360, height: 720 });
  await createDialog.getByRole("radio", { name: "Coral", exact: true }).click();
  await createDialog.getByRole("radio", { name: "Coral", exact: true }).focus();
  await page.keyboard.press("ArrowDown");
  await expect(createDialog.getByRole("radio", { name: "Amber", exact: true })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowUp");
  await expect(createDialog.getByRole("radio", { name: "Coral", exact: true })).toHaveAttribute("aria-checked", "true");
  await page.setViewportSize(originalViewport);
  await createDialog.getByRole("radio", { name: "Emerald", exact: true }).click();

  await createDialog.getByLabel("Name").fill("Modal Emerald Pick");
  await capture(page, "modal-picker-orca-dark.png");
  await switchSkin(page, "orca-light", "light");
  await capture(page, "modal-picker-orca-light.png");
  await switchSkin(page, "blueprint", "dark");
  await capture(page, "modal-picker-blueprint.png");
  await switchSkin(page, "paper", "light");
  await capture(page, "modal-picker-paper.png");
  await switchSkin(page, "orca-dark", "dark");

  await createDialog.getByRole("button", { name: "Create work stream" }).click();
  await expect(createDialog).toBeHidden();
  await expect(page.getByText("Modal Emerald Pick", { exact: true })).toBeVisible();

  const listAfterModal = (await (await fetch(`${daemon.baseURL}/api/work-streams?status=open`)).json()) as {
    streams: Array<{ name: string; color: string }>;
  };
  expect(listAfterModal.streams.find((s) => s.name === "Modal Emerald Pick")?.color).toBe("#22cc64");

  // 3. Inline combobox 6x3 color picker inside Dispatch: 18 swatches, live color name, 2D arrows, no overflow.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await switchSkin(page, "orca-dark", "dark");
  await capture(page, "fleet-board-orca-dark.png");
  await switchSkin(page, "orca-light", "light");
  await capture(page, "fleet-board-orca-light.png");
  await switchSkin(page, "orca-dark", "dark");

  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dispatchDialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dispatchDialog.getByRole("button", { name: "Work stream" }).click();
  await page.getByRole("button", { name: "New work stream…" }).click();

  const inlinePopover = page.getByRole("dialog", { name: "New work stream" });
  const inlineRadios = inlinePopover.getByRole("radio");
  await expect(inlineRadios).toHaveCount(18);
  const popBox = await inlinePopover.boundingBox();
  expect(popBox).not.toBeNull();

  // Verify 6 columns x 3 rows contained cleanly inside the popover with zero horizontal overflow.
  const inlineBoxes = [];
  for (let i = 0; i < 18; i += 1) {
    const b = await inlineRadios.nth(i).boundingBox();
    expect(b, `inline swatch ${i} visible`).not.toBeNull();
    expect(b!.x).toBeGreaterThanOrEqual(popBox!.x);
    expect(b!.x + b!.width).toBeLessThanOrEqual(popBox!.x + popBox!.width);
    inlineBoxes.push(b!);
  }
  for (let row = 0; row < 3; row += 1) {
    const y0 = inlineBoxes[row * 6]!.y;
    for (let col = 1; col < 6; col += 1) {
      expect(Math.abs(inlineBoxes[row * 6 + col]!.y - y0)).toBeLessThan(3);
    }
    if (row > 0) {
      expect(y0).toBeGreaterThan(inlineBoxes[(row - 1) * 6]!.y + inlineBoxes[(row - 1) * 6]!.height - 1);
    }
  }

  // 2D keyboard navigation in 6x3 grid: Coral (0) -> ArrowDown -> Lime (6) -> ArrowDown -> Cobalt (12).
  await inlinePopover.getByRole("radio", { name: "Coral", exact: true }).focus();
  await expect(inlinePopover.getByText("Coral", { exact: true })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(inlinePopover.getByRole("radio", { name: "Lime", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(inlinePopover.getByText("Lime", { exact: true })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(inlinePopover.getByRole("radio", { name: "Cobalt", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(inlinePopover.getByText("Cobalt", { exact: true })).toBeVisible();

  await inlinePopover.getByPlaceholder("e.g. Payments v2").fill("Inline Cobalt Pick");
  await capture(page, "inline-picker-orca-dark.png");
  await switchSkin(page, "orca-light", "light");
  await capture(page, "inline-picker-orca-light.png");
  await switchSkin(page, "orca-dark", "dark");

  await inlinePopover.getByRole("button", { name: "Create & select" }).click();
  await expect(dispatchDialog.getByRole("button", { name: "Work stream" })).toContainText("Inline Cobalt Pick");

  const listAfterInline = (await (await fetch(`${daemon.baseURL}/api/work-streams?status=open`)).json()) as {
    streams: Array<{ name: string; color: string }>;
  };
  expect(listAfterInline.streams.find((s) => s.name === "Inline Cobalt Pick")?.color).toBe("#4292ff");
});
