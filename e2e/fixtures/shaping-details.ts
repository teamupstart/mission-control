import type { Page } from "@playwright/test";
import { expect } from "./test.ts";

/**
 * Opens a shaper row's Details in Settings > Task shaping, where everything but the row's On
 * switch lives: what it runs or calls, its sign-in, its variables, Dry run, the moves and Remove.
 * The row is waited for, so a row a write is still drawing is opened once it appears. Details
 * stays open while the panel is mounted, so this is needed again only after a reload or a return
 * to the panel.
 */
export async function openShaperDetails(page: Page, label: string): Promise<void> {
  const row = page.getByRole("region", { name: "Task shaping" }).getByRole("group", { name: label, exact: true });
  const details = row.locator("details.shaping-row-details");
  await expect(details).toBeAttached();
  if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open))) await details.locator("summary").click();
  await expect(details).toHaveAttribute("open", "");
}
